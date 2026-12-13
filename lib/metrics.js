/**
 * 纯本地防烂尾复盘度量账本模块
 * 零云端、零外传，所有集合均设有严格有界上限，绝不无限膨胀。
 */

export const MAX_RESPONSE_SAMPLES = 100;
export const MAX_RESPONSE_DURATION_MS = 86_400_000;
export const MAX_DAILY_BUCKETS = 30;
export const MAX_SESSION_SNOOZES = 50;

const DEFAULT_TOTALS = Object.freeze({
  pinned: 0,
  summoned: 0,
  summonedAutoMoved: 0,
  summonedAlreadyOnPrimary: 0,
  archived: 0,
  snoozed: 0,
  deferredByScene: 0,
  returnedAuto: 0,
});

const DEFAULT_DEFERRED_BY_REASON = Object.freeze({
  screen_locked: 0,
  system_dialog: 0,
  fullscreen_app: 0,
  meeting_app: 0,
  quiet_hours: 0,
});

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function resolveTimestamp(nowMs) {
  const num = Number(nowMs);
  return Number.isFinite(num) ? num : Date.now();
}

/**
 * 将时间戳格式化为本地自然日键（YYYY-MM-DD）。
 */
export function formatDateKey(nowMs = Date.now()) {
  const ts = resolveTimestamp(nowMs);
  let date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    date = new Date();
  }
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * 计算数值数组的中位数；无有效样本时返回 null。
 */
export function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const valid = values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) {
    return valid[mid];
  }
  return (valid[mid - 1] + valid[mid]) / 2;
}

/**
 * 创建纯本地防烂尾复盘度量跟踪器。
 */
