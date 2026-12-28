/**
 * 防烂尾·主屏糊脸督办（dsh-focus-summon）核心状态机
 * 纯逻辑模块，无外部副作用，支持完整单元测试与状态持久化恢复。
 */

import { DEFAULT_BLOCKED_APP_PATTERNS } from "./scene-guard.js";

const MAX_BLOCKED_APP_PATTERNS = 30;
const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleGuardMs: 2000,
  previewLeadMs: 1200,
  snoozeMinutes: 5,
  autoReturnDelayMs: 1200,
  maxPinnedSessions: 2,
  autoReturnOnSubmit: true,
  warpCursor: false,
  summonWidthRatio: 0.72,
  summonHeightRatio: 0.86,
  enableNativeBridge: true,
  enableNativeHud: true,
  assistUnpinnedBlocking: true,
  summonPresentation: "move_to_primary",
  autoPinLongTurnSec: 0,
  avoidWhenLocked: true,
  avoidWhenFullscreen: true,
  avoidMeetingApps: true,
  blockedAppPatterns: Object.freeze([...DEFAULT_BLOCKED_APP_PATTERNS]),
  quietHoursEnabled: false,
  quietHoursStart: "22:30",
  quietHoursEnd: "08:00",
  reconcileManualReturn: true,
  manualReturnBehavior: "dismiss",
  summonGraceMs: 2500,
  procrastinationThreshold: 3,
  tomorrowResumeHour: 9,
  tomorrowResumeMinute: 30,
  enableWebNotification: true,
  enableSoundCue: false,
  externalPolicyFile: "",
  procrastinationSignalFile: "",
});

const MANUAL_RETURN_BEHAVIORS = new Set(["dismiss", "snooze"]);
const SUMMON_PRESENTATIONS = new Set(["move_to_primary", "in_place_flash", "sidebar_pin_bounce"]);

function normalizeSummonPresentation(value) {
  if (typeof value !== "string") return DEFAULT_CONFIG.summonPresentation;
  const trimmed = value.trim().toLowerCase();
  return SUMMON_PRESENTATIONS.has(trimmed) ? trimmed : DEFAULT_CONFIG.summonPresentation;
}

function normalizeManualReturnBehavior(value) {
  if (typeof value !== "string") return DEFAULT_CONFIG.manualReturnBehavior;
  const trimmed = value.trim().toLowerCase();
  return MANUAL_RETURN_BEHAVIORS.has(trimmed) ? trimmed : DEFAULT_CONFIG.manualReturnBehavior;
}

function normalizeBlockedAppPatterns(value) {
  if (!Array.isArray(value)) return [...DEFAULT_CONFIG.blockedAppPatterns];
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (out.some((x) => x.toLowerCase() === trimmed.toLowerCase())) continue;
    out.push(trimmed);
    if (out.length >= MAX_BLOCKED_APP_PATTERNS) break;
  }
  return out;
}

function normalizeHHMM(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return HHMM_PATTERN.test(trimmed) ? trimmed : fallback;
}

function pickBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampInteger(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.min(max, Math.max(min, num)));
}

export function normalizeConfig(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_CONFIG.enabled,
    idleGuardMs: clampInteger(src.idleGuardMs, 0, 30_000, DEFAULT_CONFIG.idleGuardMs),
    previewLeadMs: clampInteger(src.previewLeadMs, 0, 15_000, DEFAULT_CONFIG.previewLeadMs),
    snoozeMinutes: clampInteger(src.snoozeMinutes, 1, 120, DEFAULT_CONFIG.snoozeMinutes),
    autoReturnDelayMs: clampInteger(src.autoReturnDelayMs, 0, 5000, DEFAULT_CONFIG.autoReturnDelayMs),
    maxPinnedSessions: clampInteger(src.maxPinnedSessions, 1, 10, DEFAULT_CONFIG.maxPinnedSessions),
    autoReturnOnSubmit:
      typeof src.autoReturnOnSubmit === "boolean"
        ? src.autoReturnOnSubmit
        : DEFAULT_CONFIG.autoReturnOnSubmit,
    warpCursor:
      typeof src.warpCursor === "boolean" ? src.warpCursor : DEFAULT_CONFIG.warpCursor,
    summonWidthRatio: Number(
      clampNumber(src.summonWidthRatio, 0.35, 1.0, DEFAULT_CONFIG.summonWidthRatio).toFixed(2),
    ),
    summonHeightRatio: Number(
      clampNumber(src.summonHeightRatio, 0.35, 1.0, DEFAULT_CONFIG.summonHeightRatio).toFixed(2),
    ),
    enableNativeBridge:
      typeof src.enableNativeBridge === "boolean"
        ? src.enableNativeBridge
        : DEFAULT_CONFIG.enableNativeBridge,
    enableNativeHud: pickBoolean(src.enableNativeHud, DEFAULT_CONFIG.enableNativeHud),
    assistUnpinnedBlocking: pickBoolean(
      src.assistUnpinnedBlocking,
      DEFAULT_CONFIG.assistUnpinnedBlocking,
    ),
    summonPresentation: normalizeSummonPresentation(src.summonPresentation),
    autoPinLongTurnSec: clampInteger(src.autoPinLongTurnSec, 0, 600, DEFAULT_CONFIG.autoPinLongTurnSec),
    avoidWhenLocked: pickBoolean(src.avoidWhenLocked, DEFAULT_CONFIG.avoidWhenLocked),
    avoidWhenFullscreen: pickBoolean(src.avoidWhenFullscreen, DEFAULT_CONFIG.avoidWhenFullscreen),
    avoidMeetingApps: pickBoolean(src.avoidMeetingApps, DEFAULT_CONFIG.avoidMeetingApps),
    blockedAppPatterns: normalizeBlockedAppPatterns(src.blockedAppPatterns),
    quietHoursEnabled: pickBoolean(src.quietHoursEnabled, DEFAULT_CONFIG.quietHoursEnabled),
    quietHoursStart: normalizeHHMM(src.quietHoursStart, DEFAULT_CONFIG.quietHoursStart),
    quietHoursEnd: normalizeHHMM(src.quietHoursEnd, DEFAULT_CONFIG.quietHoursEnd),
    reconcileManualReturn: pickBoolean(src.reconcileManualReturn, DEFAULT_CONFIG.reconcileManualReturn),
    manualReturnBehavior: normalizeManualReturnBehavior(src.manualReturnBehavior),
    summonGraceMs: clampInteger(src.summonGraceMs, 500, 15_000, DEFAULT_CONFIG.summonGraceMs),
    procrastinationThreshold: clampInteger(
      src.procrastinationThreshold,
      2,
      10,
      DEFAULT_CONFIG.procrastinationThreshold,
    ),
    tomorrowResumeHour: clampInteger(
      src.tomorrowResumeHour,
      0,
      23,
      DEFAULT_CONFIG.tomorrowResumeHour,
    ),
    tomorrowResumeMinute: clampInteger(
      src.tomorrowResumeMinute,
      0,
      59,
      DEFAULT_CONFIG.tomorrowResumeMinute,
    ),
    enableWebNotification: pickBoolean(
      src.enableWebNotification,
      DEFAULT_CONFIG.enableWebNotification,
    ),
    enableSoundCue: pickBoolean(src.enableSoundCue, DEFAULT_CONFIG.enableSoundCue),
    externalPolicyFile:
      typeof src.externalPolicyFile === "string"
        ? src.externalPolicyFile.trim()
        : DEFAULT_CONFIG.externalPolicyFile,
    procrastinationSignalFile:
      typeof src.procrastinationSignalFile === "string"
        ? src.procrastinationSignalFile.trim()
        : DEFAULT_CONFIG.procrastinationSignalFile,
  };
}

/**
 * 计算下一个本地日期的 hour:minute 时间戳（默认次日 09:30），用于「明日再办」。
 */
