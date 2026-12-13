/**
 * macOS 主屏原生非抢焦点 HUD 浮条按需守护封装层
 * - 平时零驻留，仅在防打字缓冲显示预告时按需拉起；
 * - 通过 NDJSON 与 native/bin/macos-preview-hud 双向通信；
 * - 隐藏超过 idleShutdownMs 自动退出释放内存，dispose 时保证零孤儿进程。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_IDLE_SHUTDOWN_MS = 60_000;

export function getDefaultHudBinaryPath() {
  return path.resolve(__dirname, "..", "native", "bin", "macos-preview-hud");
}

function makeDismissKey(sessionId, waitingSince) {
  return `${String(sessionId || "")}:${waitingSince ?? ""}`;
}

export function createPreviewHudController(options = {}) {
  const platform = options.platform ?? process.platform;
  const binaryPath = options.binaryPath ?? getDefaultHudBinaryPath();
  const existsSyncImpl = options.existsSyncImpl ?? existsSync;
  const spawnImpl = options.spawnImpl ?? spawn;
  const idleShutdownMs = Number.isFinite(Number(options.idleShutdownMs))
    ? Math.max(50, Number(options.idleShutdownMs))
    : DEFAULT_IDLE_SHUTDOWN_MS;

  let child = null;
  let stdoutBuffer = "";
  let visible = false;
  let disposed = false;
  let idleTimer = null;
  let dismissedKey = null;
  let lastShownKey = null;
  let actionHandler = typeof options.onAction === "function" ? options.onAction : null;

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function writeCommand(obj) {
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function handleStdoutLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    if (parsed.event === "hidden") {
      visible = false;
      return;
    }
    if (parsed.event === "action") {
      const action = String(parsed.action || "").trim();
      const sessionId = String(parsed.sessionId || "").trim();
      if (action === "dismiss_hud") {
        visible = false;
        if (lastShownKey) {
          dismissedKey = lastShownKey;
        }
      } else if (action === "summon" || action === "snooze") {
        visible = false;
      }
      if (typeof actionHandler === "function") {
        try {
          actionHandler({
            action,
            sessionId,
            minutes: parsed.minutes,
          });
        } catch {
          // 防止回调异常中断进程监听
        }
      }
    }
  }

  function ensureProcess() {
    if (disposed || platform !== "darwin") return false;
    if (child && !child.killed) return true;
    if (!existsSyncImpl(binaryPath)) return false;

    try {
      const proc = spawnImpl(binaryPath, [], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      child = proc;
      stdoutBuffer = "";

      if (proc.stdout && typeof proc.stdout.on === "function") {
        proc.stdout.on("data", (chunk) => {
          stdoutBuffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          let idx = stdoutBuffer.indexOf("\n");
          while (idx !== -1) {
            const line = stdoutBuffer.slice(0, idx);
            stdoutBuffer = stdoutBuffer.slice(idx + 1);
            handleStdoutLine(line);
            idx = stdoutBuffer.indexOf("\n");
          }
        });
      }

      const resetChild = () => {
        if (child === proc) {
          child = null;
          visible = false;
          stdoutBuffer = "";
          clearIdleTimer();
        }
      };

      if (typeof proc.on === "function") {
        proc.on("exit", resetChild);
        proc.on("error", resetChild);
      }
      return true;
    } catch {
      child = null;
      return false;
    }
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    if (!child || disposed) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!visible && child) {
        shutdownProcess();
      }
    }, idleShutdownMs);
    if (typeof idleTimer.unref === "function") {
      idleTimer.unref();
    }
  }

  function shutdownProcess() {
    clearIdleTimer();
    if (!child) return;
    const target = child;
    child = null;
    visible = false;
    stdoutBuffer = "";
    try {
      if (target.stdin && !target.stdin.destroyed && target.stdin.writable) {
        target.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`);
        target.stdin.end();
      }
    } catch {
      // 忽略管道关闭异常
    }
    try {
      if (typeof target.kill === "function" && !target.killed) {
        target.kill();
      }
    } catch {
      // 忽略终止异常
    }
  }

  function show(payload = {}) {
    if (disposed || platform !== "darwin") return false;
    const sessionId = String(payload.sessionId || "").trim();
    if (!sessionId) return false;

    const showKey = makeDismissKey(sessionId, payload.waitingSince);
    if (dismissedKey && dismissedKey === showKey) {
      // 本轮用户已手动点 × 暂隐，不反复骚扰
      return false;
    }

    if (!ensureProcess()) return false;
    clearIdleTimer();

    lastShownKey = showKey;
    visible = true;
    return writeCommand({
      cmd: "show",
      sessionId,
      title: String(payload.title || sessionId),
      detail: String(payload.detail || ""),
      reason: String(payload.reason || "turn-end"),
      remainingMs: Math.max(0, Math.round(Number(payload.remainingMs) || 0)),
      totalMs: Math.max(1, Math.round(Number(payload.totalMs) || 2000)),
      snoozeMinutes: Math.max(1, Math.round(Number(payload.snoozeMinutes) || 5)),
    });
  }

  function hide({ resetDismiss = true } = {}) {
    if (resetDismiss) {
      dismissedKey = null;
    }
    if (!visible && !child) return false;
    visible = false;
    if (child) {
      writeCommand({ cmd: "hide" });
      scheduleIdleShutdown();
      return true;
    }
    return false;
  }

  function setActionHandler(fn) {
    actionHandler = typeof fn === "function" ? fn : null;
  }

  function getStatus() {
    const supported = platform === "darwin";
    const binaryBuilt = supported && existsSyncImpl(binaryPath);
    return {
      supported,
      binaryBuilt,
      binaryPath,
      running: Boolean(child && !child.killed),
      visible,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    dismissedKey = null;
    lastShownKey = null;
    shutdownProcess();
  }

  return {
    show,
    hide,
    setActionHandler,
    getStatus,
    dispose,
  };
}
