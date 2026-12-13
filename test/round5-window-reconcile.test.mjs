import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  createFocusSummonStateMachine,
} from "../lib/state-machine.js";
import { createFocusSummonController } from "../index.js";

const TURN_END = { type: "turn/end", data: { reason: { kind: "completed" } } };
const USER_MSG = { type: "user/message", data: { source: { kind: "user" } } };

function win(overrides = {}) {
  return {
    dshRunning: true,
    dshPid: 87432,
    dshHasWindow: true,
    dshOnPrimary: false,
    dshIsFrontmost: false,
    dshHidden: false,
    displayCount: 2,
    mode: "dual",
    ...overrides,
  };
}

function summonAuto(sm, sid = "s1", at = 4100) {
  sm.pinSession(sid, { title: `线程 ${sid}` }, 1000);
  sm.handleSessionEvent(sid, TURN_END, {}, 2000);
  const effects = sm.evaluateTick({ idleMs: 5000, windowState: win(), now: at });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].type, "summon_window");
  return effects;
}

test("第5轮配置：新增对账配置项默认值与钳位", () => {
  assert.equal(DEFAULT_CONFIG.reconcileManualReturn, true);
  assert.equal(DEFAULT_CONFIG.manualReturnBehavior, "dismiss");
  assert.equal(DEFAULT_CONFIG.summonGraceMs, 2500);

  const cfg = normalizeConfig({
    reconcileManualReturn: "yes",
    manualReturnBehavior: "explode",
    summonGraceMs: 10,
  });
  assert.equal(cfg.reconcileManualReturn, true);
  assert.equal(cfg.manualReturnBehavior, "dismiss");
  assert.equal(cfg.summonGraceMs, 500);

  const cfg2 = normalizeConfig({
    reconcileManualReturn: false,
    manualReturnBehavior: "snooze",
    summonGraceMs: 999_999,
  });
  assert.equal(cfg2.reconcileManualReturn, false);
  assert.equal(cfg2.manualReturnBehavior, "snooze");
  assert.equal(cfg2.summonGraceMs, 15_000);
});

test("主屏亲盯识别：DSH 已在主屏前台时不挪窗，提交下一轮后绝不踢回副屏", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000, autoReturnDelayMs: 300 });
  sm.pinSession("s1", { title: "主屏亲盯" }, 1000);
  sm.handleSessionEvent("s1", TURN_END, {}, 2000);

  const effects = sm.evaluateTick({
    idleMs: 2100,
    windowState: win({ dshOnPrimary: true, dshIsFrontmost: true }),
    now: 4100,
  });
  assert.deepEqual(effects, [
    { type: "focus_session", sessionId: "s1", reason: "already_on_primary" },
  ]);
  assert.ok(!effects.some((e) => e.type === "summon_window"));

  let snap = sm.getSnapshot(4100);
  assert.equal(snap.activeSummonedSessionId, "s1");
  assert.equal(snap.activeSession.phase, "summoned");
  assert.equal(snap.activeSession.summonOrigin, "already_on_primary");

  // 主屏亲盯来源不参与手动推回对账
  assert.equal(sm.getReconcileCandidate(), null);
  assert.deepEqual(sm.reconcileWindowState(win({ dshOnPrimary: false }), 99_999), {
    reconciled: false,
  });

  // 用户提交下一轮：回归 watching，但绝不发出 return_window
  const submit = sm.handleSessionEvent("s1", USER_MSG, {}, 9000);
  assert.ok(!submit.some((e) => e.type === "return_window"));
  snap = sm.getSnapshot(9000);
  assert.equal(snap.activeSummonedSessionId, null);
  assert.equal(snap.pinnedSessions[0].phase, "watching");
  assert.equal(snap.pinnedSessions[0].summonOrigin, null);

  // 手动点「退回副屏」仍允许显式退回
  sm.handleSessionEvent("s1", TURN_END, {}, 10_000);
  sm.evaluateTick({
    idleMs: 2100,
    windowState: win({ dshOnPrimary: true, dshIsFrontmost: true }),
    now: 12_000,
  });
  const dismissed = sm.dismissToSidecar("s1", {}, 13_000);
  assert.ok(dismissed.effects.some((e) => e.type === "return_window"));
});

