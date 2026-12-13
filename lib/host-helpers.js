/**
 * Host 端纯辅助工具函数（配置裁剪、会话元信息解析、快照与场景变更判定）
 */

import { DEFAULT_CONFIG } from "./state-machine.js";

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
