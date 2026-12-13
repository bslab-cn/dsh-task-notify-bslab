/**
 * dsh-focus-summon Host 端主插件
 * 监听 DSH session/event，维护督办状态机，挂载强鉴权 HTTP 路由与零空转调度器，调用 macOS 原生窗口桥。
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  createFocusSummonStateMachine,
  normalizeConfig,
} from "./lib/state-machine.js";
import { createWindowBridge } from "./lib/window-bridge.js";
import { createPreviewHudController } from "./lib/preview-hud.js";
import { evaluateSceneGuard } from "./lib/scene-guard.js";

export const name = "dsh-focus-summon";
export const inject = [];

const MAX_BODY_BYTES = 64 * 1024;
const BRIDGE_STATUS_TTL_MS = 8000;
const DEFAULT_BODY_TIMEOUT_MS = 5000;
const MAX_SESSION_ID_LENGTH = 200;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function firstHeaderValue(value) {
  if (Array.isArray(value)) return value.length > 0 ? value[0] : undefined;
  return value;
}

/**
 * 同源校验（防跨站请求伪造）：
 * - 未携带 Origin（同源导航或本机脚本）放行；
 * - 沙箱跨域产生的字面量 "null" 拒绝；
 * - 放行 dsh-app:// 协议、本机回环主机名，以及与 Host 头完全一致的源。
 */
export function isAllowedOrigin(originHeader, hostHeader) {
  const origin = firstHeaderValue(originHeader);
  if (origin === undefined || origin === null) return true;
  const raw = String(origin).trim();
  if (raw === "") return true;
  if (raw.toLowerCase() === "null") return false;
  if (raw.toLowerCase().startsWith("dsh-app://")) return true;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return true;
  const host = firstHeaderValue(hostHeader);
  if (typeof host === "string" && host.trim() && parsed.host.toLowerCase() === host.trim().toLowerCase()) {
    return true;
  }
  return false;
}

/**
 * 会话编号净洁校验：禁止控制字符，去除首尾空白后长度须在 1..200 之间。
 * 合法时返回规范化后的字符串，否则返回 null。
 */
export function sanitizeSessionId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const str = String(raw);
  if (CONTROL_CHAR_PATTERN.test(str)) return null;
  const trimmed = str.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SESSION_ID_LENGTH) return null;
  return trimmed;
}

export function checkDshConnectionRejection(connection, req) {
  if (!connection) return 401;
  if (typeof connection.requestRejection === "function") {
    return connection.requestRejection(req);
  }
  if (typeof connection.admit === "function") {
    const admission = connection.admit(req);
    return admission && "rejection" in admission ? admission.rejection : undefined;
  }
  return 401;
}

export function guardDshRouteHandler(connection, handler) {
  return (req, res) => {
    const rejection = checkDshConnectionRejection(connection, req);
    if (rejection !== undefined) {
      res.writeHead(rejection, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(rejection === 401 ? "unauthorized" : "forbidden");
      return;
    }
    return handler(req, res);
  };
}

function sendJson(res, statusCode, payload, extraHeaders = null) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(extraHeaders || {}),
  });
  res.end(JSON.stringify(payload));
}

/**
 * HTTP 方法强校验：未提供 method 时放行（兼容极简测试替身），显式不匹配时返回 405。
 * 返回 true 表示已拒绝并写回响应。
 */
function rejectDisallowedMethod(req, res, allowed) {
  const raw = req?.method;
  if (raw === undefined || raw === null || raw === "") return false;
  const method = String(raw).trim().toUpperCase();
  if (method === allowed) return false;
  sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: allowed });
  return true;
}

/** 写操作路由的同源校验，返回 true 表示已拒绝并写回 403。 */
function rejectForbiddenOrigin(req, res) {
  const headers = req?.headers && typeof req.headers === "object" ? req.headers : {};
  if (isAllowedOrigin(headers.origin, headers.host)) return false;
  sendJson(res, 403, { ok: false, error: "forbidden_origin" });
  return true;
}

/** 将请求体读取异常映射为标准 HTTP 状态码。 */
function sendBodyError(res, err) {
  const code = err?.message;
  if (code === "payload_too_large") {
    sendJson(res, 413, { ok: false, error: "payload_too_large" });
  } else if (code === "request_timeout") {
    sendJson(res, 408, { ok: false, error: "request_timeout" });
  } else {
    sendJson(res, 400, { ok: false, error: "invalid_json" });
  }
}

function readJsonBody(req, { timeoutMs = DEFAULT_BODY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (req && req.body && typeof req.body === "object") {
      resolve(req.body);
      return;
    }
    if (!req || typeof req.on !== "function") {
      resolve({});
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    let watchdog = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      fn(value);
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      // 读取看门狗：防止慢速请求体长期占用连接
      watchdog = setTimeout(() => {
        watchdog = null;
        settle(reject, new Error("request_timeout"));
      }, timeoutMs);
      if (typeof watchdog.unref === "function") {
        watchdog.unref();
      }
    }

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        chunks.length = 0;
        settle(reject, new Error("payload_too_large"));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        settle(resolve, {});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settle(resolve, parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        settle(reject, new Error("invalid_json"));
      }
    });

    req.on("error", (err) => {
      settle(reject, err);
    });
  });
}

function getDefaultStateFile() {
  return path.join(os.homedir(), ".dsh", "focus-summon", "state.json");
}

/**
 * 读取持久化快照。文件损坏（JSON 解析失败或顶层非对象）时自动备份现场，
 * 返回 { snapshot, recovery }，绝不抛异常、不默默销毁损坏文件。
 */
function readPersistedSnapshot(stateFile) {
  if (!stateFile) return { snapshot: null, recovery: null };
  let raw;
  try {
    if (!existsSync(stateFile)) return { snapshot: null, recovery: null };
    raw = readFileSync(stateFile, "utf8");
  } catch {
    return { snapshot: null, recovery: null };
  }

  let parsed;
  let reason = null;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      reason = "not_object";
    }
  } catch {
    reason = "invalid_json";
  }

  if (!reason) {
    return { snapshot: { data: parsed, raw }, recovery: null };
  }

  const at = Date.now();
  const candidate = `${stateFile}.corrupt.${at}`;
  let backupPath = null;
  try {
    copyFileSync(stateFile, candidate);
    try {
      chmodSync(candidate, 0o600);
    } catch {
      // 权限收敛失败不影响备份
    }
    backupPath = candidate;
  } catch {
    backupPath = null;
  }
  return {
    snapshot: null,
    recovery: { recoveredFromCorrupt: true, backupPath, reason, at },
  };
}

function pickConfigPatch(input) {
  if (!input || typeof input !== "object") return {};
  const patch = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      patch[key] = input[key];
    }
  }
  return patch;
}

function readTrimmedString(val) {
  return typeof val === "string" ? val.trim() : "";
}

function resolveSessionMeta(ctx, session, sessionId) {
  let title = readTrimmedString(session?.header?.title) || readTrimmedString(session?.title);
  let cwd = readTrimmedString(session?.header?.cwd) || readTrimmedString(session?.cwd);

  if (!title || !cwd) {
    const sessionsSvc = ctx?.get?.("sessions") ?? ctx?.sessions;
    if (sessionsSvc) {
      let found = null;
      if (typeof sessionsSvc.get === "function") {
        found = sessionsSvc.get(sessionId);
      }
      if (!found && typeof sessionsSvc.values === "function") {
        for (const item of sessionsSvc.values()) {
          const rawItemId = item?.header?.id ?? item?.id;
          const itemId =
            typeof rawItemId === "string" || typeof rawItemId === "number"
              ? String(rawItemId).trim()
              : "";
          if (itemId === sessionId) {
            found = item;
            break;
          }
        }
      }
      if (!found && typeof sessionsSvc.list?.getSnapshot === "function") {
        found = sessionsSvc.list.getSnapshot()?.byId?.[sessionId] ?? null;
      }
      if (found) {
        if (!title) {
          title = readTrimmedString(found?.header?.title) || readTrimmedString(found?.title);
        }
        if (!cwd) {
          cwd = readTrimmedString(found?.header?.cwd) || readTrimmedString(found?.cwd);
        }
      }
    }
  }

  return { title, cwd };
}

