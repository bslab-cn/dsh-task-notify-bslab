import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  computeNextMorningTimestamp,
  createFocusSummonStateMachine,
} from "../lib/state-machine.js";
import { createFocusSummonController } from "../index.js";

const TURN_END = { type: "turn/end", data: { reason: { kind: "completed" } } };
const USER_MSG = { type: "user/message", data: { source: { kind: "user" } } };
const GOAL_MSG = { type: "user/message", data: { source: { kind: "goal" } } };

function loadClientModule() {
  const clientUrl = new URL("../client.js", import.meta.url);
  const code = readFileSync(clientUrl, "utf8");
  let exported = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          exported = def.factory(() => null);
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(code, sandbox, { filename: "client.js" });
  return exported;
}

function createMockRes() {
  return {
    statusCode: 0,
    headers: null,
    bodyText: "",
    headersSent: false,
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk) {
      this.bodyText += chunk ? String(chunk) : "";
    },
    json() {
      return JSON.parse(this.bodyText);
    },
  };
}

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

function createHostHarness({ config = {} } = {}) {
  let now = new Date(2026, 4, 10, 14, 20, 0, 0).getTime();
  const calls = { summon: 0, returnWindow: 0 };
  const windowState = {
    dshRunning: true,
    dshPid: 99100,
    dshHasWindow: true,
    dshOnPrimary: false,
    dshIsFrontmost: false,
    dshHidden: false,
    displayCount: 2,
    mode: "dual",
  };
  const bridge = {
    async status() {
      return {
        ok: true,
        supported: true,
        accessibilityTrusted: true,
        mode: windowState.mode,
        displayCount: windowState.displayCount,
      };
    },
    async probeTick() {
      return { ok: true, idleMs: 5000, scene: null, window: { ...windowState } };
    },
    async idleMs() {
      return { ok: true, idleMs: 5000 };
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
      config: { idleGuardMs: 2000, autoReturnDelayMs: 120, ...config },
    },
  );
  return {
    ctrl,
    calls,
    get now() {
      return now;
    },
    advance(ms) {
      now += ms;
    },
  };
}

test("第6轮配置：默认退回延迟 1200ms 并支持防拖延阈值与明日恢复时刻钳位", () => {
  assert.equal(DEFAULT_CONFIG.autoReturnDelayMs, 1200);
  assert.equal(DEFAULT_CONFIG.procrastinationThreshold, 3);
  assert.equal(DEFAULT_CONFIG.tomorrowResumeHour, 9);
  assert.equal(DEFAULT_CONFIG.tomorrowResumeMinute, 30);

  const clampedLow = normalizeConfig({
    procrastinationThreshold: 1,
    tomorrowResumeHour: -3,
    tomorrowResumeMinute: -10,
  });
  assert.equal(clampedLow.procrastinationThreshold, 2);
  assert.equal(clampedLow.tomorrowResumeHour, 0);
  assert.equal(clampedLow.tomorrowResumeMinute, 0);

  const clampedHigh = normalizeConfig({
    procrastinationThreshold: 99,
    tomorrowResumeHour: 29,
    tomorrowResumeMinute: 80,
  });
  assert.equal(clampedHigh.procrastinationThreshold, 10);
  assert.equal(clampedHigh.tomorrowResumeHour, 23);
  assert.equal(clampedHigh.tomorrowResumeMinute, 59);
});

