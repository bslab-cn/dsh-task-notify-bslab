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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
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
  let syncBarrierGen = 0;
  let inFlightPromise = null;
  let queuedSerialized = null;

  function clearPersistTimer() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingUrgent = false;
  }

  function writeStateToDisk(serialized) {
    if (!stateFile) return false;
    let tmpFile = null;
    let tmpCreated = false;
    try {
      const dir = path.dirname(stateFile);
      try {
        mkdirSync(dir, { recursive: true });
      } catch (err) {
        if (!hasCustomWriteFile) throw err;
      }
      tmpSeq += 1;
      tmpFile = path.join(dir, `.state.json.tmp.${process.pid}.${Date.now()}.${tmpSeq}`);
      if (hasCustomWriteFile) {
        writeFn(tmpFile, serialized, "utf8");
      } else {
        // 真实写盘：临时文件仅属主可读写，收敛隐私权限
        writeFn(tmpFile, serialized, { encoding: "utf8", mode: 0o600 });
        tmpCreated = true;
      }
      if (existsSync(tmpFile)) {
        renameSync(tmpFile, stateFile);
        tmpCreated = false;
        try {
          chmodSync(stateFile, 0o600);
        } catch {
          // 权限收敛失败不阻塞主流程
        }
      }
      return true;
    } catch {
      if (tmpCreated && tmpFile) {
        try {
          unlinkSync(tmpFile);
        } catch {
          // 忽略临时文件清理异常
        }
      }
      // 持久化失败不阻塞主流程
      return false;
    }
  }

  async function writeStateToDiskAsync(serialized, startBarrierGen) {
    if (!stateFile || syncBarrierGen !== startBarrierGen) return false;
    const dir = path.dirname(stateFile);
    tmpSeq += 1;
    const tmpFile = path.join(dir, `.state.json.tmp.${process.pid}.${Date.now()}.${tmpSeq}`);
    let tmpCreated = false;
    try {
      await fsPromises.mkdir(dir, { recursive: true });
      if (syncBarrierGen !== startBarrierGen) return false;
      await fsPromises.writeFile(tmpFile, serialized, { encoding: "utf8", mode: 0o600 });
      tmpCreated = true;
      if (syncBarrierGen !== startBarrierGen) {
        await fsPromises.unlink(tmpFile).catch(() => {});
        return false;
      }
      await fsPromises.rename(tmpFile, stateFile);
      tmpCreated = false;
      await fsPromises.chmod(stateFile, 0o600).catch(() => {});
      return true;
    } catch {
      if (tmpCreated) {
        await fsPromises.unlink(tmpFile).catch(() => {});
      }
      return false;
    }
  }

  async function drainAsyncQueue() {
    let anyWritten = false;
    try {
      while (queuedSerialized !== null && !disposed) {
        const nextSerialized = queuedSerialized;
        queuedSerialized = null;
        if (nextSerialized === lastPersistedSerialized) {
          skippedUnchangedCount += 1;
          if (queuedSerialized === null) {
            dirty = serializeFn() !== lastPersistedSerialized;
          }
          continue;
        }
        const startBarrierGen = syncBarrierGen;
        const written = await writeStateToDiskAsync(nextSerialized, startBarrierGen);
        if (syncBarrierGen !== startBarrierGen) {
          continue;
        }
        if (written) {
          lastPersistedSerialized = nextSerialized;
          writeCount += 1;
          anyWritten = true;
          if (queuedSerialized === null) {
            dirty = serializeFn() !== lastPersistedSerialized;
          }
        }
      }
    } finally {
      inFlightPromise = null;
      if (queuedSerialized !== null && !disposed) {
        inFlightPromise = drainAsyncQueue();
      }
    }
    return anyWritten;
  }

  function flushPersistAsync() {
    clearPersistTimer();
    if (hasCustomWriteFile) {
      return Promise.resolve(flushPersistSync());
    }
    if (disposed) {
      return inFlightPromise || Promise.resolve(false);
    }
    const serialized = serializeFn();
    if (!stateFile) {
      dirty = false;
      return inFlightPromise || Promise.resolve(false);
    }
    if (inFlightPromise === null && serialized === lastPersistedSerialized) {
      dirty = false;
      skippedUnchangedCount += 1;
      return Promise.resolve(false);
    }
    queuedSerialized = serialized;
    dirty = true;
    if (inFlightPromise !== null) {
      return inFlightPromise;
    }
    inFlightPromise = drainAsyncQueue();
    return inFlightPromise;
  }

  function flushPersistSync() {
    clearPersistTimer();
    syncBarrierGen += 1;
    queuedSerialized = null;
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
    if (inFlightPromise === null && serialized === lastPersistedSerialized) {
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
        if (hasCustomWriteFile) {
          flushPersistSync();
        } else {
          void flushPersistAsync();
        }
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
      inFlight: inFlightPromise !== null,
    };
  }

  function dispose() {
    disposed = true;
    syncBarrierGen += 1;
    queuedSerialized = null;
    clearPersistTimer();
  }

  return {
    schedulePersist,
    flushPersistSync,
    flushPersistAsync,
    recordSkippedUnchanged,
    getStats,
    dispose,
  };
}
