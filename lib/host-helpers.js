/**
 * Host 端纯辅助工具函数（配置裁剪、会话元信息解析、快照与场景变更判定）
 */

import { DEFAULT_CONFIG } from "./state-machine.js";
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

export function readTrimmedString(val) {
  return typeof val === "string" ? val.trim() : "";
}

export function resolveSessionMeta(ctx, session, sessionId) {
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

export function collectKnownHostSessionIds(targetCtx) {
  const sessionsSvc = targetCtx?.get?.("sessions") ?? targetCtx?.sessions;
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