function parseQueryParams(reqUrl) {
  try {
    const url = new URL(reqUrl || "/", "http://127.0.0.1");
    return url.searchParams;
  } catch {
    return new URLSearchParams();
  }
}

export function createFocusSummonController(ctx, options = {}) {
  const patchConfig = pickConfigPatch(options.config);
  const stateFile = options.stateFile === undefined ? getDefaultStateFile() : options.stateFile;
  const nowFn = options.now ?? (() => Date.now());
  const bridge =
    options.bridge ??
    createWindowBridge({
      stateFile: options.bridgeStateFile,
    });
  const previewHud = options.previewHud ?? createPreviewHudController();

  const hasCustomWriteFile = typeof options.writeFileImpl === "function";
  const writeFileImpl = hasCustomWriteFile ? options.writeFileImpl : writeFileSync;
  const persistDebounceMs = Number.isFinite(Number(options.persistDebounceMs))
    ? Math.max(0, Number(options.persistDebounceMs))
    : 1200;
  const urgentPersistDelayMs = Number.isFinite(Number(options.urgentPersistDelayMs))
    ? Math.max(0, Number(options.urgentPersistDelayMs))
    : 50;
  const maxSseClients = Number.isFinite(Number(options.maxSseClients))
    ? Math.max(1, Math.floor(Number(options.maxSseClients)))
    : 20;
  const sseThrottleMs = Number.isFinite(Number(options.sseThrottleMs))
    ? Math.max(0, Number(options.sseThrottleMs))
    : 200;
  const sseHeartbeatMs = Number.isFinite(Number(options.sseHeartbeatMs))
    ? Math.max(10, Number(options.sseHeartbeatMs))
    : 25_000;

  let userConfig = {};
  const persistedRead = readPersistedSnapshot(stateFile);
  const persistedSnapshot = persistedRead.snapshot;
  /** @type {{ recoveredFromCorrupt: boolean, backupPath: string | null, reason: string, at: number } | null} */
  const recoveryInfo = persistedRead.recovery;
  const bodyTimeoutMs = Number.isFinite(Number(options.bodyTimeoutMs))
    ? Math.max(1, Number(options.bodyTimeoutMs))
    : DEFAULT_BODY_TIMEOUT_MS;
  if (persistedSnapshot?.data?.userConfig && typeof persistedSnapshot.data.userConfig === "object") {
    userConfig = pickConfigPatch(persistedSnapshot.data.userConfig);
  }

  const sm = createFocusSummonStateMachine(
    normalizeConfig({ ...DEFAULT_CONFIG, ...patchConfig, ...userConfig }),
  );

  // 恢复持久化会话清单，同时严格维持 DEFAULT_CONFIG < patchConfig < persisted.userConfig 优先级
  if (persistedSnapshot?.data) {
    sm.hydratePersistedState({ ...persistedSnapshot.data, config: undefined }, nowFn());
    sm.updateConfig({ ...DEFAULT_CONFIG, ...patchConfig, ...userConfig });
  }

  let disposed = false;
  let schedulerTimer = null;
  let schedulerMode = "off"; // "off" | "waiting" | "snoozed" | "reconcile"
  let tickRunning = false;
  /** @type {"dual" | "single" | null} 最近一次探针观测到的显示器模式，用于感知热拔插 */
  let lastDisplayMode = null;
  let displayModeChangeCount = 0;
  let reconcileCount = 0;
  let pendingReturnTimer = null;
  /** @type {{ sessionId: string | null, scheduledAt: number, executeAt: number, delayMs: number, reason: string } | null} */
  let pendingReturnInfo = null;
  let cachedBridgeStatus = null;
  let cachedBridgeAt = 0;
  /** @type {boolean | null} 最近一次观测到的辅助功能授权状态，用于感知中途撤回 */
  let lastAccessibilityTrusted = null;
  let accessibilityChangeCount = 0;
  /** @type {Promise<any> | null} 在途拉起动作，并发请求复用同一结果 */
  let inFlightSummonPromise = null;
  /** @type {Promise<any> | null} 在途退回动作，并发请求复用同一结果 */
  let inFlightReturnPromise = null;
  let dedupedWindowActionCount = 0;
  /** @type {{ allowed: boolean, blockedReason: string | null, detail: string, checkedAt: number, scene: any } | null} */
  let lastSceneDecision = null;

  // 实时事件流（SSE）与单调版本号状态
  let stateVersion = 1;
  const sseClients = new Set();
  let totalBroadcasts = 0;
  let heartbeatTimer = null;
  let broadcastTimer = null;

  // 分级防抖持久化状态
  let lastPersistedSerialized = null;
  let persistTimer = null;
  let pendingUrgent = false;
  let writeCount = 0;
  let skippedUnchangedCount = 0;
  let scheduledCount = 0;
  let dirty = false;
  let tmpSeq = 0;

  function buildPersistedPayload() {
    return {
      ...sm.exportPersistedState(),
      userConfig: { ...userConfig },
    };
  }

  function serializePersistedState() {
    return JSON.stringify(buildPersistedPayload(), null, 2);
  }

  if (persistedSnapshot?.raw && persistedSnapshot.raw === serializePersistedState()) {
    lastPersistedSerialized = persistedSnapshot.raw;
  }

  function clearPersistTimer() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingUrgent = false;
  }

  function writeStateToDisk(serialized) {
    if (!stateFile) return false;
    try {
      const dir = path.dirname(stateFile);
      try {
        mkdirSync(dir, { recursive: true });
      } catch (err) {
        if (!hasCustomWriteFile) throw err;
      }
      tmpSeq += 1;
      const tmpFile = path.join(dir, `.state.json.tmp.${process.pid}.${Date.now()}.${tmpSeq}`);
      if (hasCustomWriteFile) {
        writeFileImpl(tmpFile, serialized, "utf8");
      } else {
        // 真实写盘：临时文件仅属主可读写，收敛隐私权限
        writeFileImpl(tmpFile, serialized, { encoding: "utf8", mode: 0o600 });
      }
      if (existsSync(tmpFile)) {
        renameSync(tmpFile, stateFile);
        try {
          chmodSync(stateFile, 0o600);
        } catch {
          // 权限收敛失败不阻塞主流程
        }
      }
      return true;
    } catch {
      // 持久化失败不阻塞主流程
      return false;
    }
  }

  function flushPersistSync() {
    clearPersistTimer();
    const serialized = serializePersistedState();
    if (serialized === lastPersistedSerialized) {
      dirty = false;
      skippedUnchangedCount += 1;
      return false;
    }
    if (!stateFile) {
      dirty = false;
      return false;
    }
    const written = writeStateToDisk(serialized);
    if (written) {
      lastPersistedSerialized = serialized;
      dirty = false;
      writeCount += 1;
      return true;
    }
    return false;
  }

  function schedulePersist({ urgent = false } = {}) {
    if (disposed) return false;
    scheduledCount += 1;
    const serialized = serializePersistedState();
    if (serialized === lastPersistedSerialized) {
      dirty = false;
      clearPersistTimer();
      skippedUnchangedCount += 1;
      return false;
    }

    dirty = true;
    if (!stateFile) return false;

    // 已有加急定时器等待时，不被后续非加急事件延后，也不无限推迟加急落盘窗口
    if (persistTimer !== null && pendingUrgent) {
      return true;
    }

    clearPersistTimer();
    const delayMs = urgent ? urgentPersistDelayMs : persistDebounceMs;
    pendingUrgent = Boolean(urgent);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      pendingUrgent = false;
      if (!disposed) {
        flushPersistSync();
      }
    }, delayMs);
    if (typeof persistTimer.unref === "function") {
      persistTimer.unref();
    }
    return true;
  }

  function getPersistenceStats() {
    return {
      writeCount,
      skippedUnchangedCount,
      scheduledCount,
      dirty,
    };
  }

  function cancelPendingReturn({ broadcast = false } = {}) {
    const hadPending = pendingReturnTimer !== null || pendingReturnInfo !== null;
    if (pendingReturnTimer !== null) {
      clearTimeout(pendingReturnTimer);
      pendingReturnTimer = null;
    }
    pendingReturnInfo = null;
    if (hadPending && broadcast && !disposed) {
      bumpStateVersion();
      broadcastState({ immediate: true });
    }
    return hadPending;
  }

  function bumpStateVersion() {
    stateVersion += 1;
    return stateVersion;
  }

  function buildHealth() {
    let bridgeHealth = null;
    try {
      bridgeHealth = typeof bridge?.getHealth === "function" ? bridge.getHealth() || null : null;
    } catch {
      bridgeHealth = null;
    }
    return {
      bridge: bridgeHealth,
      recovery: recoveryInfo ? { ...recoveryInfo } : null,
    };
  }

  /**
   * 记录辅助功能授权状态；若与上一次观测值不同（如中途撤回权限），
   * 同步修正桥状态缓存、递增版本号并立即广播。
   */
  function observeAccessibilityTrusted(value) {
    if (typeof value !== "boolean") return false;
    const prev = lastAccessibilityTrusted;
    lastAccessibilityTrusted = value;
    if (
      cachedBridgeStatus &&
      typeof cachedBridgeStatus === "object" &&
      cachedBridgeStatus.accessibilityTrusted !== value
    ) {
      cachedBridgeStatus = { ...cachedBridgeStatus, accessibilityTrusted: value };
    }
    if (prev === null || prev === value || disposed) return false;
    accessibilityChangeCount += 1;
    bumpStateVersion();
    broadcastState({ immediate: true });
    return true;
  }

  function buildStateEnvelope(bridgeStatus = cachedBridgeStatus) {
    const now = nowFn();
    return {
      ok: true,
      version: stateVersion,
      state: sm.getSnapshot(now),
      bridge: bridgeStatus,
      pendingWork: sm.hasPendingWork(now),
      pendingReturn: pendingReturnInfo ? { ...pendingReturnInfo } : null,
      sceneGuard: lastSceneDecision,
      hud: typeof previewHud?.getStatus === "function" ? previewHud.getStatus() : null,
      health: buildHealth(),
    };
  }

  function syncPreviewHud(snapshot, idleMs, sceneDecision, cfg) {
    if (!previewHud) return;
    const blocked = Boolean(sceneDecision && sceneDecision.allowed === false);
    const previews = Array.isArray(snapshot?.previewSessions) ? snapshot.previewSessions : [];
    if (!cfg?.enabled || cfg?.enableNativeHud === false || blocked || previews.length === 0) {
      previewHud.hide({ resetDismiss: previews.length === 0 });
      return;
    }
    const target = previews[0];
    const remainingMs = Math.max(0, cfg.idleGuardMs - (Number(idleMs) || 0));
    previewHud.show({
      sessionId: target.sessionId,
      title: target.title || target.sessionId,
      detail: target.lastSummary || target.triggerDetail || "",
      reason: target.triggerReason || "turn-end",
      remainingMs,
      totalMs: cfg.idleGuardMs,
      snoozeMinutes: cfg.snoozeMinutes,
      waitingSince: target.waitingSince,
    });
  }

  function handleHudAction(msg) {
    if (disposed || !msg || typeof msg !== "object") return;
    const action = String(msg.action || "").trim();
    const sid = String(msg.sessionId || "").trim();
    if (!sid) return;
    if (action === "summon") {
      const res = sm.summonNow(sid, nowFn());
      if (res?.ok) {
        previewHud.hide({ resetDismiss: true });
        bumpStateVersion();
        flushPersistSync();
        void runEffects(res.effects || []);
        syncScheduler();
        broadcastState({ immediate: true });
      }
    } else if (action === "snooze") {
      const res = sm.snoozeSession(sid, msg.minutes, nowFn());
      if (res?.ok) {
        previewHud.hide({ resetDismiss: true });
        bumpStateVersion();
        flushPersistSync();
        void runEffects(res.effects || []);
        syncScheduler();
        broadcastState({ immediate: true });
      }
    } else if (action === "dismiss_hud") {
      previewHud.hide({ resetDismiss: false });
    }
  }

  if (typeof previewHud?.setActionHandler === "function") {
    previewHud.setActionHandler(handleHudAction);
  }

  // 仅当“是否暂避及原因”真正变化时才视为变更；无数据与放行等价，避免空转 tick 产生多余广播
  function sceneBlockKey(decision) {
    if (!decision || decision.allowed !== false) return null;
    return `${decision.blockedReason || ""}|${decision.detail || ""}`;
  }

  function isSceneDecisionChanged(prev, next) {
    return sceneBlockKey(prev) !== sceneBlockKey(next);
  }

  function formatSseEvent(eventName, payload, id) {
    const lines = [];
    if (id !== undefined && id !== null) {
      lines.push(`id: ${id}`);
    }
    if (eventName) {
      lines.push(`event: ${eventName}`);
    }
    lines.push(`data: ${JSON.stringify(payload)}`);
    return `${lines.join("\n")}\n\n`;
  }

  function detachSseClientListeners(client) {
    if (!client || !client.onClose) return;
    const { req, res, onClose } = client;
    if (typeof req?.off === "function") req.off("close", onClose);
    else if (typeof req?.removeListener === "function") req.removeListener("close", onClose);
    if (typeof res?.off === "function") res.off("close", onClose);
    else if (typeof res?.removeListener === "function") res.removeListener("close", onClose);
    if (typeof res?.off === "function") res.off("error", onClose);
    else if (typeof res?.removeListener === "function") res.removeListener("error", onClose);
    client.onClose = null;
  }

  function syncHeartbeatTimer() {
    if (disposed || sseClients.size === 0) {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      return;
    }
    if (heartbeatTimer !== null) return;
    heartbeatTimer = setInterval(() => {
      if (disposed || sseClients.size === 0) {
        syncHeartbeatTimer();
        return;
      }
      for (const client of [...sseClients]) {
        try {
          if (!client?.res || client.res.destroyed || client.res.writableEnded) {
            removeSseClient(client);
            continue;
          }
          client.res.write(": keepalive\n\n");
        } catch {
          removeSseClient(client);
        }
      }
    }, sseHeartbeatMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  function removeSseClient(client, { endResponse = false } = {}) {
    if (!client) return;
    sseClients.delete(client);
    detachSseClientListeners(client);
    if (endResponse && client.res && !client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end();
      } catch {
        // 忽略结束响应异常
      }
    }
    syncHeartbeatTimer();
  }

  function flushBroadcast() {
    if (disposed || sseClients.size === 0) return 0;
    const payload = buildStateEnvelope(cachedBridgeStatus);
    const frame = formatSseEvent("state", payload, payload.version);
    let delivered = 0;
    for (const client of [...sseClients]) {
      try {
        if (!client?.res || client.res.destroyed || client.res.writableEnded) {
          removeSseClient(client);
          continue;
        }
        client.res.write(frame);
        delivered += 1;
      } catch {
        removeSseClient(client);
      }
    }
    if (delivered > 0) {
      totalBroadcasts += 1;
    }
    return delivered;
  }

  function broadcastState({ immediate = false } = {}) {
    if (disposed) return false;
    if (sseClients.size === 0) {
      if (broadcastTimer !== null) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      return false;
    }
    if (immediate || sseThrottleMs === 0) {
      if (broadcastTimer !== null) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      return flushBroadcast() > 0;
    }
    if (broadcastTimer !== null) {
      return true;
    }
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (!disposed) {
        flushBroadcast();
      }
    }, sseThrottleMs);
    if (typeof broadcastTimer.unref === "function") {
      broadcastTimer.unref();
    }
    return true;
  }

  function getSseStats() {
    return {
      activeClients: sseClients.size,
      totalBroadcasts,
      version: stateVersion,
    };
  }

  function didTickMutateSnapshot(beforeSnap, afterSnap) {
    if (beforeSnap.activeSummonedSessionId !== afterSnap.activeSummonedSessionId) return true;
    if (beforeSnap.summonQueue.length !== afterSnap.summonQueue.length) return true;
    for (let i = 0; i < beforeSnap.summonQueue.length; i += 1) {
      if (beforeSnap.summonQueue[i] !== afterSnap.summonQueue[i]) return true;
    }
    if (beforeSnap.pinnedSessions.length !== afterSnap.pinnedSessions.length) return true;
    for (let i = 0; i < beforeSnap.pinnedSessions.length; i += 1) {
      const a = beforeSnap.pinnedSessions[i];
      const b = afterSnap.pinnedSessions[i];
      if (
        a.sessionId !== b.sessionId ||
        a.phase !== b.phase ||
        Boolean(a.previewActive) !== Boolean(b.previewActive) ||
        a.triggerReason !== b.triggerReason ||
        (a.deferredReason ?? null) !== (b.deferredReason ?? null) ||
        (a.deferredDetail ?? null) !== (b.deferredDetail ?? null) ||
        (a.snoozeCount ?? 0) !== (b.snoozeCount ?? 0) ||
        Boolean(a.procrastinationWarning) !== Boolean(b.procrastinationWarning)
      ) {
        return true;
      }
    }
    return false;
  }

  async function refreshBridgeStatus(force = false) {
    const now = nowFn();
    if (!force && cachedBridgeStatus && now - cachedBridgeAt < BRIDGE_STATUS_TTL_MS) {
      return cachedBridgeStatus;
    }
    const cfg = sm.getConfig();
    if (!cfg.enableNativeBridge) {
      cachedBridgeStatus = {
        ok: false,
        disabled: true,
        supported: process.platform === "darwin",
        message: "已关闭原生窗口调度桥",
      };
      cachedBridgeAt = now;
      return cachedBridgeStatus;
    }
    const status = await bridge.status();
    cachedBridgeStatus = status;
    cachedBridgeAt = nowFn();
    observeAccessibilityTrusted(status?.accessibilityTrusted);
    return cachedBridgeStatus;
  }

  function executeSummonWindow() {
    if (inFlightSummonPromise) {
      dedupedWindowActionCount += 1;
      return inFlightSummonPromise;
    }
    const run = (async () => {
      cancelPendingReturn({ broadcast: true });
      const cfg = sm.getConfig();
      if (!cfg.enableNativeBridge) {
        return { ok: false, skipped: true, reason: "bridge_disabled" };
      }
      const res = await bridge.summon({
        widthRatio: cfg.summonWidthRatio,
        heightRatio: cfg.summonHeightRatio,
        warpCursor: cfg.warpCursor,
      });
      cachedBridgeAt = 0;
      await refreshBridgeStatus(true);
      return res;
    })();
    inFlightSummonPromise = run;
    const release = () => {
      if (inFlightSummonPromise === run) inFlightSummonPromise = null;
    };
    run.then(release, release);
    return run;
  }

  function executeReturnWindow() {
    if (inFlightReturnPromise) {
      dedupedWindowActionCount += 1;
      return inFlightReturnPromise;
    }
    const run = (async () => {
      const cfg = sm.getConfig();
      if (!cfg.enableNativeBridge) {
        return { ok: false, skipped: true, reason: "bridge_disabled" };
      }
      const res = await bridge.returnWindow();
      cachedBridgeAt = 0;
      await refreshBridgeStatus(true);
      return res;
    })();
    inFlightReturnPromise = run;
    const release = () => {
      if (inFlightReturnPromise === run) inFlightReturnPromise = null;
    };
    run.then(release, release);
    return run;
  }

  async function runEffects(effects) {
    if (!Array.isArray(effects) || effects.length === 0) return [];
    const results = [];
    for (const effect of effects) {
      if (!effect || typeof effect !== "object") continue;
      if (effect.type === "summon_window") {
        results.push({ effect, bridge: await executeSummonWindow() });
      } else if (effect.type === "return_window") {
        const delayMs = Number.isFinite(effect.delayMs) ? Math.max(0, effect.delayMs) : 0;
        if (delayMs === 0) {
          cancelPendingReturn({ broadcast: true });
          results.push({ effect, bridge: await executeReturnWindow() });
        } else {
          cancelPendingReturn({ broadcast: false });
          const scheduledAt = nowFn();
          pendingReturnInfo = {
            sessionId: effect.sessionId || null,
            scheduledAt,
            executeAt: scheduledAt + delayMs,
            delayMs,
            reason: effect.reason || "submitted",
          };
          bumpStateVersion();
          broadcastState({ immediate: true });
          pendingReturnTimer = setTimeout(() => {
            pendingReturnTimer = null;
            pendingReturnInfo = null;
            if (!disposed) {
              bumpStateVersion();
              broadcastState({ immediate: true });
              void executeReturnWindow().then((res) => {
                if (!disposed && !res?.skipped) {
                  bumpStateVersion();
                  broadcastState({ immediate: true });
                }
              });
            }
          }, delayMs);
          if (typeof pendingReturnTimer.unref === "function") {
            pendingReturnTimer.unref();
          }
          results.push({ effect, scheduledDelayMs: delayMs });
        }
      } else if (effect.type === "focus_session") {
        results.push({ effect });
      }
    }
    return results;
  }

  async function runSchedulerTick() {
    if (disposed || tickRunning) return;
    tickRunning = true;
    let sceneChanged = false;
    try {
      const cfg = sm.getConfig();
      if (!cfg.enabled) {
        previewHud?.hide?.({ resetDismiss: true });
        syncScheduler();
        return;
      }

      const tickNow = nowFn();
      const beforeSnap = sm.getSnapshot(tickNow);
      const work = sm.hasPendingWork(tickNow);
      let idleMs = cfg.idleGuardMs;
      let scene = null;
      let windowState = null;
      const snoozeExpiring = work.hasSnoozed && work.nextSnoozeInMs === 0;
      const needsSceneGuard = work.hasWaitingIdle || snoozeExpiring;
      const needsReconcileProbe =
        cfg.enableNativeBridge && sm.getReconcileCandidate() !== null;
      const pickWindowState = (probe) =>
        probe && probe.window && typeof probe.window === "object" ? probe.window : null;

      if (work.hasWaitingIdle && cfg.enableNativeBridge) {
        let probe = null;
        try {
          if (typeof bridge.probeTick === "function") {
            // 合并探针：一次子进程同时取回键鼠空闲与场景快照
            probe = await bridge.probeTick();
            if (!(probe && probe.ok && typeof probe.idleMs === "number") && typeof bridge.idleMs === "function") {
              const legacy = await bridge.idleMs();
              if (legacy && legacy.ok && typeof legacy.idleMs === "number") {
                probe = { ...legacy, scene: probe?.scene ?? null };
              }
            }
          } else if (typeof bridge.idleMs === "function") {
            // 向后兼容：老版桥接仅提供 idleMs
            probe = await bridge.idleMs();
          }
        } catch {
          probe = null;
        }
        if (probe && probe.ok && typeof probe.idleMs === "number") {
          idleMs = probe.idleMs;
        }
        observeAccessibilityTrusted(probe?.accessibilityTrusted);
        if (probe && probe.scene && typeof probe.scene === "object") {
          scene = probe.scene;
        }
        windowState = pickWindowState(probe);
      } else if (snoozeExpiring && cfg.enableNativeBridge && typeof bridge.probeTick === "function") {
        // 缓刑本轮到期：只取场景快照做防社死判定，停手缓冲语义保持不变
        try {
          const probe = await bridge.probeTick();
          observeAccessibilityTrusted(probe?.accessibilityTrusted);
          if (probe && probe.scene && typeof probe.scene === "object") {
            scene = probe.scene;
          }
          windowState = pickWindowState(probe);
        } catch {
          scene = null;
        }
      } else if (needsReconcileProbe && typeof bridge.probeTick === "function") {
        // 低频对账：只取物理窗口快照，感知用户是否手动拖回副屏或隐藏
        try {
          const probe = await bridge.probeTick();
          observeAccessibilityTrusted(probe?.accessibilityTrusted);
          windowState = pickWindowState(probe);
        } catch {
          windowState = null;
        }
      }

      // 显示器热拔插感应：单双屏模式切换时立即刷新桥状态并广播
      let displayModeChanged = false;
      if (windowState && (windowState.mode === "dual" || windowState.mode === "single")) {
        const cachedMode =
          cachedBridgeStatus && (cachedBridgeStatus.mode === "dual" || cachedBridgeStatus.mode === "single")
            ? cachedBridgeStatus.mode
            : null;
        const prevMode = lastDisplayMode ?? cachedMode;
        lastDisplayMode = windowState.mode;
        if (prevMode !== null && prevMode !== windowState.mode) {
          displayModeChanged = true;
          displayModeChangeCount += 1;
          try {
            await refreshBridgeStatus(true);
          } catch {
            // 桥状态刷新失败时下方用探针快照兜底
          }
          if (
            !cachedBridgeStatus ||
            typeof cachedBridgeStatus !== "object" ||
            cachedBridgeStatus.mode !== windowState.mode
          ) {
            cachedBridgeStatus = {
              ...(cachedBridgeStatus && typeof cachedBridgeStatus === "object" ? cachedBridgeStatus : {}),
              mode: windowState.mode,
              displayCount: windowState.displayCount,
            };
            cachedBridgeAt = nowFn();
          }
        }
      }

      const evalNow = nowFn();
      let sceneDecision = null;
      if (needsSceneGuard) {
        const decision = evaluateSceneGuard({ scene, config: cfg, now: evalNow });
        sceneDecision = decision;
        const nextSceneState = { ...decision, checkedAt: evalNow, scene };
        if (isSceneDecisionChanged(lastSceneDecision, nextSceneState)) {
          lastSceneDecision = nextSceneState;
          sceneChanged = true;
        } else {
          lastSceneDecision = nextSceneState;
        }
      } else if (lastSceneDecision !== null) {
        if (isSceneDecisionChanged(lastSceneDecision, null)) {
          sceneChanged = true;
        }
        lastSceneDecision = null;
      }

      const effects = sm.evaluateTick({ idleMs, sceneDecision, windowState, now: evalNow });

      // 物理窗口态双向对账：用户手动拖回副屏或隐藏后立即消除幽灵横幅
      let reconcileResult = { reconciled: false };
      if (windowState && sm.getReconcileCandidate() !== null) {
        reconcileResult = sm.reconcileWindowState(windowState, evalNow);
        if (reconcileResult.reconciled) {
          reconcileCount += 1;
          for (const e of reconcileResult.effects || []) {
            effects.push(e);
          }
        }
      }

      const afterSnap = sm.getSnapshot(evalNow);
      syncPreviewHud(afterSnap, idleMs, sceneDecision, cfg);
      const mutated =
        effects.length > 0 ||
        sceneChanged ||
        displayModeChanged ||
        reconcileResult.reconciled ||
        didTickMutateSnapshot(beforeSnap, afterSnap);

      if (mutated) {
        bumpStateVersion();
      }
      if (effects.length > 0 || reconcileResult.reconciled) {
        schedulePersist({ urgent: true });
        broadcastState({ immediate: true });
        await runEffects(effects);
      } else if (mutated) {
        // 如果刚刚有 snooze 到期转为 waiting_idle，及时落盘并切换到高频检查
        const afterWork = sm.hasPendingWork(evalNow);
        if (afterWork.hasWaitingIdle && !work.hasWaitingIdle) {
          schedulePersist({ urgent: true });
        }
        broadcastState({ immediate: true });
      }
      syncScheduler();
    } finally {
      tickRunning = false;
    }
  }

  function syncScheduler() {
    if (disposed) return;
    const cfg = sm.getConfig();
    const work = sm.hasPendingWork(nowFn());

    let desiredMode = "off";
    let intervalMs = 0;

    if (cfg.enabled) {
      if (work.hasWaitingIdle) {
        desiredMode = "waiting";
        intervalMs = 400;
      } else if (work.hasSnoozed) {
        desiredMode = "snoozed";
        intervalMs = 1000;
      } else if (cfg.enableNativeBridge && sm.getReconcileCandidate() !== null) {
        // 低频对账：仅在自动挪窗 / 手动拉起后感知用户是否手动推回，归位后立即停表
        desiredMode = "reconcile";
        intervalMs = 1500;
      }
    }

    if (desiredMode === schedulerMode) return;

    if (schedulerTimer !== null) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    schedulerMode = desiredMode;

    if (desiredMode !== "off") {
      schedulerTimer = setInterval(() => {
        void runSchedulerTick();
      }, intervalMs);
      if (typeof schedulerTimer.unref === "function") {
        schedulerTimer.unref();
      }
    }
  }

  async function handleStateRequest(req, res) {
    if (rejectDisallowedMethod(req, res, "GET")) return;
    const params = parseQueryParams(req.url);
    const force = params.get("force") === "1" || params.get("force") === "true";
    const bridgeStatus = await refreshBridgeStatus(force);
    sendJson(res, 200, buildStateEnvelope(bridgeStatus));
  }

  async function handleEventsRequest(req, res) {
    if (rejectDisallowedMethod(req, res, "GET")) return;
    if (disposed) {
      sendJson(res, 503, { ok: false, version: stateVersion, error: "service_disposed" });
      return;
    }

    let closedBeforeReady = false;
    const markClosedBeforeReady = () => {
      closedBeforeReady = true;
    };
    if (typeof req?.on === "function") req.on("close", markClosedBeforeReady);
    if (typeof res?.on === "function") res.on("close", markClosedBeforeReady);

    if (!cachedBridgeStatus) {
      try {
        await refreshBridgeStatus(false);
      } catch {
        // 桥接探测失败时不阻塞实时事件流
      }
    }

    if (typeof req?.off === "function") req.off("close", markClosedBeforeReady);
    else if (typeof req?.removeListener === "function") req.removeListener("close", markClosedBeforeReady);
    if (typeof res?.off === "function") res.off("close", markClosedBeforeReady);
    else if (typeof res?.removeListener === "function") res.removeListener("close", markClosedBeforeReady);

    if (disposed || closedBeforeReady || req?.destroyed || res?.destroyed || res?.writableEnded) {
      if (!res?.headersSent && !res?.writableEnded && !res?.destroyed) {
        res.writeHead(503, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end("service unavailable");
      }
      return;
    }

    while (sseClients.size >= maxSseClients) {
      const oldest = sseClients.values().next().value;
      if (!oldest) break;
      removeSseClient(oldest, { endResponse: true });
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }

    const client = { req, res, onClose: null };
    const onClose = () => {
      removeSseClient(client);
    };
    client.onClose = onClose;
    if (typeof req?.on === "function") req.on("close", onClose);
    if (typeof res?.on === "function") {
      res.on("close", onClose);
      res.on("error", onClose);
    }
    sseClients.add(client);
    syncHeartbeatTimer();

    const initialPayload = buildStateEnvelope(cachedBridgeStatus);
    const initialFrame = formatSseEvent("state", initialPayload, initialPayload.version);
    try {
      res.write(initialFrame);
    } catch {
      removeSseClient(client);
    }
  }

  async function handlePinRequest(req, res) {
    if (rejectDisallowedMethod(req, res, "POST")) return;
    if (rejectForbiddenOrigin(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, { timeoutMs: bodyTimeoutMs });
    } catch (err) {
      sendBodyError(res, err);
      return;
    }

    const rawSessionId = body.sessionId;
    const action = String(body.action || "pin").trim();
    if (
      rawSessionId === undefined ||
      rawSessionId === null ||
      (typeof rawSessionId === "string" && rawSessionId.trim() === "" && !CONTROL_CHAR_PATTERN.test(rawSessionId))
    ) {
      sendJson(res, 400, { ok: false, error: "missing_session_id" });
      return;
    }
    const sessionId = sanitizeSessionId(rawSessionId);
    if (!sessionId) {
      sendJson(res, 400, { ok: false, error: "invalid_session_id" });
      return;
    }

    const meta = resolveSessionMeta(ctx, null, sessionId);
    if (typeof body.title === "string" && body.title.trim()) meta.title = body.title.trim();
    if (typeof body.cwd === "string" && body.cwd.trim()) meta.cwd = body.cwd.trim();
    if (typeof body.lastSummary === "string" && body.lastSummary.trim()) {
      meta.lastSummary = body.lastSummary.trim();
    }

    const snapBefore = sm.getSnapshot(nowFn());
    const alreadyPinned = snapBefore.pinnedSessions.some((s) => s.sessionId === sessionId);

    let result;
    if (action === "unpin" || (action === "toggle" && alreadyPinned)) {
      result = sm.unpinSession(sessionId, nowFn());
    } else if (action === "archive") {
      result = sm.archiveSession(sessionId, nowFn());
    } else {
      result = sm.pinSession(sessionId, meta, nowFn());
    }

    const didChange =
      result?.ok !== false &&
      (action === "unpin" || action === "archive" ? result.removed !== false : true);
    if (didChange) {
      bumpStateVersion();
    }

    flushPersistSync();
    const effectResults = await runEffects(result.effects || []);
    syncScheduler();
    const bridgeStatus = await refreshBridgeStatus(false);
    if (didChange) {
      broadcastState({ immediate: true });
    }

    sendJson(res, 200, {
      ok: result.ok !== false,
      version: stateVersion,
      result,
      effectResults,
      pendingReturn: pendingReturnInfo ? { ...pendingReturnInfo } : null,
      state: sm.getSnapshot(nowFn()),
      bridge: bridgeStatus,
    });
  }

  async function handleActionRequest(req, res) {
    if (rejectDisallowedMethod(req, res, "POST")) return;
    if (rejectForbiddenOrigin(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, { timeoutMs: bodyTimeoutMs });
    } catch (err) {
      sendBodyError(res, err);
      return;
    }

    let bodySessionId = "";
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== "") {
      bodySessionId = sanitizeSessionId(body.sessionId);
      if (!bodySessionId) {
        sendJson(res, 400, { ok: false, version: stateVersion, error: "invalid_session_id" });
        return;
      }
    }

    const rawAction = String(body.action || "").trim();
    const actionAlias = {
      "request-accessibility": "requestAccessibility",
      "test-summon": "testSummon",
      "test-return": "testReturn",
      "summon-now": "summon",
      "cancel-return": "cancelReturn",
      "snooze-tomorrow": "snoozeTomorrow",
      "reset-bridge": "resetBridge",
    };
    const action = actionAlias[rawAction] || rawAction;
    const snap = sm.getSnapshot(nowFn());
    const targetSid = String(bodySessionId || snap.activeSummonedSessionId || "").trim();

    if (action === "resetBridge") {
      let health = null;
      try {
        health = typeof bridge?.resetCircuit === "function" ? bridge.resetCircuit() : null;
      } catch {
        health = null;
      }
      cachedBridgeAt = 0;
      let bridgeStatus = cachedBridgeStatus;
      try {
        bridgeStatus = await refreshBridgeStatus(true);
      } catch {
        // 重置后探测失败不影响响应
      }
      bumpStateVersion();
      broadcastState({ immediate: true });
      sendJson(res, 200, {
        ok: true,
        version: stateVersion,
        action,
        reset: health !== null,
        bridge: bridgeStatus,
        health: buildHealth(),
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    if (action === "cancelReturn") {
      const cancelled = cancelPendingReturn({ broadcast: false });
      if (cancelled) {
        bumpStateVersion();
        broadcastState({ immediate: true });
      }
      sendJson(res, 200, {
        ok: true,
        cancelled,
        version: stateVersion,
        action,
        pendingReturn: null,
        state: sm.getSnapshot(nowFn()),
        bridge: cachedBridgeStatus,
      });
      return;
    }

    if (action === "requestAccessibility") {
      const axRes = await bridge.requestAccessibility({ prompt: true });
      const bridgeStatus = await refreshBridgeStatus(true);
      bumpStateVersion();
      broadcastState({ immediate: true });
      sendJson(res, 200, {
        ok: true,
        version: stateVersion,
        action,
        axRes,
        bridge: bridgeStatus,
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    if (action === "testSummon") {
      const bridgeRes = await executeSummonWindow();
      bumpStateVersion();
      broadcastState({ immediate: true });
      sendJson(res, 200, {
        ok: Boolean(bridgeRes?.ok),
        version: stateVersion,
        action,
        bridgeRes,
        bridge: cachedBridgeStatus,
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    if (action === "testReturn") {
      cancelPendingReturn({ broadcast: false });
      const bridgeRes = await executeReturnWindow();
      bumpStateVersion();
      broadcastState({ immediate: true });
      sendJson(res, 200, {
        ok: Boolean(bridgeRes?.ok),
        version: stateVersion,
        action,
        bridgeRes,
        pendingReturn: null,
        bridge: cachedBridgeStatus,
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    let result;
    if (action === "summon") {
      result = sm.summonNow(targetSid, nowFn());
    } else if (action === "snooze") {
      result = sm.snoozeSession(targetSid, body.minutes, nowFn());
    } else if (action === "snoozeTomorrow") {
      result = sm.snoozeUntilTomorrow(targetSid, nowFn());
    } else if (action === "archive") {
      result = sm.archiveSession(targetSid, nowFn());
    } else if (action === "dismiss" || action === "return") {
      if (targetSid && snap.pinnedSessions.some((s) => s.sessionId === targetSid)) {
        result = sm.dismissToSidecar(targetSid, { snooze: Boolean(body.snooze) }, nowFn());
      } else {
        const bridgeRes = await executeReturnWindow();
        bumpStateVersion();
        broadcastState({ immediate: true });
        sendJson(res, 200, {
          ok: true,
          version: stateVersion,
          action,
          bridgeRes,
          bridge: cachedBridgeStatus,
          state: sm.getSnapshot(nowFn()),
        });
        return;
      }
    } else {
      sendJson(res, 400, { ok: false, version: stateVersion, error: "unknown_action" });
      return;
    }

    if (!result?.ok) {
      sendJson(res, 404, {
        ok: false,
        version: stateVersion,
        error: "session_not_pinned",
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    bumpStateVersion();
    flushPersistSync();
    const effectResults = await runEffects(result.effects || []);
    syncScheduler();
    const bridgeStatus = await refreshBridgeStatus(false);
    broadcastState({ immediate: true });

    sendJson(res, 200, {
      ok: true,
      version: stateVersion,
      action,
      result,
      effectResults,
      pendingReturn: pendingReturnInfo ? { ...pendingReturnInfo } : null,
      state: sm.getSnapshot(nowFn()),
      bridge: bridgeStatus,
    });
  }

  async function handleConfigRequest(req, res) {
    if (rejectDisallowedMethod(req, res, "POST")) return;
    if (rejectForbiddenOrigin(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req, { timeoutMs: bodyTimeoutMs });
    } catch (err) {
      sendBodyError(res, err);
      return;
    }

    const patch = pickConfigPatch(body);
    const updated = sm.updateConfig(patch);
    for (const key of Object.keys(patch)) {
      userConfig[key] = updated[key];
    }
    const hasPatch = Object.keys(patch).length > 0;
    if (hasPatch) {
      bumpStateVersion();
    }
    flushPersistSync();
    syncScheduler();
    if (hasPatch) {
      broadcastState({ immediate: true });
    }
    sendJson(res, 200, {
      ok: true,
      version: stateVersion,
      config: updated,
      pendingReturn: pendingReturnInfo ? { ...pendingReturnInfo } : null,
      state: sm.getSnapshot(nowFn()),
    });
  }

  function registerRoutesOn(targetCtx) {
    const webServer = targetCtx?.get?.("webServer") ?? targetCtx?.webServer;
    const connection = targetCtx?.get?.("connection") ?? targetCtx?.connection;
    if (!webServer || typeof webServer.register !== "function") {
      return [];
    }

    const routes = [
      { kind: "exact", path: "/plugins/focus-summon/state", handler: handleStateRequest },
      { kind: "exact", path: "/plugins/focus-summon/events", handler: handleEventsRequest },
      { kind: "exact", path: "/plugins/focus-summon/pin", handler: handlePinRequest },
      { kind: "exact", path: "/plugins/focus-summon/action", handler: handleActionRequest },
      { kind: "exact", path: "/plugins/focus-summon/config", handler: handleConfigRequest },
    ];

    const disposers = [];
    for (const r of routes) {
      const dispose = webServer.register({
        kind: r.kind,
        path: r.path,
        handler: guardDshRouteHandler(connection, (req, res) => {
          void Promise.resolve(r.handler(req, res)).catch((err) => {
            if (!res.headersSent) {
              sendJson(res, 500, {
                ok: false,
                error: "internal_error",
                message: String(err?.message || err),
              });
            }
          });
        }),
      });
      if (typeof dispose === "function") disposers.push(dispose);
    }
    return disposers;
  }

  function dispatchSessionEvent(sessionId, event, meta) {
    const now = nowFn();
    const beforeSnap = sm.getSnapshot(now);
    const beforeEntry = beforeSnap.pinnedSessions.find((s) => s.sessionId === sessionId) || null;
    const effects = sm.handleSessionEvent(sessionId, event, meta, now);
    if (!beforeEntry) {
      return;
    }

    const afterSnap = sm.getSnapshot(now);
    const afterEntry = afterSnap.pinnedSessions.find((s) => s.sessionId === sessionId) || null;
    const phaseChanged = beforeEntry.phase !== afterEntry?.phase;
    const activeChanged = beforeSnap.activeSummonedSessionId !== afterSnap.activeSummonedSessionId;
    const triggerChanged =
      beforeEntry.triggerReason !== afterEntry?.triggerReason ||
      beforeEntry.triggerDetail !== afterEntry?.triggerDetail ||
      beforeEntry.blockingKind !== afterEntry?.blockingKind ||
      Boolean(beforeEntry.previewActive) !== Boolean(afterEntry?.previewActive);
    const summaryOrMetaChanged =
      beforeEntry.lastSummary !== afterEntry?.lastSummary ||
      beforeEntry.title !== afterEntry?.title ||
      beforeEntry.cwd !== afterEntry?.cwd;
    const snoozeChanged =
      (beforeEntry.snoozeCount ?? 0) !== (afterEntry?.snoozeCount ?? 0) ||
      Boolean(beforeEntry.procrastinationWarning) !== Boolean(afterEntry?.procrastinationWarning);

    const hasMeaningfulChange =
      effects.length > 0 ||
      phaseChanged ||
      activeChanged ||
      triggerChanged ||
      summaryOrMetaChanged ||
      snoozeChanged;
    if (!hasMeaningfulChange) {
      skippedUnchangedCount += 1;
      return;
    }

    bumpStateVersion();
    const isCriticalTransition =
      effects.length > 0 || phaseChanged || activeChanged || triggerChanged || snoozeChanged;

    schedulePersist({ urgent: isCriticalTransition });

    const versionBeforeEffects = stateVersion;
    if (effects.length > 0) {
      void runEffects(effects);
    }
    if (phaseChanged || effects.length > 0) {
      syncScheduler();
    }
    if (stateVersion === versionBeforeEffects) {
      broadcastState({ immediate: isCriticalTransition });
    }
  }

  function onSessionEvent(session, event) {
    if (disposed) return;
    if (!session || typeof session !== "object") return;
    const rawId = session.header?.id ?? session.id;
    const sessionId =
      typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
    if (!sessionId) return;
    const meta = resolveSessionMeta(ctx, session, sessionId);
    dispatchSessionEvent(sessionId, event, meta);
  }

  function onAgentError(payloadOrSession, maybeEvent) {
    if (disposed) return;
    if (!payloadOrSession || typeof payloadOrSession !== "object") return;
    const rawId =
      payloadOrSession.sessionId ??
      payloadOrSession.session?.header?.id ??
      payloadOrSession.session?.id ??
      payloadOrSession.header?.id ??
      payloadOrSession.id ??
      maybeEvent?.sessionId;
    const sessionId =
      typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
    if (!sessionId) return;

    const sessionObj =
      payloadOrSession.session && typeof payloadOrSession.session === "object"
        ? payloadOrSession.session
        : payloadOrSession.header || payloadOrSession.id
          ? payloadOrSession
          : null;
    const meta = resolveSessionMeta(ctx, sessionObj, sessionId);

    let rawData = {};
    if (maybeEvent && typeof maybeEvent === "object") {
      rawData =
        maybeEvent.data && typeof maybeEvent.data === "object" ? maybeEvent.data : maybeEvent;
    } else if (payloadOrSession.data && typeof payloadOrSession.data === "object") {
      rawData = payloadOrSession.data;
    } else {
      rawData = payloadOrSession;
    }

    dispatchSessionEvent(sessionId, { type: "agent/error", data: rawData }, meta);
  }

  function registerSlashCommand(targetCtx) {
    const commands = targetCtx?.get?.("commands") ?? targetCtx?.commands;
    if (!commands || typeof commands.register !== "function") return null;
    try {
      return commands.register({
        name: "focus",
        description:
          "防烂尾·主屏糊脸督办控制（pin / unpin / summon / return / snooze / tomorrow / cancel / status）",
        handler: async ({ args = "", sessionId = "" } = {}) => {
          const parts = String(args).trim().split(/\s+/).filter(Boolean);
          const sub = (parts[0] || "toggle").toLowerCase();
          const sid = String(sessionId || "").trim();

          if (sub === "status") {
            const s = sm.getSnapshot(nowFn());
            const list = s.pinnedSessions
              .map((item) => `- ${item.title} (${item.phase})`)
              .join("\n");
            return `当前已督办 ${s.pinnedCount} 个线程${list ? `：\n${list}` : "。"}`;
          }
          if (sub === "cancel") {
            const cancelled = cancelPendingReturn({ broadcast: false });
            if (cancelled) {
              bumpStateVersion();
              broadcastState({ immediate: true });
            }
            return cancelled ? "已取消即将执行的自动退回副屏。" : "当前没有正在倒计时的退回任务。";
          }
          if (!sid) {
            return "未识别当前会话编号，请在会话内执行或点击顶栏「📌 督办」按钮。";
          }
          if (sub === "pin" || (sub === "toggle" && !sm.getSnapshot(nowFn()).pinnedSessions.some((x) => x.sessionId === sid))) {
            const res = sm.pinSession(sid, resolveSessionMeta(ctx, null, sid), nowFn());
            bumpStateVersion();
            flushPersistSync();
            syncScheduler();
            broadcastState({ immediate: true });
            return res.warningMessage
              ? `已开启督办护航。${res.warningMessage}`
              : "已为当前线程开启「📌 督办护航」。";
          }
          if (sub === "unpin" || sub === "archive" || sub === "toggle") {
            const res = sm.archiveSession(sid, nowFn());
            if (res.removed !== false) {
              bumpStateVersion();
            }
            flushPersistSync();
            await runEffects(res.effects || []);
            syncScheduler();
            if (res.removed !== false) {
              broadcastState({ immediate: true });
            }
            return "已取消并归档当前线程的督办护航。";
          }
          if (sub === "summon") {
            const res = sm.summonNow(sid, nowFn());
            if (res.ok) {
              bumpStateVersion();
            }
            flushPersistSync();
            await runEffects(res.effects || []);
            syncScheduler();
            if (res.ok) {
              broadcastState({ immediate: true });
            }
            return res.ok ? "已立即将当前督办线程拉起至主屏。" : "当前线程尚未开启督办护航。";
          }
          if (sub === "snooze") {
            const mins = Number(parts[1]);
            const res = sm.snoozeSession(sid, Number.isFinite(mins) ? mins : undefined, nowFn());
            if (res.ok) {
              bumpStateVersion();
            }
            flushPersistSync();
            await runEffects(res.effects || []);
            syncScheduler();
            if (res.ok) {
              broadcastState({ immediate: true });
            }
            return res.ok ? "已将当前督办线程设为缓刑并退回副屏。" : "当前线程尚未开启督办护航。";
          }
          if (sub === "tomorrow") {
            const res = sm.snoozeUntilTomorrow(sid, nowFn());
            if (res.ok) {
              bumpStateVersion();
            }
            flushPersistSync();
            await runEffects(res.effects || []);
            syncScheduler();
            if (res.ok) {
              broadcastState({ immediate: true });
            }
            return res.ok
              ? "已将该线程延至明日上午恢复督办，并退回副屏。"
              : "当前线程尚未开启督办护航。";
          }
          if (sub === "return") {
            const res = sm.dismissToSidecar(sid, {}, nowFn());
            if (res.ok) {
              bumpStateVersion();
            }
            flushPersistSync();
            await runEffects(res.effects || []);
            syncScheduler();
            if (res.ok) {
              broadcastState({ immediate: true });
            }
            return res.ok ? "已退回副屏继续观察。" : "当前线程尚未开启督办护航。";
          }
          return "用法：/focus [pin|unpin|summon|return|snooze 分钟|tomorrow|cancel|status]";
        },
      });
    } catch {
      return null;
    }
  }

  const activeDisposers = [];

  function cleanup() {
    if (disposed) return;
    disposed = true;
    cancelPendingReturn();
    try {
      previewHud?.dispose?.();
    } catch {
      // 忽略 HUD 回收异常
    }
    if (schedulerTimer !== null) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    schedulerMode = "off";
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (broadcastTimer !== null) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    for (const client of [...sseClients]) {
      removeSseClient(client, { endResponse: true });
    }
    sseClients.clear();
    for (const d of activeDisposers) {
      try {
        d();
      } catch {
        // 忽略卸载清理异常
      }
    }
    activeDisposers.length = 0;
    flushPersistSync();
  }

  function start() {
    let routesRegistered = false;

    const directWs = ctx?.get?.("webServer") ?? ctx?.webServer;
    const directConn = ctx?.get?.("connection") ?? ctx?.connection;
    if (directWs && directConn) {
      routesRegistered = true;
      activeDisposers.push(...registerRoutesOn(ctx));
    }

    if (!routesRegistered && typeof ctx?.inject === "function") {
      const injectDispose = ctx.inject(["webServer", "connection"], (sub) => {
        if (routesRegistered || disposed) return;
        const subWs = sub?.get?.("webServer") ?? sub?.webServer;
        const subConn = sub?.get?.("connection") ?? sub?.connection;
        if (!subWs || !subConn) return;
        routesRegistered = true;
        const routeDisposers = registerRoutesOn(sub);
        if (typeof sub.effect === "function") {
          sub.effect(() => () => {
            for (const d of routeDisposers) d();
          });
        } else {
          activeDisposers.push(...routeDisposers);
        }
      });
      if (typeof injectDispose === "function") activeDisposers.push(injectDispose);
    }

    if (typeof ctx.on === "function") {
      const evtDispose = ctx.on("session/event", onSessionEvent);
      if (typeof evtDispose === "function") activeDisposers.push(evtDispose);
      const errDispose = ctx.on("agent/error", onAgentError);
      if (typeof errDispose === "function") activeDisposers.push(errDispose);
    }

    const onBeforeExit = () => {
      if (!disposed) {
        flushPersistSync();
      }
    };
    process.on("beforeExit", onBeforeExit);
    activeDisposers.push(() => process.off("beforeExit", onBeforeExit));

    const cmdDispose = registerSlashCommand(ctx);
    if (typeof cmdDispose === "function") activeDisposers.push(cmdDispose);

    syncScheduler();

    if (typeof ctx.effect === "function") {
      ctx.effect(() => cleanup);
    }

    return cleanup;
  }

  return {
    start,
    cleanup,
    stateMachine: sm,
    bridge,
    previewHud,
    onSessionEvent,
    onAgentError,
    runSchedulerTick,
    syncScheduler,
    handleStateRequest,
    handleEventsRequest,
    handlePinRequest,
    handleActionRequest,
    handleConfigRequest,
    broadcastState,
    getSseStats,
    schedulePersist,
    flushPersistSync,
    getPersistenceStats,
    getSceneGuardState: () => lastSceneDecision,
    getPendingReturn: () => (pendingReturnInfo ? { ...pendingReturnInfo } : null),
    getSchedulerMode: () => schedulerMode,
    getWindowReconcileStats: () => ({
      lastDisplayMode,
      displayModeChangeCount,
      reconcileCount,
    }),
    getHealth: buildHealth,
    getRecoveryInfo: () => (recoveryInfo ? { ...recoveryInfo } : null),
    getConcurrencyStats: () => ({
      summonInFlight: inFlightSummonPromise !== null,
      returnInFlight: inFlightReturnPromise !== null,
      dedupedWindowActionCount,
    }),
    getAccessibilityStats: () => ({
      lastAccessibilityTrusted,
      accessibilityChangeCount,
    }),
  };
}

export function apply(ctx, config) {
  const controller = createFocusSummonController(ctx, { config });
  return controller.start();
}

export default { name, inject, apply };
