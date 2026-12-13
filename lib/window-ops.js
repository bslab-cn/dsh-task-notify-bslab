/**
 * 物理窗口动作协调器（序号防乱序、相邻同向合并、可取消延迟退回、全局暂停/卸载守卫与失败回滚回调）
 */

export function createWindowOpsCoordinator({
  bridge,
  getConfig,
  nowFn,
  isDisposed,
  invalidateBridgeCache = () => {},
  refreshBridgeStatus = async () => {},
  bumpStateVersion = () => {},
  broadcastState = () => {},
  onSummonSucceeded = () => {},
  onSummonFailed = () => {},
  onAutoReturnCompleted = () => {},
}) {
  let windowOpSeq = 0;
  let lastWindowOpKind = null; // "summon" | "return" | null
  let opChain = Promise.resolve();
  let inFlightSummonPromise = null;
  let inFlightReturnPromise = null;
  let dedupedWindowActionCount = 0;
  let pendingReturnTimer = null;
  let pendingReturnInfo = null;

  function enqueueOp(fn) {
    const prev = opChain;
    const next = prev.then(fn, fn);
    opChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  function cancelPendingReturn({ broadcast = false } = {}) {
    const hadPending = pendingReturnTimer !== null || pendingReturnInfo !== null;
    if (pendingReturnTimer !== null) {
      clearTimeout(pendingReturnTimer);
      pendingReturnTimer = null;
    }
    pendingReturnInfo = null;
    if (hadPending) {
      windowOpSeq += 1;
      if (broadcast && !isDisposed()) {
        bumpStateVersion();
        broadcastState({ immediate: true });
      }
    }
    return hadPending;
  }

  function executeSummonWindow() {
    // 仅当相邻且同向（中间未穿插 return）时才复用在途 summon Promise，杜绝「拉A→退A→拉B」误合并
    if (inFlightSummonPromise && lastWindowOpKind === "summon") {
      dedupedWindowActionCount += 1;
      return inFlightSummonPromise;
    }
    cancelPendingReturn({ broadcast: true });
    windowOpSeq += 1;
    lastWindowOpKind = "summon";
    const run = enqueueOp(async () => {
      if (isDisposed()) {
        return { ok: false, skipped: true, reason: "disposed" };
      }
      const cfg = getConfig();
      if (!cfg.enableNativeBridge) {
        return { ok: false, skipped: true, reason: "bridge_disabled" };
      }
      const res = await bridge.summon({
        widthRatio: cfg.summonWidthRatio,
        heightRatio: cfg.summonHeightRatio,
        warpCursor: cfg.warpCursor,
      });
      if (!isDisposed()) {
        invalidateBridgeCache();
        await refreshBridgeStatus(true);
      }
      return res;
    });
    inFlightSummonPromise = run;
    const release = () => {
      if (inFlightSummonPromise === run) {
        inFlightSummonPromise = null;
        if (lastWindowOpKind === "summon") lastWindowOpKind = null;
      }
    };
    run.then(release, release);
    return run;
  }

  function executeReturnWindow() {
    if (inFlightReturnPromise && lastWindowOpKind === "return") {
      dedupedWindowActionCount += 1;
      return inFlightReturnPromise;
    }
    windowOpSeq += 1;
    lastWindowOpKind = "return";
    const run = enqueueOp(async () => {
      if (isDisposed()) {
        return { ok: false, skipped: true, reason: "disposed" };
      }
      const cfg = getConfig();
      if (!cfg.enableNativeBridge) {
        return { ok: false, skipped: true, reason: "bridge_disabled" };
      }
      const res = await bridge.returnWindow();
      if (!isDisposed()) {
        invalidateBridgeCache();
        await refreshBridgeStatus(true);
      }
      return res;
    });
    inFlightReturnPromise = run;
    const release = () => {
      if (inFlightReturnPromise === run) {
        inFlightReturnPromise = null;
        if (lastWindowOpKind === "return") lastWindowOpKind = null;
      }
    };
    run.then(release, release);
    return run;
  }

  async function runEffects(effects) {
    if (isDisposed() || !Array.isArray(effects) || effects.length === 0) return [];
    const results = [];
    for (const effect of effects) {
      if (isDisposed()) break;
      if (!effect || typeof effect !== "object") continue;

      if (effect.type === "summon_window") {
        cancelPendingReturn({ broadcast: false });
        const bridgeRes = await executeSummonWindow();
        if (isDisposed()) break;
        const hardFailed =
          bridgeRes &&
          bridgeRes.ok === false &&
          !bridgeRes.skipped &&
          bridgeRes.supported !== false &&
          !bridgeRes.binaryMissing;
        if (hardFailed && !effect.manual) {
          onSummonFailed(effect, bridgeRes);
        } else {
          onSummonSucceeded(effect, bridgeRes);
        }
        results.push({ effect, bridge: bridgeRes });
      } else if (effect.type === "focus_session") {
        // 新线程以主屏亲盯或队列交接接管时，立即取消旧线程遗留的延迟退回定时器
        cancelPendingReturn({ broadcast: true });
        windowOpSeq += 1;
        if (effect.reason === "already_on_primary") {
          onSummonSucceeded(effect, { ok: true, preservedLayout: true });
        }
        results.push({ effect });
      } else if (effect.type === "return_window") {
        // 全局暂停时，禁止自动提交引发的自动退回；显式人工退回仍可执行
        if (effect.reason === "submitted" && !getConfig().enabled) {
          results.push({ effect, skipped: "paused" });
          continue;
        }
        const delayMs = Number.isFinite(effect.delayMs) ? Math.max(0, effect.delayMs) : 0;
        if (delayMs === 0) {
          cancelPendingReturn({ broadcast: true });
          const bridgeRes = await executeReturnWindow();
          if (!isDisposed() && effect.reason === "submitted" && (bridgeRes?.ok || bridgeRes?.skipped)) {
            onAutoReturnCompleted(effect, bridgeRes);
          }
          results.push({ effect, bridge: bridgeRes });
        } else {
          cancelPendingReturn({ broadcast: false });
          windowOpSeq += 1;
          const scheduledSeq = windowOpSeq;
          const scheduledAt = nowFn();
          pendingReturnInfo = {
            sessionId: effect.sessionId || null,
            scheduledAt,
            executeAt: scheduledAt + delayMs,
            delayMs,
            reason: effect.reason || "submitted",
          };
          bumpStateVersion();
          broadcastState({ immediate: true });
          pendingReturnTimer = setTimeout(() => {
            pendingReturnTimer = null;
            if (isDisposed() || scheduledSeq !== windowOpSeq) return;
            pendingReturnInfo = null;
            if (effect.reason === "submitted" && !getConfig().enabled) {
              bumpStateVersion();
              broadcastState({ immediate: true });
              return;
            }
            bumpStateVersion();
            broadcastState({ immediate: true });
            void executeReturnWindow().then((res) => {
              if (isDisposed() || scheduledSeq !== windowOpSeq) return;
              if (effect.reason === "submitted" && (res?.ok || res?.skipped)) {
                onAutoReturnCompleted(effect, res);
              }
              if (!res?.skipped) {
                bumpStateVersion();
                broadcastState({ immediate: true });
              }
            });
          }, delayMs);
          if (typeof pendingReturnTimer.unref === "function") {
            pendingReturnTimer.unref();
          }
          results.push({ effect, scheduledDelayMs: delayMs });
        }
      }
    }
    return results;
  }

  return {
    cancelPendingReturn,
    executeSummonWindow,
    executeReturnWindow,
    runEffects,
    getPendingReturn: () => (pendingReturnInfo ? { ...pendingReturnInfo } : null),
    getConcurrencyStats: () => ({
      summonInFlight: inFlightSummonPromise !== null,
      returnInFlight: inFlightReturnPromise !== null,
      dedupedWindowActionCount,
    }),
    getOpSeq: () => windowOpSeq,
  };
}
