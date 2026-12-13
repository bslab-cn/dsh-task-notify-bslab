import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_BLOCKED_APP_PATTERNS,
  evaluateSceneGuard,
  isInQuietHours,
  parseQuietTimeToMinutes,
} from "../lib/scene-guard.js";
import {
  DEFAULT_CONFIG,
  createFocusSummonStateMachine,
  normalizeConfig,
} from "../lib/state-machine.js";
import { createWindowBridge } from "../lib/window-bridge.js";
import { createFocusSummonController } from "../index.js";

// 以本地时区构造时间点，与 isInQuietHours 使用的 getHours/getMinutes 保持一致
function localAt(hour, minute) {
  return new Date(2026, 11, 13, hour, minute, 0, 0).getTime();
}

function makeScene(overrides = {}) {
  return {
    screenLocked: false,
    screensaverActive: false,
    frontmostApp: { pid: 100, bundleId: "com.apple.Safari", name: "Safari" },
    frontmostIsSystemAgent: false,
    frontmostIsFullscreen: false,
    runningMeetingApps: [],
    ...overrides,
  };
}

const ZOOM_HINT = { bundleId: "us.zoom.xos", name: "zoom.us", isFrontmost: false };

// ---------------------------------------------------------------------------
// 1. 免打扰时段解析与判定
// ---------------------------------------------------------------------------

test("第3轮｜parseQuietTimeToMinutes：严格解析 HH:MM，非法格式返回 null", () => {
  assert.equal(parseQuietTimeToMinutes("00:00"), 0);
  assert.equal(parseQuietTimeToMinutes("08:05"), 485);
  assert.equal(parseQuietTimeToMinutes("23:59"), 1439);
  for (const bad of ["24:00", "7:30", "12:60", "ab:cd", "", "12-30", "12:3", null, undefined, 1230]) {
    assert.equal(parseQuietTimeToMinutes(bad), null, `应拒绝非法值：${String(bad)}`);
  }
});

test("第3轮｜isInQuietHours：当日时段左闭右开、跨午夜时段与非法输入防御", () => {
  // 当日时段 [12:00, 14:00)
  assert.equal(isInQuietHours("12:00", "14:00", localAt(11, 59)), false);
  assert.equal(isInQuietHours("12:00", "14:00", localAt(12, 0)), true);
  assert.equal(isInQuietHours("12:00", "14:00", localAt(13, 59)), true);
  assert.equal(isInQuietHours("12:00", "14:00", localAt(14, 0)), false);

  // 跨午夜时段 22:30 ～ 08:00
  assert.equal(isInQuietHours("22:30", "08:00", localAt(22, 29)), false);
  assert.equal(isInQuietHours("22:30", "08:00", localAt(22, 30)), true);
  assert.equal(isInQuietHours("22:30", "08:00", localAt(0, 0)), true);
  assert.equal(isInQuietHours("22:30", "08:00", localAt(7, 59)), true);
  assert.equal(isInQuietHours("22:30", "08:00", localAt(8, 0)), false);
  assert.equal(isInQuietHours("22:30", "08:00", new Date(localAt(3, 0))), true);

  // 起止相同或非法时安全返回 false
  assert.equal(isInQuietHours("09:00", "09:00", localAt(9, 0)), false);
  assert.equal(isInQuietHours("25:00", "08:00", localAt(23, 0)), false);
  assert.equal(isInQuietHours("22:30", "bad", localAt(23, 0)), false);
  assert.equal(isInQuietHours(null, undefined, localAt(23, 0)), false);
});

// ---------------------------------------------------------------------------
// 2. 场景守卫五大防线优先级
// ---------------------------------------------------------------------------

