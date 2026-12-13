/**
 * 防烂尾·主屏糊脸督办（dsh-focus-summon）核心状态机
 * 纯逻辑模块，无外部副作用，支持完整单元测试与状态持久化恢复。
 */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  idleGuardMs: 2000,
  previewLeadMs: 3000,
  snoozeMinutes: 5,
  autoReturnDelayMs: 300,
  maxPinnedSessions: 2,
  autoReturnOnSubmit: true,
  warpCursor: false,
  summonWidthRatio: 0.72,
  summonHeightRatio: 0.86,
  enableNativeBridge: true,
});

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
    previewLeadMs: clampInteger(src.previewLeadMs, 500, 15_000, DEFAULT_CONFIG.previewLeadMs),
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
  };
}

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

function extractAssistantSummary(event) {
  const blocks = event?.data?.message?.content;
  if (!Array.isArray(blocks)) return "";
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block && block.type === "text" && typeof block.text === "string") {
      const cleaned = sanitizeSummary(block.text, 100);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

function extractQuestionDetail(event) {
  const args = parseJsonObject(event?.data?.arguments);
  const questions = Array.isArray(args?.questions) ? args.questions : [];
  if (questions.length === 0) return "需要选择或补充信息";
  const first = questions[0];
  const text = first?.question || first?.header || first?.title || "";
  return sanitizeSummary(String(text || "需要选择或补充信息"), 80);
}

function extractApprovalDetail(event) {
  const toolName = String(event?.data?.toolName || "").trim();
  const reason = sanitizeSummary(String(event?.data?.reason || ""), 60);
  if (toolName && reason) return `请求审批 ${toolName}：${reason}`;
  if (toolName) return `请求审批：${toolName}`;
  if (reason) return reason;
  return "等待人工审批确认";
}

function cloneEntry(entry, now) {
  const snoozeRemainingMs =
    entry.phase === "snoozed" && typeof entry.snoozeUntil === "number"
      ? Math.max(0, entry.snoozeUntil - now)
      : 0;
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
    triggerReason: entry.triggerReason,
    triggerDetail: entry.triggerDetail,
    triggerCallId: entry.triggerCallId,
    blockingKind: entry.blockingKind || null,
    previewActive: Boolean(entry.previewActive),
    lastSummary: entry.lastSummary,
  };
}

