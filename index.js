/**
 * dsh-focus-summon Host 端主插件
 * 负责业务编排：监听 DSH session/event、调度督办状态机、协调原生窗口桥与 HUD，并挂载 HTTP 路由。
 */

import { randomUUID } from "node:crypto";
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
import { createWindowOpsCoordinator } from "./lib/window-ops.js";
import { createPreviewHudController } from "./lib/preview-hud.js";
import { evaluateSceneGuard } from "./lib/scene-guard.js";
import { createMetricsTracker } from "./lib/metrics.js";
import { buildDoctorReport, formatDoctorMarkdown } from "./lib/doctor.js";
import {
  clampSceneBypassMinutes,
  didTickMutateSnapshot,
  diffSessionTransition,
  isQuietSleepActive,
  isSceneDecisionChanged,
  parseAgentErrorPayload,
  pickConfigPatch,
  pruneOrphanPinnedSessions,
  resolveSchedulerPlan,
  resolveSessionMeta,
} from "./lib/host-helpers.js";
import { registerFocusSlashCommand } from "./lib/slash-command.js";
import { createPolicyIntegrator } from "./lib/external-policy.js";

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
  "keep-on-primary": "keepOnPrimary",
  "keep_on_primary": "keepOnPrimary",
  "snooze-tomorrow": "snoozeTomorrow",
  "bypass-scene": "bypassScene",
  "bypass_scene": "bypassScene",
  "clear-scene-bypass": "clearSceneBypass",
  "clear_scene_bypass": "clearSceneBypass",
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

  const instanceId =
    typeof options.instanceId === "string" && options.instanceId.trim()
      ? options.instanceId.trim()
      : randomUUID();
  let disposed = false;
  let schedulerTimer = null;
  let schedulerMode = "off"; // "off" | "quiet_sleep" | "waiting_deferred" | "waiting" | "snoozed" | "reconcile"
  let sceneBypassUntil = null;
  const getActiveSceneBypassUntil = (now = nowFn()) =>
    typeof sceneBypassUntil === "number" && sceneBypassUntil > now ? sceneBypassUntil : null;
  let tickRunning = false;
  let lastDisplayMode = null;
  let displayModeChangeCount = 0;
  let reconcileCount = 0;
  let cachedBridgeStatus = null;
  let cachedBridgeAt = 0;
  let inFlightBridgeStatus = null;
  let lastAccessibilityTrusted = null;
  let accessibilityChangeCount = 0;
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

  function recordSummonsFromSnapshots(_beforeSnap, _afterSnap, _now) {
    // 统一由 windowOps 在拉窗真正成功或主屏亲盯呈现时精准记账（N04），避免排队或拉窗失败被误计
    return 0;
  }

  function bumpStateVersion() {
    stateVersion += 1;
    return stateVersion;
  }

  function replyJson(res, statusCode, payload, extraHeaders = null) {
    sendJson(
      res,
      statusCode,
      {
        instanceId,
        version: stateVersion,
        ...(payload && typeof payload === "object" ? payload : {}),
      },
      extraHeaders,
    );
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
      instanceId,
      version: stateVersion,
      state: sm.getSnapshot(now),
      bridge: bridgeStatus,
      pendingWork: sm.hasPendingWork(now),
      pendingReturn: windowOps.getPendingReturn(),
      sceneGuard: lastSceneDecision,
      sceneBypassUntil: getActiveSceneBypassUntil(now),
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

  const policySync = createPolicyIntegrator({
    sm,
    metrics,
    nowFn,
    persistence,
    bumpStateVersion,
    broadcastState,
  });

  function getSseStats() {
    return {
      ...sseHub.getStats(),
      version: stateVersion,
    };
  }

  const windowOps = createWindowOpsCoordinator({
    bridge,
    getConfig: () => sm.getConfig(),
    nowFn,
    isDisposed: () => disposed,
    invalidateBridgeCache: () => {
      cachedBridgeAt = 0;
    },
    refreshBridgeStatus: (force) => refreshBridgeStatus(force),
    bumpStateVersion,
    broadcastState,
    onSummonSucceeded: (effect) => {
      let origin;
      if (effect.type === "focus_session") {
        if (effect.reason === "already_on_primary") {
          origin = "already_on_primary";
        } else {
          const activeOrigin = sm.getSnapshot(nowFn()).activeSession?.summonOrigin;
          origin = activeOrigin === "already_on_primary" ? "already_on_primary" : "auto_moved";
        }
      } else {
        origin = effect.manual ? "manual" : "auto_moved";
      }
      metrics.recordSummon({ origin }, nowFn());
    },
    onSummonFailed: (effect, bridgeRes) => {
      if (!effect?.sessionId) return;
      const rb = sm.rollbackFailedSummon(effect.sessionId, nowFn(), {
        summonToken: effect.summonToken,
        errorCode: bridgeRes?.error,
        detail: bridgeRes?.message,
      });
      if (rb?.rolledBack) {
        bumpStateVersion();
        persistence.schedulePersist({ urgent: true });
        syncScheduler();
        broadcastState({ immediate: true });
      }
    },
    onAutoReturnCompleted: () => {
      metrics.recordAutoReturn(nowFn());
      persistence.schedulePersist({ urgent: false });
    },
  });

  const cancelPendingReturn = (opts) => windowOps.cancelPendingReturn(opts);
  const executeSummonWindow = (opts) => windowOps.executeSummonWindow(opts);
  const executeReturnWindow = (opts) => windowOps.executeReturnWindow(opts);
  const runEffects = (effects) => windowOps.runEffects(effects);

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
    if (value === true) {
      const unblocked = sm.clearNativeFailureBlocks(nowFn());
      if (unblocked > 0 && !disposed) {
        syncScheduler();
      }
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

  function syncPreviewHudHideIfNone(now = nowFn()) {
    if (!previewHud) return;
    const cfg = sm.getConfig();
    const snap = sm.getSnapshot(now);
    const previews = Array.isArray(snap?.previewSessions) ? snap.previewSessions : [];
    if (!cfg.enabled || cfg.enableNativeHud === false || previews.length === 0) {
      previewHud.hide({ resetDismiss: previews.length === 0 });
    }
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
    if (!sm.getConfig().enabled) {
      previewHud.hide({ resetDismiss: true });
      return;
    }
    const now = nowFn();
    const beforeSnap = sm.getSnapshot(now);
    const beforeEntry = beforeSnap.pinnedSessions.find((s) => s.sessionId === sid) || null;
    // B05 防过期按钮误触发：summon 仅允许当前仍处于 waiting_idle；snooze 仅允许 waiting_idle 或当前 summoned，绝不误操作已解除/已取消/已归档线程
    const phaseAllowed =
      action === "summon"
        ? beforeEntry?.phase === "waiting_idle"
        : action === "snooze"
          ? beforeEntry?.phase === "waiting_idle" || beforeEntry?.phase === "summoned"
          : false;
    if (!beforeEntry || !phaseAllowed) {
      previewHud.hide({ resetDismiss: true });
      return;
    }
    if (
      msg.waitingSince !== undefined &&
      msg.waitingSince !== null &&
      beforeEntry.waitingSince !== null &&
      beforeEntry.waitingSince !== msg.waitingSince
    ) {
      previewHud.hide({ resetDismiss: true });
      return;
    }
    const res =
      action === "summon"
        ? sm.summonNow(sid, now)
        : action === "snooze"
          ? sm.snoozeSession(sid, msg.minutes, now)
          : null;
    if (res?.ok) {
      if (action === "snooze") {
        metrics.recordSnooze({ sessionId: sid, title: beforeEntry.title || sid }, now);
        policySync.emitProcrastinationSignal(sid, res.snoozeCount, now);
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
    if (inFlightBridgeStatus && !force) {
      return inFlightBridgeStatus;
    }
    const pending = (async () => {
      try {
        const status = await bridge.status();
        cachedBridgeStatus = status;
        cachedBridgeAt = nowFn();
        observeAccessibilityTrusted(status?.accessibilityTrusted);
        return cachedBridgeStatus;
      } finally {
        if (inFlightBridgeStatus === pending) {
          inFlightBridgeStatus = null;
        }
      }
    })();
    inFlightBridgeStatus = pending;
    return pending;
  }

  async function probeHardwareForTick({ needsSceneGuard, needsReconcileProbe, cfg }) {
    let idleMs = cfg.idleGuardMs;
    let scene = null;
    let windowState = null;
    let sceneProbeFailed = false;
    const pickWindowState = (probe) =>
      probe && probe.window && typeof probe.window === "object" ? probe.window : null;
    const pickAccessibility = (probe) => {
      if (typeof probe?.accessibilityTrusted === "boolean") return probe.accessibilityTrusted;
      if (typeof probe?.window?.accessibilityTrusted === "boolean") {
        return probe.window.accessibilityTrusted;
      }
      return undefined;
    };

    if (needsSceneGuard && cfg.enableNativeBridge) {
      let probe = null;
      const hasProbeTick = typeof bridge.probeTick === "function";
      try {
        if (hasProbeTick) {
          probe = await bridge.probeTick();
          // 合并探针失败时（超时/错误/熔断），对场景保持保守失败标记，绝不因 fallback idleMs 成功而误解除防社死拦截
          const probeValid = Boolean(probe && probe.ok);
          const isUnsupported = probe?.supported === false || probe?.binaryMissing === true;
          if ((!probeValid && !isUnsupported) || probe?.sceneFailed === true) {
            sceneProbeFailed = true;
            idleMs = 0;
          }
          if (!(probe && probe.ok && typeof probe.idleMs === "number") && typeof bridge.idleMs === "function") {
            const legacy = await bridge.idleMs();
            if (legacy && legacy.ok && typeof legacy.idleMs === "number") {
              idleMs = legacy.idleMs;
            }
          }
        } else if (typeof bridge.idleMs === "function") {
          probe = await bridge.idleMs();
        }
      } catch {
        probe = null;
        if (hasProbeTick) {
          sceneProbeFailed = true;
          idleMs = 0;
        }
      }
      if (probe && probe.ok && typeof probe.idleMs === "number") {
        idleMs = probe.idleMs;
      }
      observeAccessibilityTrusted(pickAccessibility(probe));
      if (probe && probe.scene && typeof probe.scene === "object") {
        scene = probe.scene;
      }
      windowState = pickWindowState(probe);
    } else if (needsReconcileProbe && typeof bridge.probeTick === "function") {
      try {
        const probe = await bridge.probeTick();
        observeAccessibilityTrusted(pickAccessibility(probe));
        windowState = pickWindowState(probe);
      } catch {
        windowState = null;
      }
    }

    return { idleMs, scene, windowState, sceneProbeFailed };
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
      const snoozeExpiring = work.hasSnoozed && work.nextSnoozeInMs <= 1200;
      const unblockedPending =
        work.hasUnblockedReadyWaitingIdle ?? work.hasReadyWaitingIdle ?? work.hasWaitingIdle;
      const inQuietSleepNow = isQuietSleepActive({ cfg, now: tickNow, sceneBypassUntil });
      const needsSceneGuard = !inQuietSleepNow && (unblockedPending || snoozeExpiring);
      const needsGuardEval = needsSceneGuard || (inQuietSleepNow && (unblockedPending || snoozeExpiring));
      const reconcileTargetBefore = cfg.enableNativeBridge ? sm.getReconcileCandidateInfo() : null;
      const needsReconcileProbe = reconcileTargetBefore !== null;

      const { idleMs, scene, windowState, sceneProbeFailed } = await probeHardwareForTick({
        needsSceneGuard,
        needsReconcileProbe,
        cfg,
      });
      if (disposed || !sm.getConfig().enabled) {
        previewHud?.hide?.({ resetDismiss: true });
        syncScheduler();
        return;
      }

      const displayModeChanged = await handleDisplayModeTransition(windowState);
      if (disposed || !sm.getConfig().enabled) {
        previewHud?.hide?.({ resetDismiss: true });
        syncScheduler();
        return;
      }

      const evalNow = nowFn();
      let sceneDecision = null;
      if (needsGuardEval) {
        const decision = evaluateSceneGuard({
          scene,
          config: cfg,
          now: evalNow,
          probeFailed: sceneProbeFailed,
          bypassNonLockGuards: getActiveSceneBypassUntil(evalNow) !== null,
        });
        sceneDecision = decision;
        const nextSceneState = { ...decision, checkedAt: evalNow, scene };
        if (isSceneDecisionChanged(lastSceneDecision, nextSceneState)) sceneChanged = true;
        lastSceneDecision = nextSceneState;
      } else if (lastSceneDecision !== null) {
        if (isSceneDecisionChanged(lastSceneDecision, null)) sceneChanged = true;
        lastSceneDecision = null;
      }

      // 若本轮未执行物理硬件探测（如缓刑在异步探测期间刚好到期），强制传 idleMs=0 仅转态不拉窗，待下一拍实测场景与停手缓冲
      const effectiveIdleMs = needsSceneGuard ? idleMs : 0;
      const effects = sm.evaluateTick({
        idleMs: effectiveIdleMs,
        sceneDecision,
        windowState,
        now: evalNow,
      });

      let reconcileResult = { reconciled: false };
      if (windowState && reconcileTargetBefore !== null) {
        reconcileResult = sm.reconcileWindowState(windowState, evalNow, {
          expectedSessionId: reconcileTargetBefore.sessionId,
          expectedSummonToken: reconcileTargetBefore.summonToken,
          probeStartedAt: tickNow,
        });
        if (reconcileResult.reconciled) {
          reconcileCount += 1;
          for (const e of reconcileResult.effects || []) {
            effects.push(e);
          }
        }
      }

      const hasAutoSummonEffect = effects.some((e) => e.type === "summon_window");
      if (hasAutoSummonEffect) {
        // 先等待物理拉窗执行落地（或失败回滚），再广播最终真实状态，杜绝永久失败时每 400ms 误广播 summoned 抢切会话
        await runEffects(effects);
        if (disposed) return;
      }

      const afterSnap = sm.getSnapshot(evalNow);
      const newlySummoned = recordSummonsFromSnapshots(beforeSnap, afterSnap, evalNow);
      if (reconcileResult.reconciled && reconcileResult.action === "snoozed") {
        const recBefore = beforeSnap.pinnedSessions.find(
          (s) => s.sessionId === reconcileResult.sessionId,
        );
        const recAfter = afterSnap.pinnedSessions.find(
          (s) => s.sessionId === reconcileResult.sessionId,
        );
        metrics.recordSnooze(
          {
            sessionId: reconcileResult.sessionId,
            title: recBefore?.title || reconcileResult.sessionId,
          },
          evalNow,
        );
        if (recAfter) policySync.emitProcrastinationSignal(reconcileResult.sessionId, recAfter.snoozeCount, evalNow);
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

      syncPreviewHud(afterSnap, effectiveIdleMs, sceneDecision, cfg);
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
        if (!hasAutoSummonEffect) {
          await runEffects(effects);
          if (disposed) return;
        }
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
    const now = nowFn();
    const { mode: desiredMode, intervalMs } = resolveSchedulerPlan({
      cfg,
      work: sm.hasPendingWork(now),
      now,
      sceneBypassUntil,
      lastSceneDecision,
      reconcileCandidate: cfg.enableNativeBridge ? sm.getReconcileCandidate() : null,
    });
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
      if (typeof schedulerTimer.unref === "function") schedulerTimer.unref();
    } else {
      syncPreviewHudHideIfNone();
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
    replyJson(res, 200, { ok: true, report, markdown: formatDoctorMarkdown(report) });
  }

  let lastOrphanReconcileAt = 0;

  function reconcileOrphanPinnedSessions({ persist = true, broadcast = false } = {}) {
    if (disposed) return 0;
    const now = nowFn();
    lastOrphanReconcileAt = now;
    const removedCount = pruneOrphanPinnedSessions({ ctx, sm, now });
    if (removedCount > 0) {
      bumpStateVersion();
      syncPreviewHudHideIfNone(now);
      if (persist) persistence.schedulePersist({ urgent: false });
      syncScheduler();
      if (broadcast) broadcastState({ immediate: true });
    }
    return removedCount;
  }

  async function handleStateRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "GET", checkOrigin: false })) return;
    reconcileOrphanPinnedSessions({ persist: true, broadcast: false });
    const params = parseQueryParams(req.url);
    const force = params.get("force") === "1" || params.get("force") === "true";
    const bridgeStatus = await refreshBridgeStatus(force);
    sendJson(res, 200, buildStateEnvelope(bridgeStatus));
  }

  async function handleEventsRequest(req, res) {
    if (!enforceMethodAndOrigin(req, res, { method: "GET", checkOrigin: false })) return;
    if (disposed) {
      replyJson(res, 503, { ok: false, error: "service_disposed" });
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
    if (disposed) {
      replyJson(res, 503, { ok: false, error: "service_disposed" });
      return;
    }

    const rawSessionId = body.sessionId;
    const action = String(body.action || "pin").trim();
    if (
      rawSessionId === undefined ||
      rawSessionId === null ||
      (typeof rawSessionId === "string" && rawSessionId.trim() === "" && !CONTROL_CHAR_PATTERN.test(rawSessionId))
    ) {
      replyJson(res, 400, { ok: false, error: "missing_session_id" });
      return;
    }
    const sessionId = sanitizeSessionId(rawSessionId);
    if (!sessionId) {
      replyJson(res, 400, { ok: false, error: "invalid_session_id" });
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
      if (result?.removed !== false) policySync.markUnpinned(sessionId);
    } else if (action === "archive") {
      result = sm.archiveSession(sessionId, reqNow);
      if (result?.ok !== false && result.removed !== false) {
        policySync.markUnpinned(sessionId);
        if (beforeEntry?.phase === "summoned" && typeof beforeEntry.summonedAt === "number") {
          metrics.recordResponse(reqNow - beforeEntry.summonedAt);
        }
        metrics.recordArchive(reqNow);
      }
    } else {
      policySync.markPinned(sessionId);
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
    syncPreviewHudHideIfNone();
    const effectResults = await runEffects(result.effects || []);
    syncScheduler();
    const bridgeStatus = await refreshBridgeStatus(false);
    if (didChange) {
      broadcastState({ immediate: true });
    }

    replyJson(res, 200, {
      ok: result.ok !== false,
      result,
      effectResults,
      pendingReturn: windowOps.getPendingReturn(),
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
    if (disposed) {
      replyJson(res, 503, { ok: false, error: "service_disposed" });
      return;
    }

    let bodySessionId = "";
    if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== "") {
      bodySessionId = sanitizeSessionId(body.sessionId);
      if (!bodySessionId) {
        replyJson(res, 400, { ok: false, error: "invalid_session_id" });
        return;
      }
    }

    const rawAction = String(body.action || "").trim();
    const action = ACTION_ALIAS[rawAction] || rawAction;
    const snap = sm.getSnapshot(nowFn());
    let targetSid = String(bodySessionId || snap.activeSummonedSessionId || "").trim();
    if (action === "keepOnPrimary" && !targetSid) {
      targetSid = String(windowOps.getPendingReturn()?.sessionId || "").trim();
    }

    if (action === "resetMetrics") {
      metrics.reset();
      recordedDeferredKeys.clear();
      bumpStateVersion();
      persistence.flushPersistSync();
      broadcastState({ immediate: true });
      const resNow = nowFn();
      replyJson(res, 200, { ok: true, action, metrics: metrics.getSummary(resNow), state: sm.getSnapshot(resNow), bridge: cachedBridgeStatus });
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
      sm.clearNativeFailureBlocks(nowFn());
      let bridgeStatus = cachedBridgeStatus;
      try {
        bridgeStatus = await refreshBridgeStatus(true);
      } catch {
        // 重置后探测失败不影响响应
      }
      syncScheduler();
      bumpStateVersion();
      broadcastState({ immediate: true });
      replyJson(res, 200, { ok: true, action, reset: health !== null, bridge: bridgeStatus, health: buildHealth(), state: sm.getSnapshot(nowFn()) });
      return;
    }

    if (action === "bypassScene" || action === "clearSceneBypass") {
      const actNow = nowFn();
      sceneBypassUntil =
        action === "bypassScene" ? actNow + clampSceneBypassMinutes(body.minutes) * 60_000 : null;
      bumpStateVersion();
      syncScheduler();
      broadcastState({ immediate: true });
      await runSchedulerTick();
      const resNow = nowFn();
      replyJson(res, 200, { ok: true, action, sceneBypassUntil: getActiveSceneBypassUntil(resNow), pendingReturn: windowOps.getPendingReturn(), state: sm.getSnapshot(resNow), bridge: cachedBridgeStatus });
      return;
    }

    if (action === "cancelReturn") {
      const cancelled = cancelPendingReturn({ broadcast: false });
      if (cancelled) {
        bumpStateVersion();
        broadcastState({ immediate: true });
      }
      replyJson(res, 200, { ok: true, cancelled, action, pendingReturn: null, state: sm.getSnapshot(nowFn()), bridge: cachedBridgeStatus });
      return;
    }

    if (action === "requestAccessibility") {
      const axRes = await bridge.requestAccessibility({ prompt: true });
      const bridgeStatus = await refreshBridgeStatus(true);
      bumpStateVersion();
      broadcastState({ immediate: true });
      replyJson(res, 200, { ok: true, action, axRes, bridge: bridgeStatus, state: sm.getSnapshot(nowFn()) });
      return;
    }

    if (action === "testSummon") {
      const bridgeRes = await executeSummonWindow({ manual: true });
      bumpStateVersion();
      broadcastState({ immediate: true });
      replyJson(res, 200, { ok: Boolean(bridgeRes?.ok), action, bridgeRes, bridge: cachedBridgeStatus, state: sm.getSnapshot(nowFn()) });
      return;
    }

    if (action === "testReturn") {
      cancelPendingReturn({ broadcast: false });
      const bridgeRes = await executeReturnWindow({ manual: true });
      bumpStateVersion();
      broadcastState({ immediate: true });
      replyJson(res, 200, { ok: Boolean(bridgeRes?.ok), action, bridgeRes, pendingReturn: null, bridge: cachedBridgeStatus, state: sm.getSnapshot(nowFn()) });
      return;
    }

    const actNow = nowFn();
    const beforeEntry = snap.pinnedSessions.find((s) => s.sessionId === targetSid) || null;
    let result;
    if (action === "summon") {
      result = sm.summonNow(targetSid, actNow);
    } else if (action === "snooze") {
      result = sm.snoozeSession(targetSid, body.minutes, actNow);
      if (result?.ok) {
        metrics.recordSnooze({ sessionId: targetSid, title: beforeEntry?.title || targetSid }, actNow);
        policySync.emitProcrastinationSignal(targetSid, result.snoozeCount, actNow);
      }
    } else if (action === "snoozeTomorrow") {
      result = sm.snoozeUntilTomorrow(targetSid, actNow);
      if (result?.ok) {
        metrics.recordSnooze({ sessionId: targetSid, title: beforeEntry?.title || targetSid }, actNow);
        policySync.emitProcrastinationSignal(targetSid, result.snoozeCount, actNow);
      }
    } else if (action === "archive") {
      result = sm.archiveSession(targetSid, actNow);
      if (result?.ok && result.removed !== false) {
        if (targetSid) policySync.markUnpinned(targetSid);
        if (beforeEntry?.phase === "summoned" && typeof beforeEntry.summonedAt === "number") {
          metrics.recordResponse(actNow - beforeEntry.summonedAt);
        }
        metrics.recordArchive(actNow);
      }
    } else if (action === "keepOnPrimary") {
      const cancelledPending = cancelPendingReturn({ broadcast: false });
      result = sm.keepOnPrimary(targetSid, actNow);
      if (result?.ok) {
        if (typeof bridge?.keepOnPrimary === "function") {
          try {
            await bridge.keepOnPrimary();
            cachedBridgeAt = 0;
          } catch {
            // 忽略桥接清理异常，状态机仍保持主屏留屏
          }
        }
      } else if (cancelledPending) {
        bumpStateVersion();
        broadcastState({ immediate: true });
      }
    } else if (action === "dismiss" || action === "return") {
      if (targetSid && snap.pinnedSessions.some((s) => s.sessionId === targetSid)) {
        result = sm.dismissToSidecar(targetSid, { snooze: Boolean(body.snooze) }, actNow);
        if (Boolean(body.snooze) && result?.ok) {
          metrics.recordSnooze({ sessionId: targetSid, title: beforeEntry?.title || targetSid }, actNow);
          policySync.emitProcrastinationSignal(targetSid, result.snoozeCount, actNow);
        }
      } else {
        const bridgeRes = await executeReturnWindow({ manual: true });
        bumpStateVersion();
        broadcastState({ immediate: true });
        replyJson(res, 200, { ok: true, action, bridgeRes, bridge: cachedBridgeStatus, state: sm.getSnapshot(nowFn()) });
        return;
      }
    } else {
      replyJson(res, 400, { ok: false, error: "unknown_action" });
      return;
    }

    if (!result?.ok) {
      replyJson(res, 404, { ok: false, error: "session_not_pinned", state: sm.getSnapshot(nowFn()) });
      return;
    }

    bumpStateVersion();
    persistence.flushPersistSync();
    syncPreviewHudHideIfNone();
    const effectResults = await runEffects(result.effects || []);
    syncScheduler();
    const bridgeStatus = await refreshBridgeStatus(false);
    broadcastState({ immediate: true });

    replyJson(res, 200, {
      ok: true,
      action,
      result,
      effectResults,
      pendingReturn: windowOps.getPendingReturn(),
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
    if (disposed) {
      replyJson(res, 503, { ok: false, error: "service_disposed" });
      return;
    }

    const patch = pickConfigPatch(body, { allowFilePaths: false });
    const updated = sm.updateConfig(patch);
    for (const key of Object.keys(patch)) {
      userConfig[key] = updated[key];
    }
    if (!updated.enabled) {
      windowOps.onGlobalPause({ broadcast: false });
      previewHud?.hide?.({ resetDismiss: true });
    } else if (updated.enableNativeHud === false) {
      previewHud?.hide?.({ resetDismiss: true });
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
    replyJson(res, 200, {
      ok: true,
      config: updated,
      pendingReturn: windowOps.getPendingReturn(),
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
    }
    syncPreviewHudHideIfNone(now);
    const diff = diffSessionTransition(beforeEntry, afterEntry, beforeSnap, afterSnap);
    const hasMeaningfulChange = effects.length > 0 || diff.hasMeaningfulChange;
    if (!hasMeaningfulChange) {
      persistence.recordSkippedUnchanged();
      return;
    }

    bumpStateVersion();
    const isCriticalTransition = effects.length > 0 || diff.isCriticalTransition;

    persistence.schedulePersist({ urgent: isCriticalTransition });

    const versionBeforeEffects = stateVersion;
    if (effects.length > 0) {
      void runEffects(effects);
    }
    if (diff.phaseChanged || effects.length > 0) {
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
    if (event?.type === "session/deleted" || nowFn() - lastOrphanReconcileAt >= 2000) {
      reconcileOrphanPinnedSessions({ persist: true, broadcast: true });
    }
    const meta = resolveSessionMeta(ctx, session, sessionId);
    policySync.maybeAutoPin(sessionId, event, meta);
    dispatchSessionEvent(sessionId, event, meta);
  }

  function onAgentError(payloadOrSession, maybeEvent) {
    if (disposed) return;
    const parsed = parseAgentErrorPayload(ctx, payloadOrSession, maybeEvent);
    if (!parsed) return;
    dispatchSessionEvent(parsed.sessionId, parsed.event, parsed.meta);
  }

  async function commitSlashMutation(res, changed) {
    if (changed) {
      bumpStateVersion();
    }
    persistence.flushPersistSync();
    syncPreviewHudHideIfNone();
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
      sm: policySync.wrapStateMachineForSlash(),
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
    windowOps.onGlobalPause({ broadcast: false });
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
    sceneBypassUntil = null;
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

    reconcileOrphanPinnedSessions({ persist: true, broadcast: false });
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
    reconcileOrphanPinnedSessions,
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
    getSceneBypassUntil: () => getActiveSceneBypassUntil(nowFn()),
    getPendingReturn: () => windowOps.getPendingReturn(),
    getSchedulerMode: () => schedulerMode,
    getWindowReconcileStats: () => ({
      lastDisplayMode,
      displayModeChangeCount,
      reconcileCount,
    }),
    getHealth: buildHealth,
    getRecoveryInfo: () => (recoveryInfo ? { ...recoveryInfo } : null),
    getConcurrencyStats: () => windowOps.getConcurrencyStats(),
    getInstanceId: () => instanceId,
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