test("第3轮｜evaluateSceneGuard：锁屏 > 系统弹窗 > 全屏 > 会议软件 > 免打扰时段", () => {
  const config = {
    ...DEFAULT_CONFIG,
    quietHoursEnabled: true,
    quietHoursStart: "22:30",
    quietHoursEnd: "08:00",
  };
  const now = localAt(23, 0);
  const all = makeScene({
    screenLocked: true,
    frontmostIsSystemAgent: true,
    frontmostIsFullscreen: true,
    frontmostApp: { pid: 7, bundleId: "com.apple.iWork.Keynote", name: "Keynote" },
    runningMeetingApps: [ZOOM_HINT],
  });

  let d = evaluateSceneGuard({ scene: all, config, now });
  assert.deepEqual(d, {
    allowed: false,
    blockedReason: "screen_locked",
    detail: "系统处于锁屏或屏保状态，已静默暂缓",
  });

  d = evaluateSceneGuard({ scene: { ...all, screenLocked: false, screensaverActive: true }, config, now });
  assert.equal(d.blockedReason, "screen_locked");

  d = evaluateSceneGuard({ scene: { ...all, screenLocked: false }, config, now });
  assert.equal(d.blockedReason, "system_dialog");
  assert.equal(d.detail, "检测到系统安全认证或系统浮窗，已暂缓避免打断");

  d = evaluateSceneGuard({
    scene: { ...all, screenLocked: false, frontmostIsSystemAgent: false },
    config,
    now,
  });
  assert.equal(d.blockedReason, "fullscreen_app");
  assert.equal(d.detail, "主屏正在全屏运行《Keynote》，已防社死暂缓");

  d = evaluateSceneGuard({
    scene: { ...all, screenLocked: false, frontmostIsSystemAgent: false, frontmostIsFullscreen: false },
    config,
    now,
  });
  assert.equal(d.blockedReason, "meeting_app");
  assert.equal(d.detail, "检测到会议或录屏软件《zoom.us》，已防社死暂缓");

  d = evaluateSceneGuard({ scene: makeScene(), config, now });
  assert.equal(d.blockedReason, "quiet_hours");
  assert.equal(d.detail, "处于免打扰时段（22:30–08:00），已静默暂缓");

  d = evaluateSceneGuard({ scene: makeScene(), config, now: localAt(10, 0) });
  assert.deepEqual(d, { allowed: true, blockedReason: null, detail: "场景安全，可正常呈报" });

  // 无场景数据（非 macOS / 老桥接）时仅受免打扰时段约束
  assert.equal(evaluateSceneGuard({ scene: null, config, now }).blockedReason, "quiet_hours");
  assert.equal(evaluateSceneGuard({ scene: null, config: DEFAULT_CONFIG, now }).allowed, true);
});