export function createFocusSummonStateMachine(initialConfig = {}) {
  let config = normalizeConfig(initialConfig);
  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Map<string, { isGoalAutoTurn: boolean, closing: string | null }>} */
  const turnFlags = new Map();
  /** @type {string[]} */
  let summonQueue = [];
  /** @type {string | null} */
  let activeSummonedSessionId = null;

  function removeFromQueue(sessionId) {
    summonQueue = summonQueue.filter((id) => id !== sessionId);
  }

  function enqueueSummoned(sessionId) {
    if (!summonQueue.includes(sessionId)) {
      summonQueue.push(sessionId);
    }
  }

  function releaseActiveAndHandover(sessionId, returnReason, delayMs) {
    removeFromQueue(sessionId);
    if (activeSummonedSessionId !== sessionId) {
      return [];
    }
    const nextSid = summonQueue.find((id) => sessions.get(id)?.phase === "summoned") || null;
    if (nextSid) {
      activeSummonedSessionId = nextSid;
      return [{ type: "focus_session", sessionId: nextSid }];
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
  }

  function enterWaitingIdle(entry, reason, detail, callId, now) {
    entry.triggerReason = reason;
    entry.triggerDetail = detail || null;
    if (callId !== undefined) {
      entry.triggerCallId = callId || null;
    }
    if (reason === "approval" || reason === "question") {
      entry.blockingKind = reason;
    }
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
      entry.previewActive = false;
    }
    return [];
  }

  function returnToWatching(entry, returnReason, delayMs, now, shouldReturnWindow = true) {
    const prevPhase = entry.phase;
    const wasActive = activeSummonedSessionId === entry.sessionId;
    entry.phase = "watching";
    entry.waitingSince = null;
    entry.summonedAt = null;
    entry.snoozeUntil = null;
    entry.previewActive = false;
    entry.triggerReason = null;
    entry.triggerDetail = null;
    entry.triggerCallId = null;
    entry.blockingKind = null;
    entry.updatedAt = now;

    if (prevPhase === "summoned" || wasActive) {
      const effects = releaseActiveAndHandover(entry.sessionId, returnReason, delayMs);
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
        session: cloneEntry(existing, now),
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
      triggerReason: null,
      triggerDetail: null,
      triggerCallId: null,
      blockingKind: null,
      previewActive: false,
      lastSummary: sanitizeSummary(meta?.lastSummary || "", 100),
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
      session: cloneEntry(entry, now),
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
    sessions.delete(sid);
    turnFlags.delete(sid);

    let effects = [];
    if (wasSummoned) {
      effects = releaseActiveAndHandover(sid, reason, 0);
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
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) return [];

    applyMeta(entry, meta);
    const type = String(event?.type || "");
    const data = event?.data || {};

    if (type === "assistant/message") {
      const summary = extractAssistantSummary(event);
      if (summary) {
        entry.lastSummary = summary;
        entry.updatedAt = now;
      }
      return [];
    }

    if (type === "user/message") {
      const sourceKind = String(data?.source?.kind || "");
      if (sourceKind === "goal") {
        turnFlags.set(sid, { isGoalAutoTurn: true, closing: null });
        return [];
      }
      turnFlags.set(sid, { isGoalAutoTurn: false, closing: null });
      if (entry.phase !== "watching") {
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

    if (type === "turn/start") {
      const flags = turnFlags.get(sid);
      if (flags?.isGoalAutoTurn) {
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
      return [];
    }

    if (type === "tool/call") {
      const toolName = String(data?.name || "");
      if (toolName === "update_goal") {
        const args = parseJsonObject(data?.arguments);
        const action = typeof args?.action === "string" ? args.action : null;
        if (action === "complete" || action === "blocked") {
          const prev = turnFlags.get(sid) || { isGoalAutoTurn: false, closing: null };
          turnFlags.set(sid, { ...prev, closing: action });
        }
        return [];
      }
      if (toolName === "ask_user_question" || toolName === "ask_question") {
        const callId = data?.callId ? String(data.callId) : null;
        return enterWaitingIdle(entry, "question", extractQuestionDetail(event), callId, now);
      }
      return [];
    }

    if (type === "approval/asked") {
      return enterWaitingIdle(entry, "approval", extractApprovalDetail(event), null, now);
    }

    if (type === "approval/resolved") {
      if (
        entry.phase !== "watching" &&
        (entry.triggerReason === "approval" || entry.blockingKind === "approval")
      ) {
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
      const callId = data?.message?.source?.callId ?? data?.callId ?? null;
      const callIdStr = callId ? String(callId) : null;
      if (
        entry.phase !== "watching" &&
        (entry.triggerReason === "question" || entry.blockingKind === "question") &&
        (!entry.triggerCallId || !callIdStr || entry.triggerCallId === callIdStr)
      ) {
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

    if (type === "turn/end") {
      const kind = String(data?.reason?.kind || "completed");
      const flags = turnFlags.get(sid);
      turnFlags.delete(sid);

      if (kind === "aborted" || kind === "cancelled") {
        return [];
      }
      if (flags?.isGoalAutoTurn && flags?.closing !== "complete" && flags?.closing !== "blocked") {
        return [];
      }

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

      // 若本轮已有更高优先级的等待（如 question / approval），不轻易覆盖
      if (
        entry.phase === "waiting_idle" &&
        (entry.triggerReason === "approval" || entry.triggerReason === "question")
      ) {
        return [];
      }
      return enterWaitingIdle(entry, reason, detail, null, now);
    }

    return [];
  }

  function evaluateTick({ idleMs, now = Date.now() } = {}) {
    if (!config.enabled) return [];

    // 1. 到期缓刑转为等待唤醒
    for (const entry of sessions.values()) {
      if (entry.phase === "snoozed" && typeof entry.snoozeUntil === "number" && now >= entry.snoozeUntil) {
        entry.phase = "waiting_idle";
        entry.waitingSince = now;
        entry.snoozeUntil = null;
        entry.previewActive = false;
        entry.triggerReason = "snooze-expired";
        entry.triggerDetail = "缓刑时间已到，请处理该线程";
        entry.updatedAt = now;
      }
    }

    // 2. 收集等待空闲的线程（按 waitingSince 升序）
    const waiting = [];
    for (const entry of sessions.values()) {
      if (entry.phase === "waiting_idle") {
        waiting.push(entry);
      }
    }
    if (waiting.length === 0) return [];
    waiting.sort((a, b) => (a.waitingSince ?? 0) - (b.waitingSince ?? 0));

    // 3. 键鼠停手检测
    const isIdleReady = typeof idleMs === "number" && Number.isFinite(idleMs) && idleMs >= config.idleGuardMs;
    if (!isIdleReady) {
      for (const entry of waiting) {
        entry.previewActive = true;
      }
      return [];
    }

    // 4. 空闲达标，将最早等待的线程拉入 summoned
    const target = waiting[0];
    target.phase = "summoned";
    target.summonedAt = now;
    target.previewActive = false;
    target.updatedAt = now;
    enqueueSummoned(target.sessionId);

    // 将同一时刻其他也处于 waiting_idle 的线程一并纳入队列或保留在下次 tick，
    // 这里只先置顶首个且避免在已有 activeSummonedSessionId 时强行夺走用户视线
    if (!activeSummonedSessionId) {
      activeSummonedSessionId = target.sessionId;
      return [
        {
          type: "summon_window",
          sessionId: target.sessionId,
          triggerReason: target.triggerReason || "turn-end",
          triggerDetail: target.triggerDetail || "",
        },
      ];
    }

    return [];
  }

  function summonNow(sessionId, now = Date.now()) {
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }

    entry.phase = "summoned";
    entry.summonedAt = now;
    entry.snoozeUntil = null;
    entry.waitingSince = null;
    entry.previewActive = false;
    entry.triggerReason = entry.triggerReason || "manual";
    entry.triggerDetail = entry.triggerDetail || "手动立即拉起主屏查看";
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
    entry.phase = "snoozed";
    entry.snoozeUntil = now + mins * 60_000;
    entry.waitingSince = null;
    entry.summonedAt = null;
    entry.previewActive = false;
    entry.updatedAt = now;

    const effects = wasSummoned ? releaseActiveAndHandover(sid, "snoozed", 0) : [];
    if (!wasSummoned) removeFromQueue(sid);

    return { ok: true, snoozeUntil: entry.snoozeUntil, effects };
  }

  function dismissToSidecar(sessionId, { snooze = false } = {}, now = Date.now()) {
    if (snooze) {
      return snoozeSession(sessionId, config.snoozeMinutes, now);
    }
    const sid = String(sessionId || "").trim();
    const entry = sessions.get(sid);
    if (!entry) {
      return { ok: false, effects: [] };
    }
    const effects = returnToWatching(entry, "dismissed", 0, now, true);
    return { ok: true, effects };
  }

  function updateConfig(patch = {}) {
    config = normalizeConfig({ ...config, ...(patch && typeof patch === "object" ? patch : {}) });
    return { ...config };
  }

  function exportPersistedState() {
    return {
      version: 1,
      config: { ...config },
      sessions: Array.from(sessions.values()).map((e) => ({
        sessionId: e.sessionId,
        title: e.title,
        cwd: e.cwd,
        pinnedAt: e.pinnedAt,
        updatedAt: e.updatedAt,
        lastSummary: e.lastSummary,
      })),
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

    // 重启恢复时仅保留钉选清单与配置，全部安全复位为 watching，绝不在刚启动时乱弹窗
    const list = Array.isArray(raw.sessions) ? raw.sessions : [];
    for (const item of list) {
      const sid = String(item?.sessionId || "").trim();
      if (!sid) continue;
      sessions.set(sid, {
        sessionId: sid,
        title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : sid,
        cwd: typeof item.cwd === "string" ? item.cwd.trim() : "",
        phase: "watching",
        pinnedAt: Number.isFinite(item.pinnedAt) ? item.pinnedAt : now,
        updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : now,
        waitingSince: null,
        summonedAt: null,
        snoozeUntil: null,
        triggerReason: null,
        triggerDetail: null,
        triggerCallId: null,
        blockingKind: null,
        previewActive: false,
        lastSummary: sanitizeSummary(item.lastSummary || "", 100),
      });
    }
  }

  function getSnapshot(now = Date.now()) {
    const pinnedSessions = Array.from(sessions.values())
      .sort((a, b) => a.pinnedAt - b.pinnedAt)
      .map((e) => cloneEntry(e, now));
    const activeEntry = activeSummonedSessionId ? sessions.get(activeSummonedSessionId) : null;
    return {
      config: { ...config },
      pinnedSessions,
      pinnedCount: pinnedSessions.length,
      softLimitExceeded: pinnedSessions.length > config.maxPinnedSessions,
      activeSummonedSessionId,
      activeSession: activeEntry ? cloneEntry(activeEntry, now) : null,
      summonQueue: [...summonQueue],
      previewSessions: pinnedSessions.filter((e) => e.phase === "waiting_idle" && e.previewActive),
      waitingSessions: pinnedSessions.filter((e) => e.phase === "waiting_idle"),
      now,
    };
  }

  function hasPendingWork(now = Date.now()) {
    let hasWaitingIdle = false;
    let hasSnoozed = false;
    let nextSnoozeInMs = null;

    for (const entry of sessions.values()) {
      if (entry.phase === "waiting_idle") {
        hasWaitingIdle = true;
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
      hasSnoozed,
      nextSnoozeInMs,
    };
  }

  return {
    pinSession,
    unpinSession,
    archiveSession,
    handleSessionEvent,
    evaluateTick,
    summonNow,
    snoozeSession,
    dismissToSidecar,
    updateConfig,
    exportPersistedState,
    hydratePersistedState,
    getSnapshot,
    hasPendingWork,
    getConfig: () => ({ ...config }),
  };
}
