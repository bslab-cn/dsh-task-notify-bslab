/**
 * 外部策略联动与拖延信号反哺纯模块
 * 只读解析标准 JSON 策略文件（带 mtime 轻量缓存与异常兜底），
 * 并提供跨项目工作目录最长前缀匹配及原子信号回写能力。
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const DEFAULT_BEHAVIOR = Object.freeze({
  autoPin: false,
  suppressAutoPin: false,
  priority: 50,
  blockWhenHigherActive: false,
});

const EMPTY_POLICY = Object.freeze({
  version: 1,
  generatedAt: null,
  defaultBehavior: DEFAULT_BEHAVIOR,
  rules: Object.freeze([]),
});

const MAX_CACHE_ENTRIES = 32;
const MAX_MANUAL_UNPIN_ENTRIES = 500;
const policyCache = new Map();

function toFiniteNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 规范化目录路径：统一分隔符并去除末尾冗余斜杠（保留根目录 "/"）。
 */
export function normalizeCwdPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const unified = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (unified.length > 1 && unified.endsWith("/")) {
    return unified.replace(/\/+$/, "") || "/";
  }
  return unified;
}

function normalizeBehavior(raw, fallback = DEFAULT_BEHAVIOR) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    autoPin: typeof src.autoPin === "boolean" ? src.autoPin : Boolean(fallback.autoPin),
    suppressAutoPin:
      typeof src.suppressAutoPin === "boolean"
        ? src.suppressAutoPin
        : Boolean(fallback.suppressAutoPin),
    priority: toFiniteNumber(src.priority, fallback.priority),
    blockWhenHigherActive:
      typeof src.blockWhenHigherActive === "boolean"
        ? src.blockWhenHigherActive
        : Boolean(fallback.blockWhenHigherActive),
  };
}

function isPrefixMatch(cwd, prefix) {
  if (!cwd || !prefix) return false;
  if (prefix === "/") return cwd.startsWith("/");
  return cwd === prefix || cwd.startsWith(`${prefix}/`);
}

function setCache(key, entry) {
  if (policyCache.size >= MAX_CACHE_ENTRIES && !policyCache.has(key)) {
    const oldest = policyCache.keys().next().value;
    if (oldest !== undefined) policyCache.delete(oldest);
  }
  policyCache.set(key, entry);
}

/**
 * 读取外部策略 JSON 文件（带 mtime + size 轻量缓存）；
 * 文件不存在或损坏时安静返回空策略，绝不抛出异常中断主流程。
 */
export function readExternalPolicy(policyFilePath) {
  if (typeof policyFilePath !== "string" || !policyFilePath.trim()) {
    return EMPTY_POLICY;
  }
  const resolved = path.resolve(policyFilePath.trim());
  let stat;
  try {
    stat = statSync(resolved);
    if (!stat.isFile()) {
      policyCache.delete(resolved);
      return EMPTY_POLICY;
    }
  } catch {
    policyCache.delete(resolved);
    return EMPTY_POLICY;
  }

  const cached = policyCache.get(resolved);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.policy;
  }

  try {
    const rawText = readFileSync(resolved, "utf8");
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1) {
      setCache(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, policy: EMPTY_POLICY });
      return EMPTY_POLICY;
    }

    const defaultBehavior = normalizeBehavior(parsed.defaultBehavior, DEFAULT_BEHAVIOR);
    const rawRules = Array.isArray(parsed.rules) ? parsed.rules : [];
    const rules = [];
    for (const item of rawRules) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const cwdPrefix = normalizeCwdPath(item.cwdPrefix);
      if (!cwdPrefix) continue;
      const behavior = normalizeBehavior(item, defaultBehavior);
      rules.push({
        cwdPrefix,
        autoPin: behavior.autoPin,
        suppressAutoPin: behavior.suppressAutoPin,
        priority: behavior.priority,
        blockWhenHigherActive: behavior.blockWhenHigherActive,
        tag: typeof item.tag === "string" ? item.tag.trim() : "",
      });
    }

    const policy = {
      version: 1,
      generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : null,
      defaultBehavior,
      rules,
    };
    setCache(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, policy });
    return policy;
  } catch {
    setCache(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, policy: EMPTY_POLICY });
    return EMPTY_POLICY;
  }
}

