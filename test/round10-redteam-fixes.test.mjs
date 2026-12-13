/**
 * 第 10 轮外部独立 Codex 红队终审全量复现与清零回归测试
 * 逐项验证全部 10 项 BLOCK（B01～B10）与 4 项高价值修复（N02～N05）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFocusSummonController } from "../index.js";
import { createFocusSummonStateMachine } from "../lib/state-machine.js";
import { createPreviewHudController } from "../lib/preview-hud.js";
import { createSseHub } from "../lib/event-stream.js";
import { createMetricsTracker } from "../lib/metrics.js";
import { buildDoctorReport } from "../lib/doctor.js";
import { createWindowOpsCoordinator } from "../lib/window-ops.js";
import {
  installToProfile,
  uninstallFromProfile,
  removeMarkedBlock,
} from "../scripts/install-desktop.mjs";

const TURN_END = { type: "turn/end", data: { reason: { kind: "completed" } } };
const USER_MSG = { type: "user/message", data: { source: { kind: "human" } } };

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = "";
  return {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code, hdrs = {}) {
      statusCode = code;
      Object.assign(headers, hdrs);
      this.headersSent = true;
    },
    end(chunk = "") {
      body += String(chunk);
      this.writableEnded = true;
    },
    get statusCode() {
      return statusCode;
    },
    get headers() {
      return headers;
    },
    json() {
      return body ? JSON.parse(body) : null;
    },
  };
}

async function loadClientModule() {
  let capturedFactory = null;
  const prevWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        capturedFactory = def.factory;
      },
    },
  };
  try {
    await import(`../client.js?round10=${Date.now()}-${Math.random()}`);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  assert.equal(typeof capturedFactory, "function");
  return capturedFactory(() => null);
}

// =========================================================================
// B01｜场景探针失败保守暂避 + 缓刑到期严守防打字缓冲
// =========================================================================

test("B01｜Zoom 会议后下一次 probeTick 超时（即使 idleMs 备用成功）仍保守暂避，绝不趁虚拉窗", async () => {
  let now = 1_700_000_000_000;
  let summonCalls = 0;
  let probeCallIndex = 0;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      probeCallIndex += 1;
      if (probeCallIndex === 1) {
        return {
          ok: true,
          idleMs: 5000,
          accessibilityTrusted: true,
          scene: {
            screenLocked: false,
            frontmostIsFullscreen: false,
            runningMeetingApps: [{ name: "zoom.us", bundleId: "us.zoom.xos" }],
          },
          window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
        };
      }
      // 第二次探针超时失败
      return { ok: false, error: "timeout", message: "probe-tick timed out" };
    },
    async idleMs() {
      // 备用空闲检测依然成功返回大数，但绝不能绕过防社死拦截
      return { ok: true, idleMs: 9000 };
    },
    async summon() {
      summonCalls += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 2000, avoidMeetingApps: true },
  });

  try {
    ctrl.stateMachine.pinSession("b01-zoom", { title: "防社死探针失败测试" }, now);
    ctrl.onSessionEvent({ header: { id: "b01-zoom" } }, TURN_END);

    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 0);
    assert.equal(ctrl.stateMachine.getSessionPhase("b01-zoom"), "waiting_idle");

    now += 1000;
    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 0, "probeTick 超时失败时绝不能退化为安全放行");
    assert.equal(ctrl.stateMachine.getSessionPhase("b01-zoom"), "waiting_idle");
    const snap = ctrl.stateMachine.getSnapshot(now);
    assert.equal(snap.pinnedSessions[0].deferredReason, "probe_failed");
  } finally {
    ctrl.cleanup();
  }
});

test("B01｜缓刑到期时正在打字（idleMs: 0）绝不绕过防打字缓冲直接拉窗", async () => {
  let now = 1_700_000_000_000;
  let currentIdleMs = 0;
  let summonCalls = 0;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: currentIdleMs,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      summonCalls += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 2000, snoozeMinutes: 5 },
  });

  try {
    ctrl.stateMachine.pinSession("b01-snooze", { title: "缓刑到期防打字" }, now);
    ctrl.onSessionEvent({ header: { id: "b01-snooze" } }, TURN_END);
    ctrl.stateMachine.snoozeSession("b01-snooze", 5, now);
    assert.equal(ctrl.stateMachine.getSessionPhase("b01-snooze"), "snoozed");

    // 推进到 5 分钟缓刑刚好到期，此时用户仍在持续打字（idleMs = 0）
    now += 5 * 60 * 1000 + 100;
    currentIdleMs = 0;
    await ctrl.runSchedulerTick();

    assert.equal(summonCalls, 0, "缓刑到期正在打字绝不允许直接拉窗");
    assert.equal(ctrl.stateMachine.getSessionPhase("b01-snooze"), "waiting_idle");

    // 直到用户真实停手满 2000ms 才允许呈报
    currentIdleMs = 2500;
    now += 2500;
    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 1);
    assert.equal(ctrl.stateMachine.getSessionPhase("b01-snooze"), "summoned");
  } finally {
    ctrl.cleanup();
  }
});

// =========================================================================
// B02｜多会话手动推回不连续吞掉排队的待审批线程
// =========================================================================

test("B02｜A/B 排队且 B 等待审批：手动推回窗口解除 A 后，B 回退 waiting_idle 并保留审批阻塞，下轮正常重拉", async () => {
  let now = 1_700_000_000_000;
  let dshOnPrimary = false;
  let dshIsFrontmost = false;
  let summonCalls = 0;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: {
          dshRunning: true,
          dshHasWindow: true,
          dshOnPrimary,
          dshIsFrontmost,
          dshHidden: false,
          dshMinimized: false,
          mode: "dual",
          displayCount: 2,
        },
      };
    },
    async summon() {
      summonCalls += 1;
      dshOnPrimary = true;
      dshIsFrontmost = true;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      dshOnPrimary = false;
      dshIsFrontmost = false;
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 2000, summonGraceMs: 2500, previewLeadMs: 0 },
  });

  try {
    ctrl.stateMachine.pinSession("A", { title: "线程 A" }, now);
    ctrl.stateMachine.pinSession("B", { title: "线程 B（审批）" }, now);
    ctrl.onSessionEvent({ header: { id: "A" } }, TURN_END);
    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 1);
    assert.equal(ctrl.stateMachine.getSessionPhase("A"), "summoned");

    // A 在主屏期间，B 触发高优审批进入排队
    ctrl.onSessionEvent(
      { header: { id: "B" } },
      { type: "approval/asked", data: { callId: "call-approve-b", summary: "执行重要审批" } },
    );

    // 过宽限期后，用户手动把窗口推回副屏
    now += 4000;
    dshOnPrimary = false;
    dshIsFrontmost = false;
    await ctrl.runSchedulerTick();

    // A 已被对账解除，但 B 绝不能被静默吞掉，必须回到 waiting_idle 且保留 blockingKind="approval"
    assert.equal(ctrl.stateMachine.getSessionPhase("A"), "watching");
    assert.equal(ctrl.stateMachine.getSessionPhase("B"), "waiting_idle");
    const bEntry = ctrl.stateMachine.getSnapshot(now).pinnedSessions.find((s) => s.sessionId === "B");
    assert.equal(bEntry.blockingKind, "approval");
    assert.equal(bEntry.triggerReason, "approval");
    assert.equal(ctrl.getSchedulerMode(), "waiting", "调度器应保持在 waiting 档等待重拉 B");
    assert.equal(summonCalls, 1);

    // 下一轮停手后真实重新拉窗呈报 B
    now += 2500;
    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 2, "B 必须获得真正的新一次拉窗");
    assert.equal(ctrl.stateMachine.getSessionPhase("B"), "summoned");
    const snapFinal = ctrl.stateMachine.getSnapshot(now);
    assert.equal(snapFinal.activeSummonedSessionId, "B");
  } finally {
    ctrl.cleanup();
  }
});

// =========================================================================
// B03｜旧退回定时器与在途合并竞态修复
// =========================================================================

test("B03｜A 启动延迟退回期间 B 以 already_on_primary 接管：取消 A 的旧退回定时器，绝不误踢走 B", async () => {
  let now = 1_700_000_000_000;
  let returnCalls = 0;
  let summonCalls = 0;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: {
          dshRunning: true,
          dshHasWindow: true,
          dshOnPrimary: true,
          dshIsFrontmost: true,
          dshHidden: false,
          mode: "dual",
          displayCount: 2,
        },
      };
    },
    async summon() {
      summonCalls += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      returnCalls += 1;
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 2000, autoReturnDelayMs: 60 },
  });

  try {
    // A 先由副屏手动拉起，提交后触发 60ms 延迟退回
    ctrl.stateMachine.pinSession("A", { title: "线程 A" }, now);
    ctrl.stateMachine.pinSession("B", { title: "线程 B" }, now);
    const summonRes = createMockRes();
    await ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "summon", sessionId: "A" } },
      summonRes,
    );
    assert.equal(summonRes.statusCode, 200);
    assert.equal(summonCalls, 1);

    ctrl.onSessionEvent({ header: { id: "A" } }, USER_MSG);
    assert.ok(ctrl.getPendingReturn(), "A 提交后应存在待执行延迟退回");

    // 在 60ms 退回定时器触发前，B 完工并在主屏前台直接以 already_on_primary 接管
    ctrl.onSessionEvent({ header: { id: "B" } }, TURN_END);
    await ctrl.runSchedulerTick();
    assert.equal(ctrl.stateMachine.getSessionPhase("B"), "summoned");
    assert.equal(ctrl.getPendingReturn(), null, "B 接管主屏后必须立刻取消 A 的旧退回定时器");

    await new Promise((r) => setTimeout(r, 110));
    assert.equal(returnCalls, 0, "旧退回定时器绝不能到期后把正在看 B 的窗口踢回副屏");
    assert.equal(ctrl.stateMachine.getSessionPhase("B"), "summoned");
  } finally {
    ctrl.cleanup();
  }
});

test("B03｜连续「拉起 A → 退回 A → 拉起 B」：异向操作打断合并，B 获得独立的新一次拉起", async () => {
  const opLog = [];
  const d1 = createDeferred();
  const d2 = createDeferred();
  const d3 = createDeferred();
  let summonIdx = 0;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async summon() {
      summonIdx += 1;
      const cur = summonIdx;
      opLog.push(`summon#${cur}:start`);
      if (cur === 1) await d1.promise;
      if (cur === 2) await d3.promise;
      opLog.push(`summon#${cur}:end`);
      return { ok: true, call: cur };
    },
    async returnWindow() {
      opLog.push("return#1:start");
      await d2.promise;
      opLog.push("return#1:end");
      return { ok: true };
    },
  };

  const ops = createWindowOpsCoordinator({
    bridge,
    getConfig: () => ({ enableNativeBridge: true, enabled: true, summonWidthRatio: 0.72, summonHeightRatio: 0.86, warpCursor: false }),
    nowFn: () => Date.now(),
    isDisposed: () => false,
  });
  const pSummonA = ops.executeSummonWindow();
  const pReturnA = ops.executeReturnWindow();
  const pSummonB = ops.executeSummonWindow();

  d1.resolve();
  await new Promise((r) => setTimeout(r, 10));
  d2.resolve();
  await new Promise((r) => setTimeout(r, 10));
  d3.resolve();

  const [r1, r2, r3] = await Promise.all([pSummonA, pReturnA, pSummonB]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(summonIdx, 2, "B 的拉起绝不能错误合并进 A 的旧 Promise，必须实际执行 2 次 summon");
  assert.deepEqual(opLog, [
    "summon#1:start",
    "summon#1:end",
    "return#1:start",
    "return#1:end",
    "summon#2:start",
    "summon#2:end",
  ]);
});

// =========================================================================
// B04｜全局暂停与卸载后的异步窗口副作用防御（Host + Client）
// =========================================================================

test("B04｜全局暂停后人工提交不退回；probeTick 在途卸载不拉窗；Client dispose 后不误切线程", async () => {
  let summonCalls = 0;
  let returnCalls = 0;
  const probeDeferred = createDeferred();

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return await probeDeferred.promise;
    },
    async summon() {
      summonCalls += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      returnCalls += 1;
      return { ok: true };
    },
  };

  // 场景 1：全局暂停后收到人工提交，绝不自动退回
  const ctrl1 = createFocusSummonController({}, {
    bridge: { ...bridge, async probeTick() { return { ok: true, idleMs: 5000, scene: {} }; } },
    stateFile: null,
    config: { autoReturnDelayMs: 20 },
  });
  try {
    ctrl1.stateMachine.pinSession("s1", {}, Date.now());
    const summonRes1 = createMockRes();
    await ctrl1.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "summon", sessionId: "s1" } },
      summonRes1,
    );
    const pauseRes = createMockRes();
    await ctrl1.handleConfigRequest({ method: "POST", headers: {}, body: { enabled: false } }, pauseRes);
    assert.equal(pauseRes.statusCode, 200);
    ctrl1.onSessionEvent({ header: { id: "s1" } }, USER_MSG);
    await new Promise((r2) => setTimeout(r2, 50));
    assert.equal(returnCalls, 0, "全局暂停后收到人工提交绝不允许触发自动退回");
  } finally {
    ctrl1.cleanup();
  }

  // 场景 2：probeTick 在途时执行 cleanup()，探针随后返回也绝不能再调用 summon()
  summonCalls = 0;
  const ctrl2 = createFocusSummonController({}, { bridge, stateFile: null });
  ctrl2.stateMachine.pinSession("s2", {}, Date.now());
  ctrl2.onSessionEvent({ header: { id: "s2" } }, TURN_END);
  const tickPromise = ctrl2.runSchedulerTick();
  await new Promise((r) => setTimeout(r, 10));
  ctrl2.cleanup();
  probeDeferred.resolve({
    ok: true,
    idleMs: 9000,
    accessibilityTrusted: true,
    scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
    window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
  });
  await tickPromise;
  assert.equal(summonCalls, 0, "cleanup() 后在途 probeTick 返回绝不能移动窗口");

  // 场景 3：Client dispose() 后迟到的状态响应绝不调用 openSession()
  const client = await loadClientModule();
  const fetchDeferred = createDeferred();
  const openedSessions = [];
  const prevFetch = globalThis.fetch;
  const prevES = globalThis.EventSource;
  globalThis.EventSource = undefined;
  globalThis.fetch = () => fetchDeferred.promise;

  try {
    const uiWorkspace = {
      openSession(sid) {
        openedSessions.push(sid);
      },
    };
    const store = client.createClientStore(
      {
        get(key) {
          return key === "uiWorkspace" ? uiWorkspace : undefined;
        },
      },
      {
        fetch: () => fetchDeferred.promise,
        EventSource: null,
      },
    );
    const unsub = store.subscribe(() => {});
    store.dispose();
    unsub();

    fetchDeferred.resolve({
      ok: true,
      async json() {
        return {
          ok: true,
          instanceId: "inst-1",
          version: 2,
          state: {
            config: { enabled: true },
            activeSummonedSessionId: "late-session",
            activeSession: { sessionId: "late-session", phase: "summoned", summonedAt: Date.now() },
            pinnedSessions: [],
          },
        };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(openedSessions, [], "前端 dispose 后迟到响应绝不能调用 openSession");
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.EventSource = prevES;
  }
});

// =========================================================================
// B05 + B06｜原生 HUD 防残留、防过期点击、重复 hide 不续期、stdin EPIPE 不崩进程
// =========================================================================

test("B05｜其他入口解除等待后立即 hide HUD，过期 HUD 点击被拒，重复 hide 不重置空闲回收计时器", async () => {
  let now = 1_700_000_000_000;
  let hudActionCb = null;
  let summonCalls = 0;
  const hudOps = [];

  const fakeHud = {
    show(payload) {
      hudOps.push(["show", payload]);
      return true;
    },
    hide(opts) {
      hudOps.push(["hide", opts]);
      return true;
    },
    getStatus() {
      return { supported: true, running: true };
    },
    setActionHandler(fn) {
      hudActionCb = fn;
    },
    dispose() {},
  };

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 200,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      summonCalls += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    previewHud: fakeHud,
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 2000, enableNativeHud: true },
  });

  try {
    ctrl.stateMachine.pinSession("hud-1", { title: "审批防残留" }, now);
    ctrl.onSessionEvent(
      { header: { id: "hud-1" } },
      { type: "approval/asked", data: { callId: "c-hud-1", summary: "待审批" } },
    );
    await ctrl.runSchedulerTick();
    const shown = hudOps.filter((x) => x[0] === "show").at(-1);
    assert.ok(shown);
    const oldWaitingSince = shown[1].waitingSince;

    // 通过其他入口解决审批 -> 调度器切 off 且必须立刻 hide HUD
    ctrl.onSessionEvent(
      { header: { id: "hud-1" } },
      { type: "approval/resolved", data: { callId: "c-hud-1" } },
    );
    assert.equal(ctrl.getSchedulerMode(), "off");
    assert.equal(hudOps.at(-1)[0], "hide", "等待解除后必须立刻同步隐藏原生 HUD");

    // 模拟点击已经过期的 HUD「立即查看」按钮 -> 必须静默拒绝，绝不误拉窗
    hudActionCb({ action: "summon", sessionId: "hud-1", waitingSince: oldWaitingSince });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(summonCalls, 0, "已解除等待的过期 HUD 按钮点击绝不能再触发拉窗");
    assert.equal(ctrl.stateMachine.getSessionPhase("hud-1"), "watching");
  } finally {
    ctrl.cleanup();
  }

  // 验证真实 preview-hud 控制器：重复 hide() 不重置空闲回收计时器
  let killCount = 0;
  const fakeChild = new EventEmitter();
  fakeChild.killed = false;
  fakeChild.stdout = new EventEmitter();
  fakeChild.stdin = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  fakeChild.kill = () => {
    killCount += 1;
    fakeChild.killed = true;
    fakeChild.emit("exit", 0, null);
  };

  const hudCtrl = createPreviewHudController({
    platform: "darwin",
    existsSyncImpl: () => true,
    spawnImpl: () => fakeChild,
    idleShutdownMs: 80,
  });

  try {
    hudCtrl.show({ sessionId: "s-idle", title: "测试", remainingMs: 1000, totalMs: 2000, waitingSince: 1 });
    hudCtrl.hide();
    // 间隔 30ms 连续调用多次 hide()，如果每次重置计时器则 110ms 后不会被回收
    await new Promise((r) => setTimeout(r, 30));
    hudCtrl.hide();
    await new Promise((r) => setTimeout(r, 30));
    hudCtrl.hide();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(killCount, 1, "重复 hide() 绝不能重置空闲回收计时器，应按首次 hide 按期退出");
  } finally {
    hudCtrl.dispose();
  }
});

test("B06｜HUD stdin 触发异步 EPIPE 错误时安全吸收，绝不冒泡 uncaughtException", async () => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);

  const fakeChild = new EventEmitter();
  fakeChild.killed = false;
  fakeChild.stdout = new EventEmitter();
  fakeChild.stdin = new Writable({
    write(_chunk, _enc, cb) {
      // 模拟管道已断裂导致下一拍异步抛出 EPIPE
      const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      process.nextTick(() => cb(err));
    },
  });
  fakeChild.kill = () => {
    fakeChild.killed = true;
  };

  const hudCtrl = createPreviewHudController({
    platform: "darwin",
    existsSyncImpl: () => true,
    spawnImpl: () => fakeChild,
  });

  try {
    hudCtrl.show({ sessionId: "epipe-1", title: "管道断裂测试", remainingMs: 1000, totalMs: 2000 });
    assert.ok(fakeChild.stdin.listenerCount("error") >= 1, "proc.stdin 必须绑定 error 监听");
    assert.ok(fakeChild.stdout.listenerCount("error") >= 1, "proc.stdout 必须绑定 error 监听");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(uncaught.length, 0, "异步 EPIPE 绝不能逃逸为未捕获异常");
    assert.equal(hudCtrl.getStatus().running, false, "管道报错后应自动清理失效子进程句柄");
  } finally {
    hudCtrl.dispose();
    process.off("uncaughtException", onUncaught);
  }
});

// =========================================================================
// B07｜自动拉窗失败回滚状态机，不假留 summoned
// =========================================================================

test("B07｜自动拉窗返回 bridge_timeout 时回滚为 waiting_idle，不假留 summoned 也不误记拉窗账本", async () => {
  let now = 1_700_000_000_000;
  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      return { ok: false, error: "bridge_timeout", message: "timed out" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, { bridge, stateFile: null, now: () => now });
  try {
    ctrl.stateMachine.pinSession("s-fail", { title: "拉窗超时回滚" }, now);
    ctrl.onSessionEvent({ header: { id: "s-fail" } }, TURN_END);
    await ctrl.runSchedulerTick();

    assert.equal(ctrl.stateMachine.getSessionPhase("s-fail"), "waiting_idle", "拉窗失败必须回滚回 waiting_idle");
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, null);
    assert.equal(ctrl.getMetricsSummary(now).totals.summoned, 0, "拉窗失败绝不能计入 summoned 账本");
    assert.equal(ctrl.getSchedulerMode(), "waiting", "回滚后调度器应维持 waiting 以便后续自动重试");
  } finally {
    ctrl.cleanup();
  }
});

// =========================================================================
// B08｜Host 重启（新 instanceId + version=1）前端立刻重建基线并拒收旧实例迟到包
// =========================================================================

test("B08｜Host 重启切换 instanceId 后前端接受 version=1 新状态，并拒绝旧实例迟到响应", async () => {
  const client = await loadClientModule();

  // 纯函数校验
  assert.equal(
    client.shouldApplyVersion(84, 1, "host-old", "host-new", new Set()),
    true,
    "新 instanceId 重启后 version=1 必须放行",
  );
  assert.equal(
    client.shouldApplyVersion(2, 99, "host-new", "host-old", new Set(["host-old"])),
    false,
    "已退役旧实例的迟到高版本包必须被拒绝",
  );

  // Store 端到端模拟：重启前 v84(A) -> 重启后新实例 v1(B) -> 旧实例迟到 v85(A)
  const instances = [];
  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type, data) {
      for (const fn of this.listeners.get(type) || []) {
        fn({ data: JSON.stringify(data) });
      }
    }
    close() {
      this.closed = true;
    }
  }

  const prevES = globalThis.EventSource;
  const prevFetch = globalThis.fetch;
  globalThis.EventSource = MockEventSource;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      // 模拟旧实例极慢的迟到 HTTP 轮询响应
      return {
        ok: true,
        instanceId: "host-old",
        version: 85,
        state: { config: { enabled: true }, activeSummonedSessionId: "A", pinnedSessions: [] },
      };
    },
  });

  try {
    const store = client.createClientStore(
      {},
      {
        EventSource: MockEventSource,
        fetch: globalThis.fetch,
      },
    );
    const unsub = store.subscribe(() => {});
    const es = instances[0];
    assert.ok(es);

    // 1. 重启前接收 host-old v84（活跃线程 A）
    es.emit("state", {
      ok: true,
      instanceId: "host-old",
      version: 84,
      state: { config: { enabled: true }, activeSummonedSessionId: "A", pinnedSessions: [] },
    });
    assert.equal(store.getState().snapshot.activeSummonedSessionId, "A");
    assert.equal(store.getState().lastVersion, 84);

    // 2. Host 重启，新实例 host-new 发出 version=1（活跃线程 B）
    es.emit("state", {
      ok: true,
      instanceId: "host-new",
      version: 1,
      state: { config: { enabled: true }, activeSummonedSessionId: "B", pinnedSessions: [] },
    });
    assert.equal(store.getState().snapshot.activeSummonedSessionId, "B", "新 Host 重启后必须立即切到 B");
    assert.equal(store.getState().lastVersion, 1);

    // 3. 旧实例迟到的 v85 响应绝不能把前端回滚成 A
    await store.refresh(true);
    assert.equal(store.getState().snapshot.activeSummonedSessionId, "B", "旧实例迟到高版本包必须被拦截");
    assert.equal(store.getState().lastVersion, 1);

    unsub();
    store.dispose();
  } finally {
    globalThis.EventSource = prevES;
    globalThis.fetch = prevFetch;
  }
});

// =========================================================================
// B09｜SSE 慢客户端背压控制与自动清理
// =========================================================================

test("B09｜SSE 慢客户端触发背压后仅保留最新 1 份快照，drain 后补发，持续阻塞超时断开", async () => {
  let version = 1;
  const hub = createSseHub({
    throttleMs: 0,
    heartbeatMs: 20,
    drainTimeoutMs: 70,
    buildPayload: () => ({ ok: true, version }),
  });

  // 场景 1：背压触发 -> 连续广播 10 次只写过首帧，drain 后只补发最新 1 份（v11）
  const chunks1 = [];
  let canWrite1 = false;
  const res1 = new EventEmitter();
  res1.headersSent = false;
  res1.writableEnded = false;
  res1.destroyed = false;
  res1.writeHead = () => {
    res1.headersSent = true;
  };
  res1.flushHeaders = () => {};
  res1.write = (chunk) => {
    chunks1.push(String(chunk));
    return canWrite1;
  };
  res1.end = () => {
    res1.writableEnded = true;
  };
  const req1 = new EventEmitter();

  try {
    hub.handleConnect(req1, res1);
    assert.equal(chunks1.length, 1, "首帧写入后即进入背压等待");

    for (let i = 2; i <= 11; i += 1) {
      version = i;
      hub.broadcast({ immediate: true });
    }
    assert.equal(chunks1.length, 1, "背压期间绝不能无限制继续 write 堆积内存");

    // 恢复可写触发 drain -> 仅补发最新一帧 v11
    canWrite1 = true;
    res1.emit("drain");
    assert.equal(chunks1.length, 2, "drain 恢复后应只补发最新 1 份快照");
    assert.match(chunks1[1], /"version":11/);

    // 场景 2：持续阻塞永不 drain 的慢客户端必须在 drainTimeoutMs 后自动踢除
    const res2 = new EventEmitter();
    res2.headersSent = false;
    res2.writableEnded = false;
    res2.destroyed = false;
    res2.writeHead = () => {
      res2.headersSent = true;
    };
    res2.flushHeaders = () => {};
    res2.write = () => false;
    res2.end = () => {
      res2.writableEnded = true;
    };
    const req2 = new EventEmitter();

    hub.handleConnect(req2, res2);
    assert.equal(hub.getStats().activeClients, 2);
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(res2.writableEnded, true, "持续背压超时的慢客户端必须被主动断开");
    assert.equal(hub.getStats().activeClients, 1);
    assert.ok(hub.getStats().droppedSlowClients >= 1);
  } finally {
    hub.closeAll();
  }
});

// =========================================================================
// B10｜安装/卸载脚本原子性、归属保护、独立备份与锚点外字节 100% 保持原样
// =========================================================================

test("B10｜安装脚本前置冲突校验、同日多次独立备份、保留手改配置、卸载防误删他人实例与 YAML 空行保真", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-b10-"));
  const otherPluginDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-other-"));

  try {
    // 1. 目标存在普通目录时：安装直接抛错，且 package.json 原内容 0 改动
    const p1 = path.join(tmpDir, "case-conflict");
    mkdirSync(path.join(p1, "node_modules", "dsh-focus-summon"), { recursive: true });
    const origPkgRaw = JSON.stringify({ name: "p1", dependencies: { keep: "1.0.0" } }, null, 2);
    writeFileSync(path.join(p1, "package.json"), origPkgRaw, "utf8");

    assert.throws(() => installToProfile({ profileDir: p1 }), /非软链接/);
    assert.equal(
      readFileSync(path.join(p1, "package.json"), "utf8"),
      origPkgRaw,
      "冲突抛错时严禁提前修改 package.json",
    );

    // 2. 软链指向另一份实例时：卸载绝不误删其软链接与 package.json 登记
    const p2 = path.join(tmpDir, "case-other-instance");
    mkdirSync(path.join(p2, "node_modules"), { recursive: true });
    symlinkSync(otherPluginDir, path.join(p2, "node_modules", "dsh-focus-summon"), "dir");
    const otherPkgRaw = JSON.stringify(
      {
        name: "p2",
        dependencies: { "dsh-focus-summon": `link:${otherPluginDir}` },
        dsh: { profile: { bundles: ["dsh-focus-summon"] } },
      },
      null,
      2,
    );
    writeFileSync(path.join(p2, "package.json"), otherPkgRaw, "utf8");
    uninstallFromProfile({ profileDir: p2 });
    assert.equal(
      readlinkSync(path.join(p2, "node_modules", "dsh-focus-summon")),
      otherPluginDir,
      "卸载绝不能误删指向其他插件实例的软链接",
    );
    assert.equal(readFileSync(path.join(p2, "package.json"), "utf8"), otherPkgRaw);

    // 3. 同日手改配置后重跑安装：保留手改配置且生成第二份独立备份（不覆盖首次备份）
    const p3 = path.join(tmpDir, "case-same-day-backup");
    mkdirSync(p3, { recursive: true });
    writeFileSync(path.join(p3, "package.json"), JSON.stringify({ name: "p3", dependencies: {} }), "utf8");
    writeFileSync(path.join(p3, "cordis.patch.yml"), "- id: existing\n  name: other\n", "utf8");
    installToProfile({ profileDir: p3 });

    const patchPath = path.join(p3, "cordis.patch.yml");
    const editedPatch = readFileSync(patchPath, "utf8").replace("idleGuardMs: 2000", "idleGuardMs: 4500");
    writeFileSync(patchPath, editedPatch, "utf8");

    installToProfile({ profileDir: p3 });
    const backups = readdirSync(p3).filter((f) => f.startsWith("cordis.patch.yml.bak-before-focus-summon-"));
    assert.ok(backups.length >= 2, `同日两次安装应保留至少 2 份独立备份，实际 ${backups.length}`);
    assert.match(readFileSync(patchPath, "utf8"), /idleGuardMs: 4500/, "默认重装应保留用户手改的配置");

    // 4. YAML 多行字符串中的连续空行在卸载时必须 100% 字节级原样保留
    const yamlWithMultiline = [
      "- id: other",
      "  name: prompt-plugin",
      "  config:",
      "    template: |",
      "      第一段",
      "",
      "",
      "",
      "      第二段保留三空行",
      "",
    ].join("\n");
    assert.equal(
      removeMarkedBlock(yamlWithMultiline),
      yamlWithMultiline,
      "无锚点 YAML 必须 100% 保持原文字节不变",
    );

    const p4 = path.join(tmpDir, "case-yaml-preserve");
    mkdirSync(p4, { recursive: true });
    writeFileSync(path.join(p4, "package.json"), JSON.stringify({ name: "p4", dependencies: {} }), "utf8");
    writeFileSync(path.join(p4, "cordis.patch.yml"), yamlWithMultiline, "utf8");
    installToProfile({ profileDir: p4 });
    uninstallFromProfile({ profileDir: p4 });
    const afterYaml = readFileSync(path.join(p4, "cordis.patch.yml"), "utf8");
    assert.ok(
      afterYaml.includes("第一段\n\n\n\n      第二段保留三空行"),
      "安装再卸载后，其他插件多行块内的三连空行必须完整无损",
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(otherPluginDir, { recursive: true, force: true });
  }
});

// =========================================================================
// N02～N05｜权限撤回字段统一、summoned 态不丢 callId、精确记账、doctor 彻底脱敏
// =========================================================================

test("N02｜高频 probeTick 仅在 probe.window.accessibilityTrusted 返回 false 时也能实时感知权限撤回", async () => {
  let now = 1_700_000_000_000;
  let trusted = true;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: trusted, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      // 模拟老/真实结构：仅在 window 嵌套中携带 accessibilityTrusted
      return {
        ok: true,
        idleMs: 100,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { accessibilityTrusted: trusted, dshOnPrimary: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      return { ok: true };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, { bridge, stateFile: null, now: () => now });
  try {
    ctrl.stateMachine.pinSession("n02", {}, now);
    ctrl.onSessionEvent({ header: { id: "n02" } }, TURN_END);
    await ctrl.runSchedulerTick();
    assert.equal(ctrl.getAccessibilityStats().accessibilityChangeCount, 0);

    trusted = false;
    now += 500;
    await ctrl.runSchedulerTick();
    assert.equal(
      ctrl.getAccessibilityStats().accessibilityChangeCount,
      1,
      "probe.window.accessibilityTrusted 撤回必须被高频探针即时感知",
    );
  } finally {
    ctrl.cleanup();
  }
});

test("N03｜summoned 态下收到后续 turn/end 绝不清空未解决 question/approval 的 triggerCallId", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 1000 });
  const now = 1_700_000_000_000;
  sm.pinSession("n03", { title: "乱序事件测试" }, now);
  sm.handleSessionEvent(
    "n03",
    { type: "tool/call", data: { name: "ask_user", callId: "q-real-1", arguments: { question: "选哪个？" } } },
    now,
  );
  sm.evaluateTick({ idleMs: 2000, now: now + 2000 });
  assert.equal(sm.getSessionPhase("n03"), "summoned");

  // 此时乱序到达一条 turn/end，绝不能覆盖 blockingKind 与 triggerCallId
  sm.handleSessionEvent("n03", TURN_END, now + 2100);
  const entry = sm.getSnapshot(now + 2100).pinnedSessions[0];
  assert.equal(entry.blockingKind, "question");
  assert.equal(entry.triggerCallId, "q-real-1");

  // 无关工具结果不能误解除 q-real-1
  sm.handleSessionEvent("n03", { type: "tool/result", data: { callId: "other-tool-99" } }, now + 2200);
  assert.equal(sm.getSessionPhase("n03"), "summoned");

  // 只有匹配的 callId 才允许解除
  sm.handleSessionEvent("n03", { type: "tool/result", data: { callId: "q-real-1" } }, now + 2300);
  assert.equal(sm.getSessionPhase("n03"), "watching");
});

test("N04｜取消延迟退回不计 returnedAuto；/focus unpin 不误计 archived", async () => {
  let now = 1_700_000_000_000;
  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: {},
        window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  let slashHandler = null;
  const mockCtx = {
    get(key) {
      if (key === "commands") {
        return {
          register(def) {
            if (def?.name === "focus") slashHandler = def.handler;
            return () => {};
          },
        };
      }
      return undefined;
    },
  };

  const ctrl = createFocusSummonController(mockCtx, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { autoReturnDelayMs: 80, previewLeadMs: 0 },
  });
  ctrl.start();
  try {
    ctrl.stateMachine.pinSession("n04-a", { title: "取消退回" }, now);
    ctrl.onSessionEvent({ header: { id: "n04-a" } }, TURN_END);
    await ctrl.runSchedulerTick();

    ctrl.onSessionEvent({ header: { id: "n04-a" } }, USER_MSG);
    assert.ok(ctrl.getPendingReturn());
    const cancelRes = createMockRes();
    await ctrl.handleActionRequest({ method: "POST", headers: {}, body: { action: "cancel-return" } }, cancelRes);
    assert.equal(cancelRes.statusCode, 200);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(ctrl.getMetricsSummary(now).totals.returnedAuto, 0, "取消后的自动退回绝不能计入 returnedAuto");

    // 验证 /focus unpin 不计 archived，而 /focus archive 才计 archived
    assert.equal(typeof slashHandler, "function");
    ctrl.stateMachine.pinSession("n04-b", { title: "取消督办" }, now);
    await slashHandler({ args: "unpin", sessionId: "n04-b" });
    assert.equal(ctrl.getMetricsSummary(now).totals.archived, 0, "/focus unpin 不应计入 archived");

    ctrl.stateMachine.pinSession("n04-c", { title: "真正归档" }, now);
    await slashHandler({ args: "archive", sessionId: "n04-c" });
    assert.equal(ctrl.getMetricsSummary(now).totals.archived, 1, "/focus archive 应精确计入 archived");
  } finally {
    ctrl.cleanup();
  }
});

test("N05｜doctor 诊断报告 metricsSummary 彻底剥离真实 sessionId、标题与用户目录路径", () => {
  const tracker = createMetricsTracker();
  const now = 1_700_000_000_000;
  tracker.recordSnooze(
    {
      sessionId: "secret-session-uuid-987654",
      title: "修复 /Users/alice/private-repo/secret.ts 漏洞",
    },
    now,
  );
  const rawSummary = tracker.getSummary(now);
  assert.equal(rawSummary.topSnoozedSessions.length, 1);

  const report = buildDoctorReport({
    platform: "darwin",
    snapshot: { config: { enabled: true }, pinnedSessions: [] },
    bridge: { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 },
    hud: { supported: true, running: false },
    health: { bridge: { state: "closed" }, recovery: null },
    persistenceStats: { writeCount: 1 },
    sseStats: { activeClients: 0, droppedSlowClients: 0 },
    metrics: rawSummary,
    schedulerMode: "off",
    sceneGuard: null,
    now,
  });

  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /secret-session-uuid-987654/, "doctor 报告严禁泄露真实 sessionId");
  assert.doesNotMatch(serialized, /private-repo/, "doctor 报告严禁泄露会话标题与用户路径");
  assert.equal(report.metricsSummary.topSnoozedSessions, undefined, "白名单脱敏后应移除 topSnoozedSessions 明细");
  assert.equal(report.metricsSummary.totals.snoozed, 1, "汇总指标应完整保留");
});

// =========================================================================
// 红队第 2 轮深度攻防新增回归（B01~B12 + N04~N08 全量边界清零）
// =========================================================================

test("B01 补强｜probeFailed=true 携带空 scene:{} 仍保守拦截；探测期间缓刑到期绝不无探测裸奔拉窗", async () => {
  const { evaluateSceneGuard } = await import("../lib/scene-guard.js");
  const blockedRes = evaluateSceneGuard({
    scene: {},
    config: { avoidMeetingApps: true },
    now: Date.now(),
    probeFailed: true,
  });
  assert.equal(blockedRes.allowed, false);
  assert.equal(blockedRes.blockedReason, "probe_failed");

  // 探测期间缓刑刚好到期：在未执行物理场景探测的 tick 中绝不直接拉窗
  let now = 1_700_000_000_000;
  let summonCalls = 0;
  let probeCalled = 0;
  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      probeCalled += 1;
      // 模拟异步探测期间时间前进 5000ms，跨过原本还有 3000ms 的缓刑到期点
      now += 5000;
      return {
        ok: true,
        idleMs: 0,
        accessibilityTrusted: true,
        scene: { screenLocked: true },
        window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      summonCalls += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 2000, snoozeMinutes: 1 },
  });
  try {
    ctrl.stateMachine.pinSession("s-snooze-cross", {}, now);
    ctrl.stateMachine.snoozeSession("s-snooze-cross", 1, now);
    // 距离缓刑到期还有 3000ms（大于 1200ms 预热窗），此时 A 在主屏触发对账探针
    ctrl.stateMachine.pinSession("s-active", {}, now);
    const r = ctrl.stateMachine.summonNow("s-active", now);
    await ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "summon", sessionId: "s-active" } },
      createMockRes(),
    );
    summonCalls = 0;
    now += 57_000; // 离 s-snooze-cross 到期还差 3000ms
    await ctrl.runSchedulerTick(); // 探针期间时间跳 5000ms，导致 s-snooze-cross 在 evalNow 刚好到期
    assert.ok(probeCalled >= 1);
    assert.equal(summonCalls, 0, "未做防社死与空闲探测的 tick 中跨窗到期的缓刑绝不能直接拉窗");
  } finally {
    ctrl.cleanup();
  }
});

test("B02 补强｜对账探针在途期间 A 提交、B 接管：旧探针结果绝不误解除新活跃线程 B", async () => {
  let now = 1_700_000_000_000;
  const probeDeferred = createDeferred();
  let firstProbe = true;
  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      if (firstProbe) {
        firstProbe = false;
        return await probeDeferred.promise;
      }
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: {},
        window: { dshOnPrimary: true, dshIsFrontmost: true, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { summonGraceMs: 1000, autoReturnDelayMs: 0 },
  });
  try {
    ctrl.stateMachine.pinSession("A", {}, now);
    ctrl.stateMachine.pinSession("B", {}, now);
    await ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "summon", sessionId: "A" } },
      createMockRes(),
    );
    now += 2000; // 过宽限期

    // 启动针对 A 的对账探针（尚未返回）
    const tickP = ctrl.runSchedulerTick();
    await new Promise((r) => setTimeout(r, 10));

    // 在途期间：A 被提交解除，B 立即被拉起接管主屏
    ctrl.onSessionEvent({ header: { id: "A" } }, USER_MSG);
    ctrl.onSessionEvent(
      { header: { id: "B" } },
      { type: "tool/call", data: { name: "ask_user", callId: "q-b", arguments: { question: "确认？" } } },
    );
    await ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "summon", sessionId: "B" } },
      createMockRes(),
    );
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, "B");

    // 迟到的旧探针返回“窗口在副屏”——必须识别到活跃线程已换为 B 并作废
    probeDeferred.resolve({
      ok: true,
      idleMs: 5000,
      accessibilityTrusted: true,
      scene: {},
      window: {
        dshRunning: true,
        dshHasWindow: true,
        dshOnPrimary: false,
        dshIsFrontmost: false,
        dshHidden: false,
        mode: "dual",
        displayCount: 2,
      },
    });
    await tickP;
    assert.equal(ctrl.stateMachine.getSessionPhase("B"), "summoned", "旧探针绝不能误解除刚接管的 B");
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, "B");
  } finally {
    ctrl.cleanup();
  }
});

test("B03 & B04 补强｜已入队的旧自动退回被新线程接管作废；全局暂停后已排队自动动作全部跳过", async () => {
  const firstOp = createDeferred();
  let returnCalls = 0;
  let summonCalls = 0;
  let enabled = true;

  const bridge = {
    async summon() {
      summonCalls += 1;
      if (summonCalls === 1) await firstOp.promise;
      return { ok: true };
    },
    async returnWindow() {
      returnCalls += 1;
      return { ok: true };
    },
  };

  const ops = createWindowOpsCoordinator({
    bridge,
    getConfig: () => ({
      enabled,
      enableNativeBridge: true,
      summonWidthRatio: 0.72,
      summonHeightRatio: 0.86,
      warpCursor: false,
    }),
    nowFn: () => Date.now(),
    isDisposed: () => false,
  });

  // 1. 先用一个在途 summon 占住队列，把 A 的自动退回压入队列等待
  const pBlock = ops.runEffects([{ type: "summon_window", sessionId: "A", manual: false }]);
  const pOldAutoReturn = ops.runEffects([
    { type: "return_window", sessionId: "A", delayMs: 0, reason: "submitted" },
  ]);
  // 此时 B 以 focus_session 接管主屏 -> 必须立即作废已在队列里排队的 A 的自动退回
  await ops.runEffects([{ type: "focus_session", sessionId: "B", reason: "already_on_primary" }]);
  firstOp.resolve();
  await Promise.all([pBlock, pOldAutoReturn]);
  assert.equal(returnCalls, 0, "B 接管主屏后，已入队的旧自动退回绝不能执行");

  // 2. 全局暂停后，排队的自动拉窗与自动退回均不得触发底层桥
  const secondBlock = createDeferred();
  summonCalls = 0;
  returnCalls = 0;
  const bridge2 = {
    async summon() {
      summonCalls += 1;
      if (summonCalls === 1) await secondBlock.promise;
      return { ok: true };
    },
    async returnWindow() {
      returnCalls += 1;
      return { ok: true };
    },
  };
  enabled = true;
  const ops2 = createWindowOpsCoordinator({
    bridge: bridge2,
    getConfig: () => ({
      enabled,
      enableNativeBridge: true,
      summonWidthRatio: 0.72,
      summonHeightRatio: 0.86,
      warpCursor: false,
    }),
    nowFn: () => Date.now(),
    isDisposed: () => false,
  });

  const p1 = ops2.executeSummonWindow({ manual: true }); // 占住队列
  const pQueuedAutoReturn = ops2.executeReturnWindow({ manual: false, auto: true });
  const pQueuedAutoSummon = ops2.executeSummonWindow({ manual: false });
  enabled = false;
  ops2.onGlobalPause();
  secondBlock.resolve();
  const [, rRet, rSum] = await Promise.all([p1, pQueuedAutoReturn, pQueuedAutoSummon]);
  assert.equal(rRet.skipped, true);
  assert.equal(rSum.skipped, true);
  assert.equal(returnCalls, 0, "全局暂停后排队的自动退回绝不能执行");
  assert.equal(summonCalls, 1, "全局暂停后排队的自动拉窗绝不能执行");
});

test("B05 & N06 补强｜HUD show 下发 waitingSince、旧轮次点击被拒、HTTP 缓刑立即藏 HUD、stdout 报错主动回收子进程", async () => {
  const sentCommands = [];
  let killCalls = 0;
  const fakeChild = new EventEmitter();
  fakeChild.killed = false;
  fakeChild.exitCode = null;
  fakeChild.stdout = new EventEmitter();
  fakeChild.stdin = new Writable({
    write(chunk, _enc, cb) {
      sentCommands.push(JSON.parse(String(chunk).trim()));
      cb();
    },
  });
  fakeChild.kill = () => {
    killCalls += 1;
    fakeChild.killed = true;
  };

  const receivedActions = [];
  const hud = createPreviewHudController({
    platform: "darwin",
    existsSyncImpl: () => true,
    spawnImpl: () => fakeChild,
    onAction: (a) => receivedActions.push(a),
  });

  try {
    hud.show({ sessionId: "h-ws", title: "轮次1", remainingMs: 1000, totalMs: 2000, waitingSince: 111 });
    assert.equal(sentCommands.at(-1).waitingSince, 111, "下发给原生 HUD 的 show JSON 必须携带 waitingSince");

    // 刷新到新轮次 222，此时原生迟到回传旧轮次 111 的点击
    hud.show({ sessionId: "h-ws", title: "轮次2", remainingMs: 1000, totalMs: 2000, waitingSince: 222 });
    fakeChild.stdout.emit(
      "data",
      `${JSON.stringify({ event: "action", action: "summon", sessionId: "h-ws", waitingSince: 111 })}\n`,
    );
    assert.equal(receivedActions.at(-1).waitingSince, 111, "绝不能用本地最新值 222 覆盖原生回传的旧 waitingSince 111");

    // N06：stdout 报错时必须主动终止仍存活的子进程
    fakeChild.stdout.emit("error", new Error("broken pipe"));
    assert.equal(killCalls, 1, "stdout 管道报错时必须主动 kill 清理残余子进程");
  } finally {
    hud.dispose();
  }

  // HTTP 缓刑后立刻同步隐藏 HUD
  const hudOps = [];
  const mockHud = {
    show(p) { hudOps.push(["show", p]); return true; },
    hide(o) { hudOps.push(["hide", o]); return true; },
    getStatus() { return { supported: true, running: true }; },
    setActionHandler() {},
    dispose() {},
  };
  const ctrl = createFocusSummonController({}, {
    bridge: {
      async status() { return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 }; },
      async probeTick() { return { ok: true, idleMs: 100, accessibilityTrusted: true, scene: {}, window: { dshOnPrimary: false, mode: "dual", displayCount: 2 } }; },
      async summon() { return { ok: true }; },
      async returnWindow() { return { ok: true }; },
    },
    previewHud: mockHud,
    stateFile: null,
  });
  try {
    ctrl.stateMachine.pinSession("http-snz", {}, 1000);
    ctrl.onSessionEvent({ header: { id: "http-snz" } }, TURN_END);
    await ctrl.runSchedulerTick();
    assert.equal(hudOps.at(-1)[0], "show");

    const snzRes = createMockRes();
    await ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "snooze", sessionId: "http-snz", minutes: 5 } },
      snzRes,
    );
    assert.equal(snzRes.statusCode, 200);
    assert.equal(hudOps.at(-1)[0], "hide", "HTTP 缓刑清空预告后必须立即隐藏原生 HUD");
  } finally {
    ctrl.cleanup();
  }
});

test("B08 & B09 补强｜所有动作响应均携带 instanceId；SSE 慢客户端超时真正 destroy() 底层流释放滞留缓冲", async () => {
  const ctrl = createFocusSummonController({}, {
    bridge: {
      async status() { return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 }; },
      async summon() { return { ok: true }; },
      async returnWindow() { return { ok: true }; },
      resetCircuit() { return { state: "closed" }; },
    },
    stateFile: null,
  });
  try {
    const expectedId = ctrl.getInstanceId();
    for (const action of ["cancelReturn", "resetBridge", "resetMetrics", "testSummon", "testReturn"]) {
      const res = createMockRes();
      await ctrl.handleActionRequest({ method: "POST", headers: {}, body: { action } }, res);
      assert.equal(res.json().instanceId, expectedId, `动作 ${action} 响应必须携带 instanceId`);
    }
    const docRes = createMockRes();
    await ctrl.handleDoctorRequest({ method: "GET", headers: {} }, docRes);
    assert.equal(docRes.json().instanceId, expectedId, "doctor 响应必须携带 instanceId");
  } finally {
    ctrl.cleanup();
  }

  // B09 真实 Node Writable 阻塞流验证：超时后 destroyed === true
  const hub = createSseHub({
    throttleMs: 0,
    heartbeatMs: 50,
    drainTimeoutMs: 50,
    buildPayload: () => ({ ok: true, version: 1, pad: "x".repeat(256) }),
  });
  const blockedStream = new Writable({
    highWaterMark: 32,
    write(_chunk, _enc, _cb) {
      // 故意永不回调 cb，制造真实 Node Writable 缓冲区满载背压
    },
  });
  blockedStream.headersSent = false;
  blockedStream.writeHead = () => { blockedStream.headersSent = true; };
  blockedStream.flushHeaders = () => {};
  const req = new EventEmitter();

  try {
    hub.handleConnect(req, blockedStream);
    assert.equal(hub.getStats().drainingClients, 1);
    await new Promise((r) => setTimeout(r, 95));
    assert.equal(blockedStream.destroyed, true, "慢客户端超时后必须彻底 destroy() 底层阻塞流");
    assert.equal(hub.getStats().activeClients, 0);
  } finally {
    hub.closeAll();
  }
});

test("B10 补强｜无 package.json 时软链指向其他实例绝不误删他人配置；'a: b\\n' 往返 100% 字节保真", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-b10-ext-"));
  const otherDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-other2-"));
  try {
    // 1. 缺少 package.json 但软链指向其他实例 -> 卸载必须零改动 cordis.patch.yml
    const pNoPkg = path.join(tmpDir, "no-pkg");
    mkdirSync(path.join(pNoPkg, "node_modules"), { recursive: true });
    symlinkSync(otherDir, path.join(pNoPkg, "node_modules", "dsh-focus-summon"), "dir");
    const otherYaml = "# >>> dsh-focus-summon begin >>>\n- id: focus-summon\n# <<< dsh-focus-summon end <<<\n";
    writeFileSync(path.join(pNoPkg, "cordis.patch.yml"), otherYaml, "utf8");

    uninstallFromProfile({ profileDir: pNoPkg });
    assert.equal(readFileSync(path.join(pNoPkg, "cordis.patch.yml"), "utf8"), otherYaml);
    assert.equal(readlinkSync(path.join(pNoPkg, "node_modules", "dsh-focus-summon")), otherDir);

    // 2. 原 YAML 为 "a: b\n" 时安装再卸载，逐字节保持 "a: b\n"
    const pExact = path.join(tmpDir, "exact-nl");
    mkdirSync(pExact, { recursive: true });
    writeFileSync(path.join(pExact, "package.json"), JSON.stringify({ name: "p", dependencies: {} }), "utf8");
    writeFileSync(path.join(pExact, "cordis.patch.yml"), "a: b\n", "utf8");
    installToProfile({ profileDir: pExact });
    uninstallFromProfile({ profileDir: pExact });
    assert.equal(readFileSync(path.join(pExact, "cordis.patch.yml"), "utf8"), "a: b\n");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
  }
});

test("B11｜永久错误 accessibility_not_trusted 进入稳定降级态，连续 4 次调度仅拉窗 1 次且 0 次误切 openSession", async () => {
  let now = 1_700_000_000_000;
  let summonCalls = 0;
  const openCalls = [];

  const bridge = {
    async status() {
      return { ok: false, supported: true, accessibilityTrusted: false, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: false,
        scene: {},
        window: { dshOnPrimary: false, dshIsFrontmost: false, accessibilityTrusted: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      summonCalls += 1;
      return { ok: false, error: "accessibility_not_trusted", accessibilityTrusted: false };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, { bridge, stateFile: null, now: () => now, sseThrottleMs: 0 });
  const client = await loadClientModule();
  const sseFrames = [];
  const fakeSseRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write(chunk) {
      const line = String(chunk).split("\n").find((l) => l.startsWith("data: "));
      if (line) sseFrames.push(JSON.parse(line.slice(6)));
      return true;
    },
    end() { this.writableEnded = true; },
    on() {},
    off() {},
  };
  const fakeSseReq = { on() {}, off() {} };

  const store = client.createClientStore(
    { get: (k) => (k === "uiWorkspace" ? { openSession: (id) => openCalls.push(id) } : undefined) },
    { EventSource: null, fetch: async () => ({ ok: true, async json() { return sseFrames.at(-1) || {}; } }) },
  );

  try {
    await ctrl.handleEventsRequest(fakeSseReq, fakeSseRes);
    ctrl.stateMachine.pinSession("b11-perm", { title: "权限缺失测试" }, now);
    ctrl.onSessionEvent({ header: { id: "b11-perm" } }, TURN_END);

    for (let i = 0; i < 4; i += 1) {
      now += 400;
      await ctrl.runSchedulerTick();
      await store.refresh(true);
    }

    assert.equal(summonCalls, 1, "永久权限错误仅应尝试 1 次后进入稳定降级，绝不每 400ms 死循环轰炸");
    assert.equal(openCalls.length, 0, "拉窗硬失败回滚时绝不能反复触发客户端 openSession 抢切会话");
    const entry = ctrl.stateMachine.getSnapshot(now).pinnedSessions[0];
    assert.equal(entry.nativeRetryBlocked, true);
    assert.equal(entry.deferredReason, "accessibility_not_trusted");
  } finally {
    store.dispose();
    ctrl.cleanup();
  }
});

test("B12｜旧拉窗失败回调迟到返回时绑定 summonToken，绝不误回滚新一代成功的手动拉窗", async () => {
  let now = 1_700_000_000_000;
  const firstSummonDeferred = createDeferred();
  let callIdx = 0;

  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: {},
        window: { dshOnPrimary: false, dshIsFrontmost: false, mode: "dual", displayCount: 2 },
      };
    },
    async summon() {
      callIdx += 1;
      if (callIdx === 1) {
        return await firstSummonDeferred.promise;
      }
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true };
    },
  };

  const ctrl = createFocusSummonController({}, { bridge, stateFile: null, now: () => now });
  try {
    ctrl.stateMachine.pinSession("b12", { title: "代际防误回滚" }, now);
    ctrl.onSessionEvent({ header: { id: "b12" } }, TURN_END);

    // 1. 第一次自动拉窗发出，原生暂未返回
    const tickP = ctrl.runSchedulerTick();
    await new Promise((r) => setTimeout(r, 10));

    // 2. 用户退回后再手动拉起 b12（进入新一代 summonToken）
    const pReturn = ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "return", sessionId: "b12" } },
      createMockRes(),
    );
    const pManual = ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "summon", sessionId: "b12" } },
      createMockRes(),
    );

    // 3. 第一次旧自动拉窗迟到返回超时失败；随后第二次手动拉窗真实成功
    firstSummonDeferred.resolve({ ok: false, error: "bridge_timeout" });
    await Promise.all([tickP, pReturn, pManual]);

    assert.equal(ctrl.stateMachine.getSessionPhase("b12"), "summoned", "旧代失败回调绝不能回滚新一代成功拉起");
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, "b12");
  } finally {
    ctrl.cleanup();
  }
});

test("N04 & N05 & N07 & N08 补强｜延迟退回精确记账、合并/失败不虚增、doctor 严格白名单、审批 ID 严格匹配与卸载通知守卫", async () => {
  // 1. N04：非零延迟退回（40ms）真实执行后 returnedAuto 精确 +1；并发合并手动拉窗仅计 1 次；失败不计
  let now = 1_700_000_000_000;
  let failSummon = false;
  const bridge = {
    async status() { return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 }; },
    async probeTick() { return { ok: true, idleMs: 5000, accessibilityTrusted: true, scene: {}, window: { dshOnPrimary: false, mode: "dual", displayCount: 2 } }; },
    async summon() {
      await new Promise((r) => setTimeout(r, 15));
      return failSummon ? { ok: false, error: "ax_write_failed" } : { ok: true, mode: "dual" };
    },
    async returnWindow() { return { ok: true }; },
  };
  const ctrl = createFocusSummonController({}, {
    bridge,
    stateFile: null,
    now: () => now,
    config: { autoReturnDelayMs: 40, previewLeadMs: 0 },
  });
  try {
    ctrl.stateMachine.pinSession("n04-d", {}, now);
    ctrl.onSessionEvent({ header: { id: "n04-d" } }, TURN_END);
    await ctrl.runSchedulerTick();
    assert.equal(ctrl.getMetricsSummary(now).totals.summoned, 1);

    // 触发 40ms 延迟退回并等待自然执行完毕
    ctrl.onSessionEvent({ header: { id: "n04-d" } }, USER_MSG);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctrl.getMetricsSummary(now).totals.returnedAuto, 1, "默认延迟退回真实执行后必须精确记录 returnedAuto +1");

    // 两次并发同向手动拉窗（底层合并仅执行 1 次），账本只能 +1（总计 2）
    await Promise.all([
      ctrl.handleActionRequest({ method: "POST", headers: {}, body: { action: "summon", sessionId: "n04-d" } }, createMockRes()),
      ctrl.handleActionRequest({ method: "POST", headers: {}, body: { action: "summon", sessionId: "n04-d" } }, createMockRes()),
    ]);
    assert.equal(ctrl.getMetricsSummary(now).totals.summoned, 2, "同向合并的手动拉窗绝不能虚增账本");

    // 手动拉窗硬失败绝不计入 summoned
    failSummon = true;
    await ctrl.handleActionRequest({ method: "POST", headers: {}, body: { action: "summon", sessionId: "n04-d" } }, createMockRes());
    assert.equal(ctrl.getMetricsSummary(now).totals.summoned, 2, "手动拉窗失败绝不能计入 summoned");
  } finally {
    ctrl.cleanup();
  }

  // 2. N05：向 totals / deferredByReason 注入额外敏感字段，doctor 严格字段白名单必须彻底剥离
  const report = buildDoctorReport({
    platform: "darwin",
    snapshot: { config: { enabled: true }, pinnedSessions: [] },
    bridge: { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 },
    metrics: {
      totals: { pinned: 1, leakedSecretPath: "/Users/bob/secret-key.pem" },
      deferredByReason: { meeting_app: 2, secretReasonKey: "top-secret-session" },
      last7Days: [],
      topSnoozedSessions: [{ sessionId: "secret-sid", title: "秘密" }],
    },
  });
  const docJson = JSON.stringify(report);
  assert.doesNotMatch(docJson, /leakedSecretPath|secret-key\.pem|secretReasonKey|top-secret-session|secret-sid/);

  // 3. N07：approval/asked 带 callId 时，不同 ID 或缺 ID 不误解除；question 带 callId 时缺 ID 不误解除
  const sm = createFocusSummonStateMachine();
  sm.pinSession("n07", {}, 1000);
  sm.handleSessionEvent("n07", { type: "approval/asked", data: { callId: "appr-100" } }, 1100);
  sm.handleSessionEvent("n07", { type: "approval/resolved", data: { callId: "appr-999" } }, 1200);
  assert.equal(sm.getSessionPhase("n07"), "waiting_idle", "不匹配的审批 ID 绝不能解除当前审批等待");
  sm.handleSessionEvent("n07", { type: "approval/resolved", data: {} }, 1300);
  assert.equal(sm.getSessionPhase("n07"), "waiting_idle", "缺失 ID 的审批完成事件绝不能误解有明确 ID 的审批");
  sm.handleSessionEvent("n07", { type: "approval/resolved", data: { callId: "appr-100" } }, 1400);
  assert.equal(sm.getSessionPhase("n07"), "watching");

  sm.handleSessionEvent("n07", { type: "tool/call", data: { name: "ask_user", callId: "q-200", arguments: {} } }, 1500);
  sm.handleSessionEvent("n07", { type: "tool/result", data: {} }, 1600);
  assert.equal(sm.getSessionPhase("n07"), "waiting_idle", "缺失 callId 的 tool/result 绝不能误解有明确 ID 的提问");
  sm.handleSessionEvent("n07", { type: "tool/result", data: { callId: "q-200" } }, 1700);
  assert.equal(sm.getSessionPhase("n07"), "watching");

  // 4. N08：Client 卸载后点击旧桌面通知，绝不调用 window.focus() 与 openSession()
  const client = await loadClientModule();
  let focusCalls = 0;
  let openCalls = 0;
  let capturedNotif = null;
  class MockNotification {
    static permission = "granted";
    constructor() {
      this.onclick = null;
      capturedNotif = this;
    }
    close() {}
  }
  const store = client.createClientStore(
    { get: (k) => (k === "uiWorkspace" ? { openSession: () => { openCalls += 1; } } : undefined) },
    {
      EventSource: null,
      window: { focus: () => { focusCalls += 1; }, Notification: MockNotification },
      fetch: async () => ({
        ok: true,
        async json() {
          return {
            ok: true,
            instanceId: "inst-n08",
            version: 1,
            bridge: { ok: false, supported: false },
            state: {
              config: { enabled: true, enableWebNotification: true },
              activeSummonedSessionId: "s-n08",
              activeSession: { sessionId: "s-n08", title: "测试", phase: "summoned", summonToken: 1 },
              pinnedSessions: [],
            },
          };
        },
      }),
    },
  );
  await store.refresh(true);
  assert.ok(capturedNotif && typeof capturedNotif.onclick === "function");
  const openBeforeDispose = openCalls;
  store.dispose();
  capturedNotif.onclick();
  assert.equal(focusCalls, 0, "卸载后点击桌面通知绝不能再调用 window.focus()");
  assert.equal(openCalls, openBeforeDispose, "卸载后点击桌面通知绝不能再调用 openSession()");
});