test("主屏但非前台（或隐藏）时仍按自动挪窗处理", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000 });
  sm.pinSession("s1", {}, 1000);
  sm.handleSessionEvent("s1", TURN_END, {}, 2000);
  const effects = sm.evaluateTick({
    idleMs: 2100,
    windowState: win({ dshOnPrimary: true, dshIsFrontmost: false }),
    now: 4100,
  });
  assert.equal(effects[0].type, "summon_window");
  assert.equal(sm.getSnapshot(4100).activeSession.summonOrigin, "auto_moved");
});

test("双屏手动拖回副屏：宽限期内不误判，过宽限期后结束本轮且不重复退回", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000, summonGraceMs: 2500 });
  summonAuto(sm, "s1", 4100);
  assert.equal(sm.getReconcileCandidate(), "s1");

  // 宽限期内（动画未完成）不误判
  assert.deepEqual(sm.reconcileWindowState(win({ dshOnPrimary: false }), 4100 + 1000), {
    reconciled: false,
  });
  assert.equal(sm.getSessionPhase("s1"), "summoned");

  // 仍在主屏：不对账
  assert.deepEqual(sm.reconcileWindowState(win({ dshOnPrimary: true }), 4100 + 3000), {
    reconciled: false,
  });

  // 过宽限期且已在副屏
  const res = sm.reconcileWindowState(win({ dshOnPrimary: false }), 4100 + 2600);
  assert.equal(res.reconciled, true);
  assert.equal(res.action, "dismissed");
  assert.equal(res.sessionId, "s1");
  assert.ok(!res.effects.some((e) => e.type === "return_window"));

  const snap = sm.getSnapshot(8000);
  assert.equal(snap.activeSummonedSessionId, null);
  assert.equal(snap.pinnedSessions[0].phase, "watching");
  assert.equal(sm.getReconcileCandidate(), null);
});

test("单屏隐藏 DSH：过宽限期后对账结束本轮；未隐藏不误判", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000 });
  sm.pinSession("s1", {}, 1000);
  sm.handleSessionEvent("s1", TURN_END, {}, 2000);
  const effects = sm.evaluateTick({
    idleMs: 2100,
    windowState: win({ mode: "single", displayCount: 1, dshOnPrimary: true, dshIsFrontmost: false }),
    now: 4100,
  });
  assert.equal(effects[0].type, "summon_window");

  const single = { mode: "single", displayCount: 1, dshHasWindow: true, dshOnPrimary: true };
  assert.deepEqual(sm.reconcileWindowState({ ...single, dshHidden: false }, 9000), {
    reconciled: false,
  });
  assert.deepEqual(sm.reconcileWindowState({ ...single, dshHidden: true }, 5000), {
    reconciled: false,
  });
  const res = sm.reconcileWindowState({ ...single, dshHidden: true }, 9000);
  assert.equal(res.reconciled, true);
  assert.equal(res.action, "dismissed");
  assert.equal(sm.getSessionPhase("s1"), "watching");
});

test("缓刑模式：手动推回后自动转入缓刑，到期再次唤醒", () => {
  const sm = createFocusSummonStateMachine({
    idleGuardMs: 2000,
    manualReturnBehavior: "snooze",
    snoozeMinutes: 3,
  });
  summonAuto(sm, "s1", 4100);

  const res = sm.reconcileWindowState(win({ dshHidden: true, dshOnPrimary: true }), 7000);
  assert.equal(res.reconciled, true);
  assert.equal(res.action, "snoozed");
  assert.ok(!res.effects.some((e) => e.type === "return_window"));

  let snap = sm.getSnapshot(7000);
  assert.equal(snap.activeSummonedSessionId, null);
  assert.equal(snap.pinnedSessions[0].phase, "snoozed");
  assert.equal(snap.pinnedSessions[0].snoozeUntil, 7000 + 3 * 60_000);

  // 缓刑未到期：不动
  assert.deepEqual(sm.evaluateTick({ idleMs: 9999, now: 7000 + 60_000 }), []);
  assert.equal(sm.getSessionPhase("s1"), "snoozed");

  // 到期转 waiting_idle 并在空闲达标时再次拉起（保留原 triggerReason 并置 snoozeExpired）
  const expired = sm.evaluateTick({ idleMs: 9999, now: 7000 + 3 * 60_000 });
  assert.equal(expired.length, 1);
  assert.equal(expired[0].type, "summon_window");
  snap = sm.getSnapshot(7000 + 3 * 60_000);
  assert.equal(snap.activeSession.triggerReason, "turn-end");
  assert.equal(snap.activeSession.snoozeExpired, true);
});