export function createMetricsTracker(initialData = null) {
  let totals = { ...DEFAULT_TOTALS };
  let deferredByReason = { ...DEFAULT_DEFERRED_BY_REASON };
  let responseSamplesMs = [];
  let dailyBuckets = {};
  let sessionSnoozeTotals = {};

  function ensureDailyBucket(dateKey) {
    if (!dailyBuckets[dateKey]) {
      dailyBuckets[dateKey] = {
        summoned: 0,
        archived: 0,
        snoozed: 0,
        deferred: 0,
      };
    }
    return dailyBuckets[dateKey];
  }

  function pruneDailyBuckets() {
    const keys = Object.keys(dailyBuckets).sort();
    if (keys.length <= MAX_DAILY_BUCKETS) return;
    const removeCount = keys.length - MAX_DAILY_BUCKETS;
    for (let i = 0; i < removeCount; i += 1) {
      delete dailyBuckets[keys[i]];
    }
  }

  function pruneSessionSnoozeTotals() {
    const entries = Object.values(sessionSnoozeTotals);
    if (entries.length <= MAX_SESSION_SNOOZES) return;
    entries.sort((a, b) => {
      if (b.lastSnoozedAt !== a.lastSnoozedAt) {
        return b.lastSnoozedAt - a.lastSnoozedAt;
      }
      return b.snoozeCount - a.snoozeCount;
    });
    const next = {};
    for (const item of entries.slice(0, MAX_SESSION_SNOOZES)) {
      next[item.sessionId] = item;
    }
    sessionSnoozeTotals = next;
  }

  function reset() {
    totals = { ...DEFAULT_TOTALS };
    deferredByReason = { ...DEFAULT_DEFERRED_BY_REASON };
    responseSamplesMs = [];
    dailyBuckets = {};
    sessionSnoozeTotals = {};
  }

  function hydrate(raw) {
    reset();
    if (!raw || typeof raw !== "object") return;

    if (raw.totals && typeof raw.totals === "object") {
      for (const key of Object.keys(DEFAULT_TOTALS)) {
        totals[key] = toNonNegInt(raw.totals[key]);
      }
    }

    if (raw.deferredByReason && typeof raw.deferredByReason === "object") {
      for (const key of Object.keys(DEFAULT_DEFERRED_BY_REASON)) {
        deferredByReason[key] = toNonNegInt(raw.deferredByReason[key]);
      }
    }

    if (Array.isArray(raw.responseSamplesMs)) {
      const validSamples = [];
      for (const item of raw.responseSamplesMs) {
        const ms = Number(item);
        if (Number.isFinite(ms) && ms > 0 && ms <= MAX_RESPONSE_DURATION_MS) {
          validSamples.push(ms);
        }
      }
      responseSamplesMs = validSamples.slice(-MAX_RESPONSE_SAMPLES);
    }

    if (raw.dailyBuckets && typeof raw.dailyBuckets === "object" && !Array.isArray(raw.dailyBuckets)) {
      for (const [dateKey, bucket] of Object.entries(raw.dailyBuckets)) {
        if (!DATE_KEY_PATTERN.test(dateKey) || !bucket || typeof bucket !== "object") continue;
        dailyBuckets[dateKey] = {
          summoned: toNonNegInt(bucket.summoned),
          archived: toNonNegInt(bucket.archived),
          snoozed: toNonNegInt(bucket.snoozed),
          deferred: toNonNegInt(bucket.deferred),
        };
      }
      pruneDailyBuckets();
    }

    if (raw.sessionSnoozeTotals && typeof raw.sessionSnoozeTotals === "object") {
      const rawList = Array.isArray(raw.sessionSnoozeTotals)
        ? raw.sessionSnoozeTotals
        : Object.values(raw.sessionSnoozeTotals);
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const sid = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
        if (!sid) continue;
        const count = toNonNegInt(item.snoozeCount);
        if (count <= 0) continue;
        const title =
          typeof item.title === "string" && item.title.trim() ? item.title.trim() : sid;
        const lastSnoozedAt = toNonNegInt(item.lastSnoozedAt);
        sessionSnoozeTotals[sid] = {
          sessionId: sid,
          title,
          snoozeCount: count,
          lastSnoozedAt,
        };
      }
      pruneSessionSnoozeTotals();
    }
  }

  if (initialData) {
    hydrate(initialData);
  }

  function recordPin() {
    totals.pinned += 1;
  }

  function recordSummon(info = {}, now = Date.now()) {
    const origin =
      typeof info === "string"
        ? info
        : info && typeof info === "object"
          ? info.origin
          : null;
    totals.summoned += 1;
    if (origin === "auto_moved") {
      totals.summonedAutoMoved += 1;
    } else if (origin === "already_on_primary") {
      totals.summonedAlreadyOnPrimary += 1;
    }
    const key = formatDateKey(now);
    ensureDailyBucket(key).summoned += 1;
    pruneDailyBuckets();
  }

  function recordResponse(durationMs) {
    const ms = Number(durationMs);
    if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_RESPONSE_DURATION_MS) {
      return false;
    }
    responseSamplesMs.push(ms);
    if (responseSamplesMs.length > MAX_RESPONSE_SAMPLES) {
      responseSamplesMs.splice(0, responseSamplesMs.length - MAX_RESPONSE_SAMPLES);
    }
    return true;
  }

  function recordSnooze(info = {}, now = Date.now()) {
    const ts = resolveTimestamp(now);
    const sid =
      typeof info === "string"
        ? info.trim()
        : info && typeof info === "object" && typeof info.sessionId === "string"
          ? info.sessionId.trim()
          : "";
    const title =
      info && typeof info === "object" && typeof info.title === "string"
        ? info.title.trim()
        : "";

    totals.snoozed += 1;
    const key = formatDateKey(ts);
    ensureDailyBucket(key).snoozed += 1;
    pruneDailyBuckets();

    if (sid) {
      const prev = sessionSnoozeTotals[sid];
      sessionSnoozeTotals[sid] = {
        sessionId: sid,
        title: title || prev?.title || sid,
        snoozeCount: (prev?.snoozeCount || 0) + 1,
        lastSnoozedAt: ts,
      };
      pruneSessionSnoozeTotals();
    }
  }

  function recordArchive(now = Date.now()) {
    totals.archived += 1;
    const key = formatDateKey(now);
    ensureDailyBucket(key).archived += 1;
    pruneDailyBuckets();
  }

  function recordDeferred(reason, now = Date.now()) {
    totals.deferredByScene += 1;
    if (
      typeof reason === "string" &&
      Object.prototype.hasOwnProperty.call(deferredByReason, reason)
    ) {
      deferredByReason[reason] += 1;
    }
    const key = formatDateKey(now);
    ensureDailyBucket(key).deferred += 1;
    pruneDailyBuckets();
  }

  function recordAutoReturn() {
    totals.returnedAuto += 1;
  }

  function getSummary(now = Date.now()) {
    const ts = resolveTimestamp(now);
    const denom = Math.max(totals.pinned, totals.archived);
    const archiveRate = denom > 0 ? Number((totals.archived / denom).toFixed(4)) : 0;
    const sampleCount = responseSamplesMs.length;
    const avgResponseMs =
      sampleCount > 0
        ? Math.round(responseSamplesMs.reduce((acc, v) => acc + v, 0) / sampleCount)
        : null;
    const medianResponseMs = computeMedian(responseSamplesMs);

    const topSnoozedSessions = Object.values(sessionSnoozeTotals)
      .sort((a, b) => {
        if (b.snoozeCount !== a.snoozeCount) {
          return b.snoozeCount - a.snoozeCount;
        }
        return b.lastSnoozedAt - a.lastSnoozedAt;
      })
      .slice(0, 5)
      .map((item) => ({ ...item }));

    const last7Days = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const d = new Date(ts);
      d.setDate(d.getDate() - offset);
      const dateKey = formatDateKey(d.getTime());
      const bucket = dailyBuckets[dateKey];
      last7Days.push({
        date: dateKey,
        summoned: bucket?.summoned || 0,
        archived: bucket?.archived || 0,
        snoozed: bucket?.snoozed || 0,
        deferred: bucket?.deferred || 0,
      });
    }

    return {
      totals: { ...totals },
      archiveRate,
      avgResponseMs,
      medianResponseMs,
      sampleCount,
      deferredByReason: { ...deferredByReason },
      topSnoozedSessions,
      last7Days,
    };
  }

  function exportData() {
    const exportedBuckets = {};
    for (const key of Object.keys(dailyBuckets).sort()) {
      exportedBuckets[key] = { ...dailyBuckets[key] };
    }
    const exportedSnoozes = {};
    for (const [sid, item] of Object.entries(sessionSnoozeTotals)) {
      exportedSnoozes[sid] = { ...item };
    }
    return {
      totals: { ...totals },
      deferredByReason: { ...deferredByReason },
      responseSamplesMs: [...responseSamplesMs],
      dailyBuckets: exportedBuckets,
      sessionSnoozeTotals: exportedSnoozes,
    };
  }

  return {
    recordPin,
    recordSummon,
    recordResponse,
    recordSnooze,
    recordArchive,
    recordDeferred,
    recordAutoReturn,
    getSummary,
    exportData,
    hydrate,
    reset,
  };
}