test("computeNextMorningTimestamp：精确处理次日、凌晨、跨月、闰年与跨年及自定义时分", () => {
  // 普通日间：2026-05-10 16:45 -> 2026-05-11 09:30:00.000
  const normal = computeNextMorningTimestamp(new Date(2026, 4, 10, 16, 45, 12, 345).getTime());
  const dNormal = new Date(normal);
  assert.equal(dNormal.getFullYear(), 2026);
  assert.equal(dNormal.getMonth(), 4);
  assert.equal(dNormal.getDate(), 11);
  assert.equal(dNormal.getHours(), 9);
  assert.equal(dNormal.getMinutes(), 30);
  assert.equal(dNormal.getSeconds(), 0);
  assert.equal(dNormal.getMilliseconds(), 0);

  // 凌晨 02:15 仍按次日 09:30
  const early = computeNextMorningTimestamp(new Date(2026, 4, 10, 2, 15, 0, 0).getTime());
  const dEarly = new Date(early);
  assert.equal(dEarly.getDate(), 11);
  assert.equal(dEarly.getHours(), 9);
  assert.equal(dEarly.getMinutes(), 30);

  // 月底跨月：2026-01-31 -> 2026-02-01
  const monthEnd = computeNextMorningTimestamp(new Date(2026, 0, 31, 23, 50, 0, 0).getTime());
  const dMonth = new Date(monthEnd);
  assert.equal(dMonth.getFullYear(), 2026);
  assert.equal(dMonth.getMonth(), 1);
  assert.equal(dMonth.getDate(), 1);

  // 年底跨年 + 自定义时分：2026-12-31 20:00 -> 2027-01-01 10:15
  const yearEnd = computeNextMorningTimestamp(
    new Date(2026, 11, 31, 20, 0, 0, 0).getTime(),
    10,
    15,
  );
  const dYear = new Date(yearEnd);
  assert.equal(dYear.getFullYear(), 2027);
  assert.equal(dYear.getMonth(), 0);
  assert.equal(dYear.getDate(), 1);
  assert.equal(dYear.getHours(), 10);
  assert.equal(dYear.getMinutes(), 15);
});

test("状态机防拖延追踪：连续缓刑累计、持久化水合保留、人工推进清零与明日再办", () => {
  const sm = createFocusSummonStateMachine({
    idleGuardMs: 500,
    procrastinationThreshold: 3,
    tomorrowResumeHour: 9,
    tomorrowResumeMinute: 45,
  });
  sm.pinSession("s1", { title: "防拖延主线" }, 1000);
  sm.pinSession("s2", { title: "排队备胎" }, 1100);

  sm.handleSessionEvent("s1", TURN_END, {}, 2000);
  sm.evaluateTick({ idleMs: 1000, now: 3000 });
  assert.equal(sm.getSnapshot(3000).activeSession.snoozeCount, 0);
  assert.equal(sm.getSnapshot(3000).activeSession.procrastinationWarning, false);

  // 第 1、2 次缓刑未达阈值
  sm.snoozeSession("s1", 5, 4000);
  assert.equal(sm.getSnapshot(4000).pinnedSessions[0].snoozeCount, 1);
  assert.equal(sm.getSnapshot(4000).pinnedSessions[0].procrastinationWarning, false);

  sm.evaluateTick({ idleMs: 1000, now: 4000 + 5 * 60_000 });
  sm.snoozeSession("s1", 5, 4000 + 5 * 60_000 + 100);
  assert.equal(sm.getSnapshot(4000 + 5 * 60_000 + 100).pinnedSessions[0].snoozeCount, 2);
  assert.equal(sm.getSnapshot(4000 + 5 * 60_000 + 100).pinnedSessions[0].procrastinationWarning, false);

  // 第 3 次缓刑点亮防拖延提醒
  const wake3 = 4000 + 10 * 60_000 + 100;
  sm.evaluateTick({ idleMs: 1000, now: wake3 });
  sm.snoozeSession("s1", 5, wake3 + 100);
  let snap = sm.getSnapshot(wake3 + 100);
  assert.equal(snap.pinnedSessions[0].snoozeCount, 3);
  assert.equal(snap.pinnedSessions[0].procrastinationWarning, true);

  // 导出与水合后仍保留连续缓刑次数与 snoozed 状态
  const exported = sm.exportPersistedState();
  const smRestored = createFocusSummonStateMachine();
  smRestored.hydratePersistedState(exported, wake3 + 200);
  const restoredItem = smRestored.getSnapshot(wake3 + 200).pinnedSessions.find((s) => s.sessionId === "s1");
  assert.equal(restoredItem.snoozeCount, 3);
  assert.equal(restoredItem.procrastinationWarning, true);
  assert.equal(restoredItem.phase, "snoozed");

  // goal 自动消息不应清零 snoozeCount（且该自动续跑中间轮的 turn/end 应按第 1 轮规则跳过）
  smRestored.handleSessionEvent("s1", GOAL_MSG, {}, wake3 + 300);
  smRestored.handleSessionEvent("s1", TURN_END, {}, wake3 + 350);
  assert.equal(
    smRestored.getSnapshot(wake3 + 350).pinnedSessions.find((s) => s.sessionId === "s1").snoozeCount,
    3,
  );

  // 缓刑到期后自动被拉起，收到人工 user/message 才彻底清零 snoozeCount
  const wakeAfterRestore = wake3 + 5 * 60_000 + 200;
  smRestored.evaluateTick({ idleMs: 1000, now: wakeAfterRestore });
  assert.equal(smRestored.getSnapshot(wakeAfterRestore).activeSession.procrastinationWarning, true);

  smRestored.handleSessionEvent("s1", USER_MSG, {}, wakeAfterRestore + 500);
  const afterHuman = smRestored.getSnapshot(wakeAfterRestore + 500).pinnedSessions.find((s) => s.sessionId === "s1");
  assert.equal(afterHuman.snoozeCount, 0);
  assert.equal(afterHuman.procrastinationWarning, false);

  // 明日再办：若占主屏则释放并返回 snoozed_tomorrow（或交接排队线程）
  const baseNow = new Date(2026, 4, 10, 15, 0, 0, 0).getTime();
  smRestored.summonNow("s1", baseNow);
  const tmrOnly = smRestored.snoozeUntilTomorrow("s1", baseNow + 100);
  assert.equal(tmrOnly.ok, true);
  assert.equal(tmrOnly.snoozeCount, 1);
  assert.equal(
    tmrOnly.snoozeUntil,
    computeNextMorningTimestamp(baseNow + 100, 9, 45),
  );
  assert.deepEqual(tmrOnly.effects, [
    { type: "return_window", sessionId: "s1", delayMs: 0, reason: "snoozed_tomorrow" },
  ]);
});