test("第3轮｜evaluateSceneGuard：自定义名单大小写不敏感匹配，开关关闭后放行", () => {
  assert.ok(DEFAULT_BLOCKED_APP_PATTERNS.includes("us.zoom.xos"));
  assert.ok(DEFAULT_BLOCKED_APP_PATTERNS.includes("com.tencent.meeting"));

  // 前台应用按名称命中自定义特征
  const slackScene = makeScene({ frontmostApp: { pid: 9, bundleId: "com.tinyspeck.slackmacgap", name: "Slack" } });
  const custom = { ...DEFAULT_CONFIG, blockedAppPatterns: ["SLACK"] };
  const hit = evaluateSceneGuard({ scene: slackScene, config: custom });
  assert.equal(hit.blockedReason, "meeting_app");
  assert.match(hit.detail, /《Slack》/);

  // 自定义名单不含 zoom 时，后台 Zoom 不再拦截
  const zoomScene = makeScene({ runningMeetingApps: [ZOOM_HINT] });
  assert.equal(evaluateSceneGuard({ scene: zoomScene, config: custom }).allowed, true);
  assert.equal(evaluateSceneGuard({ scene: zoomScene, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 腾讯会议按 bundleId 子串命中
  const wemeet = makeScene({
    frontmostApp: { pid: 11, bundleId: "com.tencent.meeting", name: "腾讯会议" },
  });
  assert.equal(evaluateSceneGuard({ scene: wemeet, config: DEFAULT_CONFIG }).detail, "检测到会议或录屏软件《腾讯会议》，已防社死暂缓");

  // 全部开关关闭后一律放行
  const off = {
    ...DEFAULT_CONFIG,
    avoidWhenLocked: false,
    avoidWhenFullscreen: false,
    avoidMeetingApps: false,
    quietHoursEnabled: false,
  };
  const worst = makeScene({
    screenLocked: true,
    screensaverActive: true,
    frontmostIsSystemAgent: true,
    frontmostIsFullscreen: true,
    runningMeetingApps: [ZOOM_HINT],
  });
  assert.equal(evaluateSceneGuard({ scene: worst, config: off }).allowed, true);
});

test("第3轮｜normalizeConfig：防社死配置项严格校验与回退", () => {
  const def = normalizeConfig({});
  assert.equal(def.avoidWhenLocked, true);
  assert.equal(def.avoidWhenFullscreen, true);
  assert.equal(def.avoidMeetingApps, true);
  assert.equal(def.quietHoursEnabled, false);
  assert.equal(def.quietHoursStart, "22:30");
  assert.equal(def.quietHoursEnd, "08:00");
  assert.deepEqual(def.blockedAppPatterns, [...DEFAULT_BLOCKED_APP_PATTERNS]);

  const many = Array.from({ length: 50 }, (_, i) => `app.${i}`);
  const cfg = normalizeConfig({
    avoidWhenLocked: "no",
    avoidMeetingApps: false,
    quietHoursEnabled: true,
    quietHoursStart: "25:00",
    quietHoursEnd: " 07:15 ",
    blockedAppPatterns: ["  Zoom ", "zoom", "", 42, null, ...many],
  });
  assert.equal(cfg.avoidWhenLocked, true);
  assert.equal(cfg.avoidMeetingApps, false);
  assert.equal(cfg.quietHoursEnabled, true);
  assert.equal(cfg.quietHoursStart, "22:30");
  assert.equal(cfg.quietHoursEnd, "07:15");
  assert.equal(cfg.blockedAppPatterns.length, 30);
  assert.equal(cfg.blockedAppPatterns[0], "Zoom");
  assert.equal(cfg.blockedAppPatterns[1], "app.0");

  assert.deepEqual(normalizeConfig({ blockedAppPatterns: "zoom" }).blockedAppPatterns, [
    ...DEFAULT_BLOCKED_APP_PATTERNS,
  ]);
});

// ---------------------------------------------------------------------------
// 3. 状态机联动：禁区拦截与解除后自动补呈报
// ---------------------------------------------------------------------------

test("第3轮｜状态机：会议/全屏禁区内 100% 拦截并写入暂避原因，解除后自动补发 summon_window", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000 });
  sm.pinSession("s1", { title: "主力线程" }, 1000);
  sm.handleSessionEvent("s1", { type: "turn/end", data: { reason: "completed" } }, {}, 2000);
  assert.equal(sm.getSessionPhase("s1"), "waiting_idle");

  const cfg = sm.getConfig();
  const meetingDecision = evaluateSceneGuard({
    scene: makeScene({ runningMeetingApps: [ZOOM_HINT] }),
    config: cfg,
  });
  assert.equal(meetingDecision.allowed, false);

  // 即使键鼠早已停手，也绝不弹窗
  for (let i = 0; i < 5; i += 1) {
    const effects = sm.evaluateTick({ idleMs: 60_000, sceneDecision: meetingDecision, now: 3000 + i * 400 });
    assert.deepEqual(effects, []);
  }
  let snap = sm.getSnapshot(6000);
  assert.equal(sm.getSessionPhase("s1"), "waiting_idle");
  assert.equal(snap.pinnedSessions[0].deferredReason, "meeting_app");
  assert.equal(snap.pinnedSessions[0].deferredDetail, meetingDecision.detail);
  assert.equal(snap.pinnedSessions[0].previewActive, false);
  assert.equal(snap.deferredSessions.length, 1);
  assert.equal(snap.activeSummonedSessionId, null);

  // 切换为全屏禁区：原因随之更新
  const fullscreenDecision = evaluateSceneGuard({
    scene: makeScene({
      frontmostIsFullscreen: true,
      frontmostApp: { pid: 3, bundleId: "com.apple.QuickTimePlayerX", name: "QuickTime Player" },
    }),
    config: cfg,
  });
  assert.deepEqual(sm.evaluateTick({ idleMs: 60_000, sceneDecision: fullscreenDecision, now: 7000 }), []);
  snap = sm.getSnapshot(7000);
  assert.equal(snap.pinnedSessions[0].deferredReason, "fullscreen_app");

  // 禁区解除但用户仍在操作：清除暂避标记，进入预告，不弹窗
  const safe = evaluateSceneGuard({ scene: makeScene(), config: cfg });
  assert.deepEqual(sm.evaluateTick({ idleMs: 100, sceneDecision: safe, now: 8000 }), []);
  snap = sm.getSnapshot(8000);
  assert.equal(snap.pinnedSessions[0].deferredReason, null);
  assert.equal(snap.pinnedSessions[0].deferredDetail, null);
  assert.equal(snap.pinnedSessions[0].previewActive, true);
  assert.equal(snap.deferredSessions.length, 0);

  // 停手达标：自动补呈报
  const effects = sm.evaluateTick({ idleMs: 2500, sceneDecision: safe, now: 8400 });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].type, "summon_window");
  assert.equal(effects[0].sessionId, "s1");
  assert.equal(sm.getSessionPhase("s1"), "summoned");
});

