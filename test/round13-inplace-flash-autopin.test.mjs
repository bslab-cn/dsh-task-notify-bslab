/**
 * 第 13 轮体验升级专项测试：
 * 1. 原地置顶闪动（in_place_flash）不抢焦点、不跨屏搬家、回复/归档不误踢副屏；
 * 2. 长任务自动纳管（autoPinLongTurnSec: 15）：短闲聊静默放行，>=15s 长活或审批/提问阻塞自动纳管，手动取消不反复强绑。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createFocusSummonController } from "../index.js";
import { createFocusSummonStateMachine, normalizeConfig } from "../lib/state-machine.js";

test("in_place_flash 模式：配置校验、原地置顶不空等停手且回复/归档绝不发 return_window", () => {
  const cfg = normalizeConfig({ summonPresentation: "in_place_flash", autoPinLongTurnSec: 15 });
  assert.equal(cfg.summonPresentation, "in_place_flash");
  assert.equal(cfg.autoPinLongTurnSec, 15);

  const badCfg = normalizeConfig({ summonPresentation: "unknown", autoPinLongTurnSec: 9999 });
  assert.equal(badCfg.summonPresentation, "move_to_primary");
  assert.equal(badCfg.autoPinLongTurnSec, 600);

  const sm = createFocusSummonStateMachine({
    summonPresentation: "in_place_flash",
    idleGuardMs: 2000,
    previewLeadMs: 1200,
  });
  sm.pinSession("s-in-place", { title: "原地测试线程" }, 1000);
  sm.handleSessionEvent("s-in-place", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 2000);

  // 即使 idleMs=0（主屏正打字），原地置顶不抢焦点模式在安全场景下直接发出 inPlace: true 呈报
  const effects = sm.evaluateTick({
    idleMs: 0,
    hudAvailable: true,
    sceneDecision: { allowed: true },
    windowState: { dshOnPrimary: false, dshIsFrontmost: false },
    now: 2100,
  });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].type, "summon_window");
  assert.equal(effects[0].inPlace, true);
  assert.equal(sm.getSnapshot(2100).activeSession?.summonOrigin, "in_place_flash");

  // 回复提交后绝不发出 return_window
  const submitEffects = sm.handleSessionEvent(
    "s-in-place",
    { type: "user/message", data: { source: { kind: "human" } } },
    {},
    3000,
  );
  assert.equal(submitEffects.some((e) => e.type === "return_window"), false);
});

test("Host 集成：长任务自动纳管（15s 阈值）区分短闲聊与长任务/审批阻塞，且透传 inPlace: true", async () => {
  let now = 10_000;
  const summonCalls = [];
  const bus = new EventEmitter();
  const fakeCtx = {
    on(event, fn) {
      bus.on(event, fn);
      return () => bus.off(event, fn);
    },
  };
  const fakeBridge = {
    async status() {
      return { ok: true, mode: "dual", accessibilityTrusted: true };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 0,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { dshOnPrimary: false, dshIsFrontmost: false, accessibilityTrusted: true },
      };
    },
    async summon(opts) {
      summonCalls.push(opts);
      return { ok: true, mode: "dual", inPlace: Boolean(opts.inPlace), accessibilityTrusted: true };
    },
    async returnWindow() {
      return { ok: true, mode: "dual", accessibilityTrusted: true };
    },
    getHealth() {
      return { circuitState: "closed" };
    },
  };

  const ctrl = createFocusSummonController(fakeCtx, {
    stateFile: null,
    now: () => now,
    bridge: fakeBridge,
    previewHud: { show() {}, hide() {}, dispose() {}, isAvailable: () => false },
    config: {
      summonPresentation: "in_place_flash",
      autoPinLongTurnSec: 15,
    },
  });
  ctrl.start();

  try {
    // 1. 短闲聊（仅 5 秒）：绝不自动纳管
    bus.emit("session/event", { id: "s-short", header: { title: "短闲聊" } }, { type: "turn/start" });
    now += 5000;
    bus.emit(
      "session/event",
      { id: "s-short", header: { title: "短闲聊" } },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    assert.equal(ctrl.stateMachine.getSnapshot(now).pinnedCount, 0);

    // 2. 长任务（18 秒 >= 15 秒）：自动纳管并在 tick 后原地置顶（inPlace: true）
    bus.emit("session/event", { id: "s-long", header: { title: "后台大编译" } }, { type: "turn/start" });
    now += 18_000;
    bus.emit(
      "session/event",
      { id: "s-long", header: { title: "后台大编译" } },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    assert.equal(ctrl.stateMachine.getSnapshot(now).pinnedCount, 1);

    await ctrl.runSchedulerTick();
    assert.equal(summonCalls.length, 1);
    assert.equal(summonCalls[0].inPlace, true);

    // 3. 未督办线程遇审批阻塞（即使刚启动 1 秒）：立即自动纳管
    now += 1000;
    bus.emit(
      "session/event",
      { id: "s-approval", header: { title: "审批线程" } },
      { type: "approval/asked", data: { toolName: "bash", command: "npm test" } },
    );
    const snap = ctrl.stateMachine.getSnapshot(now);
    assert.ok(snap.pinnedSessions.some((s) => s.sessionId === "s-approval"));
  } finally {
    ctrl.cleanup();
  }
});

test("sidebar_pin_bounce 模式：绝不发 summon_window 挪窗，零打断仅在左侧工作区顶部跳动提示", () => {
  const sm = createFocusSummonStateMachine({
    summonPresentation: "sidebar_pin_bounce",
    idleGuardMs: 2000,
    previewLeadMs: 1200,
  });
  sm.pinSession("s-bg-done", { title: "后台已完成项目" }, 1000);
  sm.handleSessionEvent("s-bg-done", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 2000);

  const effects = sm.evaluateTick({
    idleMs: 0,
    hudAvailable: true,
    sceneDecision: { allowed: true },
    windowState: { dshOnPrimary: false, dshIsFrontmost: false },
    now: 2100,
  });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].type, "focus_session");
  assert.equal(effects[0].reason, "sidebar_pin_bounce");
  assert.equal(sm.getSnapshot(2100).activeSession?.summonOrigin, "sidebar_pin_bounce");
});
