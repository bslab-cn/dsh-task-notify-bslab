/**
 * dsh-focus-summon Host 端主插件
 * 监听 DSH session/event，维护督办状态机，挂载强鉴权 HTTP 路由与零空转调度器，调用 macOS 原生窗口桥。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFocusSummonStateMachine, normalizeConfig } from "./lib/state-machine.js";
import { createWindowBridge } from "./lib/window-bridge.js";

export const name = "dsh-focus-summon";
export const inject = [];

const MAX_BODY_BYTES = 64 * 1024;
const BRIDGE_STATUS_TTL_MS = 8000;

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

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req && req.body && typeof req.body === "object") {
      resolve(req.body);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function getDefaultStateFile() {
  return path.join(os.homedir(), ".dsh", "focus-summon", "state.json");
}

function readPersistedState(stateFile) {
  try {
    if (!stateFile || !existsSync(stateFile)) return null;
    const raw = readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writePersistedStateAtomic(stateFile, stateObj) {
  if (!stateFile) return;
  try {
    const dir = path.dirname(stateFile);
    mkdirSync(dir, { recursive: true });
    const tmpFile = path.join(dir, `.state.json.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmpFile, JSON.stringify(stateObj, null, 2), "utf8");
    renameSync(tmpFile, stateFile);
  } catch {
    // 持久化失败不阻塞主流程
  }
}

function resolveSessionMeta(ctx, session, sessionId) {
  let title = String(session?.header?.title ?? session?.title ?? "").trim();
  let cwd = String(session?.header?.cwd ?? session?.cwd ?? "").trim();

  if (!title || !cwd) {
    const sessionsSvc = ctx?.get?.("sessions") ?? ctx?.sessions;
    if (sessionsSvc) {
      let found = null;
      if (typeof sessionsSvc.get === "function") {
        found = sessionsSvc.get(sessionId);
      }
      if (!found && typeof sessionsSvc.values === "function") {
        for (const item of sessionsSvc.values()) {
          const itemId = String(item?.header?.id ?? item?.id ?? "").trim();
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
        if (!title) title = String(found?.header?.title ?? found?.title ?? "").trim();
        if (!cwd) cwd = String(found?.header?.cwd ?? found?.cwd ?? "").trim();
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
  const initialConfig = normalizeConfig(options.config || {});
  const sm = createFocusSummonStateMachine(initialConfig);
  const stateFile = options.stateFile === undefined ? getDefaultStateFile() : options.stateFile;
  const nowFn = options.now ?? (() => Date.now());
  const bridge =
    options.bridge ??
    createWindowBridge({
      stateFile: options.bridgeStateFile,
    });

  // 恢复持久化状态（若存在）
  const persisted = readPersistedState(stateFile);
  if (persisted) {
    sm.hydratePersistedState(persisted, nowFn());
    if (options.config && typeof options.config === "object" && !persisted.config) {
      sm.updateConfig(options.config);
    }
  }

  let disposed = false;
  let schedulerTimer = null;
  let schedulerMode = "off"; // "off" | "waiting" | "snoozed"
  let tickRunning = false;
  let pendingReturnTimer = null;
  let cachedBridgeStatus = null;
  let cachedBridgeAt = 0;

  function persistNow() {
    writePersistedStateAtomic(stateFile, sm.exportPersistedState());
  }

  function cancelPendingReturn() {
    if (pendingReturnTimer !== null) {
      clearTimeout(pendingReturnTimer);
      pendingReturnTimer = null;
    }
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
    return status;
  }

  async function executeSummonWindow() {
    cancelPendingReturn();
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
  }

  async function executeReturnWindow() {
    const cfg = sm.getConfig();
    if (!cfg.enableNativeBridge) {
      return { ok: false, skipped: true, reason: "bridge_disabled" };
    }
    const res = await bridge.returnWindow();
    cachedBridgeAt = 0;
    await refreshBridgeStatus(true);
    return res;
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
          cancelPendingReturn();
          results.push({ effect, bridge: await executeReturnWindow() });
        } else {
          cancelPendingReturn();
          pendingReturnTimer = setTimeout(() => {
            pendingReturnTimer = null;
            if (!disposed) {
              void executeReturnWindow();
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
    try {
      const cfg = sm.getConfig();
      if (!cfg.enabled) {
        syncScheduler();
        return;
      }

      const work = sm.hasPendingWork(nowFn());
      let idleMs = cfg.idleGuardMs;

      if (work.hasWaitingIdle && cfg.enableNativeBridge) {
        const probe = await bridge.idleMs();
        if (probe && probe.ok && typeof probe.idleMs === "number") {
          idleMs = probe.idleMs;
        }
      }

      const effects = sm.evaluateTick({ idleMs, now: nowFn() });
      if (effects.length > 0) {
        persistNow();
        await runEffects(effects);
      } else if (work.hasSnoozed) {
        // 如果刚刚有 snooze 到期转为 waiting_idle，及时落盘并切换到高频检查
        const afterWork = sm.hasPendingWork(nowFn());
        if (afterWork.hasWaitingIdle && !work.hasWaitingIdle) {
          persistNow();
        }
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
    const params = parseQueryParams(req.url);
    const force = params.get("force") === "1" || params.get("force") === "true";
    const bridgeStatus = await refreshBridgeStatus(force);
    sendJson(res, 200, {
      ok: true,
      state: sm.getSnapshot(nowFn()),
      bridge: bridgeStatus,
      pendingWork: sm.hasPendingWork(nowFn()),
    });
  }

  async function handlePinRequest(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err?.message === "payload_too_large" ? "payload_too_large" : "invalid_json",
      });
      return;
    }

    const sessionId = String(body.sessionId || "").trim();
    const action = String(body.action || "pin").trim();
    if (!sessionId) {
      sendJson(res, 400, { ok: false, error: "missing_session_id" });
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

    persistNow();
    const effectResults = await runEffects(result.effects || []);
    syncScheduler();

    sendJson(res, 200, {
      ok: result.ok !== false,
      result,
      effectResults,
      state: sm.getSnapshot(nowFn()),
      bridge: await refreshBridgeStatus(false),
    });
  }

  async function handleActionRequest(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err?.message === "payload_too_large" ? "payload_too_large" : "invalid_json",
      });
      return;
    }

    const rawAction = String(body.action || "").trim();
    const actionAlias = {
      "request-accessibility": "requestAccessibility",
      "test-summon": "testSummon",
      "test-return": "testReturn",
      "summon-now": "summon",
    };
    const action = actionAlias[rawAction] || rawAction;
    const snap = sm.getSnapshot(nowFn());
    const targetSid = String(body.sessionId || snap.activeSummonedSessionId || "").trim();

    if (action === "requestAccessibility") {
      const axRes = await bridge.requestAccessibility({ prompt: true });
      const bridgeStatus = await refreshBridgeStatus(true);
      sendJson(res, 200, {
        ok: true,
        action,
        axRes,
        bridge: bridgeStatus,
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    if (action === "testSummon") {
      const bridgeRes = await executeSummonWindow();
      sendJson(res, 200, {
        ok: Boolean(bridgeRes?.ok),
        action,
        bridgeRes,
        bridge: cachedBridgeStatus,
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    if (action === "testReturn") {
      const bridgeRes = await executeReturnWindow();
      sendJson(res, 200, {
        ok: Boolean(bridgeRes?.ok),
        action,
        bridgeRes,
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
    } else if (action === "archive") {
      result = sm.archiveSession(targetSid, nowFn());
    } else if (action === "dismiss" || action === "return") {
      if (targetSid && snap.pinnedSessions.some((s) => s.sessionId === targetSid)) {
        result = sm.dismissToSidecar(targetSid, { snooze: Boolean(body.snooze) }, nowFn());
      } else {
        const bridgeRes = await executeReturnWindow();
        sendJson(res, 200, {
          ok: true,
          action,
          bridgeRes,
          bridge: cachedBridgeStatus,
          state: sm.getSnapshot(nowFn()),
        });
        return;
      }
    } else {
      sendJson(res, 400, { ok: false, error: "unknown_action" });
      return;
    }

    if (!result?.ok) {
      sendJson(res, 404, {
        ok: false,
        error: "session_not_pinned",
        state: sm.getSnapshot(nowFn()),
      });
      return;
    }

    persistNow();
    const effectResults = await runEffects(result.effects || []);
    syncScheduler();

    sendJson(res, 200, {
      ok: true,
      action,
      result,
      effectResults,
      state: sm.getSnapshot(nowFn()),
      bridge: await refreshBridgeStatus(false),
    });
  }

  async function handleConfigRequest(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err?.message === "payload_too_large" ? "payload_too_large" : "invalid_json",
      });
      return;
    }

    const updated = sm.updateConfig(body);
    persistNow();
    syncScheduler();
    sendJson(res, 200, {
      ok: true,
      config: updated,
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
          void r.handler(req, res).catch((err) => {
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

  function onSessionEvent(session, event) {
    if (disposed) return;
    const sessionId = String(session?.header?.id ?? session?.id ?? "").trim();
    if (!sessionId) return;
    const meta = resolveSessionMeta(ctx, session, sessionId);
    const effects = sm.handleSessionEvent(sessionId, event, meta, nowFn());
    if (effects.length > 0) {
      persistNow();
      void runEffects(effects);
    } else if (sm.getSnapshot(nowFn()).pinnedSessions.some((s) => s.sessionId === sessionId)) {
      persistNow();
    }
    syncScheduler();
  }

  function registerSlashCommand(targetCtx) {
    const commands = targetCtx?.get?.("commands") ?? targetCtx?.commands;
    if (!commands || typeof commands.register !== "function") return null;
    try {
      return commands.register({
        name: "focus",
        description: "防烂尾·主屏糊脸督办控制（pin / unpin / summon / return / snooze / status）",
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
          if (!sid) {
            return "未识别当前会话编号，请在会话内执行或点击顶栏「📌 督办」按钮。";
          }
          if (sub === "pin" || (sub === "toggle" && !sm.getSnapshot(nowFn()).pinnedSessions.some((x) => x.sessionId === sid))) {
            const res = sm.pinSession(sid, resolveSessionMeta(ctx, null, sid), nowFn());
            persistNow();
            syncScheduler();
            return res.warningMessage
              ? `已开启督办护航。${res.warningMessage}`
              : "已为当前线程开启「📌 督办护航」。";
          }
          if (sub === "unpin" || sub === "archive" || sub === "toggle") {
            const res = sm.archiveSession(sid, nowFn());
            persistNow();
            await runEffects(res.effects || []);
            syncScheduler();
            return "已取消并归档当前线程的督办护航。";
          }
          if (sub === "summon") {
            const res = sm.summonNow(sid, nowFn());
            persistNow();
            await runEffects(res.effects || []);
            syncScheduler();
            return res.ok ? "已立即将当前督办线程拉起至主屏。" : "当前线程尚未开启督办护航。";
          }
          if (sub === "snooze") {
            const mins = Number(parts[1]);
            const res = sm.snoozeSession(sid, Number.isFinite(mins) ? mins : undefined, nowFn());
            persistNow();
            await runEffects(res.effects || []);
            syncScheduler();
            return res.ok ? "已将当前督办线程设为缓刑并退回副屏。" : "当前线程尚未开启督办护航。";
          }
          if (sub === "return") {
            const res = sm.dismissToSidecar(sid, {}, nowFn());
            persistNow();
            await runEffects(res.effects || []);
            syncScheduler();
            return res.ok ? "已退回副屏继续观察。" : "当前线程尚未开启督办护航。";
          }
          return "用法：/focus [pin|unpin|summon|return|snooze 分钟|status]";
        },
      });
    } catch {
      return null;
    }
  }

  function start() {
    const disposers = [];
    let routesRegistered = false;

    const directWs = ctx?.get?.("webServer") ?? ctx?.webServer;
    const directConn = ctx?.get?.("connection") ?? ctx?.connection;
    if (directWs && directConn) {
      routesRegistered = true;
      disposers.push(...registerRoutesOn(ctx));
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
          disposers.push(...routeDisposers);
        }
      });
      if (typeof injectDispose === "function") disposers.push(injectDispose);
    }

    if (typeof ctx.on === "function") {
      const evtDispose = ctx.on("session/event", onSessionEvent);
      if (typeof evtDispose === "function") disposers.push(evtDispose);
    }

    const cmdDispose = registerSlashCommand(ctx);
    if (typeof cmdDispose === "function") disposers.push(cmdDispose);

    syncScheduler();

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      cancelPendingReturn();
      if (schedulerTimer !== null) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
      schedulerMode = "off";
      for (const d of disposers) {
        try {
          d();
        } catch {
          // 忽略卸载清理异常
        }
      }
      persistNow();
    };

    if (typeof ctx.effect === "function") {
      ctx.effect(() => cleanup);
    }

    return cleanup;
  }

  return {
    start,
    stateMachine: sm,
    bridge,
    onSessionEvent,
    runSchedulerTick,
    syncScheduler,
    handleStateRequest,
    handlePinRequest,
    handleActionRequest,
    handleConfigRequest,
  };
}

export function apply(ctx, config) {
  const controller = createFocusSummonController(ctx, { config });
  return controller.start();
}

export default { name, inject, apply };