test("关闭对账开关后不做任何物理态对账", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000, reconcileManualReturn: false });
  summonAuto(sm, "s1", 4100);
  assert.equal(sm.getReconcileCandidate(), null);
  assert.deepEqual(sm.reconcileWindowState(win({ dshOnPrimary: false }), 99_999), {
    reconciled: false,
  });
  assert.equal(sm.getSessionPhase("s1"), "summoned");
});

// ---------------------------------------------------------------------------
// Host 调度器集成
// ---------------------------------------------------------------------------

function createFakeSseClient() {
  const frames = [];
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead() {
      this.headersSent = true;
    },
    flushHeaders() {},
    write(chunk) {
      frames.push(String(chunk));
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
    off() {},
  };
  const req = { on() {}, off() {}, destroyed: false };
  function lastState() {
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const line = frames[i].split("\n").find((l) => l.startsWith("data: "));
      if (line) return JSON.parse(line.slice(6));
    }
    return null;
  }
  return { req, res, frames, lastState };
}

function createHarness({ config = {} } = {}) {
  let now = 10_000;
  let windowState = win();
  let idleMs = 5000;
  const calls = { summon: 0, returnWindow: 0, probeTick: 0, status: 0 };
  const bridge = {
    async status() {
      calls.status += 1;
      return {
        ok: true,
        supported: true,
        accessibilityTrusted: true,
        mode: windowState.mode,
        displayCount: windowState.displayCount,
      };
    },
    async probeTick() {
      calls.probeTick += 1;
      return { ok: true, idleMs, scene: null, window: { ...windowState } };
    },
    async idleMs() {
      return { ok: true, idleMs };
    },
    async summon() {
      calls.summon += 1;
      return { ok: true, mode: windowState.mode };
    },
    async returnWindow() {
      calls.returnWindow += 1;
      return { ok: true };
    },
    async requestAccessibility() {
      return { ok: true };
    },
  };
  const previewHud = {
    show() {},
    hide() {},
    getStatus() {
      return null;
    },
    setActionHandler() {},
    dispose() {},
  };
  const ctrl = createFocusSummonController(
    {},
    {
      bridge,
      previewHud,
      stateFile: null,
      now: () => now,
      sseThrottleMs: 0,
      config: { idleGuardMs: 2000, summonGraceMs: 2500, ...config },
    },
  );
  return {
    ctrl,
    calls,
    advance(ms) {
      now += ms;
    },
    setWindow(next) {
      windowState = { ...windowState, ...next };
    },
    setIdle(ms) {
      idleMs = ms;
    },
    get now() {
      return now;
    },
  };
}