/**
 * 按目录最长前缀匹配外部策略（前缀长度相同时取 priority 更高者）。
 */
export function matchPolicyForCwd(policy, cwd) {
  const normCwd = normalizeCwdPath(cwd);
  const def = normalizeBehavior(policy?.defaultBehavior, DEFAULT_BEHAVIOR);
  const rules = Array.isArray(policy?.rules) ? policy.rules : [];

  let best = null;
  for (const rule of rules) {
    const prefix = normalizeCwdPath(rule?.cwdPrefix);
    if (!isPrefixMatch(normCwd, prefix)) continue;
    const candidatePriority = toFiniteNumber(rule.priority, def.priority);
    if (
      !best ||
      prefix.length > best.cwdPrefix.length ||
      (prefix.length === best.cwdPrefix.length && candidatePriority > best.priority)
    ) {
      best = {
        cwdPrefix: prefix,
        autoPin: typeof rule.autoPin === "boolean" ? rule.autoPin : def.autoPin,
        suppressAutoPin:
          typeof rule.suppressAutoPin === "boolean" ? rule.suppressAutoPin : def.suppressAutoPin,
        priority: candidatePriority,
        blockWhenHigherActive:
          typeof rule.blockWhenHigherActive === "boolean"
            ? rule.blockWhenHigherActive
            : def.blockWhenHigherActive,
        tag: typeof rule.tag === "string" ? rule.tag.trim() : "",
      };
    }
  }

  if (best) {
    return {
      matched: true,
      cwd: normCwd,
      ...best,
    };
  }

  return {
    matched: false,
    cwd: normCwd,
    cwdPrefix: "",
    autoPin: def.autoPin,
    suppressAutoPin: def.suppressAutoPin,
    priority: def.priority,
    blockWhenHigherActive: def.blockWhenHigherActive,
    tag: "",
  };
}

/**
 * 原子写入（.tmp + renameSync）拖延信号反哺文件，失败时静默返回 false。
 */
export function writeProcrastinationSignal(
  signalFilePath,
  { cwd, count, lastSnoozedAt, title } = {},
) {
  if (typeof signalFilePath !== "string" || !signalFilePath.trim()) {
    return false;
  }
  const normCwd = normalizeCwdPath(cwd);
  if (!normCwd) {
    return false;
  }

  const targetPath = path.resolve(signalFilePath.trim());
  if (path.extname(targetPath).toLowerCase() !== ".json") {
    return false;
  }
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      return false;
    }
  } catch {
    // 文件不存在等场景允许继续落盘
  }
  const tmpPath = `${targetPath}.${process.pid}.tmp`;

  try {
    let doc = { version: 1, updatedAt: "", byCwd: {} };
    if (existsSync(targetPath)) {
      try {
        const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          parsed.byCwd &&
          typeof parsed.byCwd === "object" &&
          !Array.isArray(parsed.byCwd)
        ) {
          doc = {
            version: 1,
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
            byCwd: { ...parsed.byCwd },
          };
        }
      } catch {
        // 原文件损坏时安全重建结构，不中断信号写入
      }
    }

    const nowIso = new Date().toISOString();
    const snoozedAtIso =
      typeof lastSnoozedAt === "string" && lastSnoozedAt.trim()
        ? lastSnoozedAt.trim()
        : Number.isFinite(Number(lastSnoozedAt))
          ? new Date(Number(lastSnoozedAt)).toISOString()
          : nowIso;

    doc.version = 1;
    doc.updatedAt = nowIso;
    doc.byCwd[normCwd] = {
      count: Math.max(0, Math.floor(toFiniteNumber(count, 0))),
      lastSnoozedAt: snoozedAtIso,
      title: typeof title === "string" ? title.trim() : "",
    };

    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(doc, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // 忽略权限调整失败
    }
    return true;
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // 忽略清理失败
    }
    return false;
  }
}