test("Host 集成：pendingReturn 延迟退回可被 cancel-return 取消，及 snooze-tomorrow 闭环", async () => {
  const h = createHostHarness({ config: { autoReturnDelayMs: 90 } });
  const { ctrl } = h;
  try {
    const sm = ctrl.stateMachine;
    sm.pinSession("s1", { title: "防误飞线程" }, h.now);
    ctrl.onSessionEvent({ header: { id: "s1" } }, TURN_END);
    await ctrl.runSchedulerTick();
    assert.equal(sm.getSessionPhase("s1"), "summoned");

    const sse = createFakeSseClient();
    await ctrl.handleEventsRequest(sse.req, sse.res);

    // 1. 人工提交触发 90ms 延迟退回：立刻暴露 pendingReturn 并广播 SSE
    ctrl.onSessionEvent({ header: { id: "s1" } }, USER_MSG);
    const pending = ctrl.getPendingReturn();
    assert.ok(pending);
    assert.equal(pending.sessionId, "s1");
    assert.equal(pending.delayMs, 90);
    assert.equal(pending.reason, "submitted");
    assert.equal(sse.lastState().pendingReturn?.sessionId, "s1");

    const stateRes = createMockRes();
    await ctrl.handleStateRequest({ url: "/plugins/focus-summon/state" }, stateRes);
    assert.equal(stateRes.json().pendingReturn?.sessionId, "s1");

    // 2. 在 90ms 到期前调用 cancel-return：立即撤销定时器并广播清除
    const cancelRes = createMockRes();
    await ctrl.handleActionRequest({ body: { action: "cancel-return" } }, cancelRes);
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.json().ok, true);
    assert.equal(cancelRes.json().cancelled, true);
    assert.equal(cancelRes.json().pendingReturn, null);
    assert.equal(ctrl.getPendingReturn(), null);
    assert.equal(sse.lastState().pendingReturn, null);

    // 即使等待超过 90ms，窗口也绝不被踢回
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(h.calls.returnWindow, 0);

    // 重复取消应返回 cancelled: false
    const cancelAgain = createMockRes();
    await ctrl.handleActionRequest({ body: { action: "cancelReturn" } }, cancelAgain);
    assert.equal(cancelAgain.json().ok, true);
    assert.equal(cancelAgain.json().cancelled, false);

    // 3. 测试未取消时到期自动退回，并清空 pendingReturn
    sm.summonNow("s1", h.now);
    ctrl.onSessionEvent({ header: { id: "s1" } }, USER_MSG);
    assert.ok(ctrl.getPendingReturn());
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(h.calls.returnWindow, 1);
    assert.equal(ctrl.getPendingReturn(), null);

    // 4. 测试 snooze-tomorrow 动作：立即退回副屏并更新 snoozeUntil / snoozeCount
    sm.summonNow("s1", h.now);
    const tmrRes = createMockRes();
    await ctrl.handleActionRequest(
      { body: { action: "snooze-tomorrow", sessionId: "s1" } },
      tmrRes,
    );
    assert.equal(tmrRes.statusCode, 200);
    const tmrJson = tmrRes.json();
    assert.equal(tmrJson.ok, true);
    assert.equal(tmrJson.result.snoozeCount, 1);
    assert.equal(tmrJson.result.snoozeUntil, computeNextMorningTimestamp(h.now, 9, 30));
    assert.equal(h.calls.returnWindow, 2);
    assert.equal(sse.lastState().state.pinnedSessions[0].phase, "snoozed");
  } finally {
    ctrl.cleanup();
  }
});

