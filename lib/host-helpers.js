/**
 * Host 端纯辅助工具函数（配置裁剪、会话元信息解析、快照与场景变更判定）
 */

import {
  DEFAULT_CONFIG,
  extractApprovalDetail,
  extractQuestionDetail,
  isQuestionToolName,
  isUserWatchingOnPrimary,
} from "./state-machine.js";
import { isInQuietHours } from "./scene-guard.js";

const FILE_PATH_CONFIG_KEYS = new Set([
  "externalPolicyFile",
  "procrastinationSignalFile",
]);

export function pickConfigPatch(input, { allowFilePaths = true } = {}) {
  if (!input || typeof input !== "object") return {};
  const patch = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (!allowFilePaths && FILE_PATH_CONFIG_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      patch[key] = input[key];
    }
  }
  return patch;
}

export function safeCtxGet(targetCtx, key) {
  if (!targetCtx) return null;
  try {
    if (typeof targetCtx.get === "function") {
      const value = targetCtx.get(key);
      if (value !== undefined) return value;
    }
  } catch {
    // 忽略未注入服务的访问异常
  }
  try {
    if (key in targetCtx) return targetCtx[key];
  } catch {
    // 忽略 Cordis 严格代理抛错
  }
  return null;
}

export function readTrimmedString(val) {
  return typeof val === "string" ? val.trim() : "";
}

/** 会话头里没有标题，标题由官方的标题服务从会话记录里算出。 */
function readSessionTitle(ctx, session) {
  if (!session) return "";
  const direct = readTrimmedString(session.header?.title) || readTrimmedString(session.title);
  if (direct) return direct;
  try {
    return readTrimmedString(safeCtxGet(ctx, "sessionTitle")?.get?.(session)?.title);
  } catch {
    return "";
  }
}

export function resolveSessionMeta(ctx, session, sessionId) {
  let title = readSessionTitle(ctx, session);
  let cwd = readTrimmedString(session?.header?.cwd) || readTrimmedString(session?.cwd);

  if (!title || !cwd) {
    const sessionsSvc = safeCtxGet(ctx, "sessions");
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
          title = readSessionTitle(ctx, found);
        }
        if (!cwd) {
          cwd = readTrimmedString(found?.header?.cwd) || readTrimmedString(found?.cwd);
        }
      }
    }
  }

  return { title, cwd };
}

export function collectKnownHostSessionIds(targetCtx) {
  const sessionsSvc = safeCtxGet(targetCtx, "sessions");
  if (!sessionsSvc || typeof sessionsSvc !== "object") return null;

  const ids = new Set();
  const pushId = (raw) => {
    if (typeof raw === "string" || typeof raw === "number") {
      const sid = String(raw).trim();
      if (sid) ids.add(sid);
    }
  };

  try {
    const listSnap =
      typeof sessionsSvc.list?.getSnapshot === "function"
        ? sessionsSvc.list.getSnapshot()
        : null;
    if (listSnap && typeof listSnap === "object") {
      if (listSnap.byId && typeof listSnap.byId === "object") {
        for (const key of Object.keys(listSnap.byId)) pushId(key);
      }
      if (Array.isArray(listSnap.ids)) {
        for (const id of listSnap.ids) pushId(id);
      }
      if (Array.isArray(listSnap.items)) {
        for (const item of listSnap.items) {
          pushId(item?.header?.id ?? item?.id ?? item?.sessionId);
        }
      }
    }
    if (typeof sessionsSvc.values === "function") {
      for (const item of sessionsSvc.values()) {
        if (item && typeof item === "object") {
          pushId(item?.header?.id ?? item?.id ?? item?.sessionId);
        }
      }
    }
    if (typeof sessionsSvc.keys === "function") {
      for (const key of sessionsSvc.keys()) {
        pushId(key);
      }
    }
    if (Array.isArray(sessionsSvc) || sessionsSvc instanceof Set) {
      for (const item of sessionsSvc) {
        if (item && typeof item === "object") {
          pushId(item?.header?.id ?? item?.id ?? item?.sessionId);
        } else {
          pushId(item);
        }
      }
    }
  } catch {
    return null;
  }

  // 仅当宿主 sessions 集合明确非空时才视为已就绪，绝不在初始化空档误清钉选
  return ids.size > 0 ? ids : null;
}