test("第3轮｜状态机：未传 sceneDecision 时保持原有停手缓冲行为（向后兼容）", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000 });
  sm.pinSession("s1", { title: "线程" }, 1000);
  sm.handleSessionEvent("s1", { type: "turn/end", data: { reason: "completed" } }, {}, 2000);
  assert.deepEqual(sm.evaluateTick({ idleMs: 500, now: 2500 }), []);
  const effects = sm.evaluateTick({ idleMs: 3000, now: 3000 });
  assert.equal(effects[0]?.type, "summon_window");
});

// ---------------------------------------------------------------------------
// 4. 原生桥封装：probeTick / sceneCheck
// ---------------------------------------------------------------------------

test("第3轮｜window-bridge：probeTick/sceneCheck 子命令参数正确，非 macOS 与缺二进制安全降级", async () => {
  const calls = [];
  const bridge = createWindowBridge({
    platform: "darwin",
    binaryPath: "/fake/bridge",
    existsSyncImpl: () => true,
    execFileImpl: async (file, args) => {
      calls.push(args);
      if (args[0] === "probe-tick") {
        return {
          stdout: `${JSON.stringify({ ok: true, idleMs: 1234, scene: makeScene({ screenLocked: true }) })}\n`,
        };
      }
      return { stdout: `${JSON.stringify({ ok: true, scene: makeScene() })}\n` };
    },
  });

  const tick = await bridge.probeTick({ pid: 42 });
  assert.deepEqual(calls[0], ["probe-tick", "--pid", "42"]);
  assert.equal(tick.ok, true);
  assert.equal(tick.idleMs, 1234);
  assert.equal(tick.scene.screenLocked, true);

  const scene = await bridge.sceneCheck();
  assert.deepEqual(calls[1], ["scene-check"]);
  assert.equal(scene.ok, true);
  assert.equal(scene.scene.frontmostApp.name, "Safari");

  const linux = createWindowBridge({ platform: "linux" });
  const linuxTick = await linux.probeTick();
  assert.equal(linuxTick.ok, false);
  assert.equal(linuxTick.supported, false);
  assert.equal(linuxTick.scene, null);
  assert.equal((await linux.sceneCheck()).scene, null);

  const missing = createWindowBridge({ platform: "darwin", existsSyncImpl: () => false });
  const missingTick = await missing.probeTick();
  assert.equal(missingTick.ok, false);
  assert.equal(missingTick.binaryMissing, true);
  assert.equal(missingTick.scene, null);
});