test("Client 纯函数：绝不劫持输入框打字、快捷键优先级及督办总览排序", () => {
  const client = loadClientModule();
  const { isEditableEventTarget, matchFocusShortcut, sortSessionsForOverview } = client;

  // 1. isEditableEventTarget
  assert.equal(isEditableEventTarget(null), false);
  assert.equal(isEditableEventTarget({ tagName: "DIV", isContentEditable: false, contentEditable: "inherit" }), false);
  assert.equal(isEditableEventTarget({ tagName: "BUTTON" }), false);
  assert.equal(isEditableEventTarget({ tagName: "INPUT" }), true);
  assert.equal(isEditableEventTarget({ tagName: "textarea" }), true);
  assert.equal(isEditableEventTarget({ tagName: "SELECT" }), true);
  assert.equal(isEditableEventTarget({ tagName: "DIV", isContentEditable: true }), true);

  // 2. matchFocusShortcut：输入框内非组合快捷键不拦截，但 pendingReturn 期间允许 Esc 撤销退回；输入法合成期不拦截
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", target: { tagName: "TEXTAREA" } },
      { hasActiveSession: true, hasPendingReturn: true },
    ),
    "cancelReturn",
  );
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", target: { tagName: "TEXTAREA" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, code: "KeyS", target: { tagName: "INPUT" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", isComposing: true, target: { tagName: "BODY" } },
      { hasActiveSession: true, hasPendingReturn: true },
    ),
    null,
  );

  // Escape：仅在 pendingReturn 期间触发 cancelReturn，移除裸按 Esc 踢窗
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", target: { tagName: "BODY" } },
      { hasActiveSession: true, hasPendingReturn: true },
    ),
    "cancelReturn",
  );
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", target: { tagName: "BODY" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", target: { tagName: "BODY" } },
      { hasActiveSession: false, hasPendingReturn: false },
    ),
    null,
  );

  // Alt+Shift+R / S / A / D
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, code: "KeyR", target: { tagName: "DIV" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    "dismiss",
  );
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, code: "KeyS", target: { tagName: "DIV" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    "snooze",
  );
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, code: "KeyA", target: { tagName: "DIV" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    "archive",
  );
  assert.equal(
    matchFocusShortcut(
      { metaKey: true, shiftKey: true, code: "KeyD", target: { tagName: "DIV" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    "toggleOverview",
  );
  // 带 ctrlKey / metaKey 或无活跃会话时，除 Cmd+Shift+D(toggleOverview) 外不触发
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, ctrlKey: true, code: "KeyS", target: { tagName: "DIV" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, code: "KeyA", target: { tagName: "DIV" } },
      { hasActiveSession: false, hasPendingReturn: false },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { metaKey: true, shiftKey: true, code: "KeyD", target: { tagName: "TEXTAREA" } },
      { hasActiveSession: false, hasPendingReturn: false },
    ),
    "toggleOverview",
  );

  // 3. sortSessionsForOverview：summoned > waiting_idle > snoozed > watching，同级按 pinnedAt 升序
  const unsorted = [
    { sessionId: "w2", phase: "watching", pinnedAt: 500 },
    { sessionId: "sn2", phase: "snoozed", pinnedAt: 400 },
    { sessionId: "wt1", phase: "waiting_idle", pinnedAt: 200 },
    { sessionId: "su1", phase: "summoned", pinnedAt: 300 },
    { sessionId: "w1", phase: "watching", pinnedAt: 100 },
    { sessionId: "sn1", phase: "snoozed", pinnedAt: 150 },
    { sessionId: "wt2", phase: "waiting_idle", pinnedAt: 350 },
  ];
  const sortedIds = Array.from(sortSessionsForOverview(unsorted), (x) => x.sessionId);
  assert.deepEqual(sortedIds, ["su1", "wt1", "wt2", "sn1", "sn2", "w1", "w2"]);
});
