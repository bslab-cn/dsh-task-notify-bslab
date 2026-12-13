/**
 * 状态持久化管理模块
 * 提供损坏快照备份自愈、原子临时文件落盘、0o600 权限收敛与分级防抖写入。
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 返回默认状态文件路径。
 */
export function getDefaultStateFile() {
  return path.join(os.homedir(), ".dsh", "focus-summon", "state.json");
}

/**
 * 读取持久化快照。文件损坏（JSON 解析失败或顶层非对象）时自动备份现场，
 * 返回 { snapshot, recovery }，绝不抛异常、不默默销毁损坏文件。
 */
export function readPersistedSnapshot(stateFile) {
  if (!stateFile) return { snapshot: null, recovery: null };
  let raw;
  try {
    if (!existsSync(stateFile)) return { snapshot: null, recovery: null };
    raw = readFileSync(stateFile, "utf8");
  } catch {
    return { snapshot: null, recovery: null };
  }

  let parsed;
  let reason = null;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      reason = "not_object";
    }
  } catch {
    reason = "invalid_json";
  }

  if (!reason) {
    return { snapshot: { data: parsed, raw }, recovery: null };
  }

  const at = Date.now();
  const candidate = `${stateFile}.corrupt.${at}`;
  let backupPath = null;
  try {
    copyFileSync(stateFile, candidate);
    try {
      chmodSync(candidate, 0o600);
    } catch {
      // 权限收敛失败不影响备份
    }
    backupPath = candidate;
  } catch {
    backupPath = null;
  }
  return {
    snapshot: null,
    recovery: { recoveredFromCorrupt: true, backupPath, reason, at },
  };
}

/**
 * 创建分级防抖与原子落盘持久化管理器。
 */
export function createPersistenceManager({
  stateFile = getDefaultStateFile(),
  writeFileImpl,
  persistDebounceMs = 1200,
  urgentPersistDelayMs = 50,
  serializeFn = () => "{}",
  initialSerialized = null,
} = {}) {
  const hasCustomWriteFile = typeof writeFileImpl === "function";
  const writeFn = hasCustomWriteFile ? writeFileImpl : writeFileSync;
  const normalDelayMs = Number.isFinite(Number(persistDebounceMs))
    ? Math.max(0, Number(persistDebounceMs))
    : 1200;
  const urgentDelayMs = Number.isFinite(Number(urgentPersistDelayMs))
    ? Math.max(0, Number(urgentPersistDelayMs))
    : 50;

  let lastPersistedSerialized = typeof initialSerialized === "string" ? initialSerialized : null;
  let persistTimer = null;
  let pendingUrgent = false;
  let writeCount = 0;
  let skippedUnchangedCount = 0;
  let scheduledCount = 0;
  let dirty = false;
  let disposed = false;
  let tmpSeq = 0;

  function clearPersistTimer() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingUrgent = false;
  }

  function writeStateToDisk(serialized) {
    if (!stateFile) return false;
    try {
      const dir = path.dirname(stateFile);
      try {
        mkdirSync(dir, { recursive: true });
      } catch (err) {
        if (!hasCustomWriteFile) throw err;
      }
      tmpSeq += 1;
      const tmpFile = path.join(dir, `.state.json.tmp.${process.pid}.${Date.now()}.${tmpSeq}`);
      if (hasCustomWriteFile) {
        writeFn(tmpFile, serialized, "utf8");
      } else {
        // 真实写盘：临时文件仅属主可读写，收敛隐私权限
        writeFn(tmpFile, serialized, { encoding: "utf8", mode: 0o600 });
      }
      if (existsSync(tmpFile)) {
        renameSync(tmpFile, stateFile);
        try {
          chmodSync(stateFile, 0o600);
        } catch {
          // 权限收敛失败不阻塞主流程
        }
      }
      return true;
    } catch {
      // 持久化失败不阻塞主流程
      return false;
    }
  }

  function flushPersistSync() {
    clearPersistTimer();
    const serialized = serializeFn();
    if (serialized === lastPersistedSerialized) {
      dirty = false;
      skippedUnchangedCount += 1;
      return false;
    }
    if (!stateFile) {
      dirty = false;
      return false;
    }
    const written = writeStateToDisk(serialized);
    if (written) {
      lastPersistedSerialized = serialized;
      dirty = false;
      writeCount += 1;
      return true;
    }
    return false;
  }

  function schedulePersist({ urgent = false } = {}) {
    if (disposed) return false;
    scheduledCount += 1;
    const serialized = serializeFn();
    if (serialized === lastPersistedSerialized) {
      dirty = false;
      clearPersistTimer();
      skippedUnchangedCount += 1;
      return false;
    }

    dirty = true;
    if (!stateFile) return false;

    // 已有加急定时器等待时，不被后续非加急事件延后，也不无限推迟加急落盘窗口
    if (persistTimer !== null && pendingUrgent) {
      return true;
    }

    clearPersistTimer();
    const delayMs = urgent ? urgentDelayMs : normalDelayMs;
    pendingUrgent = Boolean(urgent);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      pendingUrgent = false;
      if (!disposed) {
        flushPersistSync();
      }
    }, delayMs);
    if (typeof persistTimer.unref === "function") {
      persistTimer.unref();
    }
    return true;
  }

  function recordSkippedUnchanged() {
    skippedUnchangedCount += 1;
  }

  function getStats() {
    return {
      writeCount,
      skippedUnchangedCount,
      scheduledCount,
      dirty,
    };
  }

  function dispose() {
    disposed = true;
    clearPersistTimer();
  }

  return {
    schedulePersist,
    flushPersistSync,
    recordSkippedUnchanged,
    getStats,
    dispose,
  };
}
