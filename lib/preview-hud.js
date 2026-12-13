/**
 * macOS 主屏原生非抢焦点 HUD 浮条按需守护封装层
 * - 平时零驻留，仅在防打字缓冲显示预告时按需拉起；
 * - 通过 NDJSON 与 native/bin/macos-preview-hud 双向通信；
 * - 为 stdin/stdout 分别绑定 error 监听彻底杜绝 EPIPE 未捕获异常；
 * - 隐藏后仅首次启动空闲退出计时器（重复 hide 不重置），dispose 时零孤儿进程。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_IDLE_SHUTDOWN_MS = 60_000;
const MAX_STDOUT_BUFFER_CHARS = 64 * 1024;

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
  let lastShownWaitingSince = null;
  let actionHandler = typeof options.onAction === "function" ? options.onAction : null;

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function killWithForceFallback(proc) {
    if (!proc || typeof proc.kill !== "function") return;
    let exited = proc.exitCode !== null && proc.exitCode !== undefined;
    let forceKillTimer = null;
    const onExit = () => {
      exited = true;
      if (forceKillTimer !== null) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };
    if (!exited && typeof proc.once === "function") {
      proc.once("exit", onExit);
    }
    try {
      if (!proc.killed && (proc.exitCode === null || proc.exitCode === undefined)) {
        proc.kill();
      }
    } catch {
      // 忽略终止异常
    }
    if (!exited && (!proc.killed || proc.exitCode === null)) {
      forceKillTimer = setTimeout(() => {
        forceKillTimer = null;
        try {
          if (!exited && (!proc.killed || proc.exitCode === null)) {
            proc.kill("SIGKILL");
          }
        } catch {
          // 忽略强杀异常
        }
      }, 1500);
      if (typeof forceKillTimer.unref === "function") {
        forceKillTimer.unref();
      }
    } else if (typeof proc.off === "function") {
      proc.off("exit", onExit);
    } else if (typeof proc.removeListener === "function") {
      proc.removeListener("exit", onExit);
    }
  }

  function terminateProcess(proc) {
    if (!proc) return;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        if (proc.stdin.writable) {
          proc.stdin.end();
        } else if (typeof proc.stdin.destroy === "function") {
          proc.stdin.destroy();
        }
      }
    } catch {
      // 忽略管道关闭异常
    }
    killWithForceFallback(proc);
  }

  function resetIfCurrent(proc, { terminate = false } = {}) {
    if (terminate) {
      terminateProcess(proc);
    }
    if (child !== proc) return;
    child = null;
    visible = false;
    stdoutBuffer = "";
    clearIdleTimer();
  }

  function writeCommand(obj) {
    const proc = child;
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      return false;
    }
    try {
      proc.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      resetIfCurrent(proc, { terminate: true });
      return false;
    }
  }

  function handleStdoutLine(proc, line) {
    if (disposed || child !== proc) return;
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
            // 严格透传原生按钮点击时携带的 waitingSince，绝不用本地最新值伪造覆盖旧轮次点击
            waitingSince: parsed.waitingSince !== undefined ? parsed.waitingSince : undefined,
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

      // 为子进程管道注册错误监听，彻底杜绝 EPIPE 等异步管道错误逃逸至宿主未捕获异常，同时主动回收残余子进程
      if (proc.stdin && typeof proc.stdin.on === "function") {
        proc.stdin.on("error", () => {
          resetIfCurrent(proc, { terminate: true });
        });
      }

      if (proc.stdout && typeof proc.stdout.on === "function") {
        proc.stdout.on("error", () => {
          resetIfCurrent(proc, { terminate: true });
        });
        proc.stdout.on("data", (chunk) => {
          if (child !== proc) return;
          stdoutBuffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          if (stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS && !stdoutBuffer.includes("\n")) {
            resetIfCurrent(proc, { terminate: true });
            return;
          }
          let idx = stdoutBuffer.indexOf("\n");
          while (idx !== -1) {
            const line = stdoutBuffer.slice(0, idx);
            stdoutBuffer = stdoutBuffer.slice(idx + 1);
            handleStdoutLine(proc, line);
            if (child !== proc) return;
            idx = stdoutBuffer.indexOf("\n");
          }
          if (stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS) {
            resetIfCurrent(proc, { terminate: true });
            return;
          }
        });
      }

      if (typeof proc.on === "function") {
        proc.on("exit", () => resetIfCurrent(proc, { terminate: false }));
        proc.on("error", () => resetIfCurrent(proc, { terminate: true }));
      }
      return true;
    } catch {
      child = null;
      return false;
    }
  }

  function scheduleIdleShutdownIfNeeded() {
    if (!child || disposed || idleTimer !== null) return;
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
    killWithForceFallback(target);
  }

  function show(payload = {}) {
    if (disposed || platform !== "darwin") return false;
    const sessionId = String(payload.sessionId || "").trim();
    if (!sessionId) return false;

    const showKey = makeDismissKey(sessionId, payload.waitingSince);
    if (dismissedKey && dismissedKey === showKey) {
      return false;
    }

    if (!ensureProcess()) return false;
    clearIdleTimer();

    lastShownKey = showKey;
    lastShownWaitingSince = payload.waitingSince ?? null;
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
      waitingSince: payload.waitingSince ?? null,
      ...(payload.staticMode === true ? { staticMode: true } : {}),
    });
  }

  function hide({ resetDismiss = true } = {}) {
    if (resetDismiss) {
      dismissedKey = null;
    }
    if (!child) {
      visible = false;
      return false;
    }
    const wasVisible = visible;
    visible = false;
    if (wasVisible) {
      writeCommand({ cmd: "hide" });
    }
    // 仅在尚未启动空闲退出计时器时安排回收，避免持续调用 hide 反复续期导致进程永不退出
    scheduleIdleShutdownIfNeeded();
    return wasVisible;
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
    lastShownWaitingSince = null;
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