export function pruneOrphanPinnedSessions({ ctx, sm, now = Date.now() }) {
  const knownIds = collectKnownHostSessionIds(ctx);
  if (!knownIds || knownIds.size === 0) return 0;
  let removedCount = 0;
  for (const item of sm.getSnapshot(now).pinnedSessions) {
    if (!knownIds.has(item.sessionId) && sm.unpinSession(item.sessionId, now)?.removed) {
      removedCount += 1;
    }
  }
  return removedCount;
}

export function diffSessionTransition(beforeEntry, afterEntry, beforeSnap, afterSnap) {
  const phaseChanged = beforeEntry.phase !== afterEntry?.phase;
  const activeChanged = beforeSnap.activeSummonedSessionId !== afterSnap.activeSummonedSessionId;
  const triggerChanged =
    beforeEntry.triggerReason !== afterEntry?.triggerReason ||
    beforeEntry.triggerDetail !== afterEntry?.triggerDetail ||
    beforeEntry.blockingKind !== afterEntry?.blockingKind ||
    Boolean(beforeEntry.snoozeExpired) !== Boolean(afterEntry?.snoozeExpired) ||
    Boolean(beforeEntry.previewActive) !== Boolean(afterEntry?.previewActive);
  const summaryOrMetaChanged =
    beforeEntry.lastSummary !== afterEntry?.lastSummary ||
    beforeEntry.title !== afterEntry?.title ||
    beforeEntry.cwd !== afterEntry?.cwd;
  const snoozeChanged =
    (beforeEntry.snoozeCount ?? 0) !== (afterEntry?.snoozeCount ?? 0) ||
    Boolean(beforeEntry.procrastinationWarning) !== Boolean(afterEntry?.procrastinationWarning);
  return {
    phaseChanged,
    hasMeaningfulChange:
      phaseChanged || activeChanged || triggerChanged || summaryOrMetaChanged || snoozeChanged,
    isCriticalTransition: phaseChanged || activeChanged || triggerChanged || snoozeChanged,
  };
}

export function parseAgentErrorPayload(ctx, payloadOrSession, maybeEvent) {
  if (!payloadOrSession || typeof payloadOrSession !== "object") return null;
  const rawId =
    payloadOrSession.sessionId ??
    payloadOrSession.session?.header?.id ??
    payloadOrSession.session?.id ??
    payloadOrSession.header?.id ??
    payloadOrSession.id ??
    maybeEvent?.sessionId;
  const sessionId =
    typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
  if (!sessionId) return null;

  const sessionObj =
    payloadOrSession.session && typeof payloadOrSession.session === "object"
      ? payloadOrSession.session
      : payloadOrSession.header || payloadOrSession.id
        ? payloadOrSession
        : null;
  const meta = resolveSessionMeta(ctx, sessionObj, sessionId);

  let rawData = {};
  if (maybeEvent && typeof maybeEvent === "object") {
    rawData = maybeEvent.data && typeof maybeEvent.data === "object" ? maybeEvent.data : maybeEvent;
  } else if (payloadOrSession.data && typeof payloadOrSession.data === "object") {
    rawData = payloadOrSession.data;
  } else {
    rawData = payloadOrSession;
  }
  return { sessionId, meta, event: { type: "agent/error", data: rawData } };
}

export function sceneBlockKey(decision) {
  if (!decision || decision.allowed !== false) return null;
  return `${decision.blockedReason || ""}|${decision.detail || ""}`;
}

export function isSceneDecisionChanged(prev, next) {
  return sceneBlockKey(prev) !== sceneBlockKey(next);
}