// ---------------------------------------------------------------------------
// 5. Host 控制器集成：probeTick + SSE 实时广播 + 老桥接兼容
// ---------------------------------------------------------------------------

function createFakeSseClient() {
  const writes = [];
  const req = {
    destroyed: false,
    on() {},
    off() {},
  };
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code) {
      this.statusCode = code;
      this.headersSent = true;
    },
    flushHeaders() {},
    write(chunk) {
      writes.push(String(chunk));
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    on() {},
    off() {},
  };
  return { req, res, writes };
}

function parseSseFrames(writes) {
  const frames = [];
  for (const chunk of writes) {
    const dataLine = chunk.split("\n").find((line) => line.startsWith("data: "));
    if (!dataLine) continue;
    try {
      frames.push(JSON.parse(dataLine.slice(6)));
    } catch {
      // 忽略心跳等非 JSON 帧
    }
  }
  return frames;
}

function createMockBridge({ withProbeTick = true, getScene = () => makeScene() } = {}) {
  const calls = { probeTick: 0, idleMs: 0, summon: 0, returnWindow: 0, status: 0 };
  const bridge = {
    async status() {
      calls.status += 1;
      return { ok: true, supported: true, mode: "dual", displayCount: 2, accessibilityTrusted: true };
    },
    async idleMs() {
      calls.idleMs += 1;
      return { ok: true, idleMs: 9000 };
    },
    async summon() {
      calls.summon += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      calls.returnWindow += 1;
      return { ok: true };
    },
    async requestAccessibility() {
      return { ok: true, accessibilityTrusted: true };
    },
  };
  if (withProbeTick) {
    bridge.probeTick = async () => {
      calls.probeTick += 1;
      return { ok: true, idleMs: 9000, scene: getScene() };
    };
  }
  return { bridge, calls };
}

function triggerTurnEnd(controller, sessionId) {
  controller.onSessionEvent(
    { header: { id: sessionId, title: "主力线程" } },
    { type: "turn/end", data: { reason: "completed" } },
  );
}

