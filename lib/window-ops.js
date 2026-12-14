/**
 * 物理窗口动作协调器
 * - 三轨正交代际号（pauseEpoch / autoReturnEpoch / summonOpSeq）精准治理并发竞态：
 *   1) pauseEpoch：全局暂停瞬间作废所有排队中及待触发的自动拉窗与自动退回（B04）；
 *   2) autoReturnEpoch：新线程接管（focus_session/summon）或取消退回瞬间作废所有已入队的旧自动退回（B03）；
 *   3) summonOpSeq + state-machine summonToken：旧代拉窗失败回调绝不回滚新一代成功操作（B12）；
 * - 串行队列 opChain + 相邻同向合并（返回 deduped:true 防止账本虚增，N04）。
 */

export function createWindowOpsCoordinator({
  bridge,
  getConfig,
  nowFn,
  isDisposed,
  invalidateBridgeCache = () => {},
  updateBridgeCacheFromAction = null,
  refreshBridgeStatus = async () => {},
  bumpStateVersion = () => {},
  broadcastState = () => {},
  onBeforeSummonWindow = null,
  onSummonSucceeded = () => {},
  onSummonFailed = () => {},
  onAutoReturnCompleted = () => {},
}) {
  let opSeq = 0;
  let pauseEpoch = 0;
  let autoReturnEpoch = 0;
  let summonOpSeq = 0;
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
    autoReturnEpoch += 1;
    if (hadPending) {
      opSeq += 1;
      if (broadcast && !isDisposed()) {
        bumpStateVersion();
        broadcastState({ immediate: true });
      }
    }
    return hadPending;
  }

  function onGlobalPause({ broadcast = false } = {}) {
    pauseEpoch += 1;
    cancelPendingReturn({ broadcast });
    lastWindowOpKind = null;
    inFlightSummonPromise = null;
    inFlightReturnPromise = null;
  }

  function executeSummonWindow({ manual = false, inPlace = false } = {}) {
    // 仅当相邻且同向（中间未穿插 return / 暂停 / 接管）时复用在途 summon Promise，并标记 deduped 防账本虚增
    if (inFlightSummonPromise && lastWindowOpKind === "summon") {
      dedupedWindowActionCount += 1;
      return inFlightSummonPromise.then((res) =>
        res && typeof res === "object" ? { ...res, deduped: true } : { ok: false, deduped: true },
      );
    }
    cancelPendingReturn({ broadcast: true });
    opSeq += 1;
    summonOpSeq += 1;
    const mySummonSeq = summonOpSeq;
    const myPauseEpoch = pauseEpoch;
    lastWindowOpKind = "summon";

    const run = enqueueOp(async () => {
      if (isDisposed()) {
        return { ok: false, skipped: true, reason: "disposed", summonSeq: mySummonSeq };
      }
      const cfg = getConfig();
      if (!manual && (!cfg.enabled || myPauseEpoch !== pauseEpoch)) {
        return { ok: false, skipped: true, reason: "paused", summonSeq: mySummonSeq };
      }
      if (!cfg.enableNativeBridge) {
        return { ok: false, skipped: true, reason: "bridge_disabled", summonSeq: mySummonSeq };
      }
      const useInPlace = Boolean(inPlace || cfg.summonPresentation === "in_place_flash");
      const res = await bridge.summon({
        widthRatio: cfg.summonWidthRatio,
        heightRatio: cfg.summonHeightRatio,
        warpCursor: cfg.warpCursor,
        inPlace: useInPlace,
      });
      if (!isDisposed()) {
        if (typeof updateBridgeCacheFromAction === "function") {
          updateBridgeCacheFromAction(res);
        } else {
          invalidateBridgeCache();
        }
      }
      return res && typeof res === "object"
        ? { ...res, summonSeq: mySummonSeq }
        : { ok: false, summonSeq: mySummonSeq };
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

  function executeReturnWindow({ manual = false, auto = false, expectedReturnEpoch = null } = {}) {
    if (auto && expectedReturnEpoch !== null && expectedReturnEpoch !== autoReturnEpoch) {
      return Promise.resolve({ ok: false, skipped: true, reason: "stale_return" });
    }
    if (inFlightReturnPromise && lastWindowOpKind === "return") {
      dedupedWindowActionCount += 1;
      return inFlightReturnPromise.then((res) =>
        res && typeof res === "object" ? { ...res, deduped: true } : { ok: false, deduped: true },
      );
    }
    opSeq += 1;
    const myPauseEpoch = pauseEpoch;
    const myReturnEpoch = autoReturnEpoch;
    lastWindowOpKind = "return";

    const run = enqueueOp(async () => {
      if (isDisposed()) {
        return { ok: false, skipped: true, reason: "disposed" };
      }
      if (auto && myReturnEpoch !== autoReturnEpoch) {
        // 排队期间已被新线程接管或显式取消退回，立即作废绝不踢走新线程
        return { ok: false, skipped: true, reason: "stale_return" };
      }
      const cfg = getConfig();
      if (!manual && (!cfg.enabled || myPauseEpoch !== pauseEpoch)) {
        return { ok: false, skipped: true, reason: "paused" };
      }
      if (!cfg.enableNativeBridge) {
        return { ok: false, skipped: true, reason: "bridge_disabled" };
      }
      const res = await bridge.returnWindow();
      if (!isDisposed()) {
        if (typeof updateBridgeCacheFromAction === "function") {
          updateBridgeCacheFromAction(res);
        } else {
          invalidateBridgeCache();
        }
      }
      return res && typeof res === "object" ? { ...res } : { ok: false };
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
        if (typeof onBeforeSummonWindow === "function" && effect.sessionId) {
          onBeforeSummonWindow(effect);
        }
        const bridgeRes = await executeSummonWindow({
          manual: Boolean(effect.manual),
          inPlace: Boolean(effect.inPlace),
        });
        if (isDisposed()) break;

        if (bridgeRes?.deduped || bridgeRes?.skipped) {
          results.push({ effect, bridge: bridgeRes });
          continue;
        }

        const isUnsupportedFallback = bridgeRes?.supported === false || bridgeRes?.binaryMissing === true;
        const hardFailed = bridgeRes && bridgeRes.ok === false && !isUnsupportedFallback;
        const isStillLatestSummon =
          typeof bridgeRes?.summonSeq !== "number" || bridgeRes.summonSeq === summonOpSeq;

        if (hardFailed) {
          if (!effect.manual && isStillLatestSummon) {
            onSummonFailed(effect, bridgeRes);
          }
        } else if (bridgeRes?.ok === true || isUnsupportedFallback) {
          if (isStillLatestSummon) {
            onSummonSucceeded(effect, bridgeRes);
          }
        }
        results.push({ effect, bridge: bridgeRes });
      } else if (effect.type === "focus_session") {
        // 新线程以主屏亲盯或队列交接接管时，立即取消旧退回定时器并作废任何已入队的旧自动退回
        cancelPendingReturn({ broadcast: true });
        lastWindowOpKind = null;
        inFlightReturnPromise = null;
        onSummonSucceeded(effect, {
          ok: true,
          preservedLayout: effect.reason === "already_on_primary",
          handover: effect.reason !== "already_on_primary",
        });
        results.push({ effect });
      } else if (effect.type === "return_window") {
        const isAutoReturn = effect.reason === "submitted";
        if (isAutoReturn && !getConfig().enabled) {
          results.push({ effect, skipped: "paused" });
          continue;
        }
        const delayMs = Number.isFinite(effect.delayMs) ? Math.max(0, effect.delayMs) : 0;
        if (delayMs === 0) {
          cancelPendingReturn({ broadcast: true });
          const bridgeRes = await executeReturnWindow({
            manual: !isAutoReturn,
            auto: isAutoReturn,
          });
          if (
            !isDisposed() &&
            isAutoReturn &&
            bridgeRes?.ok === true &&
            !bridgeRes.skipped &&
            !bridgeRes.deduped
          ) {
            onAutoReturnCompleted(effect, bridgeRes);
          }
          results.push({ effect, bridge: bridgeRes });
        } else {
          cancelPendingReturn({ broadcast: false });
          const scheduledReturnEpoch = autoReturnEpoch;
          const scheduledPauseEpoch = pauseEpoch;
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
            if (isDisposed() || scheduledReturnEpoch !== autoReturnEpoch) return;
            pendingReturnInfo = null;
            if (isAutoReturn && (!getConfig().enabled || scheduledPauseEpoch !== pauseEpoch)) {
              bumpStateVersion();
              broadcastState({ immediate: true });
              return;
            }
            bumpStateVersion();
            broadcastState({ immediate: true });
            void executeReturnWindow({
              manual: !isAutoReturn,
              auto: isAutoReturn,
              expectedReturnEpoch: scheduledReturnEpoch,
            }).then((res) => {
              if (isDisposed() || !res || res.skipped) return;
              if (isAutoReturn && res.ok === true && !res.deduped) {
                onAutoReturnCompleted(effect, res);
              }
              bumpStateVersion();
              broadcastState({ immediate: true });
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
    onGlobalPause,
    executeSummonWindow,
    executeReturnWindow,
    runEffects,
    getPendingReturn: () => (pendingReturnInfo ? { ...pendingReturnInfo } : null),
    getConcurrencyStats: () => ({
      summonInFlight: inFlightSummonPromise !== null,
      returnInFlight: inFlightReturnPromise !== null,
      dedupedWindowActionCount,
    }),
    getOpSeq: () => opSeq,
  };
}
