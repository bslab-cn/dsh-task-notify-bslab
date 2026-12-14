/**
 * macOS 原生窗口调度桥接封装层
 * 串行执行窗口移动操作，支持超时保护与依赖注入单测。
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BRIDGE_TIMEOUT_MS = 4500;
const DEFAULT_FAILURE_THRESHOLD = 4;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;

/** 进程级故障码：计入熔断计数。业务级错误（如未授权、DSH 未运行）不在此列。 */
const PROCESS_FAILURE_CODES = new Set([
  "bridge_timeout",
  "bridge_exec_failed",
  "invalid_bridge_output",
  "bridge_exception",
]);

export function getDefaultBridgeBinaryPath() {
  return path.resolve(__dirname, "..", "native", "bin", "macos-window-bridge");
}

export function getDefaultBridgeStateFile() {
  return path.join(os.homedir(), ".dsh", "focus-summon", "bridge-state.json");
}

function defaultExecFilePromise(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({ error, stdout, stderr });
      },
    );
  });
}

function safeParseJsonLine(raw) {
  if (typeof raw !== "string") return null;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // 忽略非 JSON 日志行
    }
  }
  return null;
}

export function createWindowBridge(options = {}) {
  const platform = options.platform ?? process.platform;
  const binaryPath = options.binaryPath ?? getDefaultBridgeBinaryPath();
  const stateFile = options.stateFile ?? getDefaultBridgeStateFile();
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_BRIDGE_TIMEOUT_MS;
  const existsSyncImpl = options.existsSyncImpl ?? existsSync;
  const execFileImpl = options.execFileImpl ?? defaultExecFilePromise;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const failureThreshold =
    Number.isFinite(options.failureThreshold) && options.failureThreshold >= 1
      ? Math.floor(options.failureThreshold)
      : DEFAULT_FAILURE_THRESHOLD;
  const circuitCooldownMs =
    Number.isFinite(options.circuitCooldownMs) && options.circuitCooldownMs >= 0
      ? options.circuitCooldownMs
      : DEFAULT_CIRCUIT_COOLDOWN_MS;

  // 三态熔断器状态：closed（正常）/ open（熔断短路）/ half_open（放行单次探测）
  let circuitState = "closed";
  let consecutiveFailures = 0;
  let openUntil = 0;
  let lastError = null;
  let lastSuccessAt = null;
  let totalCalls = 0;
  let totalFailures = 0;
  let shortCircuitCount = 0;
  let halfOpenProbeInFlight = false;

  function buildCircuitOpenResult() {
    return {
      ok: false,
      supported: true,
      binaryMissing: false,
      circuitOpen: true,
      retryAfterMs: Math.max(0, openUntil - now()),
      error: "bridge_circuit_open",
      message: "原生调度桥连续异常已暂时熔断，稍后自动恢复",
    };
  }

  /**
   * 调用前的熔断闸门：返回 null 表示放行，否则返回短路结果。
   * 放行时返回的 isProbe 标记本次是否为半开探测。
   */
  function acquirePermit() {
    if (circuitState === "open") {
      if (now() < openUntil) {
        shortCircuitCount += 1;
        return { blocked: buildCircuitOpenResult() };
      }
      circuitState = "half_open";
    }
    if (circuitState === "half_open") {
      if (halfOpenProbeInFlight) {
        // 半开期只放行一次探测，其余请求继续短路
        shortCircuitCount += 1;
        return { blocked: buildCircuitOpenResult() };
      }
      halfOpenProbeInFlight = true;
      return { blocked: null, isProbe: true };
    }
    return { blocked: null, isProbe: false };
  }

  function recordSuccess() {
    consecutiveFailures = 0;
    circuitState = "closed";
    openUntil = 0;
    lastSuccessAt = now();
  }

  function recordFailure(result) {
    consecutiveFailures += 1;
    totalFailures += 1;
    lastError = {
      code: result?.error || "bridge_exception",
      message: result?.message || "",
      at: now(),
    };
    if (circuitState === "half_open" || consecutiveFailures >= failureThreshold) {
      circuitState = "open";
      openUntil = now() + circuitCooldownMs;
    }
  }

  function getHealth() {
    return {
      circuitState,
      consecutiveFailures,
      openUntil,
      lastError: lastError ? { ...lastError } : null,
      lastSuccessAt,
      totalCalls,
      totalFailures,
      shortCircuitCount,
      failureThreshold,
      circuitCooldownMs,
    };
  }

  function resetCircuit() {
    circuitState = "closed";
    consecutiveFailures = 0;
    openUntil = 0;
    halfOpenProbeInFlight = false;
    return getHealth();
  }

  let windowMoveQueue = Promise.resolve();

  function enqueueExclusive(task) {
    const run = windowMoveQueue.then(task, task);
    windowMoveQueue = run.catch(() => {});
    return run;
  }

  async function invokeBridge(args) {
    if (platform !== "darwin") {
      return {
        ok: false,
        supported: false,
        error: "unsupported_platform",
        message: "当前仅 macOS 支持原生窗口调度桥",
      };
    }

    if (!existsSyncImpl(binaryPath)) {
      return {
        ok: false,
        supported: true,
        binaryMissing: true,
        error: "bridge_binary_missing",
        message: `未找到原生调度桥可执行文件：${binaryPath}，请先运行 build:bridge`,
      };
    }

    const permit = acquirePermit();
    if (permit.blocked) {
      return permit.blocked;
    }

    totalCalls += 1;
    try {
      const result = await executeOnce(args);
      // 只有进程级故障计入熔断；能解析出 JSON 的业务级返回（含 ok:false）一律视为进程健康
      if (result && PROCESS_FAILURE_CODES.has(result.error) && result.__processFailure === true) {
        recordFailure(result);
      } else {
        recordSuccess();
      }
      if (result && "__processFailure" in result) {
        delete result.__processFailure;
      }
      return result;
    } finally {
      if (permit.isProbe) {
        halfOpenProbeInFlight = false;
      }
    }
  }

  async function executeOnce(args) {
    try {
      const result = await execFileImpl(binaryPath, args, timeoutMs);
      const parsed = safeParseJsonLine(result?.stdout || "");
      if (parsed) {
        return {
          supported: true,
          binaryMissing: false,
          ...parsed,
        };
      }
      if (result?.error) {
        return {
          ok: false,
          supported: true,
          binaryMissing: false,
          error: result.error.killed ? "bridge_timeout" : "bridge_exec_failed",
          message: String(result.stderr || result.error.message || "调度桥执行失败").trim(),
          __processFailure: true,
        };
      }
      return {
        ok: false,
        supported: true,
        binaryMissing: false,
        error: "invalid_bridge_output",
        message: "调度桥未返回有效的 JSON 状态",
        __processFailure: true,
      };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        binaryMissing: false,
        error: "bridge_exception",
        message: String(err?.message || err),
        __processFailure: true,
      };
    }
  }

  function status(opts = {}) {
    const args = ["status", "--state-file", stateFile];
    if (Number.isInteger(opts.pid)) {
      args.push("--pid", String(opts.pid));
    }
    return invokeBridge(args);
  }

  function idleMs() {
    return invokeBridge(["idle-ms"]);
  }

  /**
   * 合并探针：一次子进程同时返回键鼠空闲与防社死场景快照。
   * 非 macOS 或缺二进制时返回 ok:false 的结构化降级结果，并附 scene:null。
   */
  async function probeTick(opts = {}) {
    const args = ["probe-tick"];
    if (Number.isInteger(opts.pid)) {
      args.push("--pid", String(opts.pid));
    }
    const res = await invokeBridge(args);
    if (!res || typeof res !== "object") {
      return { ok: false, error: "invalid_bridge_output", scene: null };
    }
    return { ...res, scene: res.scene && typeof res.scene === "object" ? res.scene : null };
  }

  /**
   * 独立场景探测：只返回锁屏、屏保、前台应用、全屏与会议软件线索。
   */
  async function sceneCheck(opts = {}) {
    const args = ["scene-check"];
    if (Number.isInteger(opts.pid)) {
      args.push("--pid", String(opts.pid));
    }
    const res = await invokeBridge(args);
    if (!res || typeof res !== "object") {
      return { ok: false, error: "invalid_bridge_output", scene: null };
    }
    return { ...res, scene: res.scene && typeof res.scene === "object" ? res.scene : null };
  }

  function requestAccessibility(opts = {}) {
    const args = ["request-accessibility"];
    if (opts.prompt !== false) {
      args.push("--prompt-ax");
    }
    return invokeBridge(args);
  }

  function summon(opts = {}) {
    return enqueueExclusive(() => {
      const args = ["summon", "--state-file", stateFile];
      if (Number.isFinite(opts.widthRatio)) {
        args.push("--width-ratio", String(opts.widthRatio));
      }
      if (Number.isFinite(opts.heightRatio)) {
        args.push("--height-ratio", String(opts.heightRatio));
      }
      if (typeof opts.warpCursor === "boolean") {
        args.push("--warp-cursor", opts.warpCursor ? "true" : "false");
      }
      if (Number.isInteger(opts.pid)) {
        args.push("--pid", String(opts.pid));
      }
      if (opts.promptAX) {
        args.push("--prompt-ax");
      }
      if (opts.forceResize === true) {
        // 强制重置尺寸：即使 DSH 已在主屏前台也按比例居中重排
        args.push("--force-resize");
      }
      if (opts.inPlace === true) {
        // 原地置顶不抢焦点：不跨屏挪窗、不改尺寸
        args.push("--in-place");
      }
      return invokeBridge(args);
    });
  }

  function returnWindow(opts = {}) {
    return enqueueExclusive(() => {
      const args = ["return", "--state-file", stateFile];
      if (Number.isInteger(opts.pid)) {
        args.push("--pid", String(opts.pid));
      }
      return invokeBridge(args);
    });
  }

  function keepOnPrimary(opts = {}) {
    return enqueueExclusive(() => {
      const args = ["keep-on-primary", "--state-file", stateFile];
      if (Number.isInteger(opts.pid)) {
        args.push("--pid", String(opts.pid));
      }
      return invokeBridge(args);
    });
  }

  return {
    status,
    idleMs,
    probeTick,
    sceneCheck,
    summon,
    returnWindow,
    keepOnPrimary,
    requestAccessibility,
    getHealth,
    resetCircuit,
  };
}