/**
 * 创建控制器专用的外部策略与拖延反哺协调器，封装手动取消追踪以保持主入口精简。
 */
export function createPolicyIntegrator({
  sm,
  metrics,
  nowFn,
  persistence,
  bumpStateVersion,
  broadcastState,
}) {
  const manuallyUnpinnedIds = new Set();

  function markPinned(sid) {
    const clean = String(sid || "").trim();
    if (clean) manuallyUnpinnedIds.delete(clean);
  }

  function markUnpinned(sid) {
    const clean = String(sid || "").trim();
    if (!clean) return;
    manuallyUnpinnedIds.delete(clean);
    manuallyUnpinnedIds.add(clean);
    if (manuallyUnpinnedIds.size > MAX_MANUAL_UNPIN_ENTRIES) {
      const oldest = manuallyUnpinnedIds.values().next().value;
      if (oldest !== undefined) manuallyUnpinnedIds.delete(oldest);
    }
  }

  function emitProcrastinationSignal(sid, snoozeCount, now = nowFn()) {
    const cfg = sm.getConfig();
    if (!cfg.procrastinationSignalFile || (Number(snoozeCount) || 0) < cfg.procrastinationThreshold) {
      return false;
    }
    const entry = sm.getSnapshot(now).pinnedSessions.find((s) => s.sessionId === sid);
    if (!entry?.cwd) return false;
    return writeProcrastinationSignal(cfg.procrastinationSignalFile, {
      cwd: entry.cwd,
      count: snoozeCount,
      lastSnoozedAt: new Date(now).toISOString(),
      title: entry.title || sid,
    });
  }

  function maybeAutoPin(sessionId, event, meta) {
    const cfg = sm.getConfig();
    if (
      !event ||
      typeof event !== "object" ||
      !cfg.externalPolicyFile ||
      manuallyUnpinnedIds.has(sessionId) ||
      sm.getSessionPhase(sessionId)
    ) {
      return false;
    }
    const matched = matchPolicyForCwd(readExternalPolicy(cfg.externalPolicyFile), meta.cwd);
    if (matched.autoPin !== true || matched.suppressAutoPin) {
      return false;
    }
    const pinNow = nowFn();
    const pinRes = sm.pinSession(
      sessionId,
      {
        ...meta,
        priority: matched.priority,
        tag: matched.tag,
        blockWhenHigherActive: matched.blockWhenHigherActive,
      },
      pinNow,
    );
    if (pinRes?.ok && !pinRes.alreadyPinned) {
      metrics.recordPin(pinNow);
      bumpStateVersion();
      persistence.schedulePersist({ urgent: false });
      broadcastState({ immediate: true });
      return true;
    }
    return false;
  }

  function wrapStateMachineForSlash() {
    return {
      ...sm,
      pinSession: (sid, meta, now) => {
        markPinned(sid);
        return sm.pinSession(sid, meta, now);
      },
      unpinSession: (sid, now) => {
        const res = sm.unpinSession(sid, now);
        if (res?.removed) markUnpinned(sid);
        return res;
      },
      archiveSession: (sid, now) => {
        const res = sm.archiveSession(sid, now);
        if (res?.removed) markUnpinned(sid);
        return res;
      },
      snoozeSession: (sid, mins, now) => {
        const res = sm.snoozeSession(sid, mins, now);
        if (res?.ok) emitProcrastinationSignal(sid, res.snoozeCount, now);
        return res;
      },
      snoozeUntilTomorrow: (sid, now) => {
        const res = sm.snoozeUntilTomorrow(sid, now);
        if (res?.ok) emitProcrastinationSignal(sid, res.snoozeCount, now);
        return res;
      },
    };
  }

  return {
    markPinned,
    markUnpinned,
    isManuallyUnpinned: (sid) => manuallyUnpinnedIds.has(String(sid || "").trim()),
    emitProcrastinationSignal,
    maybeAutoPin,
    wrapStateMachineForSlash,
  };
}