test("第3轮｜Host：会议中拦截 + SSE 广播暂避状态，会议结束自动补呈报", async () => {
  let inMeeting = true;
  const { bridge, calls } = createMockBridge({
    getScene: () =>
      makeScene({ runningMeetingApps: inMeeting ? [ZOOM_HINT] : [] }),
  });
  let clock = localAt(10, 0);
  const controller = createFocusSummonController(
    {},
    { bridge, stateFile: null, now: () => clock, sseThrottleMs: 0, config: { previewLeadMs: 0 } },
  );

  try {
    const sse = createFakeSseClient();
    await controller.handleEventsRequest(sse.req, sse.res);
    assert.equal(sse.res.statusCode, 200);

    controller.stateMachine.pinSession("s1", { title: "主力线程" }, clock);
    triggerTurnEnd(controller, "s1");
    assert.equal(controller.stateMachine.getSessionPhase("s1"), "waiting_idle");

    clock += 400;
    await controller.runSchedulerTick();
    assert.ok(calls.probeTick >= 1, "应优先调用合并探针 probeTick");
    assert.equal(calls.idleMs, 0, "提供 probeTick 时不应再单独调用 idleMs");
    assert.equal(calls.summon, 0, "会议中绝不弹窗");
    assert.equal(controller.stateMachine.getSessionPhase("s1"), "waiting_idle");

    const blockedSnap = controller.stateMachine.getSnapshot(clock);
    assert.equal(blockedSnap.deferredSessions.length, 1);
    assert.equal(blockedSnap.deferredSessions[0].deferredReason, "meeting_app");

    let frames = parseSseFrames(sse.writes);
    const blockedFrame = frames[frames.length - 1];
    assert.equal(blockedFrame.sceneGuard.allowed, false);
    assert.equal(blockedFrame.sceneGuard.blockedReason, "meeting_app");
    assert.match(blockedFrame.sceneGuard.detail, /zoom\.us/);
    assert.equal(blockedFrame.state.deferredSessions[0].sessionId, "s1");
    assert.equal(controller.getSceneGuardState().blockedReason, "meeting_app");

    // 场景未变时不重复广播
    const frameCountBefore = parseSseFrames(sse.writes).length;
    clock += 400;
    await controller.runSchedulerTick();
    assert.equal(parseSseFrames(sse.writes).length, frameCountBefore);
    assert.equal(calls.summon, 0);

    // 会议结束：下一次达标 tick 自动补呈报
    inMeeting = false;
    clock += 400;
    await controller.runSchedulerTick();
    assert.equal(calls.summon, 1, "会议结束后应自动补发呈报");
    assert.equal(controller.stateMachine.getSessionPhase("s1"), "summoned");

    frames = parseSseFrames(sse.writes);
    const recovered = frames.find((f, idx) => idx >= frameCountBefore && f.sceneGuard?.allowed === true);
    assert.ok(recovered, "SSE 应实时广播场景恢复安全");
    assert.equal(recovered.sceneGuard.blockedReason, null);
    const finalState = controller.stateMachine.getSnapshot(clock);
    assert.equal(finalState.pinnedSessions[0].deferredReason, null);
  } finally {
    controller.cleanup();
  }
});

test("第3轮｜Host：老版 mock bridge 无 probeTick 时平滑回退 idleMs，行为与第2轮一致", async () => {
  const { bridge, calls } = createMockBridge({ withProbeTick: false });
  let clock = localAt(10, 0);
  const controller = createFocusSummonController(
    {},
    { bridge, stateFile: null, now: () => clock, sseThrottleMs: 0, config: { previewLeadMs: 0 } },
  );
  try {
    controller.stateMachine.pinSession("s1", { title: "线程" }, clock);
    triggerTurnEnd(controller, "s1");
    clock += 400;
    await controller.runSchedulerTick();
    assert.ok(calls.idleMs >= 1);
    assert.equal(calls.probeTick, 0);
    assert.equal(calls.summon, 1);
    assert.equal(controller.stateMachine.getSessionPhase("s1"), "summoned");
  } finally {
    controller.cleanup();
  }
});

test("第3轮｜Host：免打扰时段即使无原生场景数据也静默暂缓，配置关闭后立即补呈报", async () => {
  const { bridge, calls } = createMockBridge({ withProbeTick: false });
  let clock = localAt(23, 15);
  const controller = createFocusSummonController(
    {},
    {
      bridge,
      stateFile: null,
      now: () => clock,
      sseThrottleMs: 0,
      config: { quietHoursEnabled: true, quietHoursStart: "22:30", quietHoursEnd: "08:00", previewLeadMs: 0 },
    },
  );
  try {
    controller.stateMachine.pinSession("s1", { title: "线程" }, clock);
    triggerTurnEnd(controller, "s1");
    clock += 400;
    await controller.runSchedulerTick();
    assert.equal(calls.summon, 0);
    const snap = controller.stateMachine.getSnapshot(clock);
    assert.equal(snap.pinnedSessions[0].deferredReason, "quiet_hours");

    controller.stateMachine.updateConfig({ quietHoursEnabled: false });
    clock += 400;
    await controller.runSchedulerTick();
    assert.equal(calls.summon, 1);
  } finally {
    controller.cleanup();
  }
});