export function didTickMutateSnapshot(beforeSnap, afterSnap) {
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
      Boolean(a.snoozeExpired) !== Boolean(b.snoozeExpired) ||
      (a.summonOrigin ?? null) !== (b.summonOrigin ?? null) ||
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

export function clampSceneBypassMinutes(rawMinutes) {
  if (rawMinutes === undefined || rawMinutes === null || rawMinutes === "") {
    return 60;
  }
  const n = Number(rawMinutes);
  if (!Number.isFinite(n)) return 60;
  return Math.min(720, Math.max(1, Math.round(n)));
}

export function isQuietSleepActive({ cfg, now, sceneBypassUntil }) {
  const bypassActive = typeof sceneBypassUntil === "number" && sceneBypassUntil > now;
  return Boolean(
    cfg?.quietHoursEnabled === true &&
      !bypassActive &&
      isInQuietHours(cfg.quietHoursStart, cfg.quietHoursEnd, now),
  );
}

export function resolveSchedulerPlan({
  cfg,
  work,
  now,
  sceneBypassUntil,
  lastSceneDecision,
  reconcileCandidate,
}) {
  if (!cfg?.enabled) {
    return { mode: "off", intervalMs: 0 };
  }
  const hasUnblocked = work.hasUnblockedWaitingIdle ?? work.hasWaitingIdle;
  if (hasUnblocked) {
    if (isQuietSleepActive({ cfg, now, sceneBypassUntil })) {
      return { mode: "quiet_sleep", intervalMs: 15_000 };
    }
    const bypassActive = typeof sceneBypassUntil === "number" && sceneBypassUntil > now;
    const nonBypassableBlocked =
      lastSceneDecision?.allowed === false &&
      (lastSceneDecision.blockedReason === "screen_locked" ||
        lastSceneDecision.blockedReason === "system_dialog" ||
        lastSceneDecision.blockedReason === "probe_failed");
    if (
      nonBypassableBlocked ||
      (!bypassActive && (work.hasDeferredWaitingIdle || lastSceneDecision?.allowed === false))
    ) {
      return { mode: "waiting_deferred", intervalMs: 3000 };
    }
    return { mode: "waiting", intervalMs: 400 };
  }
  if (work.hasSnoozed) {
    return { mode: "snoozed", intervalMs: 1000 };
  }
  if (cfg.enableNativeBridge && reconcileCandidate !== null) {
    return { mode: "reconcile", intervalMs: 1500 };
  }
  return { mode: "off", intervalMs: 0 };
}

const PRIORITY_DETAIL_REASONS = new Set(["approval", "question", "error"]);
const UNPINNED_CLEAR_EVENT_TYPES = new Set([
  "approval/resolved",
  "approval/answered",
  "approval/decided",
  "tool/result",
  "user/message",
  "turn/end",
  "session/deleted",
]);
const AUTO_SOURCE_KINDS = new Set(["system", "schedule", "heartbeat", "subagent", "goal", "cron"]);

function truncateDisplayText(text, maxLen = 140) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

export function selectDisplaySummary(entry) {
  if (!entry || typeof entry !== "object") return "";
  const reason = typeof entry.triggerReason === "string" ? entry.triggerReason.trim() : "";
  const detail = typeof entry.triggerDetail === "string" ? entry.triggerDetail.trim() : "";
  const summary = typeof entry.lastSummary === "string" ? entry.lastSummary.trim() : "";
  if (PRIORITY_DETAIL_REASONS.has(reason)) {
    if (detail && summary && detail !== summary) {
      return truncateDisplayText(`${detail} · ${summary}`, 140);
    }
    return truncateDisplayText(detail || summary, 140);
  }
  return truncateDisplayText(summary || detail, 140);
}

export function isPreviewHudAvailable(previewHud, cfg) {
  if (!previewHud || cfg?.enableNativeHud === false) return false;
  const status = typeof previewHud.getStatus === "function" ? previewHud.getStatus() : null;
  return Boolean(status && status.supported === true && status.binaryBuilt === true);
}

export function computePreviewHudRemaining({ target, idleMs, cfg, hudAvailable, now }) {
  const idleRem = Math.max(0, (cfg?.idleGuardMs ?? 2000) - (Number(idleMs) || 0));
  let leadRem = 0;
  if (
    hudAvailable &&
    (cfg?.previewLeadMs ?? 0) > 0 &&
    typeof target?.previewStartedAt === "number" &&
    Number.isFinite(target.previewStartedAt)
  ) {
    const elapsed = Math.max(0, now - target.previewStartedAt);
    leadRem = Math.max(0, cfg.previewLeadMs - elapsed);
  }
  return {
    remainingMs: Math.max(idleRem, leadRem),
    totalMs: Math.max(1, cfg?.idleGuardMs ?? 2000, hudAvailable ? cfg?.previewLeadMs ?? 0 : 0),
  };
}

export function mergeBridgeCacheFromAction(prevCache, actionRes, now) {
  if (!actionRes || typeof actionRes !== "object") {
    return { nextCache: prevCache, nextAt: 0, mode: null, accessibilityTrusted: undefined };
  }
  const prev = prevCache && typeof prevCache === "object" ? prevCache : {};
  const next = { ...prev };
  let mode = null;
  if (typeof actionRes.mode === "string" && actionRes.mode) {
    next.mode = actionRes.mode;
    mode = actionRes.mode;
  }
  if (typeof actionRes.accessibilityTrusted === "boolean") {
    next.accessibilityTrusted = actionRes.accessibilityTrusted;
  }
  if (typeof actionRes.supported === "boolean") {
    next.supported = actionRes.supported;
  }
  if (typeof actionRes.binaryMissing === "boolean") {
    next.binaryMissing = actionRes.binaryMissing;
  }
  if (typeof actionRes.displayCount === "number") {
    next.displayCount = actionRes.displayCount;
  }
  if (next.ok === undefined && typeof actionRes.ok === "boolean") {
    next.ok = actionRes.ok;
  }
  return {
    nextCache: next,
    nextAt: now,
    mode,
    accessibilityTrusted:
      typeof actionRes.accessibilityTrusted === "boolean"
        ? actionRes.accessibilityTrusted
        : undefined,
  };
}

export function extractUnpinnedBlockingCandidate({ sessionId, event, meta, now }) {
  if (!event || typeof event !== "object") return null;
  const type = typeof event.type === "string" ? event.type.trim() : "";
  const data = event.data && typeof event.data === "object" ? event.data : {};
  let reason = null;
  let detail = "";
  if (type === "approval/asked") {
    reason = "approval";
    detail = extractApprovalDetail(event);
  } else if (type === "tool/call") {
    const toolName = typeof data.name === "string" ? data.name.trim() : "";
    if (!isQuestionToolName(toolName)) return null;
    reason = "question";
    detail = extractQuestionDetail(event);
  } else {
    return null;
  }
  const rawCallId = data.callId ?? data.id ?? data.toolCallId;
  const callId =
    typeof rawCallId === "string" || typeof rawCallId === "number" ? String(rawCallId) : null;
  return {
    sessionId,
    title: meta?.title || sessionId,
    cwd: meta?.cwd || "",
    reason,
    detail,
    callId,
    waitingSince: now,
    shown: false,
    sourceEvent: event,
  };
}

export function isUnpinnedBlockingClearEvent(hint, sessionId, event) {
  if (!hint || hint.sessionId !== sessionId || !event || typeof event !== "object") return false;
  const type = typeof event.type === "string" ? event.type.trim() : "";
  if (!UNPINNED_CLEAR_EVENT_TYPES.has(type)) return false;
  const data = event.data && typeof event.data === "object" ? event.data : {};
  if (type === "user/message") {
    const sourceKind =
      typeof data.source?.kind === "string" ? data.source.kind.trim().toLowerCase() : "";
    return !AUTO_SOURCE_KINDS.has(sourceKind);
  }
  if (type.startsWith("approval/") || type === "tool/result") {
    const rawCallId = data.callId ?? data.id ?? data.toolCallId;
    const resolvedId =
      typeof rawCallId === "string" || typeof rawCallId === "number" ? String(rawCallId) : null;
    if (hint.callId && resolvedId !== null && hint.callId !== resolvedId) return false;
    if (hint.callId && resolvedId === null) return false;
  }
  return true;
}

export const ACTION_ALIAS = Object.freeze({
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

export function shouldKeepWindowOnDismiss(action, body, config) {
  return Boolean(
    body?.keepWindow ||
      (action === "dismiss" &&
        (config?.summonPresentation === "sidebar_pin_bounce" ||
          config?.summonPresentation === "in_place_flash")),
  );
}

export function createHudSyncCoordinator({
  sm,
  previewHud,
  policySync,
  metrics,
  persistence,
  nowFn,
  isDisposed,
  isTickRunning,
  runSchedulerTick,
  runEffects,
  syncScheduler,
  bumpStateVersion,
  broadcastState,
}) {
  let unpinnedBlockingHint = null;
  let unpinnedProbeTimer = null;

  function clearUnpinnedHint({ hideHud = false, now = nowFn() } = {}) {
    unpinnedBlockingHint = null;
    if (unpinnedProbeTimer !== null) {
      clearTimeout(unpinnedProbeTimer);
      unpinnedProbeTimer = null;
    }
    if (hideHud) hideIfNone(now);
  }

  function hasFormalWork(snapshot) {
    return Boolean(
      snapshot?.activeSummonedSessionId ||
        snapshot?.summonQueue?.length ||
        snapshot?.waitingSessions?.length,
    );
  }

  function needsUnpinnedProbe(beforeSnap, cfg) {
    if (hasFormalWork(beforeSnap)) {
      unpinnedBlockingHint = null;
      return false;
    }
    return Boolean(
      unpinnedBlockingHint &&
        !unpinnedBlockingHint.shown &&
        cfg.assistUnpinnedBlocking === true &&
        cfg.enableNativeHud !== false,
    );
  }

  function syncHud(snapshot, idleMs, sceneDecision, cfg, windowState = null, now = nowFn()) {
    if (!previewHud) return;
    const blocked = Boolean(sceneDecision && sceneDecision.allowed === false);
    const previews = Array.isArray(snapshot?.previewSessions) ? snapshot.previewSessions : [];
    if (!cfg?.enabled || cfg?.enableNativeHud === false) {
      previewHud.hide({ resetDismiss: true });
      return;
    }
    if (blocked) {
      previewHud.hide({ resetDismiss: previews.length === 0 && !unpinnedBlockingHint });
      return;
    }
    if (previews.length > 0) {
      unpinnedBlockingHint = null;
      const target = previews[0];
      const hudAvailable = isPreviewHudAvailable(previewHud, cfg);
      const { remainingMs, totalMs } = computePreviewHudRemaining({
        target,
        idleMs,
        cfg,
        hudAvailable,
        now,
      });
      previewHud.show({
        sessionId: target.sessionId,
        title: target.title || target.sessionId,
        detail: selectDisplaySummary(target),
        reason: target.triggerReason || "turn-end",
        remainingMs,
        totalMs,
        snoozeMinutes: cfg.snoozeMinutes,
        waitingSince: target.waitingSince,
      });
      return;
    }
    if (!hasFormalWork(snapshot) && unpinnedBlockingHint && cfg.assistUnpinnedBlocking === true) {
      if (isUserWatchingOnPrimary(windowState)) {
        unpinnedBlockingHint = null;
        previewHud.hide({ resetDismiss: true });
      } else if (!unpinnedBlockingHint.shown) {
        unpinnedBlockingHint.shown = true;
        previewHud.show({
          sessionId: unpinnedBlockingHint.sessionId,
          title: `💡 未督办待批 · ${unpinnedBlockingHint.title}`,
          detail: unpinnedBlockingHint.detail,
          reason: unpinnedBlockingHint.reason,
          remainingMs: 0,
          totalMs: 1,
          snoozeMinutes: cfg.snoozeMinutes,
          waitingSince: unpinnedBlockingHint.waitingSince,
          staticMode: true,
        });
      }
      return;
    }
    previewHud.hide({ resetDismiss: true });
  }

  function hideIfNone(now = nowFn()) {
    if (!previewHud) return;
    const cfg = sm.getConfig();
    const snap = sm.getSnapshot(now);
    const previews = Array.isArray(snap?.previewSessions) ? snap.previewSessions : [];
    const keepUnpinned = Boolean(
      cfg.enabled &&
        cfg.enableNativeHud !== false &&
        cfg.assistUnpinnedBlocking === true &&
        unpinnedBlockingHint?.shown,
    );
    if (!cfg.enabled || cfg.enableNativeHud === false || (previews.length === 0 && !keepUnpinned)) {
      previewHud.hide({ resetDismiss: previews.length === 0 && !keepUnpinned });
    }
  }

  function handleAction(msg) {
    if (isDisposed() || !msg || typeof msg !== "object") return;
    const action = String(msg.action || "").trim();
    const sid = String(msg.sessionId || "").trim();
    if (!sid) return;
    if (action === "dismiss_hud") {
      if (unpinnedBlockingHint?.sessionId === sid) unpinnedBlockingHint = null;
      previewHud.hide({ resetDismiss: false });
      return;
    }
    if (!sm.getConfig().enabled) {
      clearUnpinnedHint();
      previewHud.hide({ resetDismiss: true });
      return;
    }
    const now = nowFn();
    let beforeEntry = sm.getSnapshot(now).pinnedSessions.find((s) => s.sessionId === sid) || null;
    // P1-3：未督办强阻塞轻提醒点击「立即查看/缓刑」时先自动纳管再执行动作
    if (
      !beforeEntry &&
      (action === "summon" || action === "snooze") &&
      unpinnedBlockingHint?.sessionId === sid &&
      sm.getConfig().assistUnpinnedBlocking !== false
    ) {
      if (
        msg.waitingSince !== undefined &&
        msg.waitingSince !== null &&
        unpinnedBlockingHint.waitingSince !== msg.waitingSince
      ) {
        previewHud.hide({ resetDismiss: true });
        return;
      }
      policySync.markPinned(sid);
      const pinRes = sm.pinSession(
        sid,
        { title: unpinnedBlockingHint.title, cwd: unpinnedBlockingHint.cwd },
        now,
      );
      if (pinRes?.ok && !pinRes.alreadyPinned) metrics.recordPin(now);
      if (unpinnedBlockingHint.sourceEvent) {
        sm.handleSessionEvent(
          sid,
          unpinnedBlockingHint.sourceEvent,
          { title: unpinnedBlockingHint.title, cwd: unpinnedBlockingHint.cwd },
          now,
        );
      }
      unpinnedBlockingHint = null;
      beforeEntry = sm.getSnapshot(now).pinnedSessions.find((s) => s.sessionId === sid) || null;
    }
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

  function onUnpinnedSessionEvent(sessionId, event, meta) {
    const evtNow = nowFn();
    if (unpinnedBlockingHint && isUnpinnedBlockingClearEvent(unpinnedBlockingHint, sessionId, event)) {
      clearUnpinnedHint({ hideHud: true, now: evtNow });
      return;
    }
    if (sm.getSessionPhase(sessionId) || policySync.isManuallyUnpinned(sessionId)) return;
    const cfg = sm.getConfig();
    if (!cfg.enabled || cfg.assistUnpinnedBlocking !== true || cfg.enableNativeHud === false) return;
    if (hasFormalWork(sm.getSnapshot(evtNow))) return;
    const candidate = extractUnpinnedBlockingCandidate({ sessionId, event, meta, now: evtNow });
    if (!candidate) return;
    unpinnedBlockingHint = candidate;
    if (unpinnedProbeTimer !== null) clearTimeout(unpinnedProbeTimer);
    unpinnedProbeTimer = setTimeout(() => {
      unpinnedProbeTimer = null;
      if (!isDisposed() && unpinnedBlockingHint && !unpinnedBlockingHint.shown && !isTickRunning()) {
        void runSchedulerTick();
      }
    }, 0);
    if (typeof unpinnedProbeTimer.unref === "function") unpinnedProbeTimer.unref();
  }

  return {
    needsUnpinnedProbe,
    syncHud,
    hideIfNone,
    handleAction,
    onUnpinnedSessionEvent,
    onPinned: (sessionId) => {
      if (unpinnedBlockingHint?.sessionId === sessionId) clearUnpinnedHint();
    },
    onConfigUpdated: (updated) => {
      if (!updated.enabled) {
        clearUnpinnedHint();
        previewHud?.hide?.({ resetDismiss: true });
      } else if (updated.enableNativeHud === false || updated.assistUnpinnedBlocking === false) {
        clearUnpinnedHint({ hideHud: true });
      }
    },
    dispose: () => clearUnpinnedHint(),
  };
}

/**
 * 长任务与强阻塞自动纳管追踪器：
 * - 当开启 autoPinLongTurnSec > 0 且会话未手动取消督办时：
 *   1. 收到审批（approval/asked）或提问工具（ask_user*）直接自动纳管；
 *   2. 收到 turn/end 或 agent/error 时，若本轮运行耗时 >= autoPinLongTurnSec 秒则自动纳管；
 *   3. 几秒钟秒回的小闲聊静默放行、绝不自动打扰。
 */
export function createLongTurnAutoPinTracker({
  sm,
  isManuallyUnpinned = () => false,
  metrics = null,
  nowFn = () => Date.now(),
} = {}) {
  /** @type {Map<string, object>} */
  const turnStartBySession = new Map();
  const MAX_TRACKED = 300;

  function recordStart(sid, now, sourceKind = "") {
    if (turnStartBySession.size >= MAX_TRACKED && !turnStartBySession.has(sid)) {
      const oldest = turnStartBySession.keys().next().value;
      if (oldest !== undefined) turnStartBySession.delete(oldest);
    }
    const prior = turnStartBySession.get(sid);
    turnStartBySession.set(sid, { at: now, sourceKind: String(sourceKind || prior?.sourceKind || "").slice(0, 40), summary: prior?.summary || "", closing: null });
  }

  function isHumanUserMessage(event) {
    if (!event || event.type !== "user/message") return false;
    const srcKind = String(event?.data?.source?.kind ?? "").trim().toLowerCase();
    return !srcKind || srcKind === "human" || srcKind === "user";
  }

  function maybeAutoPin(sessionId, event, meta = {}) {
    if (!sessionId || !event || typeof event !== "object") return false;
    const now = nowFn();
    const cfg = sm.getConfig();
    const thresholdSec = Number(cfg?.autoPinLongTurnSec) || 0;

    if (event.type === "session/deleted") {
      turnStartBySession.delete(sessionId);
      return false;
    }

    if (isHumanUserMessage(event)) {
      recordStart(sessionId, now, event?.data?.source?.kind || "human");
      return false;
    }
    if (event.type === "user/message") {
      recordStart(sessionId, now, event?.data?.source?.kind || "automation");
      return false;
    }
    if (event.type === "turn/start") {
      const kind = String(event?.data?.source?.kind || "").trim();
      recordStart(sessionId, now, kind);
      return false;
    }

    if (thresholdSec <= 0 || !cfg?.enabled) {
      if (event.type === "turn/end" || event.type === "agent/error") turnStartBySession.delete(sessionId);
      return false;
    }

    const snap = sm.getSnapshot(now);
    const alreadyPinned = snap.pinnedSessions.some((s) => s.sessionId === sessionId);
    if (alreadyPinned || isManuallyUnpinned(sessionId)) {
      if (event.type === "turn/end" || event.type === "agent/error") turnStartBySession.delete(sessionId);
      return false;
    }

    const blocking = extractUnpinnedBlockingCandidate({ sessionId, event, meta, now });
    if (blocking) {
      const res = sm.pinSession(sessionId, meta, now);
      if (res?.ok && !res.alreadyPinned) {
        metrics?.recordPin?.(now);
      }
      return Boolean(res?.ok && !res.alreadyPinned);
    }

    if (event.type === "assistant/message" || event.type === "assistant/text") {
      const run = turnStartBySession.get(sessionId);
      const content = event?.data?.message?.content ?? event?.data?.content ?? event?.data?.text ?? "";
      const summary = Array.isArray(content) ? content.filter((x) => x?.type === "text").map((x) => x.text || "").join(" ").trim() : String(content).trim();
      if (run && summary) run.summary = summary.slice(0, 100);
      return false;
    }

    if (event.type === "tool/call" && String(event?.data?.name || "") === "update_goal") {
      const run = turnStartBySession.get(sessionId);
      let args = event?.data?.arguments;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = null; } }
      if (run && (args?.action === "complete" || args?.action === "blocked")) run.closing = args.action;
      return false;
    }

    if (event.type === "turn/end" || event.type === "agent/error") {
      const run = turnStartBySession.get(sessionId);
      const startedAt = run?.at;
      if (event.type === "turn/end") turnStartBySession.delete(sessionId);
      const endKind = String(event?.data?.reason?.kind ?? "").trim().toLowerCase();
      if (event.type === "turn/end" && (endKind === "aborted" || endKind === "cancelled")) {
        return false;
      }
      if (event.type === "turn/end" && run?.sourceKind === "goal" && !run.closing && !["error", "timeout", "max-tokens"].includes(endKind)) return false;
      if (typeof startedAt === "number" && now - startedAt >= thresholdSec * 1000) {
        const reason = event.type === "agent/error" || ["error", "timeout", "max-tokens"].includes(endKind) ? "error" : run?.closing || "long-turn";
        const pinMeta = { ...meta, sourceKind: run?.sourceKind || "", lastSummary: run?.summary || meta?.lastSummary || "", goalClosing: run?.closing || null, tag: reason };
        const res = sm.pinSession(sessionId, pinMeta, now);
        if (res?.ok && !res.alreadyPinned) {
          metrics?.recordPin?.(now);
        }
        return Boolean(res?.ok && !res.alreadyPinned);
      }
    }

    return false;
  }

  function clear() {
    turnStartBySession.clear();
  }

  return { maybeAutoPin, clear };
}