test("Host 集成：对账模式感知手动推回后立即广播消隐并自动停表", async () => {
  const h = createHarness();
  const { ctrl } = h;
  try {
    const sm = ctrl.stateMachine;
    sm.pinSession("s1", { title: "调度器" }, h.now);
    ctrl.onSessionEvent({ header: { id: "s1" } }, TURN_END);
    assert.equal(ctrl.getSchedulerMode(), "waiting");

    const sse = createFakeSseClient();
    await ctrl.handleEventsRequest(sse.req, sse.res);
    assert.ok(sse.frames.length >= 1);

    // 停手达标、DSH 在副屏：自动挪窗，进入低频对账档
    h.setWindow({ dshOnPrimary: false, dshIsFrontmost: false });
    await ctrl.runSchedulerTick();
    assert.equal(h.calls.summon, 1);
    assert.equal(sm.getSnapshot(h.now).activeSession.summonOrigin, "auto_moved");
    assert.equal(ctrl.getSchedulerMode(), "reconcile");

    // 宽限期内即使探针仍显示在副屏也不误判
    h.advance(1000);
    await ctrl.runSchedulerTick();
    assert.equal(sm.getSessionPhase("s1"), "summoned");

    // 挪到主屏后，用户手动拖回副屏
    h.advance(1000);
    h.setWindow({ dshOnPrimary: true, dshIsFrontmost: true });
    await ctrl.runSchedulerTick();
    assert.equal(sm.getSessionPhase("s1"), "summoned");

    h.advance(2000);
    h.setWindow({ dshOnPrimary: false, dshIsFrontmost: false });
    const framesBefore = sse.frames.length;
    await ctrl.runSchedulerTick();

    assert.equal(sm.getSessionPhase("s1"), "watching");
    assert.equal(h.calls.returnWindow, 0, "物理窗口已在副屏，不应重复退回");
    assert.ok(sse.frames.length > framesBefore, "对账生效后应立即广播");
    const last = sse.lastState();
    assert.equal(last.state.activeSummonedSessionId, null);
    assert.equal(last.state.activeSession, null);
    assert.equal(ctrl.getSchedulerMode(), "off", "归位后应彻底停表零空转");
    assert.equal(ctrl.getWindowReconcileStats().reconcileCount, 1);
  } finally {
    ctrl.cleanup();
  }
});

test("Host 集成：主屏亲盯时不挪窗也不进入对账档", async () => {
  const h = createHarness();
  const { ctrl } = h;
  try {
    const sm = ctrl.stateMachine;
    sm.pinSession("s1", {}, h.now);
    ctrl.onSessionEvent({ header: { id: "s1" } }, TURN_END);
    h.setWindow({ dshOnPrimary: true, dshIsFrontmost: true });
    await ctrl.runSchedulerTick();
    assert.equal(h.calls.summon, 0);
    assert.equal(sm.getSnapshot(h.now).activeSession.summonOrigin, "already_on_primary");
    assert.equal(ctrl.getSchedulerMode(), "off");

    ctrl.onSessionEvent({ header: { id: "s1" } }, USER_MSG);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.calls.returnWindow, 0, "主屏亲盯来源提交后绝不踢回副屏");
  } finally {
    ctrl.cleanup();
  }
});

test("Host 集成：显示器由双屏热拔插为单屏时实时广播模式切换", async () => {
  const h = createHarness();
  const { ctrl } = h;
  try {
    const sm = ctrl.stateMachine;
    sm.pinSession("s1", {}, h.now);
    ctrl.onSessionEvent({ header: { id: "s1" } }, TURN_END);
    h.setIdle(0); // 保持在待呈报档，持续探针

    const sse = createFakeSseClient();
    await ctrl.handleEventsRequest(sse.req, sse.res);
    assert.equal(sse.lastState().bridge.mode, "dual");

    await ctrl.runSchedulerTick();
    assert.equal(ctrl.getWindowReconcileStats().displayModeChangeCount, 0);
    const versionBefore = sse.lastState().version;
    const framesBefore = sse.frames.length;

    h.advance(400);
    h.setWindow({ mode: "single", displayCount: 1, dshOnPrimary: true });
    await ctrl.runSchedulerTick();

    assert.ok(sse.frames.length > framesBefore, "热拔插后应立即广播");
    const last = sse.lastState();
    assert.equal(last.bridge.mode, "single");
    assert.ok(last.version > versionBefore);
    assert.equal(ctrl.getWindowReconcileStats().lastDisplayMode, "single");
    assert.equal(ctrl.getWindowReconcileStats().displayModeChangeCount, 1);
  } finally {
    ctrl.cleanup();
  }
});
