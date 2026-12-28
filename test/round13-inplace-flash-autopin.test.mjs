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

  // 点击顶部唯一卡片或点 X 消隐时，绝不触发 return_window（防止单屏 app.hide() 或双屏误切其他软件）
  const dismissed = sm.dismissToSidecar("s-bg-done", {}, 2500);
  assert.equal(dismissed.ok, true);
  assert.equal(
    dismissed.effects.some((e) => e.type === "return_window"),
    false,
    "sidebar_pin_bounce 消隐顶部活跃卡片时绝不发出 return_window",
  );
  assert.equal(sm.getSnapshot(2500).activeSummonedSessionId, null);
  assert.equal(sm.getSessionPhase("s-bg-done"), "watching");
});

test("sidebar_pin_bounce 多卡与 Host 路由集成：依次点消顶部与底部卡片及已解绑竞态均绝不触发 returnWindow", async () => {
  let now = 20_000;
  let returnCalls = 0;
  const fakeBridge = {
    async status() {
      return { ok: true, mode: "single", accessibilityTrusted: true };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 0,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { mode: "single", dshOnPrimary: true, dshIsFrontmost: true, accessibilityTrusted: true },
      };
    },
    async summon() {
      return { ok: true, mode: "single", accessibilityTrusted: true };
    },
    async returnWindow() {
      returnCalls += 1;
      return { ok: true, mode: "single", accessibilityTrusted: true };
    },
    getHealth() {
      return { circuitState: "closed" };
    },
  };

  const ctrl = createFocusSummonController(
    {},
    {
      stateFile: null,
      now: () => now,
      bridge: fakeBridge,
      previewHud: { show() {}, hide() {}, dispose() {}, isAvailable: () => false },
      config: {
        summonPresentation: "sidebar_pin_bounce",
      },
    },
  );
  ctrl.start();

  const makeRes = () => {
    let body = "";
    return {
      statusCode: 200,
      headers: {},
      headersSent: false,
      writeHead(code, hdrs = {}) {
        this.statusCode = code;
        this.headers = hdrs;
        this.headersSent = true;
      },
      end(chunk = "") {
        body += String(chunk);
      },
      json() {
        return JSON.parse(body || "{}");
      },
    };
  };

  try {
    ctrl.stateMachine.pinSession("s-top", { title: "最上面线程" }, now);
    ctrl.stateMachine.pinSession("s-second", { title: "下面线程" }, now + 10);
    ctrl.stateMachine.handleSessionEvent("s-top", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, now + 100);
    await ctrl.runSchedulerTick();
    ctrl.stateMachine.handleSessionEvent("s-second", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, now + 200);
    await ctrl.runSchedulerTick();

    // 先点掉下面一张，再点最上面一张（唯一剩余活跃卡片）
    const r1 = makeRes();
    await ctrl.handleActionRequest(
      { method: "POST", body: { action: "dismiss", sessionId: "s-second", keepWindow: true } },
      r1,
    );
    assert.equal(r1.statusCode, 200);
    assert.equal(returnCalls, 0);

    const r2 = makeRes();
    await ctrl.handleActionRequest(
      { method: "POST", body: { action: "dismiss", sessionId: "s-top", keepWindow: true } },
      r2,
    );
    assert.equal(r2.statusCode, 200);
    assert.equal(returnCalls, 0, "点击顶部最后一张卡片后绝不调用 returnWindow 隐藏 DSH");
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, null);

    // 竞态兜底：即使会话已不存在于 pinnedSessions，带 keepWindow 或处于 sidebar_pin_bounce 模式也绝不误调用 returnWindow
    const r3 = makeRes();
    await ctrl.handleActionRequest(
      { method: "POST", body: { action: "dismiss", sessionId: "s-already-removed", keepWindow: true } },
      r3,
    );
    assert.equal(r3.statusCode, 200);
    assert.equal(r3.json().noop, true);
    assert.equal(returnCalls, 0);

    // 即便旧客户端未传 keepWindow，只要模式是 sidebar_pin_bounce，dismiss 仍绝不隐藏窗口
    const r4 = makeRes();
    await ctrl.handleActionRequest(
      { method: "POST", body: { action: "dismiss", sessionId: "s-already-removed" } },
      r4,
    );
    assert.equal(r4.statusCode, 200);
    assert.equal(returnCalls, 0);
  } finally {
    ctrl.cleanup();
  }
});

test("in_place_flash 模式：dismiss 消隐同样绝不发 return_window", () => {
  const sm = createFocusSummonStateMachine({
    summonPresentation: "in_place_flash",
    idleGuardMs: 2000,
  });
  sm.pinSession("s-flash", { title: "闪动线程" }, 1000);
  sm.handleSessionEvent("s-flash", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 2000);
  sm.evaluateTick({
    idleMs: 0,
    hudAvailable: false,
    sceneDecision: { allowed: true },
    windowState: { dshOnPrimary: false, dshIsFrontmost: false },
    now: 2100,
  });
  const dismissed = sm.dismissToSidecar("s-flash", {}, 2500);
  assert.equal(dismissed.ok, true);
  assert.equal(dismissed.effects.some((e) => e.type === "return_window"), false);
});
