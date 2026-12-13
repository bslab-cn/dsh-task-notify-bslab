import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { evaluateSceneGuard } from "../lib/scene-guard.js";
import { DEFAULT_CONFIG, createFocusSummonStateMachine } from "../lib/state-machine.js";
import { clampSceneBypassMinutes, resolveSchedulerPlan } from "../lib/host-helpers.js";
import { createFocusSummonController } from "../index.js";

const TURN_END = { type: "turn/end", data: { reason: { kind: "completed" } } };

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

function makeJsonReq(method, url, payload = null) {
  const raw = payload === null ? "" : JSON.stringify(payload);
  const req = Readable.from(raw ? [raw] : []);
  req.method = method;
  req.url = url;
  req.headers = {
    "content-type": "application/json",
    origin: "http://127.0.0.1:1420",
  };
  return req;
}

function makeMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk = "") {
      this.body = String(chunk);
      this.writableEnded = true;
    },
    json() {
      return JSON.parse(this.body || "{}");
    },
  };
}

function createHarness({
  stateFile = null,
  startNow = localAt(14, 0),
  config = {},
  getScene = () => makeScene(),
  getIdleMs = () => 5000,
  getWindow = () => ({
    mode: "dual",
    displayCount: 2,
    dshRunning: true,
    dshHasWindow: true,
    dshOnPrimary: false,
    dshIsFrontmost: false,
  }),
  probeOk = true,
} = {}) {
  let now = startNow;
  const calls = {
    probeTick: 0,
    idleMs: 0,
    summon: 0,
    returnWindow: 0,
  };
  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      calls.probeTick += 1;
      if (!probeOk) {
        return { ok: false, error: "timeout" };
      }
      return {
        ok: true,
        idleMs: getIdleMs(),
        accessibilityTrusted: true,
        scene: getScene(),
        window: getWindow(),
      };
    },
    async idleMs() {
      calls.idleMs += 1;
      return { ok: true, idleMs: getIdleMs() };
    },
    async summon() {
      calls.summon += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      calls.returnWindow += 1;
      return { ok: true, mode: "dual" };
    },
  };

  const ctrl = createFocusSummonController(
    {
      on: () => () => {},
    },
    {
      stateFile,
      bridge,
      now: () => now,
      persistDebounceMs: 5,
      urgentPersistDelayMs: 0,
      sseThrottleMs: 0,
      config: {
        idleGuardMs: 2000,
        enableNativeHud: false,
        ...config,
      },
    },
  );

  return {
    ctrl,
    calls,
    getNow: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
    setNow(ts) {
      now = ts;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. 活跃会议 / 投屏精准识别与后台挂机安全放行
// ---------------------------------------------------------------------------

test("R12 P0-3｜活跃会议精准识别：后台隐藏/最小化/单大厅挂机放行，前台/悬浮条/辅助进程/多窗/纯录屏精准拦截", () => {
  // Teams 后台隐藏
  const teamsHidden = makeScene({
    runningMeetingApps: [
      {
        bundleId: "com.microsoft.teams2",
        name: "Microsoft Teams",
        isFrontmost: false,
        isHidden: true,
        onScreenWindowCount: 2,
        hasFloatingOverlay: false,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: teamsHidden, config: DEFAULT_CONFIG }).allowed, true);

  // 腾讯会议单大厅后台闲置
  const wemeetLobby = makeScene({
    runningMeetingApps: [
      {
        bundleId: "com.tencent.meeting",
        name: "腾讯会议",
        isFrontmost: false,
        isHidden: false,
        onScreenWindowCount: 1,
        hasFloatingOverlay: false,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: wemeetLobby, config: DEFAULT_CONFIG }).allowed, true);

  // 最小化（0 个在屏窗口）
  const zoomMinimized = makeScene({
    runningMeetingApps: [
      {
        bundleId: "us.zoom.xos",
        name: "zoom.us",
        isFrontmost: false,
        isHidden: false,
        onScreenWindowCount: 0,
        hasFloatingOverlay: false,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: zoomMinimized, config: DEFAULT_CONFIG }).allowed, true);

  // 前台开会 -> 拦截
  const teamsFront = makeScene({
    runningMeetingApps: [
      {
        bundleId: "com.microsoft.teams2",
        name: "Microsoft Teams",
        isFrontmost: true,
        isHidden: false,
        onScreenWindowCount: 1,
        hasFloatingOverlay: false,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: teamsFront, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 出现屏幕共享悬浮条 -> 拦截
  const zoomOverlay = makeScene({
    runningMeetingApps: [
      {
        bundleId: "us.zoom.xos",
        name: "zoom.us",
        isFrontmost: false,
        isHidden: false,
        onScreenWindowCount: 1,
        hasFloatingOverlay: true,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: zoomOverlay, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 存在独立投屏辅助进程（us.zoom.cpthost）-> 拦截
  const zoomHelper = makeScene({
    runningMeetingApps: [
      {
        bundleId: "us.zoom.xos",
        name: "zoom.us",
        isFrontmost: false,
        isHidden: true,
        onScreenWindowCount: 0,
        hasFloatingOverlay: false,
        hasMeetingHelper: true,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: zoomHelper, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 未隐藏且多在屏窗口（如大厅 + 通话浮窗）-> 拦截
  const wemeetMultiWin = makeScene({
    runningMeetingApps: [
      {
        bundleId: "com.tencent.meeting",
        name: "腾讯会议",
        isFrontmost: false,
        isHidden: false,
        onScreenWindowCount: 2,
        hasFloatingOverlay: false,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: wemeetMultiWin, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 纯录屏软件 OBS / Loom 即使后台单窗仍拦截
  const obsBg = makeScene({
    runningMeetingApps: [
      {
        bundleId: "com.obsproject.obs-studio",
        name: "OBS",
        isFrontmost: false,
        isHidden: false,
        onScreenWindowCount: 1,
        hasFloatingOverlay: false,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: obsBg, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 日常 IM（飞书/钉钉）：日常前台聊天放行；出现投屏悬浮条时拦截
  const larkChat = makeScene({
    frontmostApp: { pid: 222, bundleId: "com.electron.lark", name: "飞书" },
    runningMeetingApps: [],
  });
  assert.equal(evaluateSceneGuard({ scene: larkChat, config: DEFAULT_CONFIG }).allowed, true);

  const larkSharing = makeScene({
    runningMeetingApps: [
      {
        bundleId: "com.electron.lark",
        name: "飞书",
        isFrontmost: false,
        isHidden: false,
        onScreenWindowCount: 1,
        hasFloatingOverlay: true,
        hasMeetingHelper: false,
      },
    ],
  });
  assert.equal(evaluateSceneGuard({ scene: larkSharing, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");

  // 向后兼容旧格式对象（未携带窗口特征扩展字段）
  const legacyHint = makeScene({
    runningMeetingApps: [{ bundleId: "us.zoom.xos", name: "zoom.us", isFrontmost: false }],
  });
  assert.equal(evaluateSceneGuard({ scene: legacyHint, config: DEFAULT_CONFIG }).blockedReason, "meeting_app");
});

test("R12 P0-3｜Swift 原生桥源码红线：使用 CGWindowListCopyWindowInfo 且绝不读取 kCGWindowName", () => {
  const swiftSrc = fs.readFileSync(
    fileURLToPath(new URL("../native/macos-window-bridge.swift", import.meta.url)),
    "utf8",
  );
  assert.ok(swiftSrc.includes("CGWindowListCopyWindowInfo"), "必须调用 CGWindowListCopyWindowInfo");
  assert.ok(swiftSrc.includes(".optionOnScreenOnly"), "必须限定在屏窗口");
  assert.ok(swiftSrc.includes("us.zoom.cpthost"), "必须支持识别独立投屏辅助进程");
  const codeOnly = swiftSrc
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.equal(
    codeOnly.includes("kCGWindowName"),
    false,
    "严禁在代码中读取 kCGWindowName 以免触发系统录屏隐私权限弹窗",
  );
});

// ---------------------------------------------------------------------------
// 2. bypassNonLockGuards 与 Host bypassScene / clearSceneBypass
// ---------------------------------------------------------------------------

test("R12 P0-3｜evaluateSceneGuard bypassNonLockGuards：放行会议/全屏/免打扰，绝不绕过锁屏与系统弹窗", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    quietHoursEnabled: true,
    quietHoursStart: "22:30",
    quietHoursEnd: "08:00",
  };
  const nightNow = localAt(23, 30);

  const meetingAndFullscreen = makeScene({
    frontmostIsFullscreen: true,
    frontmostApp: { pid: 10, bundleId: "com.apple.iWork.Keynote", name: "Keynote" },
    runningMeetingApps: [{ bundleId: "us.zoom.xos", name: "Zoom", isFrontmost: true, onScreenWindowCount: 1, hasFloatingOverlay: true, hasMeetingHelper: false, isHidden: false }],
  });
  assert.equal(evaluateSceneGuard({ scene: meetingAndFullscreen, config: cfg, now: nightNow }).blockedReason, "fullscreen_app");
  assert.deepEqual(
    evaluateSceneGuard({ scene: meetingAndFullscreen, config: cfg, now: nightNow, bypassNonLockGuards: true }),
    { allowed: true, blockedReason: null, detail: "场景安全，可正常呈报" },
  );

  // 锁屏与系统安全弹窗绝不可绕过
  assert.equal(
    evaluateSceneGuard({
      scene: { ...meetingAndFullscreen, screenLocked: true },
      config: cfg,
      now: nightNow,
      bypassNonLockGuards: true,
    }).blockedReason,
    "screen_locked",
  );
  assert.equal(
    evaluateSceneGuard({
      scene: { ...meetingAndFullscreen, frontmostIsSystemAgent: true },
      config: cfg,
      now: nightNow,
      bypassNonLockGuards: true,
    }).blockedReason,
    "system_dialog",
  );
  assert.equal(
    evaluateSceneGuard({
      scene: null,
      config: cfg,
      now: nightNow,
      probeFailed: true,
      bypassNonLockGuards: true,
    }).blockedReason,
    "probe_failed",
  );
});

test("R12 P0-3｜Host 临时放行 bypassScene：不落盘、立即补呈报、锁屏仍拦截、clearSceneBypass 恢复", async () => {
  assert.equal(clampSceneBypassMinutes(undefined), 60);
  assert.equal(clampSceneBypassMinutes(0), 1);
  assert.equal(clampSceneBypassMinutes(9999), 720);
  assert.equal(clampSceneBypassMinutes(30), 30);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r12-p03-"));
  const stateFile = path.join(tmpDir, "state.json");
  let currentScene = makeScene({
    runningMeetingApps: [
      {
        bundleId: "us.zoom.xos",
        name: "Zoom",
        isFrontmost: true,
        isHidden: false,
        onScreenWindowCount: 1,
        hasFloatingOverlay: true,
        hasMeetingHelper: false,
      },
    ],
  });
  const h = createHarness({
    stateFile,
    getScene: () => currentScene,
  });

  try {
    h.ctrl.stateMachine.pinSession("s1", { title: "重要审批" }, h.getNow());
    h.ctrl.onSessionEvent({ header: { id: "s1" } }, TURN_END);
    await h.ctrl.runSchedulerTick();

    assert.equal(h.calls.summon, 0);
    assert.equal(h.ctrl.stateMachine.getSessionPhase("s1"), "waiting_idle");
    assert.equal(h.ctrl.getSchedulerMode(), "waiting_deferred");

    // 锁屏下即便点临时放行也绝不拉窗
    currentScene = { ...currentScene, screenLocked: true };
    const lockRes = makeMockRes();
    await h.ctrl.handleActionRequest(
      makeJsonReq("POST", "/plugins/focus-summon/action", { action: "bypassScene", minutes: 60 }),
      lockRes,
    );
    assert.equal(lockRes.statusCode, 200);
    assert.equal(h.calls.summon, 0, "锁屏状态下绝不因临时放行拉窗");
    assert.equal(h.ctrl.stateMachine.getSnapshot(h.getNow()).pinnedSessions[0].deferredReason, "screen_locked");

    // 先取消放行，恢复到单纯会议暂避，再点击「🔓 临时放行 60m」立即补呈报
    currentScene = { ...currentScene, screenLocked: false };
    const clearRes = makeMockRes();
    await h.ctrl.handleActionRequest(
      makeJsonReq("POST", "/plugins/focus-summon/action", { action: "clearSceneBypass" }),
      clearRes,
    );
    assert.equal(clearRes.json().sceneBypassUntil, null);
    assert.equal(h.calls.summon, 0);

    const bypassRes = makeMockRes();
    await h.ctrl.handleActionRequest(
      makeJsonReq("POST", "/plugins/focus-summon/action", { action: "bypass-scene" }),
      bypassRes,
    );
    const bypassPayload = bypassRes.json();
    assert.equal(bypassPayload.ok, true);
    assert.equal(bypassPayload.action, "bypassScene");
    assert.equal(bypassPayload.sceneBypassUntil, h.getNow() + 60 * 60_000);
    assert.equal(h.calls.summon, 1, "放行后应立即触发补呈报");
    assert.equal(h.ctrl.stateMachine.getSessionPhase("s1"), "summoned");

    // 验证 /state 透出 sceneBypassUntil，且 state.json 不落盘 sceneBypassUntil
    const stateRes = makeMockRes();
    await h.ctrl.handleStateRequest(makeJsonReq("GET", "/plugins/focus-summon/state"), stateRes);
    assert.equal(stateRes.json().sceneBypassUntil, h.getNow() + 60 * 60_000);

    h.ctrl.flushPersistSync();
    const persistedRaw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal("sceneBypassUntil" in persistedRaw, false, "临时放行不得写入磁盘持久化");
  } finally {
    h.ctrl.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. 五档自适应调度器：quiet_sleep 0 原生探针、waiting_deferred 3000ms、higher_priority_active 0 轮询
// ---------------------------------------------------------------------------

test("R12 P0-3｜免打扰 quiet_sleep：15s 纯 JS 时钟检查，bridge.probeTick 调用次数为 0", async () => {
  const h = createHarness({
    startNow: localAt(23, 30),
    config: {
      quietHoursEnabled: true,
      quietHoursStart: "22:30",
      quietHoursEnd: "08:00",
    },
  });

  try {
    h.ctrl.stateMachine.pinSession("s-night", { title: "夜间任务" }, h.getNow());
    h.ctrl.onSessionEvent({ header: { id: "s-night" } }, TURN_END);

    assert.equal(h.ctrl.getSchedulerMode(), "quiet_sleep");
    await h.ctrl.runSchedulerTick();
    await h.ctrl.runSchedulerTick();

    assert.equal(h.calls.probeTick, 0, "免打扰期间 bridge.probeTick 调用次数必须为 0");
    assert.equal(h.calls.idleMs, 0);
    assert.equal(h.calls.summon, 0);
    assert.equal(h.ctrl.stateMachine.getSnapshot(h.getNow()).pinnedSessions[0].deferredReason, "quiet_hours");
    assert.equal(h.ctrl.getSchedulerMode(), "quiet_sleep");

    const plan = resolveSchedulerPlan({
      cfg: h.ctrl.stateMachine.getConfig(),
      work: h.ctrl.stateMachine.hasPendingWork(h.getNow()),
      now: h.getNow(),
      sceneBypassUntil: null,
      lastSceneDecision: h.ctrl.getSceneGuardState(),
      reconcileCandidate: null,
    });
    assert.deepEqual(plan, { mode: "quiet_sleep", intervalMs: 15_000 });

    // 临时放行后退出 quiet_sleep 并立即补呈报
    const bypassRes = makeMockRes();
    await h.ctrl.handleActionRequest(
      makeJsonReq("POST", "/plugins/focus-summon/action", { action: "bypassScene", minutes: 60 }),
      bypassRes,
    );
    assert.equal(h.calls.probeTick, 1);
    assert.equal(h.calls.summon, 1);
  } finally {
    h.ctrl.cleanup();
  }
});

test("R12 P0-3｜暂避态自动退避 waiting_deferred（3000ms）及探测失败退避，恢复后切回 waiting（400ms）", async () => {
  let probeOk = true;
  let idleMs = 5000;
  let scene = makeScene({ frontmostIsFullscreen: true });

  const h = createHarness({
    getScene: () => scene,
    getIdleMs: () => idleMs,
    getWindow: () => ({
      mode: "dual",
      displayCount: 2,
      dshRunning: true,
      dshHasWindow: true,
      dshOnPrimary: false,
      dshIsFrontmost: false,
    }),
  });
  h.ctrl.bridge.probeTick = async () => {
    h.calls.probeTick += 1;
    if (!probeOk) return { ok: false, error: "timeout" };
    return {
      ok: true,
      idleMs,
      accessibilityTrusted: true,
      scene,
      window: { mode: "dual", displayCount: 2, dshOnPrimary: false, dshIsFrontmost: false },
    };
  };

  try {
    h.ctrl.stateMachine.pinSession("s-def", { title: "全屏避让测试" }, h.getNow());
    h.ctrl.onSessionEvent({ header: { id: "s-def" } }, TURN_END);
    assert.equal(h.ctrl.getSchedulerMode(), "waiting");

    await h.ctrl.runSchedulerTick();
    assert.equal(h.ctrl.getSchedulerMode(), "waiting_deferred");
    const defPlan = resolveSchedulerPlan({
      cfg: h.ctrl.stateMachine.getConfig(),
      work: h.ctrl.stateMachine.hasPendingWork(h.getNow()),
      now: h.getNow(),
      sceneBypassUntil: null,
      lastSceneDecision: h.ctrl.getSceneGuardState(),
      reconcileCandidate: null,
    });
    assert.deepEqual(defPlan, { mode: "waiting_deferred", intervalMs: 3000 });

    // 探针失败也保持 waiting_deferred
    scene = makeScene();
    probeOk = false;
    await h.ctrl.runSchedulerTick();
    assert.equal(h.ctrl.getSchedulerMode(), "waiting_deferred");
    assert.equal(h.ctrl.stateMachine.getSnapshot(h.getNow()).pinnedSessions[0].deferredReason, "probe_failed");

    // 场景恢复但用户正在打字：升频回 waiting (400ms)
    probeOk = true;
    idleMs = 200;
    await h.ctrl.runSchedulerTick();
    assert.equal(h.ctrl.getSchedulerMode(), "waiting");
  } finally {
    h.ctrl.cleanup();
  }
});

test("R12 P0-3｜higher_priority_active 0 轮询：高优线程活跃时低优等待项切入 off，高优退回后立即唤醒", async () => {
  const h = createHarness({
    getWindow: () => ({
      mode: "dual",
      displayCount: 2,
      dshRunning: true,
      dshHasWindow: true,
      dshOnPrimary: true,
      dshIsFrontmost: true,
    }),
  });

  try {
    // 高优线程 A 在主屏亲盯态下进入 summoned（无需 reconcile 轮询）
    h.ctrl.stateMachine.pinSession("high", { title: "高优", priority: 90 }, h.getNow());
    h.ctrl.onSessionEvent({ header: { id: "high" } }, TURN_END);
    await h.ctrl.runSchedulerTick();
    assert.equal(h.ctrl.stateMachine.getSessionPhase("high"), "summoned");
    assert.equal(h.ctrl.getSchedulerMode(), "off");

    // 低优线程 B（开启 blockWhenHigherActive）完工进入 waiting_idle
    h.ctrl.stateMachine.pinSession(
      "low",
      { title: "低优", priority: 20, blockWhenHigherActive: true },
      h.getNow(),
    );
    h.ctrl.onSessionEvent({ header: { id: "low" } }, TURN_END);

    const work = h.ctrl.stateMachine.hasPendingWork(h.getNow());
    assert.equal(work.hasWaitingIdle, true);
    assert.equal(work.hasUnblockedWaitingIdle, false);
    assert.equal(h.ctrl.getSchedulerMode(), "off", "仅受高优阻塞等待时必须 0 轮询 (off)");

    // 归档高优线程 A 后，调度器立即从 off 唤醒到 waiting 并补呈报 B
    const archRes = makeMockRes();
    await h.ctrl.handleActionRequest(
      makeJsonReq("POST", "/plugins/focus-summon/action", { action: "archive", sessionId: "high" }),
      archRes,
    );
    assert.equal(h.ctrl.getSchedulerMode(), "waiting");
    await h.ctrl.runSchedulerTick();
    assert.equal(h.ctrl.stateMachine.getSessionPhase("low"), "summoned");
  } finally {
    h.ctrl.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Client UI：临时放行 60m 按钮、剩余时间展示与 🔇 场景暂避不误触发 unpin
// ---------------------------------------------------------------------------

function flattenTree(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) flattenTree(child, out);
    return out;
  }
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) flattenTree(child, out);
  }
  return out;
}

function nodeText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return Array.isArray(node.children) ? node.children.map(nodeText).join("") : "";
}

test("R12 P0-3｜client.js：三处入口提供临时放行 60m 与取消放行，且顶栏🔇暂避徽标绝不触发 unpin", async () => {
  const prevWindow = globalThis.window;
  let registeredDef = null;
  try {
    globalThis.window = {
      __ModuleLoader__: {
        load(def) {
          registeredDef = def;
        },
      },
    };
    await import(`../client.js?t=r12-p03-${Date.now()}`);
    assert.ok(registeredDef);

    let stateSnap = null;
    const fakeReact = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children };
      },
      useState(init) {
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useEffect() {},
    };
    const clientMod = registeredDef.factory((id) => (id === "react" ? fakeReact : null));

    // 纯函数校验
    assert.equal(clientMod.isBypassableSceneReason("meeting_app"), true);
    assert.equal(clientMod.isBypassableSceneReason("fullscreen_app"), true);
    assert.equal(clientMod.isBypassableSceneReason("quiet_hours"), true);
    assert.equal(clientMod.isBypassableSceneReason("screen_locked"), false);
    assert.equal(clientMod.isBypassableSceneReason("system_dialog"), false);
    assert.equal(clientMod.getSceneBypassRemainingMs(Date.now() + 120_000, Date.now()) > 0, true);
    assert.equal(clientMod.formatSceneBypassLabel(60 * 60_000), "60m");

    const deferredPayload = {
      ok: true,
      instanceId: "i1",
      version: 2,
      sceneBypassUntil: null,
      sceneGuard: { allowed: false, blockedReason: "meeting_app", detail: "检测到会议软件" },
      state: {
        pinnedCount: 1,
        activeSummonedSessionId: null,
        activeSession: null,
        summonQueue: [],
        previewSessions: [],
        pinnedSessions: [
          {
            sessionId: "s1",
            title: "待批线程",
            phase: "waiting_idle",
            deferredReason: "meeting_app",
            deferredDetail: "检测到会议软件",
          },
        ],
        config: { ...DEFAULT_CONFIG },
      },
    };

    const fetchCalls = [];
    let storeResponsePayload = deferredPayload;
    const mockFetch = async (url, init = {}) => {
      fetchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        async json() {
          return storeResponsePayload;
        },
      };
    };

    const registered = {};
    const ctx = {
      fetch: mockFetch,
      slots: {
        inject: (_name, fn) => fn(),
        register(meta, component) {
          registered[meta.id] = component;
          return () => {};
        },
      },
    };

    // 通过 store.refresh / store.postAction 驱动 applyPayload 更新 sceneBypassUntil
    const store = clientMod.createClientStore(ctx, { fetch: mockFetch });
    await store.refresh(true);
    assert.equal(store.getState().sceneBypassUntil, null);

    const bypassEndTs = Date.now() + 3600_000;
    storeResponsePayload = { ...deferredPayload, version: 3, sceneBypassUntil: bypassEndTs };
    await store.postAction({ action: "bypassScene", minutes: 60 });
    assert.equal(store.getState().sceneBypassUntil, bypassEndTs);
    store.dispose();

    // 验证实际渲染出的三大插槽组件
    let activeStoreState = {
      snapshot: deferredPayload.state,
      bridge: { supported: true, accessibilityTrusted: true, mode: "dual" },
      hud: { binaryBuilt: true },
      sceneGuard: deferredPayload.sceneGuard,
      sceneBypassUntil: null,
      pendingReturn: null,
      health: null,
      metrics: null,
      doctorReport: null,
      doctorLoading: false,
      overviewOpen: true,
      toast: null,
      loading: false,
      transport: "sse",
      lastVersion: 2,
    };

    // 用可控 mockReact 捕获真实组件调用并替换 useState 返回 activeStoreState
    const uiFetchCalls = [];
    const uiCtx = {
      fetch: async (url, init = {}) => {
        uiFetchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
        return {
          ok: true,
          async json() {
            return { ok: true, version: 3, sceneBypassUntil: null, state: deferredPayload.state };
          },
        };
      },
      slots: {
        inject: (_name, fn) => fn(),
        register(meta, component) {
          registered[meta.id] = component;
          return () => {};
        },
      },
    };

    const uiReact = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children };
      },
      useState(init) {
        const val = typeof init === "function" ? init() : init;
        if (val && typeof val === "object" && "snapshot" in val && "overviewOpen" in val) {
          return [activeStoreState, () => {}];
        }
        return [val, () => {}];
      },
      useEffect() {},
    };
    const uiClientMod = registeredDef.factory((id) => (id === "react" ? uiReact : null));
    const cleanup = uiClientMod.apply(uiCtx);
    try {
      const HeaderComp = registered["dsh-focus-summon-header-pin"];
      const OverlayComp = registered["dsh-focus-summon-overlay"];
      const SettingsComp = registered["focus-summon"];

      const headerNodes = flattenTree(HeaderComp({ sessionId: "s1" }));
      const deferredBadge = headerNodes.find((n) => n.props?.["data-tone"] === "deferred");
      assert.ok(deferredBadge, "顶栏应展示 🔇 场景暂避中 徽标");
      assert.equal(deferredBadge.props.onClick, undefined, "🔇 场景暂避中 徽标不得绑定 unpin 点击");
      assert.equal(deferredBadge.type, "span");

      const headerBypassBtn = headerNodes.find(
        (n) => n.type === "button" && n.props?.["data-fs-action"] === "bypassScene",
      );
      assert.ok(headerBypassBtn, "顶栏旁应提供「🔓 临时放行 60m」按钮");
      assert.match(nodeText(headerBypassBtn), /临时放行 60m/);
      headerBypassBtn.props.onClick();

      const overlayNodes = flattenTree(OverlayComp());
      const overlayBypassBtn = overlayNodes.find(
        (n) => n.type === "button" && n.props?.["data-fs-action"] === "bypassScene",
      );
      assert.ok(overlayBypassBtn, "作战室应提供「🔓 临时放行 60m」按钮");

      const settingsNodes = flattenTree(SettingsComp());
      const settingsBypassBtn = settingsNodes.find(
        (n) => n.type === "button" && n.props?.["data-fs-action"] === "bypassScene",
      );
      assert.ok(settingsBypassBtn, "设置面板应提供「🔓 临时放行 60m」按钮");

      await new Promise((r) => setTimeout(r, 10));
      assert.equal(uiFetchCalls.length, 1);
      assert.equal(uiFetchCalls[0].url, "/plugins/focus-summon/action");
      assert.deepEqual(uiFetchCalls[0].body, { action: "bypassScene", minutes: 60 });

      // 放行生效态：显示剩余时间与取消放行按钮
      activeStoreState = {
        ...activeStoreState,
        sceneBypassUntil: Date.now() + 45 * 60_000,
      };
      const activeHeaderNodes = flattenTree(HeaderComp({ sessionId: "s1" }));
      const activeClearBtn = activeHeaderNodes.find(
        (n) => n.type === "button" && n.props?.["data-fs-action"] === "clearSceneBypass",
      );
      assert.ok(activeClearBtn, "放行生效时顶栏旁应展示剩余时间并支持取消放行");
      assert.match(nodeText(activeClearBtn), /放行中/);
      activeClearBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(uiFetchCalls[1].body, { action: "clearSceneBypass" });

      // 仅 screen_locked 时不展示临时放行按钮
      activeStoreState = {
        ...activeStoreState,
        sceneBypassUntil: null,
        sceneGuard: { allowed: false, blockedReason: "screen_locked", detail: "锁屏" },
        snapshot: {
          ...deferredPayload.state,
          pinnedSessions: [
            { sessionId: "s1", phase: "waiting_idle", deferredReason: "screen_locked" },
          ],
        },
      };
      const lockedHeaderNodes = flattenTree(HeaderComp({ sessionId: "s1" }));
      assert.equal(
        lockedHeaderNodes.some((n) => n.props?.["data-fs-action"] === "bypassScene"),
        false,
        "锁屏暂避时不展示临时放行按钮",
      );
    } finally {
      cleanup();
    }
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
