/**
 * dsh-focus-summon Host 端主插件
 * 负责业务编排：监听 DSH session/event、调度督办状态机、协调原生窗口桥与 HUD，并挂载 HTTP 路由。
 */

import {
  CONTROL_CHAR_PATTERN,
  DEFAULT_BODY_TIMEOUT_MS,
  checkDshConnectionRejection,
  enforceMethodAndOrigin,
  guardDshRouteHandler,
  isAllowedOrigin,
  parseQueryParams,
  readJsonBody,
  sanitizeSessionId,
  sendBodyError,
  sendJson,
} from "./lib/http-guard.js";
import {
  createPersistenceManager,
  getDefaultStateFile,
  readPersistedSnapshot,
} from "./lib/persistence.js";
import { createSseHub } from "./lib/event-stream.js";
import {
  DEFAULT_CONFIG,
  createFocusSummonStateMachine,
  normalizeConfig,
} from "./lib/state-machine.js";
import { createWindowBridge } from "./lib/window-bridge.js";
import { createPreviewHudController } from "./lib/preview-hud.js";
import { evaluateSceneGuard } from "./lib/scene-guard.js";
import { createMetricsTracker } from "./lib/metrics.js";
import { buildDoctorReport, formatDoctorMarkdown } from "./lib/doctor.js";
import {
  didTickMutateSnapshot,
  isSceneDecisionChanged,
  pickConfigPatch,
  resolveSessionMeta,
} from "./lib/host-helpers.js";
import { registerFocusSlashCommand } from "./lib/slash-command.js";

export const name = "dsh-focus-summon";
export const inject = [];

export {
  checkDshConnectionRejection,
  guardDshRouteHandler,
  isAllowedOrigin,
  sanitizeSessionId,
};

const BRIDGE_STATUS_TTL_MS = 8000;

const ACTION_ALIAS = Object.freeze({
  "request-accessibility": "requestAccessibility",
  "test-summon": "testSummon",
  "test-return": "testReturn",
  "summon-now": "summon",
  "cancel-return": "cancelReturn",
  "snooze-tomorrow": "snoozeTomorrow",
  "reset-bridge": "resetBridge",
  "reset-metrics": "resetMetrics",
});