export function computeNextMorningTimestamp(nowMs = Date.now(), hour = 9, minute = 30) {
  const baseMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeHour = clampInteger(hour, 0, 23, 9);
  const safeMinute = clampInteger(minute, 0, 59, 30);
  const next = new Date(baseMs);
  next.setDate(next.getDate() + 1);
  next.setHours(safeHour, safeMinute, 0, 0);
  return next.getTime();
}

function cloneConfig(cfg) {
  return { ...cfg, blockedAppPatterns: [...cfg.blockedAppPatterns] };
}

const AUTO_USER_SOURCE_KINDS = new Set([
  "goal",
  "system",
  "schedule",
  "heartbeat",
  "subagent",
  "cron",
]);

const QUESTION_TOOL_NAMES = new Set([
  "ask_user_question",
  "ask_question",
  "ask_user",
  "request_user_input",
]);

export function isQuestionToolName(toolName) {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  return QUESTION_TOOL_NAMES.has(trimmed) || trimmed.startsWith("ask_user");
}

const APPROVAL_RESOLVED_TYPES = new Set([
  "approval/resolved",
  "approval/answered",
  "approval/decided",
]);

const BLOCKING_REASONS = new Set(["approval", "question"]);

function sanitizeSummary(text, maxLen = 100) {
  if (typeof text !== "string") return "";
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function parseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function extractTextFromBlocks(blocks) {
  if (typeof blocks === "string") {
    return sanitizeSummary(blocks, 100);
  }
  if (!Array.isArray(blocks)) return "";
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      const cleaned = sanitizeSummary(block.text, 100);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

function extractAssistantSummary(event) {
  if (!event || typeof event !== "object") return "";
  const data = event.data && typeof event.data === "object" ? event.data : null;
  if (data) {
    const fromMsgContent = extractTextFromBlocks(data.message?.content);
    if (fromMsgContent) return fromMsgContent;

    const fromDataContent = extractTextFromBlocks(data.content);
    if (fromDataContent) return fromDataContent;

    if (typeof data.text === "string") {
      const fromDataText = sanitizeSummary(data.text, 100);
      if (fromDataText) return fromDataText;
    }

    if (typeof data.message?.text === "string") {
      const fromMsgText = sanitizeSummary(data.message.text, 100);
      if (fromMsgText) return fromMsgText;
    }
  }

  if (typeof event.text === "string") {
    return sanitizeSummary(event.text, 100);
  }
  return "";
}

export function extractQuestionDetail(event) {
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  const args = parseJsonObject(data.arguments ?? data.input);
  const questions = Array.isArray(args?.questions) ? args.questions : [];
  if (questions.length > 0) {
    const first = questions[0] && typeof questions[0] === "object" ? questions[0] : null;
    const text =
      (typeof first?.question === "string" && first.question) ||
      (typeof first?.header === "string" && first.header) ||
      (typeof first?.title === "string" && first.title) ||
      (typeof first?.prompt === "string" && first.prompt) ||
      "";
    if (text) return sanitizeSummary(text, 80);
  }
  const directText =
    (typeof args?.question === "string" && args.question) ||
    (typeof args?.prompt === "string" && args.prompt) ||
    (typeof args?.message === "string" && args.message) ||
    (typeof args?.title === "string" && args.title) ||
    "";
  return sanitizeSummary(directText || "需要选择或补充信息", 80);
}

export function extractApprovalDetail(event) {
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  const toolName = typeof data.toolName === "string" ? data.toolName.trim() : "";
  const reason = sanitizeSummary(typeof data.reason === "string" ? data.reason : "", 60);
  if (toolName && reason) return `请求审批 ${toolName}：${reason}`;
  if (toolName) return `请求审批：${toolName}`;
  if (reason) return reason;
  return "等待人工审批确认";
}

function extractErrorDetail(event) {
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  const rawErr = data.error ?? event?.error;
  let text = "";
  if (typeof data.message === "string" && data.message.trim()) {
    text = data.message;
  } else if (typeof rawErr === "string" && rawErr.trim()) {
    text = rawErr;
  } else if (rawErr && typeof rawErr === "object" && typeof rawErr.message === "string" && rawErr.message.trim()) {
    text = rawErr.message;
  } else if (typeof event?.message === "string" && event.message.trim()) {
    text = event.message;
  }
  return sanitizeSummary(text, 100) || "执行发生异常，需要人工介入";
}

function cloneEntry(entry, now, procrastinationThreshold = DEFAULT_CONFIG.procrastinationThreshold) {
  const snoozeRemainingMs =
    entry.phase === "snoozed" && typeof entry.snoozeUntil === "number"
      ? Math.max(0, entry.snoozeUntil - now)
      : 0;
  const snoozeCount = Number.isFinite(entry.snoozeCount) ? Math.max(0, Math.floor(entry.snoozeCount)) : 0;
  return {
    sessionId: entry.sessionId,
    title: entry.title,
    cwd: entry.cwd,
    phase: entry.phase,
    pinnedAt: entry.pinnedAt,
    updatedAt: entry.updatedAt,
    waitingSince: entry.waitingSince,
    summonedAt: entry.summonedAt,
    snoozeUntil: entry.snoozeUntil,
    snoozeRemainingMs,
    snoozeCount,
    procrastinationWarning: snoozeCount >= procrastinationThreshold,
    triggerReason: entry.triggerReason,
    triggerDetail: entry.triggerDetail,
    triggerCallId: entry.triggerCallId,
    blockingRequests: Array.isArray(entry.blockingRequests) ? entry.blockingRequests.map((r) => ({ ...r })) : [],
    blockingKind: entry.blockingKind || null,
    snoozeExpired: Boolean(entry.snoozeExpired),
    previewActive: Boolean(entry.previewActive),
    previewStartedAt:
      typeof entry.previewStartedAt === "number" && Number.isFinite(entry.previewStartedAt)
        ? entry.previewStartedAt
        : null,
    deferredReason: entry.deferredReason ?? null,
    deferredDetail: entry.deferredDetail ?? null,
    summonOrigin: entry.summonOrigin ?? null,
    summonToken: entry.summonToken ?? 0,
    nativeRetryBlocked: Boolean(entry.nativeRetryBlocked),
    priority: Number.isFinite(entry.priority) ? entry.priority : 50,
    tag: typeof entry.tag === "string" ? entry.tag : "",
    blockWhenHigherActive: Boolean(entry.blockWhenHigherActive),
    lastSummary: entry.lastSummary,
    autoSourceKind: entry.autoSourceKind || "",
    goalClosing: entry.goalClosing || null,
  };
}

/**
 * 物理窗口快照是否表明 DSH 已被用户手动移出主屏或隐藏。
 */
function isWindowManuallyReturned(windowState) {
  if (!windowState || typeof windowState !== "object") return false;
  const hiddenLike = windowState.dshHidden === true || windowState.dshMinimized === true;
  if (windowState.mode === "dual") {
    return hiddenLike || (windowState.dshHasWindow === true && windowState.dshOnPrimary === false);
  }
  if (windowState.mode === "single") {
    return hiddenLike;
  }
  return false;
}

/**
 * 物理窗口快照是否表明用户正在主屏前台亲自使用 DSH。
 */
export function isUserWatchingOnPrimary(windowState) {
  if (!windowState || typeof windowState !== "object") return false;
  return (
    windowState.dshOnPrimary === true &&
    windowState.dshIsFrontmost === true &&
    windowState.dshHidden !== true &&
    windowState.dshMinimized !== true
  );
}

function clearDeferred(entry) {
  entry.deferredReason = null;
  entry.deferredDetail = null;
}

function shouldKeepOnPrimary(entry) {
  return Boolean(
    entry &&
      (entry.summonOrigin === "already_on_primary" ||
        entry.summonOrigin === "in_place_flash" ||
        entry.summonOrigin === "sidebar_pin_bounce"),
  );
}

function isNonMovingPresentation(entry, cfg) {
  return Boolean(
    cfg?.summonPresentation === "sidebar_pin_bounce" ||
      (entry &&
        (entry.summonOrigin === "sidebar_pin_bounce" ||
          entry.summonOrigin === "in_place_flash")),
  );
}

export function createFocusSummonStateMachine(initialConfig = {}) {
  let config = normalizeConfig(initialConfig);
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Map<string, { isGoalAutoTurn: boolean, isNonHumanAutoTurn: boolean, closing: string | null }>} */
  const turnFlags = new Map();
  /** @type {string[]} */
  let summonQueue = [];
  /** @type {string | null} */
  let activeSummonedSessionId = null;
  let summonSeq = 0;

  const PERMANENT_BRIDGE_ERRORS = new Set([
    "accessibility_not_trusted",
    "dsh_not_running",
    "dsh_window_not_found",
    "bridge_circuit_open",
  ]);

  function clearNativeFailure(entry) {
    entry.nativeRetryBlocked = false;
    entry.retryAfter = null;
    entry.retryAttempts = 0;
  }

  function extractEventCallId(data) {
    if (!data || typeof data !== "object") return null;
    const raw =
      data.callId ??
      data.id ??
      data.approvalId ??
      data.requestId ??
      data.toolCallId ??
      data.approval?.callId ??
      data.approval?.id ??
      data.message?.source?.callId ??
      null;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
    return null;
  }

  function removeFromQueue(sessionId) {
    summonQueue = summonQueue.filter((id) => id !== sessionId);
  }

  function enqueueSummoned(sessionId) {
    if (!summonQueue.includes(sessionId)) {
      summonQueue.push(sessionId);
    }
  }

  function releaseActiveAndHandover(sessionId, returnReason, delayMs, now = Date.now()) {
    removeFromQueue(sessionId);
    if (activeSummonedSessionId !== sessionId) {
      return [];
    }
    const summonedCandidates = summonQueue
      .map((id) => sessions.get(id))
      .filter((e) => e && e.phase === "summoned");
    summonedCandidates.sort((a, b) => (b.priority ?? 50) - (a.priority ?? 50));
    const nextEntry = summonedCandidates[0] || null;
    if (nextEntry) {
      summonSeq += 1;
      nextEntry.summonedAt = now;
      nextEntry.summonToken = summonSeq;
      nextEntry.updatedAt = now;
      activeSummonedSessionId = nextEntry.sessionId;
      return [{ type: "focus_session", sessionId: nextEntry.sessionId }];
    }
    activeSummonedSessionId = null;
    return [
      {
        type: "return_window",
        sessionId,
        delayMs,
        reason: returnReason,
      },
    ];
  }

  function applyMeta(entry, meta = {}) {
    if (!meta || typeof meta !== "object") return;
    if (typeof meta.title === "string" && meta.title.trim()) {
      entry.title = meta.title.trim();
    }
    if (typeof meta.cwd === "string" && meta.cwd.trim()) {
      entry.cwd = meta.cwd.trim();
    }
    if (typeof meta.lastSummary === "string" && meta.lastSummary.trim()) {
      entry.lastSummary = sanitizeSummary(meta.lastSummary, 100);
    }
    if (meta.priority !== undefined && Number.isFinite(Number(meta.priority))) {
      entry.priority = Number(meta.priority);
    }
    if (typeof meta.tag === "string") {
      entry.tag = meta.tag.trim();
    }
    if (typeof meta.sourceKind === "string") entry.autoSourceKind = meta.sourceKind.slice(0, 40);
    if (meta.goalClosing === "complete" || meta.goalClosing === "blocked") entry.goalClosing = meta.goalClosing;
    if (typeof meta.blockWhenHigherActive === "boolean") {
      entry.blockWhenHigherActive = meta.blockWhenHigherActive;
    }
  }

  function enterWaitingIdle(entry, reason, detail, callId, now) {
    if (reason === "approval" || reason === "question") {
      const requests = Array.isArray(entry.blockingRequests) ? entry.blockingRequests : [];
      const key = callId == null ? null : String(callId);
      const existing = requests.findIndex((r) => r.kind === reason && r.callId === key);
      const request = { kind: reason, callId: key, detail: detail || null, createdAt: now };
      if (existing >= 0) requests[existing] = request; else requests.push(request);
      entry.blockingRequests = requests;
      entry.blockingKind = reason;
    }
    entry.triggerReason = reason;
    entry.triggerDetail = detail || null;
    if (callId !== undefined) {
      entry.triggerCallId = callId || null;
    }
    if (reason === "approval" || reason === "question") {
      entry.blockingKind = reason;
    }
    clearNativeFailure(entry);
    entry.updatedAt = now;

    if (entry.phase === "summoned") {
      // 已经在主屏糊脸状态时仅更新原因与摘要，避免重复弹窗
      return [];
    }
    if (entry.phase === "snoozed") {
      // 缓刑期间保留倒计时，到期后自动按最新原因与阻塞类型触发
      return [];
    }
    if (entry.phase !== "waiting_idle") {
      entry.phase = "waiting_idle";
      entry.waitingSince = now;
      entry.snoozeExpired = false;
      entry.previewActive = false;
      entry.previewStartedAt = null;
    }
    return [];
  }

  function returnToWatching(entry, returnReason, delayMs, now, shouldReturnWindow = true) {
    const prevPhase = entry.phase;
    const wasActive = activeSummonedSessionId === entry.sessionId;
    // 窗口原本就在主屏由用户亲自使用：提交 / 审批 / 回答后绝不把它踢回副屏；
    // 侧边栏置顶卡片（sidebar_pin_bounce）与原地闪动（in_place_flash）从未搬动或跨屏唤起系统窗口，
    // 任何消隐/关闭/提交动作均绝不触发 return_window（防止单屏 app.hide() 或双屏误切其他软件）
    const keepOnPrimary =
      isNonMovingPresentation(entry, config) ||
      (shouldKeepOnPrimary(entry) && returnReason === "submitted");
    if (keepOnPrimary) {
      shouldReturnWindow = false;
    }
    if (returnReason === "submitted") {
      entry.snoozeCount = 0;
    }
    entry.summonOrigin = null;
    entry.phase = "watching";
    entry.waitingSince = null;
    entry.summonedAt = null;
    entry.snoozeUntil = null;
    entry.snoozeExpired = false;
    entry.previewActive = false;
    entry.previewStartedAt = null;
    entry.triggerReason = null;
    entry.triggerDetail = null;
    entry.triggerCallId = null;
    entry.blockingKind = null;
    entry.blockingRequests = [];
    clearDeferred(entry);
    clearNativeFailure(entry);
    entry.updatedAt = now;

    if (prevPhase === "summoned" || wasActive) {
      const effects = releaseActiveAndHandover(entry.sessionId, returnReason, delayMs, now);
      if (!shouldReturnWindow) {
        return effects.filter((e) => e.type !== "return_window");
      }
      return effects;
    }
    removeFromQueue(entry.sessionId);
    return [];
  }

  function pinSession(sessionId, meta = {}, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    if (!sid) {
      return {
        ok: false,
        reason: "invalid_session",
        softLimitExceeded: false,
        warningMessage: null,
        effects: [],
      };
    }

    const existing = sessions.get(sid);
    if (existing) {
      applyMeta(existing, meta);
      existing.updatedAt = now;
      const softLimitExceeded = sessions.size > config.maxPinnedSessions;
      return {
        ok: true,
        alreadyPinned: true,
        pinnedCount: sessions.size,
        softLimitExceeded,
        warningMessage: softLimitExceeded
          ? `当前已督办 ${sessions.size} 个线程（建议最多 ${config.maxPinnedSessions} 个），建议先收尾或暂缓部分线程。`
          : null,
        session: cloneEntry(existing, now, config.procrastinationThreshold),
        effects: [],
      };
    }

    const entry = {
      sessionId: sid,
      title: typeof meta?.title === "string" && meta.title.trim() ? meta.title.trim() : sid,
      cwd: typeof meta?.cwd === "string" ? meta.cwd.trim() : "",
      phase: "watching",
      pinnedAt: now,
      updatedAt: now,
      waitingSince: null,
      summonedAt: null,
      snoozeUntil: null,
      snoozeCount: 0,
      triggerReason: null,
      triggerDetail: null,
      triggerCallId: null,
      blockingRequests: [],
      blockingKind: null,
      snoozeExpired: false,
      previewActive: false,
      previewStartedAt: null,
      deferredReason: null,
      deferredDetail: null,
      summonOrigin: null,
      priority:
        meta?.priority !== undefined && Number.isFinite(Number(meta.priority))
          ? Number(meta.priority)
          : 50,
      tag: typeof meta?.tag === "string" ? meta.tag.trim() : "",
      blockWhenHigherActive:
        typeof meta?.blockWhenHigherActive === "boolean" ? meta.blockWhenHigherActive : false,
      lastSummary: sanitizeSummary(meta?.lastSummary || "", 100),
      autoSourceKind: typeof meta?.sourceKind === "string" ? meta.sourceKind.slice(0, 40) : "",
      goalClosing: meta?.goalClosing === "complete" || meta?.goalClosing === "blocked" ? meta.goalClosing : null,
    };
    sessions.set(sid, entry);

    const softLimitExceeded = sessions.size > config.maxPinnedSessions;
    return {
      ok: true,
      alreadyPinned: false,
      pinnedCount: sessions.size,
      softLimitExceeded,
      warningMessage: softLimitExceeded
        ? `当前已督办 ${sessions.size} 个线程（建议最多 ${config.maxPinnedSessions} 个），建议先收尾或暂缓部分线程以免相互打扰。`
        : null,
      session: cloneEntry(entry, now, config.procrastinationThreshold),
      effects: [],
    };
  }

  function removeSession(sessionId, reason, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: true, removed: false, effects: [] };
    }
    const wasSummoned = entry.phase === "summoned" || activeSummonedSessionId === sid;
    const keepOnPrimary = shouldKeepOnPrimary(entry) || isNonMovingPresentation(entry, config);
    entry.snoozeCount = 0;
    sessions.delete(sid);
    turnFlags.delete(sid);

    let effects = [];
    if (wasSummoned) {
      effects = releaseActiveAndHandover(sid, reason, 0, now);
      if (keepOnPrimary) {
        effects = effects.filter((e) => e.type !== "return_window");
      }
    } else {
      removeFromQueue(sid);
    }

    return { ok: true, removed: true, effects };
  }

  function unpinSession(sessionId, now = Date.now()) {
    return removeSession(sessionId, "unpinned", now);
  }

  function archiveSession(sessionId, now = Date.now()) {
    return removeSession(sessionId, "archived", now);
  }

  function handleSessionEvent(sessionId, event, meta = {}, now = Date.now()) {
    if (!event || typeof event !== "object") return [];
    const sid = typeof sessionId === "string" || typeof sessionId === "number" ? String(sessionId).trim() : "";
    if (!sid) return [];
    const entry = sessions.get(sid);
    if (!entry) return [];

    applyMeta(entry, meta);
    const type = typeof event.type === "string" ? event.type : "";
    const data = event.data && typeof event.data === "object" ? event.data : {};

    if (type === "assistant/message" || type === "assistant/text") {
      const summary = extractAssistantSummary(event);
      if (summary && summary !== entry.lastSummary) {
        entry.lastSummary = summary;
        entry.updatedAt = now;
      }
      return [];
    }

    if (type === "user/message") {
      const sourceKind =
        typeof data.source?.kind === "string" ? data.source.kind.trim().toLowerCase() : "";
      if (AUTO_USER_SOURCE_KINDS.has(sourceKind)) {
        turnFlags.set(sid, {
          isGoalAutoTurn: sourceKind === "goal",
          isNonHumanAutoTurn: true,
          closing: null,
        });
        return [];
      }
      turnFlags.set(sid, {
        isGoalAutoTurn: false,
        isNonHumanAutoTurn: false,
        closing: null,
      });
      if (entry.phase !== "watching") {
        return returnToWatching(
          entry,
          "submitted",
          config.autoReturnDelayMs,
          now,
          config.autoReturnOnSubmit,
        );
      }
      if (entry.snoozeCount !== 0) {
        entry.snoozeCount = 0;
        entry.updatedAt = now;
      }
      return [];
    }

    if (type === "turn/start") {
      const flags = turnFlags.get(sid);
      const startSourceKind =
        typeof data.source?.kind === "string" ? data.source.kind.trim().toLowerCase() : "";
      if (
        flags?.isGoalAutoTurn ||
        flags?.isNonHumanAutoTurn ||
        AUTO_USER_SOURCE_KINDS.has(startSourceKind)
      ) {
        return [];
      }
      if (entry.phase !== "watching") {
        return returnToWatching(
          entry,
          "submitted",
          config.autoReturnDelayMs,
          now,
          config.autoReturnOnSubmit,
        );
      }
      if (entry.snoozeCount !== 0) {
        entry.snoozeCount = 0;
        entry.updatedAt = now;
      }
      return [];
    }

    if (type === "tool/call") {
      const toolName = typeof data.name === "string" ? data.name.trim() : "";
      if (toolName === "update_goal") {
        const args = parseJsonObject(data.arguments);
        const action = typeof args?.action === "string" ? args.action : null;
        if (action === "complete" || action === "blocked") {
          const prev = turnFlags.get(sid) || {
            isGoalAutoTurn: false,
            isNonHumanAutoTurn: false,
            closing: null,
          };
          turnFlags.set(sid, { ...prev, closing: action });
        }
        return [];
      }
      if (isQuestionToolName(toolName)) {
        const rawCallId = data.callId ?? data.id ?? data.toolCallId;
        const callId =
          typeof rawCallId === "string" || typeof rawCallId === "number" ? String(rawCallId) : null;
        return enterWaitingIdle(entry, "question", extractQuestionDetail(event), callId, now);
      }
      return [];
    }

    if (type === "approval/asked") {
      const callId = extractEventCallId(data);
      return enterWaitingIdle(entry, "approval", extractApprovalDetail(event), callId, now);
    }

    const resolveBlockingRequest = (kind, resolvedId) => {
      const requests = Array.isArray(entry.blockingRequests) ? entry.blockingRequests : [];
      if (!requests.length) {
        if (entry.blockingKind === kind && entry.triggerCallId && resolvedId !== entry.triggerCallId) return false;
        if (entry.blockingKind === kind && !entry.triggerCallId && resolvedId !== null) return false;
        return entry.blockingKind === kind;
      }
      let index = -1;
      if (resolvedId !== null) index = requests.findIndex((r) => r.kind === kind && r.callId === resolvedId);
      else if (requests.length === 1 && requests[0].kind === kind && requests[0].callId === null) index = 0;
      if (index < 0) return false;
      requests.splice(index, 1);
      entry.blockingRequests = requests;
      if (requests.length) {
        const next = requests[requests.length - 1];
        entry.blockingKind = next.kind;
        entry.triggerReason = next.kind;
        entry.triggerDetail = next.detail;
        entry.triggerCallId = next.callId;
      }
      return requests.length === 0;
    };

    if (APPROVAL_RESOLVED_TYPES.has(type)) {
      const resolvedId = extractEventCallId(data);
      if (entry.phase !== "watching" && resolveBlockingRequest("approval", resolvedId)) {
        return returnToWatching(
          entry,
          "submitted",
          config.autoReturnDelayMs,
          now,
          config.autoReturnOnSubmit,
        );
      }
      return [];
    }

    if (type === "tool/result") {
      const callIdStr = extractEventCallId(data);
      if (entry.phase !== "watching" && resolveBlockingRequest("question", callIdStr)) {
        return returnToWatching(
          entry,
          "submitted",
          config.autoReturnDelayMs,
          now,
          config.autoReturnOnSubmit,
        );
      }
      return [];
    }

    if (type === "agent/error") {
      turnFlags.delete(sid);
      const effects = enterWaitingIdle(entry, "error", extractErrorDetail(event), null, now);
      entry.blockingKind = "error";
      return effects;
    }

    if (type === "turn/end") {
      const rawKind =
        typeof data.reason === "string"
          ? data.reason
          : typeof data.reason?.kind === "string"
            ? data.reason.kind
            : "completed";
      const kind = rawKind.trim().toLowerCase() || "completed";
      const flags = turnFlags.get(sid);
      turnFlags.delete(sid);

      if (kind === "aborted" || kind === "cancelled") {
        const isWaitingBlocking =
          entry.phase !== "watching" &&
          (BLOCKING_REASONS.has(entry.triggerReason) || BLOCKING_REASONS.has(entry.blockingKind));
        if (isWaitingBlocking) {
          return returnToWatching(entry, kind, config.autoReturnDelayMs, now, false);
        }
        return [];
      }
      if (flags?.isGoalAutoTurn && flags?.closing !== "complete" && flags?.closing !== "blocked") {
        if (kind === "error" || kind === "timeout" || kind === "max-tokens") return enterWaitingIdle(entry, "error", detail || "执行出错，需要关注处理", null, now);
        return [];
      }
      if (entry.autoSourceKind === "goal" && entry.goalClosing === "blocked") return enterWaitingIdle(entry, "error", "目标执行受阻，需要人工介入", null, now);
      if (entry.autoSourceKind === "goal" && entry.goalClosing === "complete") return enterWaitingIdle(entry, "turn-end", "既定目标已全部完成", null, now);

      let reason = "turn-end";
      let detail = "本轮任务已执行完毕";
      if (kind === "error") {
        reason = "error";
        detail = "执行出错，需要关注处理";
      } else if (kind === "timeout") {
        reason = "error";
        detail = "本轮执行超时，等待确认";
      } else if (kind === "max-tokens") {
        reason = "error";
        detail = "达到单轮输出上限，等待接续";
      } else if (flags?.closing === "blocked") {
        reason = "error";
        detail = "目标执行受阻，需要人工介入";
      } else if (flags?.closing === "complete") {
        reason = "turn-end";
        detail = "既定目标已全部完成";
      }

      // 若本轮已有更高优先级的未解决阻塞（approval / question），无论处于 waiting_idle / summoned / snoozed 均绝不覆盖或清空 callId
      if (entry.blockingKind === "approval" || entry.blockingKind === "question") {
        return [];
      }
      if (entry.blockingKind === "error" && kind === "completed") return [];
      return enterWaitingIdle(entry, reason, detail, null, now);
    }

    return [];
  }

  const HIGHER_ACTIVE_PHASES = new Set(["waiting_idle", "waiting", "pending_summon", "summoned"]);

  function isBlockedByHigherPriority(entry) {
    if (!entry.blockWhenHigherActive) return false;
    const myPriority = Number.isFinite(entry.priority) ? entry.priority : 50;
    for (const other of sessions.values()) {
      if (other.sessionId === entry.sessionId) continue;
      if (!HIGHER_ACTIVE_PHASES.has(other.phase)) continue;
      const otherPriority = Number.isFinite(other.priority) ? other.priority : 50;
      if (otherPriority > myPriority) {
        return true;
      }
    }
    return false;
  }

  function evaluateTick({
    idleMs,
    sceneDecision = null,
    windowState = null,
    hudAvailable = false,
    now = Date.now(),
  } = {}) {
    if (!config.enabled) return [];

    // 1. 到期缓刑转为等待唤醒（保留原非空触发原因与详情，仅标记 snoozeExpired）
    for (const entry of sessions.values()) {
      if (entry.phase === "snoozed" && typeof entry.snoozeUntil === "number" && now >= entry.snoozeUntil) {
        entry.phase = "waiting_idle";
        entry.waitingSince = now;
        entry.snoozeUntil = null;
        entry.previewActive = false;
        entry.previewStartedAt = null;
        entry.snoozeExpired = true;
        if (!entry.triggerReason) {
          entry.triggerReason = "snooze-expired";
        }
        if (!entry.triggerDetail) {
          entry.triggerDetail = "缓刑时间已到，请处理该线程";
        }
        entry.updatedAt = now;
      }
    }

    // 2. 收集等待空闲的线程（跳过已进入永久降级等待或临时退避冷却的线程）
    const waiting = [];
    for (const entry of sessions.values()) {
      if (entry.phase === "waiting_idle") {
        if (entry.nativeRetryBlocked) continue;
        if (typeof entry.retryAfter === "number" && now < entry.retryAfter) continue;
        waiting.push(entry);
      }
    }
    if (waiting.length === 0) return [];
    waiting.sort(
      (a, b) =>
        (b.priority ?? 50) - (a.priority ?? 50) ||
        (a.waitingSince ?? 0) - (b.waitingSince ?? 0),
    );

    // 3. 防社死场景守卫：禁区内绝不弹窗，只标记暂避原因并清零 HUD 预告起点
    if (sceneDecision && typeof sceneDecision === "object" && sceneDecision.allowed === false) {
      const reason =
        typeof sceneDecision.blockedReason === "string" && sceneDecision.blockedReason
          ? sceneDecision.blockedReason
          : "scene_blocked";
      const detail =
        typeof sceneDecision.detail === "string" && sceneDecision.detail
          ? sceneDecision.detail
          : "当前场景不适合打扰，已暂缓呈报";
      for (const entry of waiting) {
        if (entry.deferredReason !== reason || entry.deferredDetail !== detail) {
          entry.deferredReason = reason;
          entry.deferredDetail = detail;
          entry.updatedAt = now;
        }
        entry.previewActive = false;
        entry.previewStartedAt = null;
      }
      return [];
    }

    // 场景恢复安全：过滤受高优先级活跃线程暂缓的会话
    const eligible = [];
    for (const entry of waiting) {
      if (isBlockedByHigherPriority(entry)) {
        entry.previewActive = false;
        entry.previewStartedAt = null;
        if (entry.deferredReason !== "higher_priority_active") {
          entry.deferredReason = "higher_priority_active";
          entry.deferredDetail = "存在更高优先级活跃线程，暂缓自动拉起";
          entry.updatedAt = now;
        }
        continue;
      }
      if (entry.deferredReason !== null || entry.deferredDetail !== null) {
        clearDeferred(entry);
        entry.updatedAt = now;
      }
      eligible.push(entry);
    }
    if (eligible.length === 0) return [];

    // 4. 键鼠停手检测 + 原生 HUD 最小预告期校验（非抢焦点模式无需打断用户打字，免空等）
    const isSidebarBounceMode = config.summonPresentation === "sidebar_pin_bounce";
    const isInPlaceMode = config.summonPresentation === "in_place_flash";
    const isNonIntrusiveMode = isSidebarBounceMode || isInPlaceMode;
    const watchingOnPrimary = isUserWatchingOnPrimary(windowState);
    const needsPreviewLead =
      !isNonIntrusiveMode &&
      Boolean(hudAvailable) &&
      config.previewLeadMs > 0 &&
      !watchingOnPrimary &&
      !activeSummonedSessionId;
    if (needsPreviewLead) {
      for (const entry of eligible) {
        if (typeof entry.previewStartedAt !== "number" || !Number.isFinite(entry.previewStartedAt)) {
          entry.previewStartedAt = now;
        }
      }
    }

    const target = eligible[0];
    const previewElapsed =
      needsPreviewLead && typeof target.previewStartedAt === "number"
        ? Math.max(0, now - target.previewStartedAt)
        : config.previewLeadMs;
    const isPreviewLeadReady = !needsPreviewLead || previewElapsed >= config.previewLeadMs;
    const isIdleReady =
      isNonIntrusiveMode ||
      (typeof idleMs === "number" && Number.isFinite(idleMs) && idleMs >= config.idleGuardMs);

    if (!isIdleReady || !isPreviewLeadReady) {
      for (const entry of eligible) {
        entry.previewActive = true;
      }
      return [];
    }

    // 5. 空闲与预告均达标，将优先级最高且最早等待的线程拉入 summoned
    summonSeq += 1;
    target.phase = "summoned";
    target.summonedAt = now;
    target.summonToken = summonSeq;
    target.previewActive = false;
    target.previewStartedAt = null;
    target.updatedAt = now;
    enqueueSummoned(target.sessionId);

    // 将同一时刻其他也处于 waiting_idle 的线程一并纳入队列或保留在下次 tick，
    // 这里只先置顶首个且避免在已有 activeSummonedSessionId 时强行夺走用户视线
    if (!activeSummonedSessionId) {
      activeSummonedSessionId = target.sessionId;
      if (isSidebarBounceMode) {
        // 左侧工作区置顶跳动模式：绝不挪窗、绝不抢焦点、绝不自动切走用户当前会话
        target.summonOrigin = "sidebar_pin_bounce";
        return [
          {
            type: "focus_session",
            sessionId: target.sessionId,
            reason: "sidebar_pin_bounce",
          },
        ];
      }
      if (watchingOnPrimary) {
        // 用户已在主屏前台亲盯 DSH：不挪窗、不打乱布局，只发轻量横幅提醒
        target.summonOrigin = "already_on_primary";
        return [
          {
            type: "focus_session",
            sessionId: target.sessionId,
            reason: "already_on_primary",
          },
        ];
      }
      if (isInPlaceMode) {
        target.summonOrigin = "in_place_flash";
        return [
          {
            type: "summon_window",
            inPlace: true,
            sessionId: target.sessionId,
            summonToken: target.summonToken,
            triggerReason: target.triggerReason || "turn-end",
            triggerDetail: target.triggerDetail || "",
          },
        ];
      }
      target.summonOrigin = "auto_moved";
      return [
        {
          type: "summon_window",
          sessionId: target.sessionId,
          summonToken: target.summonToken,
          triggerReason: target.triggerReason || "turn-end",
          triggerDetail: target.triggerDetail || "",
        },
      ];
    }

    // 排队线程沿用当前活跃线程的窗口来源（窗口位置由活跃线程决定）
    const activeEntry = sessions.get(activeSummonedSessionId);
    target.summonOrigin = activeEntry?.summonOrigin ?? "auto_moved";
    return [];
  }

  /**
   * 返回当前需要做物理窗口对账的活跃线程编号；无需对账时返回 null。
   */
  function getReconcileCandidate() {
    if (!config.enabled || !config.reconcileManualReturn || !activeSummonedSessionId) return null;
    const entry = sessions.get(activeSummonedSessionId);
    if (!entry || entry.phase !== "summoned") return null;
    if (entry.summonOrigin !== "auto_moved" && entry.summonOrigin !== "manual") return null;
    return entry.sessionId;
  }

  function getReconcileCandidateInfo() {
    const sid = getReconcileCandidate();
    if (!sid) return null;
    const entry = sessions.get(sid);
    return {
      sessionId: sid,
      summonedAt: entry.summonedAt ?? 0,
      summonToken: entry.summonToken ?? 0,
    };
  }

  /**
   * 物理窗口态双向对账：用户已手动把 DSH 拖回副屏或隐藏时，消除幽灵糊脸状态。
   * 物理窗口已经不在主屏，因此绝不重复发出 return_window；
   * 若队列里仍有其他已入队的待处理线程（如待审批线程 B），将其安全回退为 waiting_idle，
   * 让它们重新走完防社死检查、防打字缓冲与真实物理拉窗，绝不静默吞掉！
   */
  function reconcileWindowState(windowState, now = Date.now(), options = {}) {
    const sid = getReconcileCandidate();
    if (!sid) return { reconciled: false };
    const entry = sessions.get(sid);
    // 校验异步探针归属：若探针在途期间活跃会话或拉起轮次已变化，旧快照直接作废（防误解除新接管线程）
    if (options.expectedSessionId && options.expectedSessionId !== sid) {
      return { reconciled: false };
    }
    if (
      typeof options.expectedSummonToken === "number" &&
      options.expectedSummonToken !== (entry.summonToken ?? 0)
    ) {
      return { reconciled: false };
    }
    const checkTime = typeof options.probeStartedAt === "number" ? options.probeStartedAt : now;
    if (checkTime - (entry.summonedAt ?? 0) < config.summonGraceMs) {
      return { reconciled: false };
    }
    if (!isWindowManuallyReturned(windowState)) {
      return { reconciled: false };
    }

    const queuedOthers = summonQueue.filter((id) => id !== sid);
    for (const otherId of queuedOthers) {
      const other = sessions.get(otherId);
      if (other && other.phase === "summoned") {
        other.phase = "waiting_idle";
        other.waitingSince = now;
        other.summonedAt = null;
        other.summonOrigin = null;
        other.previewActive = false;
        other.previewStartedAt = null;
        other.updatedAt = now;
      }
    }
    summonQueue = summonQueue.filter((id) => id === sid);

    if (config.manualReturnBehavior === "snooze") {
      const res = snoozeSession(sid, config.snoozeMinutes, now);
      const effects = (res.effects || []).filter(
        (e) => e.type !== "return_window" && e.type !== "focus_session",
      );
      return { reconciled: true, action: "snoozed", sessionId: sid, requeuedCount: queuedOthers.length, effects };
    }

    const effects = returnToWatching(entry, "manual_return", 0, now, false).filter(
      (e) => e.type !== "return_window" && e.type !== "focus_session",
    );
    return { reconciled: true, action: "dismissed", sessionId: sid, requeuedCount: queuedOthers.length, effects };
  }

  /**
   * 自动拉窗物理执行失败时回滚：
   * - 绑定 summonToken 校验，防止过期失败回调误回滚新一代成功拉起；
   * - 永久性错误（权限未授权/缺窗口/熔断打开）进入稳定降级暂停，杜绝每 400ms 震荡抢切；
   * - 临时错误（超时/AX 偶发失败）采用指数退避（2s -> 4s -> ... -> 30s）安全重试。
   */
  function rollbackFailedSummon(sessionId, now = Date.now(), options = {}) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry || entry.phase !== "summoned") {
      return { ok: false, rolledBack: false };
    }
    if (
      typeof options.summonToken === "number" &&
      options.summonToken !== (entry.summonToken ?? 0)
    ) {
      return { ok: false, rolledBack: false, reason: "stale_token" };
    }
    removeFromQueue(sid);
    if (activeSummonedSessionId === sid) {
      activeSummonedSessionId = summonQueue.find((id) => sessions.get(id)?.phase === "summoned") || null;
    }
    const errCode = typeof options.errorCode === "string" && options.errorCode ? options.errorCode : "bridge_failed";
    const isPermanent = Boolean(options.permanent) || PERMANENT_BRIDGE_ERRORS.has(errCode);

    entry.phase = "waiting_idle";
    entry.waitingSince = entry.waitingSince ?? now;
    entry.summonedAt = null;
    entry.summonOrigin = null;
    entry.previewActive = false;
    entry.previewStartedAt = null;
    if (isPermanent) {
      entry.nativeRetryBlocked = true;
      entry.retryAfter = null;
      entry.deferredReason = errCode;
      entry.deferredDetail =
        typeof options.detail === "string" && options.detail
          ? options.detail
          : "原生窗口调度不可用，已暂停自动拉窗等待环境恢复";
    } else {
      entry.nativeRetryBlocked = false;
      entry.retryAttempts = (entry.retryAttempts || 0) + 1;
      const backoffMs = Math.min(30_000, 2000 * 2 ** (entry.retryAttempts - 1));
      entry.retryAfter = now + backoffMs;
    }
    entry.updatedAt = now;
    return {
      ok: true,
      rolledBack: true,
      sessionId: sid,
      permanent: isPermanent,
      retryAfter: entry.retryAfter,
    };
  }

  function clearNativeFailureBlocks(now = Date.now()) {
    let cleared = 0;
    for (const entry of sessions.values()) {
      if (entry.nativeRetryBlocked || entry.retryAfter !== null) {
        clearNativeFailure(entry);
        if (entry.deferredReason && PERMANENT_BRIDGE_ERRORS.has(entry.deferredReason)) {
          clearDeferred(entry);
        }
        entry.updatedAt = now;
        cleared += 1;
      }
    }
    return cleared;
  }

  function summonNow(sessionId, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }

    summonSeq += 1;
    entry.phase = "summoned";
    entry.summonedAt = now;
    entry.summonToken = summonSeq;
    entry.snoozeUntil = null;
    entry.waitingSince = null;
    entry.previewActive = false;
    entry.previewStartedAt = null;
    clearDeferred(entry);
    clearNativeFailure(entry);
    entry.triggerReason = entry.triggerReason || "manual";
    entry.triggerDetail = entry.triggerDetail || "手动立即拉起主屏查看";
    entry.summonOrigin = "manual";
    entry.updatedAt = now;

    removeFromQueue(sid);
    summonQueue.unshift(sid);
    activeSummonedSessionId = sid;

    return {
      ok: true,
      effects: [
        {
          type: "summon_window",
          sessionId: sid,
          summonToken: entry.summonToken,
          manual: true,
          triggerReason: entry.triggerReason,
          triggerDetail: entry.triggerDetail,
        },
      ],
    };
  }

  function snoozeSession(sessionId, minutes, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }

    const mins = clampInteger(minutes ?? config.snoozeMinutes, 1, 120, config.snoozeMinutes);
    const wasSummoned = entry.phase === "summoned" || activeSummonedSessionId === sid;
    const keepOnPrimary = shouldKeepOnPrimary(entry) || isNonMovingPresentation(entry, config);
    entry.phase = "snoozed";
    entry.snoozeUntil = now + mins * 60_000;
    entry.snoozeCount = (Number.isFinite(entry.snoozeCount) ? entry.snoozeCount : 0) + 1;
    entry.snoozeExpired = false;
    entry.waitingSince = null;
    entry.summonedAt = null;
    entry.summonOrigin = null;
    entry.previewActive = false;
    entry.previewStartedAt = null;
    clearDeferred(entry);
    entry.updatedAt = now;

    let effects = wasSummoned ? releaseActiveAndHandover(sid, "snoozed", 0, now) : [];
    if (keepOnPrimary) {
      effects = effects.filter((e) => e.type !== "return_window");
    }
    if (!wasSummoned) removeFromQueue(sid);

    return { ok: true, snoozeUntil: entry.snoozeUntil, snoozeCount: entry.snoozeCount, effects };
  }

  function snoozeUntilTomorrow(sessionId, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }

    const targetMs = computeNextMorningTimestamp(
      now,
      config.tomorrowResumeHour,
      config.tomorrowResumeMinute,
    );
    const wasSummoned = entry.phase === "summoned" || activeSummonedSessionId === sid;
    const keepOnPrimary = shouldKeepOnPrimary(entry) || isNonMovingPresentation(entry, config);
    entry.phase = "snoozed";
    entry.snoozeUntil = targetMs;
    entry.snoozeCount = (Number.isFinite(entry.snoozeCount) ? entry.snoozeCount : 0) + 1;
    entry.snoozeExpired = false;
    entry.waitingSince = null;
    entry.summonedAt = null;
    entry.summonOrigin = null;
    entry.previewActive = false;
    entry.previewStartedAt = null;
    clearDeferred(entry);
    entry.updatedAt = now;

    let effects = wasSummoned ? releaseActiveAndHandover(sid, "snoozed_tomorrow", 0, now) : [];
    if (keepOnPrimary) {
      effects = effects.filter((e) => e.type !== "return_window");
    }
    if (!wasSummoned) removeFromQueue(sid);

    return {
      ok: true,
      snoozeUntil: entry.snoozeUntil,
      snoozeCount: entry.snoozeCount,
      effects,
    };
  }

  function keepOnPrimary(sessionId, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }
    entry.summonOrigin = "already_on_primary";
    entry.updatedAt = now;
    return {
      ok: true,
      sessionId: sid,
      summonOrigin: entry.summonOrigin,
      session: cloneEntry(entry, now, config.procrastinationThreshold),
      effects: [],
    };
  }

  function dismissToSidecar(
    sessionId,
    { snooze = false, returnWindow = true } = {},
    now = Date.now(),
  ) {
    if (snooze) {
      return snoozeSession(sessionId, config.snoozeMinutes, now);
    }
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }
    const shouldReturn = returnWindow !== false && !isNonMovingPresentation(entry, config);
    const effects = returnToWatching(entry, "dismissed", 0, now, shouldReturn);
    return { ok: true, effects };
  }

  function updateConfig(patch = {}) {
    config = normalizeConfig({ ...config, ...(patch && typeof patch === "object" ? patch : {}) });
    return cloneConfig(config);
  }

  function exportPersistedState() {
    return {
      version: 1,
      config: cloneConfig(config),
      sessions: Array.from(sessions.values()).map((e) => {
        const persistedPhase =
          e.phase === "summoned"
            ? "waiting_idle"
            : e.phase === "waiting_idle" || e.phase === "snoozed" || e.phase === "watching"
              ? e.phase
              : "watching";
        const persistedWaitingSince =
          persistedPhase === "waiting_idle"
            ? typeof e.waitingSince === "number" && Number.isFinite(e.waitingSince)
              ? e.waitingSince
              : typeof e.summonedAt === "number" && Number.isFinite(e.summonedAt)
                ? e.summonedAt
                : e.updatedAt
            : null;
        return {
          sessionId: e.sessionId,
          title: e.title,
          cwd: e.cwd,
          phase: persistedPhase,
          pinnedAt: e.pinnedAt,
          updatedAt: e.updatedAt,
          waitingSince: persistedWaitingSince,
          snoozeUntil:
            persistedPhase === "snoozed" && typeof e.snoozeUntil === "number" && Number.isFinite(e.snoozeUntil)
              ? e.snoozeUntil
              : null,
          snoozeCount: Number.isFinite(e.snoozeCount) ? Math.max(0, Math.floor(e.snoozeCount)) : 0,
          snoozeExpired: Boolean(e.snoozeExpired),
          triggerReason:
            typeof e.triggerReason === "string" && e.triggerReason.trim() ? e.triggerReason.trim() : null,
          triggerDetail:
            typeof e.triggerDetail === "string" && e.triggerDetail.trim() ? e.triggerDetail : null,
          triggerCallId: e.triggerCallId ?? null,
          blockingKind:
            e.blockingKind === "approval" || e.blockingKind === "question" ? e.blockingKind : null,
          blockingRequests: Array.isArray(e.blockingRequests) ? e.blockingRequests.map((r) => ({ kind: r.kind, callId: r.callId, detail: r.detail || null, createdAt: Number(r.createdAt) || 0 })) : [],
          priority: Number.isFinite(e.priority) ? e.priority : 50,
          tag: typeof e.tag === "string" ? e.tag : "",
          blockWhenHigherActive: Boolean(e.blockWhenHigherActive),
          lastSummary: e.lastSummary,
          autoSourceKind: e.autoSourceKind || "",
          goalClosing: e.goalClosing || null,
        };
      }),
    };
  }

  function hydratePersistedState(raw, now = Date.now()) {
    if (!raw || typeof raw !== "object") return;
    if (raw.config && typeof raw.config === "object") {
      config = normalizeConfig({ ...config, ...raw.config });
    }
    sessions.clear();
    turnFlags.clear();
    summonQueue = [];
    activeSummonedSessionId = null;

    // 重启恢复时保留钉选清单与待办/缓刑记忆，对需唤醒会话设置 5 秒静默缓冲，绝不在启动瞬间暴冲拉窗
    const list = Array.isArray(raw.sessions) ? raw.sessions : [];
    for (const item of list) {
      const sid = String(item?.sessionId || "").trim();
      if (!sid) continue;

      const rawPhase = typeof item.phase === "string" ? item.phase.trim() : "watching";
      const rawSnoozeUntil =
        typeof item.snoozeUntil === "number" && Number.isFinite(item.snoozeUntil)
          ? item.snoozeUntil
          : null;
      const rawWaitingSince =
        typeof item.waitingSince === "number" && Number.isFinite(item.waitingSince)
          ? item.waitingSince
          : null;
      let triggerReason =
        typeof item.triggerReason === "string" && item.triggerReason.trim()
          ? item.triggerReason.trim()
          : null;
      let triggerDetail =
        typeof item.triggerDetail === "string" && item.triggerDetail.trim()
          ? item.triggerDetail
          : null;
      let blockingKind =
        item.blockingKind === "approval" || item.blockingKind === "question"
          ? item.blockingKind
          : null;
      let snoozeExpired = Boolean(item.snoozeExpired);

      let phase = "watching";
      let snoozeUntil = null;
      let waitingSince = null;
      let retryAfter = null;

      if (rawPhase === "snoozed") {
        if (rawSnoozeUntil !== null && rawSnoozeUntil > now) {
          phase = "snoozed";
          snoozeUntil = rawSnoozeUntil;
        } else {
          phase = "waiting_idle";
          waitingSince = rawWaitingSince ?? now;
          retryAfter = now + 5000;
          snoozeExpired = true;
          if (!triggerReason) triggerReason = "snooze-expired";
          if (!triggerDetail) triggerDetail = "缓刑时间已到，请处理该线程";
        }
      } else if (rawPhase === "waiting_idle" || rawPhase === "summoned") {
        phase = "waiting_idle";
        waitingSince = rawWaitingSince ?? now;
        retryAfter = now + 5000;
      } else {
        triggerReason = null;
        triggerDetail = null;
        blockingKind = null;
        snoozeExpired = false;
      }

      sessions.set(sid, {
        sessionId: sid,
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : sid,
        cwd: typeof item.cwd === "string" ? item.cwd.trim() : "",
        phase,
        pinnedAt: Number.isFinite(item.pinnedAt) ? item.pinnedAt : now,
        updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : now,
        waitingSince,
        summonedAt: null,
        snoozeUntil,
        snoozeCount: clampInteger(item.snoozeCount, 0, 9999, 0),
        snoozeExpired,
        triggerReason,
        triggerDetail,
        triggerCallId: typeof item.triggerCallId === "string" || typeof item.triggerCallId === "number" ? String(item.triggerCallId) : null,
        blockingRequests: Array.isArray(item.blockingRequests) ? item.blockingRequests.filter((r) => (r?.kind === "approval" || r?.kind === "question") && (r.callId == null || typeof r.callId === "string")).map((r) => ({ kind: r.kind, callId: r.callId ?? null, detail: typeof r.detail === "string" ? r.detail : null, createdAt: Number(r.createdAt) || now })) : (blockingKind ? [{ kind: blockingKind, callId: typeof item.triggerCallId === "string" ? item.triggerCallId : null, detail: triggerDetail, createdAt: now }] : []),
        blockingKind,
        previewActive: false,
        previewStartedAt: null,
        deferredReason: null,
        deferredDetail: null,
        summonOrigin: null,
        retryAfter,
        priority:
          item.priority !== undefined && Number.isFinite(Number(item.priority))
            ? Number(item.priority)
            : 50,
        tag: typeof item.tag === "string" ? item.tag.trim() : "",
        blockWhenHigherActive: Boolean(item.blockWhenHigherActive),
        lastSummary: sanitizeSummary(item.lastSummary || "", 100),
        autoSourceKind: typeof item.autoSourceKind === "string" ? item.autoSourceKind : "",
        goalClosing: item.goalClosing === "complete" || item.goalClosing === "blocked" ? item.goalClosing : null,
      });
    }
  }

  function getSnapshot(now = Date.now()) {
    const pinnedSessions = Array.from(sessions.values())
      .sort((a, b) => a.pinnedAt - b.pinnedAt)
      .map((e) => cloneEntry(e, now, config.procrastinationThreshold));
    const activeEntry = activeSummonedSessionId ? sessions.get(activeSummonedSessionId) : null;
    return {
      config: cloneConfig(config),
      pinnedSessions,
      pinnedCount: pinnedSessions.length,
      softLimitExceeded: pinnedSessions.length > config.maxPinnedSessions,
      activeSummonedSessionId,
      activeSession: activeEntry ? cloneEntry(activeEntry, now, config.procrastinationThreshold) : null,
      summonQueue: [...summonQueue],
      previewSessions: pinnedSessions.filter((e) => e.phase === "waiting_idle" && e.previewActive),
      waitingSessions: pinnedSessions.filter((e) => e.phase === "waiting_idle"),
      deferredSessions: pinnedSessions.filter(
        (e) => e.phase === "waiting_idle" && e.deferredReason !== null,
      ),
      now,
    };
  }

  function hasPendingWork(now = Date.now()) {
    let hasWaitingIdle = false;
    let hasReadyWaitingIdle = false;
    let hasUnblockedWaitingIdle = false;
    let hasUnblockedReadyWaitingIdle = false;
    let hasDeferredWaitingIdle = false;
    let hasSnoozed = false;
    let nextSnoozeInMs = null;

    for (const entry of sessions.values()) {
      if (entry.phase === "waiting_idle" && !entry.nativeRetryBlocked) {
        hasWaitingIdle = true;
        const isReady = !(typeof entry.retryAfter === "number" && now < entry.retryAfter);
        if (isReady) {
          hasReadyWaitingIdle = true;
        }
        if (!isBlockedByHigherPriority(entry)) {
          hasUnblockedWaitingIdle = true;
          if (isReady) {
            hasUnblockedReadyWaitingIdle = true;
          }
          if (
            typeof entry.deferredReason === "string" &&
            entry.deferredReason !== "" &&
            entry.deferredReason !== "higher_priority_active"
          ) {
            hasDeferredWaitingIdle = true;
          }
        }
      } else if (entry.phase === "snoozed" && typeof entry.snoozeUntil === "number") {
        hasSnoozed = true;
        const remain = Math.max(0, entry.snoozeUntil - now);
        if (nextSnoozeInMs === null || remain < nextSnoozeInMs) {
          nextSnoozeInMs = remain;
        }
      }
    }

    return {
      hasWaitingIdle,
      hasReadyWaitingIdle,
      hasUnblockedWaitingIdle,
      hasUnblockedReadyWaitingIdle,
      hasDeferredWaitingIdle,
      hasSnoozed,
      nextSnoozeInMs,
    };
  }

  function getSessionPhase(sessionId) {
    const sid = typeof sessionId === "string" || typeof sessionId === "number" ? String(sessionId).trim() : "";
    if (!sid) return null;
    return sessions.get(sid)?.phase ?? null;
  }

  return {
    pinSession,
    unpinSession,
    archiveSession,
    handleSessionEvent,
    evaluateTick,
    reconcileWindowState,
    rollbackFailedSummon,
    clearNativeFailureBlocks,
    getReconcileCandidate,
    getReconcileCandidateInfo,
    summonNow,
    snoozeSession,
    snoozeUntilTomorrow,
    keepOnPrimary,
    dismissToSidecar,
    updateConfig,
    exportPersistedState,
    hydratePersistedState,
    getSnapshot,
    getSessionPhase,
    hasPendingWork,
    getConfig: () => cloneConfig(config),
  };
}