export function createFocusSummonController(ctx, options = {}) {
  const patchConfig = pickConfigPatch(options.config);
  const stateFile = options.stateFile === undefined ? getDefaultStateFile() : options.stateFile;
  const nowFn = options.now ?? (() => Date.now());
  const runtimePlatform = options.platform ?? process.platform;
  const bridge =
    options.bridge ??
    createWindowBridge({
      stateFile: options.bridgeStateFile,
    });
  const previewHud = options.previewHud ?? createPreviewHudController();

  const bodyTimeoutMs = Number.isFinite(Number(options.bodyTimeoutMs))
    ? Math.max(1, Number(options.bodyTimeoutMs))
    : DEFAULT_BODY_TIMEOUT_MS;

  let userConfig = {};
  const persistedRead = readPersistedSnapshot(stateFile);
  const persistedSnapshot = persistedRead.snapshot;
  const recoveryInfo = persistedRead.recovery;
  if (persistedSnapshot?.data?.userConfig && typeof persistedSnapshot.data.userConfig === "object") {
    userConfig = pickConfigPatch(persistedSnapshot.data.userConfig);
  }

  const sm = createFocusSummonStateMachine(
    normalizeConfig({ ...DEFAULT_CONFIG, ...patchConfig, ...userConfig }),
  );
  const metrics = createMetricsTracker(persistedSnapshot?.data?.metrics);

  // 恢复持久化会话清单，同时严格维持 DEFAULT_CONFIG < patchConfig < persisted.userConfig 优先级
  if (persistedSnapshot?.data) {
    sm.hydratePersistedState({ ...persistedSnapshot.data, config: undefined }, nowFn());
    sm.updateConfig({ ...DEFAULT_CONFIG, ...patchConfig, ...userConfig });
  }

  const serializePersistedState = () =>
    JSON.stringify(
      {
        ...sm.exportPersistedState(),
        userConfig: { ...userConfig },
        metrics: metrics.exportData(),
      },
      null,
      2,
    );

  const initialSerialized =
    persistedSnapshot?.raw && persistedSnapshot.raw === serializePersistedState()
      ? persistedSnapshot.raw
      : null;

  const persistence = createPersistenceManager({
    stateFile,
    writeFileImpl: options.writeFileImpl,
    persistDebounceMs: options.persistDebounceMs,
    urgentPersistDelayMs: options.urgentPersistDelayMs,
    serializeFn: serializePersistedState,
    initialSerialized,
  });

  let disposed = false;
  let schedulerTimer = null;
  let schedulerMode = "off"; // "off" | "waiting" | "snoozed" | "reconcile"
  let tickRunning = false;
  let lastDisplayMode = null;
  let displayModeChangeCount = 0;
  let reconcileCount = 0;
  let pendingReturnTimer = null;
  let pendingReturnInfo = null;
  let cachedBridgeStatus = null;
  let cachedBridgeAt = 0;
  let lastAccessibilityTrusted = null;
  let accessibilityChangeCount = 0;
  let inFlightSummonPromise = null;
  let inFlightReturnPromise = null;
  let dedupedWindowActionCount = 0;
  let lastSceneDecision = null;
  let stateVersion = 1;
  const recordedDeferredKeys = new Set();

  function recordDeferredOnce(sessionId, waitingSince, reason, now) {
    if (!sessionId || !reason) return false;
    const key = `${sessionId}:${waitingSince ?? ""}:${reason}`;
    if (recordedDeferredKeys.has(key)) return false;
    if (recordedDeferredKeys.size >= 200) {
      const oldest = recordedDeferredKeys.values().next().value;
      if (oldest !== undefined) recordedDeferredKeys.delete(oldest);
    }
    recordedDeferredKeys.add(key);
    metrics.recordDeferred(reason, now);
    return true;
  }

  function recordSummonsFromSnapshots(beforeSnap, afterSnap, now) {
    const beforeMap = new Map(
      (beforeSnap?.pinnedSessions || []).map((item) => [item.sessionId, item]),
    );
    let count = 0;
    for (const afterItem of afterSnap?.pinnedSessions || []) {
      const prev = beforeMap.get(afterItem.sessionId);
      if (afterItem.phase === "summoned" && prev?.phase !== "summoned") {
        metrics.recordSummon({ origin: afterItem.summonOrigin || "auto_moved" }, now);
        count += 1;
      }
    }
    return count;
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
      metrics: metrics.getSummary(now),
    };
  }

  const sseHub = createSseHub({
    maxClients: options.maxSseClients,
    throttleMs: options.sseThrottleMs,
    heartbeatMs: options.sseHeartbeatMs,
    buildPayload: () => buildStateEnvelope(cachedBridgeStatus),
  });

  function broadcastState({ immediate = false } = {}) {
    if (disposed) return false;
    return sseHub.broadcast({ immediate });
  }

  function getSseStats() {
    return {
      ...sseHub.getStats(),
      version: stateVersion,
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
    if (action === "dismiss_hud") {
      previewHud.hide({ resetDismiss: false });
      return;
    }
    const now = nowFn();
    const beforeSnap = sm.getSnapshot(now);
    const beforeEntry = beforeSnap.pinnedSessions.find((s) => s.sessionId === sid) || null;
    const res =
      action === "summon"
        ? sm.summonNow(sid, now)
        : action === "snooze"
          ? sm.snoozeSession(sid, msg.minutes, now)
          : null;
    if (res?.ok) {
      if (action === "summon") {
        recordSummonsFromSnapshots(beforeSnap, sm.getSnapshot(now), now);
      } else if (action === "snooze") {
        metrics.recordSnooze({ sessionId: sid, title: beforeEntry?.title || sid }, now);
      }
      previewHud.hide({ resetDismiss: true });
      bumpStateVersion();
      persistence.flushPersistSync();
      void runEffects(res.effects || []);
      syncScheduler();
      broadcastState({ immediate: true });
    }
  }

  if (typeof previewHud?.setActionHandler === "function") {
    previewHud.setActionHandler(handleHudAction);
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

  async function probeHardwareForTick({ work, snoozeExpiring, needsReconcileProbe, cfg }) {
    let idleMs = cfg.idleGuardMs;
    let scene = null;
    let windowState = null;
    const pickWindowState = (probe) =>
      probe && probe.window && typeof probe.window === "object" ? probe.window : null;

    if (work.hasWaitingIdle && cfg.enableNativeBridge) {
      let probe = null;
      try {
        if (typeof bridge.probeTick === "function") {
          probe = await bridge.probeTick();
          if (!(probe && probe.ok && typeof probe.idleMs === "number") && typeof bridge.idleMs === "function") {
            const legacy = await bridge.idleMs();
            if (legacy && legacy.ok && typeof legacy.idleMs === "number") {
              probe = { ...legacy, scene: probe?.scene ?? null };
            }
          }
        } else if (typeof bridge.idleMs === "function") {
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
      try {
        const probe = await bridge.probeTick();
        observeAccessibilityTrusted(probe?.accessibilityTrusted);
        windowState = pickWindowState(probe);
      } catch {
        windowState = null;
      }
    }

    return { idleMs, scene, windowState };
  }

  async function handleDisplayModeTransition(windowState) {
    if (!windowState || (windowState.mode !== "dual" && windowState.mode !== "single")) {
      return false;
    }
    const cachedMode =
      cachedBridgeStatus && (cachedBridgeStatus.mode === "dual" || cachedBridgeStatus.mode === "single")
        ? cachedBridgeStatus.mode
        : null;
    const prevMode = lastDisplayMode ?? cachedMode;
    lastDisplayMode = windowState.mode;
    if (prevMode === null || prevMode === windowState.mode) {
      return false;
    }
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
    return true;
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
      const snoozeExpiring = work.hasSnoozed && work.nextSnoozeInMs === 0;
      const needsSceneGuard = work.hasWaitingIdle || snoozeExpiring;
      const needsReconcileProbe = cfg.enableNativeBridge && sm.getReconcileCandidate() !== null;

      const { idleMs, scene, windowState } = await probeHardwareForTick({
        work,
        snoozeExpiring,
        needsReconcileProbe,
        cfg,
      });

      const displayModeChanged = await handleDisplayModeTransition(windowState);

      const evalNow = nowFn();
      let sceneDecision = null;
      if (needsSceneGuard) {
        const decision = evaluateSceneGuard({ scene, config: cfg, now: evalNow });
        sceneDecision = decision;
        const nextSceneState = { ...decision, checkedAt: evalNow, scene };
        if (isSceneDecisionChanged(lastSceneDecision, nextSceneState)) {
          sceneChanged = true;
        }
        lastSceneDecision = nextSceneState;
      } else if (lastSceneDecision !== null) {
        if (isSceneDecisionChanged(lastSceneDecision, null)) {
          sceneChanged = true;
        }
        lastSceneDecision = null;
      }

      const effects = sm.evaluateTick({ idleMs, sceneDecision, windowState, now: evalNow });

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
      const newlySummoned = recordSummonsFromSnapshots(beforeSnap, afterSnap, evalNow);
      if (reconcileResult.reconciled && reconcileResult.action === "snoozed") {
        const recBefore = beforeSnap.pinnedSessions.find(
          (s) => s.sessionId === reconcileResult.sessionId,
        );
        metrics.recordSnooze(
          {
            sessionId: reconcileResult.sessionId,
            title: recBefore?.title || reconcileResult.sessionId,
          },
          evalNow,
        );
      }
      let deferredRecorded = 0;
      if (sceneDecision && sceneDecision.allowed === false) {
        for (const entry of afterSnap.pinnedSessions) {
          if (entry.phase === "waiting_idle" && entry.deferredReason) {
            if (
              recordDeferredOnce(
                entry.sessionId,
                entry.waitingSince,
                entry.deferredReason,
                evalNow,
              )
            ) {
              deferredRecorded += 1;
            }
          }
        }
      }

      syncPreviewHud(afterSnap, idleMs, sceneDecision, cfg);
      const mutated =
        effects.length > 0 ||
        sceneChanged ||
        displayModeChanged ||
        reconcileResult.reconciled ||
        newlySummoned > 0 ||
        deferredRecorded > 0 ||
        didTickMutateSnapshot(beforeSnap, afterSnap);

      if (mutated) {
        bumpStateVersion();
      }
      if (effects.length > 0 || reconcileResult.reconciled) {
        persistence.schedulePersist({ urgent: true });
        broadcastState({ immediate: true });
        await runEffects(effects);
      } else if (mutated) {
        const afterWork = sm.hasPendingWork(evalNow);
        if (
          (afterWork.hasWaitingIdle && !work.hasWaitingIdle) ||
          newlySummoned > 0 ||
          deferredRecorded > 0
        ) {
          persistence.schedulePersist({ urgent: true });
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

  async function runDoctor() {
    let bridgeStatus = cachedBridgeStatus;
    try {
      bridgeStatus = await refreshBridgeStatus(true);
    } catch {
      bridgeStatus = cachedBridgeStatus;
    }
    const now = nowFn();
    return buildDoctorReport({
      platform: runtimePlatform,
      snapshot: sm.getSnapshot(now),
      bridge: bridgeStatus,
      hud: typeof previewHud?.getStatus === "function" ? previewHud.getStatus() : null,
      health: buildHealth(),
      persistenceStats: persistence.getStats(),
      sseStats: getSseStats(),
      metrics: metrics.getSummary(now),
      schedulerMode,
      sceneGuard: lastSceneDecision,
      now,
    });
  }

  async function handleDoctorRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "GET", checkOrigin: false })) return;
    const report = await runDoctor();
    sendJson(res, 200, {
      ok: true,
      version: stateVersion,
      report,
      markdown: formatDoctorMarkdown(report),
    });
  }

  async function handleStateRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "GET", checkOrigin: false })) return;
    const params = parseQueryParams(req.url);
    const force = params.get("force") === "1" || params.get("force") === "true";
    const bridgeStatus = await refreshBridgeStatus(force);
    sendJson(res, 200, buildStateEnvelope(bridgeStatus));
  }

  async function handleEventsRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "GET", checkOrigin: false })) return;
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

    if (disposed || closedBeforeReady) {
      if (res && !res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(503, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end("service unavailable");
      }
      return;
    }

    sseHub.handleConnect(req, res);
  }

  async function handlePinRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "POST", checkOrigin: true })) return;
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

    const reqNow = nowFn();
    const snapBefore = sm.getSnapshot(reqNow);
    const beforeEntry = snapBefore.pinnedSessions.find((s) => s.sessionId === sessionId) || null;
    const alreadyPinned = Boolean(beforeEntry);

    let result;
    if (action === "unpin" || (action === "toggle" && alreadyPinned)) {
      result = sm.unpinSession(sessionId, reqNow);
    } else if (action === "archive") {
      result = sm.archiveSession(sessionId, reqNow);
      if (result?.ok !== false && result.removed !== false) {
        if (beforeEntry?.phase === "summoned" && typeof beforeEntry.summonedAt === "number") {
          metrics.recordResponse(reqNow - beforeEntry.summonedAt);
        }
        metrics.recordArchive(reqNow);
      }
    } else {
      result = sm.pinSession(sessionId, meta, reqNow);
      if (result?.ok && !result.alreadyPinned) {
        metrics.recordPin(reqNow);
      }
    }

    const didChange =
      result?.ok !== false &&
      (action === "unpin" || action === "archive" ? result.removed !== false : true);
    if (didChange) {
      bumpStateVersion();
    }

    persistence.flushPersistSync();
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
      metrics: metrics.getSummary(nowFn()),
    });
  }

  async function handleActionRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "POST", checkOrigin: true })) return;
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
    const action = ACTION_ALIAS[rawAction] || rawAction;
    const snap = sm.getSnapshot(nowFn());
    const targetSid = String(bodySessionId || snap.activeSummonedSessionId || "").trim();

    if (action === "resetMetrics") {
      metrics.reset();
      recordedDeferredKeys.clear();
      bumpStateVersion();
      persistence.flushPersistSync();
      broadcastState({ immediate: true });
      const resNow = nowFn();
      sendJson(res, 200, {
        ok: true,
        version: stateVersion,
        action,
        metrics: metrics.getSummary(resNow),
        state: sm.getSnapshot(resNow),
        bridge: cachedBridgeStatus,
      });
      return;
    }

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

    const actNow = nowFn();
    const beforeEntry = snap.pinnedSessions.find((s) => s.sessionId === targetSid) || null;
    let result;
    if (action === "summon") {
      result = sm.summonNow(targetSid, actNow);
      if (result?.ok) {
        recordSummonsFromSnapshots(snap, sm.getSnapshot(actNow), actNow);
      }
    } else if (action === "snooze") {
      result = sm.snoozeSession(targetSid, body.minutes, actNow);
      if (result?.ok) {
        metrics.recordSnooze(
          { sessionId: targetSid, title: beforeEntry?.title || targetSid },
          actNow,
        );
      }
    } else if (action === "snoozeTomorrow") {
      result = sm.snoozeUntilTomorrow(targetSid, actNow);
      if (result?.ok) {
        metrics.recordSnooze(
          { sessionId: targetSid, title: beforeEntry?.title || targetSid },
          actNow,
        );
      }
    } else if (action === "archive") {
      result = sm.archiveSession(targetSid, actNow);
      if (result?.ok && result.removed !== false) {
        if (beforeEntry?.phase === "summoned" && typeof beforeEntry.summonedAt === "number") {
          metrics.recordResponse(actNow - beforeEntry.summonedAt);
        }
        metrics.recordArchive(actNow);
      }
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
    persistence.flushPersistSync();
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
      metrics: metrics.getSummary(nowFn()),
    });
  }

  async function handleConfigRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "POST", checkOrigin: true })) return;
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
    persistence.flushPersistSync();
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
      { kind: "exact", path: "/plugins/focus-summon/doctor", handler: handleDoctorRequest },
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
    if (beforeEntry.phase === "summoned" && afterEntry?.phase === "watching") {
      if (typeof beforeEntry.summonedAt === "number") {
        metrics.recordResponse(now - beforeEntry.summonedAt);
      }
      if (effects.some((e) => e.type === "return_window")) {
        metrics.recordAutoReturn(now);
      }
    }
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
      persistence.recordSkippedUnchanged();
      return;
    }

    bumpStateVersion();
    const isCriticalTransition =
      effects.length > 0 || phaseChanged || activeChanged || triggerChanged || snoozeChanged;

    persistence.schedulePersist({ urgent: isCriticalTransition });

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

  async function commitSlashMutation(res, changed) {
    if (changed) {
      bumpStateVersion();
    }
    persistence.flushPersistSync();
    await runEffects(res.effects || []);
    syncScheduler();
    if (changed) {
      broadcastState({ immediate: true });
    }
  }

  function registerSlashCommand(targetCtx) {
    return registerFocusSlashCommand({
      targetCtx,
      rootCtx: ctx,
      sm,
      metrics,
      nowFn,
      runDoctor,
      cancelPendingReturn,
      bumpStateVersion,
      broadcastState,
      commitSlashMutation,
      recordSummonsFromSnapshots,
    });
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
    sseHub.closeAll();
    for (const d of activeDisposers) {
      try {
        d();
      } catch {
        // 忽略卸载清理异常
      }
    }
    activeDisposers.length = 0;
    persistence.flushPersistSync();
    persistence.dispose();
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
        persistence.flushPersistSync();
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
    handleDoctorRequest,
    broadcastState,
    getSseStats,
    getMetricsSummary: () => metrics.getSummary(nowFn()),
    runDoctor,
    schedulePersist: (opts) => persistence.schedulePersist(opts),
    flushPersistSync: () => persistence.flushPersistSync(),
    getPersistenceStats: () => persistence.getStats(),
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
