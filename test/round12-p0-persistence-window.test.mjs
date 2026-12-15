import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  computeNextMorningTimestamp,
  createFocusSummonStateMachine,
} from "../lib/state-machine.js";
import { createFocusSummonController } from "../index.js";
import { upsertMarkedBlock, installToProfile } from "../scripts/install-desktop.mjs";

const TURN_END = { type: "turn/end", data: { reason: { kind: "completed" } } };
const APPROVAL_ASKED = {
  type: "approval/asked",
  data: { callId: "call-app-1", toolName: "run_command", reason: "部署线上环境" },
};
const APPROVAL_RESOLVED = { type: "approval/resolved", data: { callId: "call-app-1" } };
const USER_MSG = { type: "user/message", data: { source: { kind: "user" } } };

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r12-"));
}

function createMockRes() {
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

function createHostHarness({ stateFile, sessionsSvc = null, startNow = 1_770_000_000_000, config = {} } = {}) {
  let now = startNow;
  const calls = {
    summon: 0,
    returnWindow: 0,
    keepOnPrimary: 0,
    probeTick: 0,
  };
  const bridge = {
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async probeTick() {
      calls.probeTick += 1;
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: {
          mode: "dual",
          displayCount: 2,
          dshRunning: true,
          dshHasWindow: true,
          dshOnPrimary: false,
          dshIsFrontmost: false,
        },
      };
    },
    async summon() {
      calls.summon += 1;
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      calls.returnWindow += 1;
      return { ok: true, mode: "dual" };
    },
    async keepOnPrimary() {
      calls.keepOnPrimary += 1;
      return { ok: true, keptOnPrimary: true };
    },
  };

  const ctx = {
    get(key) {
      if (key === "sessions") return sessionsSvc;
      return null;
    },
    sessions: sessionsSvc,
    on() {
      return () => {};
    },
  };

  const ctrl = createFocusSummonController(ctx, {
    stateFile,
    bridge,
    now: () => now,
    persistDebounceMs: 10,
    urgentPersistDelayMs: 0,
    config: {
      idleGuardMs: 2000,
      enableNativeHud: false,
      ...config,
    },
  });

  return {
    ctrl,
    calls,
    get now() {
      return now;
    },
    setNow(nextNow) {
      now = nextNow;
    },
    advance(ms) {
      now += ms;
    },
  };
}

async function loadClientModule(mockReact = null, mockWindow = null) {
  let registeredDef = null;
  const fakeWindow = mockWindow || {};
  fakeWindow.__ModuleLoader__ = {
    load(def) {
      registeredDef = def;
    },
  };
  globalThis.window = fakeWindow;
  await import(`../client.js?r12=${Date.now()}-${Math.random()}`);
  assert.ok(registeredDef, "client.js 应通过 __ModuleLoader__.load 注册");
  return registeredDef.factory((id) => {
    if (id === "react") return mockReact;
    return null;
  });
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectNodes(child, out);
  }
  return out;
}

function nodeText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return Array.isArray(node.children) ? node.children.map(nodeText).join("") : "";
}

test("P0-1｜approval/asked 执行明日再办后跨重启保留记忆，次日 09:30 原样保留触发原因与详情", () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  const baseNow = new Date(2026, 4, 10, 16, 0, 0, 0).getTime();
  const expectedTomorrow = computeNextMorningTimestamp(baseNow, 9, 30);

  const h1 = createHostHarness({ stateFile, startNow: baseNow });
  try {
    const sm1 = h1.ctrl.stateMachine;
    sm1.pinSession("s_app", { title: "生产发布" }, h1.now);
    h1.ctrl.onSessionEvent({ header: { id: "s_app" } }, APPROVAL_ASKED);
    const snapBefore = sm1.getSnapshot(h1.now).pinnedSessions[0];
    assert.equal(snapBefore.phase, "waiting_idle");
    assert.equal(snapBefore.triggerReason, "approval");
    assert.match(snapBefore.triggerDetail, /run_command.*部署线上环境/);

    const tmrRes = sm1.snoozeUntilTomorrow("s_app", h1.now);
    assert.equal(tmrRes.ok, true);
    h1.ctrl.flushPersistSync();
  } finally {
    h1.ctrl.cleanup();
  }

  // 销毁控制器并在次日 09:00（未到 09:30）重启重建
  const beforeMorning = expectedTomorrow - 30 * 60_000;
  const h2 = createHostHarness({ stateFile, startNow: beforeMorning });
  try {
    h2.ctrl.start();
    assert.equal(h2.ctrl.getSchedulerMode(), "snoozed");
    const sm2 = h2.ctrl.stateMachine;
    const restored = sm2.getSnapshot(h2.now).pinnedSessions[0];
    assert.equal(restored.phase, "snoozed");
    assert.equal(restored.snoozeUntil, expectedTomorrow);
    assert.equal(restored.triggerReason, "approval");
    assert.match(restored.triggerDetail, /run_command.*部署线上环境/);
    assert.equal(restored.blockingKind, "approval");

    // 到期前 tick 不唤醒
    const earlyEffects = sm2.evaluateTick({ idleMs: 5000, now: h2.now });
    assert.deepEqual(earlyEffects, []);

    // 时间推进到次日 09:30 后自动转入 waiting_idle 并拉起，保留原 triggerReason / triggerDetail
    h2.setNow(expectedTomorrow);
    const wakeEffects = sm2.evaluateTick({ idleMs: 5000, now: h2.now });
    assert.equal(wakeEffects.length, 1);
    assert.equal(wakeEffects[0].type, "summon_window");
    assert.equal(wakeEffects[0].triggerReason, "approval");
    assert.match(wakeEffects[0].triggerDetail, /run_command.*部署线上环境/);

    const active = sm2.getSnapshot(h2.now).activeSession;
    assert.equal(active.snoozeExpired, true);
    assert.equal(active.triggerReason, "approval");
    assert.equal(active.blockingKind, "approval");

    // 审批解决回归 watching 后，snoozeExpired 复位为 false
    sm2.handleSessionEvent("s_app", APPROVAL_RESOLVED, {}, h2.now + 1000);
    assert.equal(sm2.getSnapshot(h2.now + 1000).pinnedSessions[0].snoozeExpired, false);
  } finally {
    h2.ctrl.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1｜summoned/waiting_idle 重启恢复为 waiting_idle 并享 5 秒静默缓冲，start() 调度器能感知", async () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  const startNow = 1_770_000_000_000;

  const h1 = createHostHarness({ stateFile, startNow });
  try {
    const sm1 = h1.ctrl.stateMachine;
    sm1.pinSession("s_sum", { title: "已拉起线程" }, h1.now);
    sm1.pinSession("s_wait", { title: "待呈报线程" }, h1.now + 10);
    h1.ctrl.onSessionEvent({ header: { id: "s_sum" } }, TURN_END);
    await h1.ctrl.runSchedulerTick();
    assert.equal(sm1.getSessionPhase("s_sum"), "summoned");

    h1.ctrl.onSessionEvent({ header: { id: "s_wait" } }, APPROVAL_ASKED);
    assert.equal(sm1.getSessionPhase("s_wait"), "waiting_idle");
    h1.ctrl.flushPersistSync();
  } finally {
    h1.ctrl.cleanup();
  }

  // 重启恢复：summoned 降级为 waiting_idle；start() 立即进入 waiting 模式，但 5 秒内不拉窗且不探针
  const restartNow = startNow + 10_000;
  const h2 = createHostHarness({ stateFile, startNow: restartNow });
  try {
    h2.ctrl.start();
    assert.equal(h2.ctrl.getSchedulerMode(), "waiting");
    const snap = h2.ctrl.stateMachine.getSnapshot(h2.now);
    assert.equal(snap.activeSummonedSessionId, null);
    assert.equal(snap.pinnedSessions.find((s) => s.sessionId === "s_sum").phase, "waiting_idle");
    assert.equal(snap.pinnedSessions.find((s) => s.sessionId === "s_wait").phase, "waiting_idle");

    // 5 秒内（如 +4000ms）tick 不拉窗也不触发原生探针
    h2.setNow(restartNow + 4000);
    await h2.ctrl.runSchedulerTick();
    assert.equal(h2.calls.summon, 0);
    assert.equal(h2.calls.probeTick, 0);
    assert.equal(h2.ctrl.stateMachine.getSnapshot(h2.now).activeSummonedSessionId, null);

    // 满 5 秒后正常走场景守卫与停手检测并拉起
    h2.setNow(restartNow + 5000);
    await h2.ctrl.runSchedulerTick();
    assert.equal(h2.calls.probeTick, 1);
    assert.equal(h2.calls.summon, 1);
    assert.ok(h2.ctrl.stateMachine.getSnapshot(h2.now).activeSummonedSessionId);
  } finally {
    h2.ctrl.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1｜水合时对已到期 snoozed 恢复为 waiting_idle + 5 秒缓冲，空 triggerReason 兜底为 snooze-expired", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000 });
  const now = 50_000;
  sm.hydratePersistedState(
    {
      version: 1,
      sessions: [
        {
          sessionId: "s_exp",
          title: "过期缓刑",
          phase: "snoozed",
          snoozeUntil: now - 1000,
          snoozeCount: 2,
          triggerReason: null,
          triggerDetail: null,
        },
      ],
    },
    now,
  );

  const entry = sm.getSnapshot(now).pinnedSessions[0];
  assert.equal(entry.phase, "waiting_idle");
  assert.equal(entry.snoozeExpired, true);
  assert.equal(entry.triggerReason, "snooze-expired");
  assert.deepEqual(sm.evaluateTick({ idleMs: 5000, now: now + 3000 }), []);
  const eff = sm.evaluateTick({ idleMs: 5000, now: now + 5000 });
  assert.equal(eff.length, 1);
  assert.equal(eff[0].type, "summon_window");
});

test("P0-1｜孤儿会话清理：仅当宿主 sessions 集合明确非空且不含该 ID 时移除", async () => {
  const dir = makeTempDir();
  const stateFileEmpty = path.join(dir, "state-empty.json");
  const stateFileReady = path.join(dir, "state-ready.json");

  // 1. 宿主列表为空对象时不误删
  const emptySessionsSvc = { list: { getSnapshot: () => ({ byId: {} }) } };
  const hEmpty = createHostHarness({ stateFile: stateFileEmpty, sessionsSvc: emptySessionsSvc });
  try {
    hEmpty.ctrl.stateMachine.pinSession("s1", { title: "保留项" }, hEmpty.now);
    hEmpty.ctrl.start();
    assert.equal(hEmpty.ctrl.stateMachine.getSnapshot(hEmpty.now).pinnedCount, 1);
  } finally {
    hEmpty.ctrl.cleanup();
  }

  // 2. 宿主列表明确非空时，自动清除孤儿 s_orphan，保留 s_alive，且不计入归档率
  const readySessionsSvc = {
    list: {
      getSnapshot: () => ({
        byId: { s_alive: { id: "s_alive", title: "存活线程" } },
      }),
    },
  };
  const hSeed = createHostHarness({ stateFile: stateFileReady });
  try {
    hSeed.ctrl.stateMachine.pinSession("s_alive", { title: "存活线程" }, hSeed.now);
    hSeed.ctrl.stateMachine.pinSession("s_orphan", { title: "已删线程" }, hSeed.now + 10);
    hSeed.ctrl.flushPersistSync();
  } finally {
    hSeed.ctrl.cleanup();
  }

  const hReady = createHostHarness({ stateFile: stateFileReady, sessionsSvc: readySessionsSvc });
  try {
    hReady.ctrl.start();
    const stateRes = createMockRes();
    await hReady.ctrl.handleStateRequest({ url: "/plugins/focus-summon/state" }, stateRes);
    const snap = stateRes.json().state;
    assert.equal(snap.pinnedCount, 1);
    assert.equal(snap.pinnedSessions[0].sessionId, "s_alive");
    assert.equal(stateRes.json().metrics.totals.archived, 0);
  } finally {
    hReady.ctrl.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2｜shouldKeepOnPrimary 全动作贯彻：already_on_primary 归档/取消/缓刑/明日再办不发 return_window", async () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 1000 });
  const primaryWin = {
    mode: "dual",
    displayCount: 2,
    dshRunning: true,
    dshHasWindow: true,
    dshOnPrimary: true,
    dshIsFrontmost: true,
  };

  for (const [idx, op] of ["archive", "unpin", "snooze", "tomorrow"].entries()) {
    const sid = `s_${op}`;
    const t = 10_000 + idx * 10_000;
    sm.pinSession(sid, { title: sid }, t);
    sm.handleSessionEvent(sid, TURN_END, {}, t + 100);
    const eff = sm.evaluateTick({ idleMs: 2000, windowState: primaryWin, now: t + 2000 });
    assert.equal(eff[0].reason, "already_on_primary");

    let res;
    if (op === "archive") res = sm.archiveSession(sid, t + 3000);
    else if (op === "unpin") res = sm.unpinSession(sid, t + 3000);
    else if (op === "snooze") res = sm.snoozeSession(sid, 5, t + 3000);
    else res = sm.snoozeUntilTomorrow(sid, t + 3000);

    assert.equal(res.ok, true);
    assert.ok(
      !res.effects.some((e) => e.type === "return_window"),
      `already_on_primary 执行 ${op} 时绝不发出 return_window`,
    );
  }

  // 若队列有下一个接管会话 s_next，归档 s_first 应正常交接 focus_session
  sm.pinSession("s_first", { title: "一" }, 90_000);
  sm.pinSession("s_next", { title: "二" }, 90_010);
  sm.handleSessionEvent("s_first", TURN_END, {}, 90_100);
  sm.evaluateTick({ idleMs: 2000, windowState: primaryWin, now: 91_000 });
  sm.handleSessionEvent("s_next", TURN_END, {}, 91_100);
  sm.evaluateTick({ idleMs: 2000, windowState: primaryWin, now: 92_000 });
  const handover = sm.archiveSession("s_first", 93_000);
  assert.deepEqual(handover.effects, [{ type: "focus_session", sessionId: "s_next" }]);
});

test("P0-2｜keepOnPrimary 动作：取消 pendingReturn、标记 already_on_primary、清理桥接状态且后续提交不踢窗", async () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  const h = createHostHarness({ stateFile, config: { autoReturnDelayMs: 1200 } });
  try {
    const sm = h.ctrl.stateMachine;
    sm.pinSession("s_keep", { title: "留在主屏深聊" }, h.now);
    h.ctrl.onSessionEvent({ header: { id: "s_keep" } }, TURN_END);
    await h.ctrl.runSchedulerTick();
    assert.equal(sm.getSnapshot(h.now).activeSession.summonOrigin, "auto_moved");

    // 用户发起动作将当前会话留在主屏（兼容 kebab-case keep-on-primary）
    const keepRes = createMockRes();
    await h.ctrl.handleActionRequest(
      { body: { action: "keep-on-primary", sessionId: "s_keep" } },
      keepRes,
    );
    assert.equal(keepRes.statusCode, 200);
    assert.equal(keepRes.json().ok, true);
    assert.equal(keepRes.json().action, "keepOnPrimary");
    assert.equal(h.calls.keepOnPrimary, 1);
    assert.equal(sm.getSnapshot(h.now).activeSession.summonOrigin, "already_on_primary");

    // 之后提交下一轮消息、或再次拉起后归档/缓刑，均不再产生 return_window / returnWindow
    h.ctrl.onSessionEvent({ header: { id: "s_keep" } }, USER_MSG);
    assert.equal(h.ctrl.getPendingReturn(), null);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.calls.returnWindow, 0);

    // 验证如果在 pendingReturn 倒计时中调用 keepOnPrimary 也能同步撤销倒计时
    sm.summonNow("s_keep", h.now);
    h.ctrl.onSessionEvent({ header: { id: "s_keep" } }, USER_MSG);
    assert.ok(h.ctrl.getPendingReturn());
    const keepRes2 = createMockRes();
    await h.ctrl.handleActionRequest({ body: { action: "keepOnPrimary", sessionId: "s_keep" } }, keepRes2);
    assert.equal(keepRes2.json().ok, true);
    assert.equal(h.ctrl.getPendingReturn(), null);
    assert.equal(h.calls.returnWindow, 0);
  } finally {
    h.ctrl.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2｜默认配置、patch、install-desktop 与 Swift 原生桥 keep-on-primary 同步验证", () => {
  assert.equal(DEFAULT_CONFIG.autoReturnDelayMs, 1200);

  const patchYml = fs.readFileSync(
    fileURLToPath(new URL("../cordis.patch.yml", import.meta.url)),
    "utf8",
  );
  assert.match(patchYml, /autoReturnDelayMs:\s*1200/);

  const tmpDir = makeTempDir();
  try {
    installToProfile({ profileDir: tmpDir });
    const installedPatch = fs.readFileSync(path.join(tmpDir, "cordis.patch.yml"), "utf8");
    assert.match(installedPatch, /autoReturnDelayMs:\s*1200/);
    assert.equal(upsertMarkedBlock("", "# >>> dsh-focus-summon begin >>>\nold\n# <<< dsh-focus-summon end <<<", { preserveExisting: false }).length > 0, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 若当前在 macOS 且原生桥已编译，验证 keep-on-primary CLI 精确写回 originOnPrimary=true 并清空 savedSidecarFrame
  const binPath = fileURLToPath(new URL("../native/bin/macos-window-bridge", import.meta.url));
  if (process.platform === "darwin" && fs.existsSync(binPath)) {
    const bridgeDir = makeTempDir();
    const bridgeStateFile = path.join(bridgeDir, "bridge-state.json");
    try {
      fs.writeFileSync(
        bridgeStateFile,
        JSON.stringify({
          originOnPrimary: false,
          savedSidecarFrame: { x: 1920, y: 0, width: 1000, height: 800 },
          savedDisplayId: 2,
        }),
      );
      const stdout = execFileSync(binPath, ["keep-on-primary", "--state-file", bridgeStateFile], {
        encoding: "utf8",
      });
      const outJson = JSON.parse(stdout.trim());
      assert.equal(outJson.ok, true);
      assert.equal(outJson.keptOnPrimary, true);
      const saved = JSON.parse(fs.readFileSync(bridgeStateFile, "utf8"));
      assert.equal(saved.originOnPrimary, true);
      assert.equal(saved.savedSidecarFrame, undefined);
      assert.equal(saved.savedDisplayId, undefined);
    } finally {
      fs.rmSync(bridgeDir, { recursive: true, force: true });
    }
  }
});

test("P0-1 & P0-2｜前端 UI 常驻「🌙 明日再办」「📌 留在主屏」「✖ 取消督办」与快捷键/自动留窗", async () => {
  const registered = [];
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      const val = typeof init === "function" ? init() : init;
      return [val, () => {}];
    },
    useEffect() {},
  };
  const winListeners = {};
  const fakeWin = {
    addEventListener(type, fn) {
      winListeners[type] = fn;
    },
    removeEventListener(type) {
      delete winListeners[type];
    },
  };
  const clientMod = await loadClientModule(fakeReact, fakeWin);

  const {
    matchFocusShortcut,
    shouldAutoCancelReturnOnKeydown,
    shouldAutoCancelReturnOnPointerdown,
  } = clientMod;

  // 1. 快捷键纠偏与输入框 Esc 撤销退回
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", isComposing: false, target: { tagName: "TEXTAREA" } },
      { hasActiveSession: false, hasPendingReturn: true },
    ),
    "cancelReturn",
  );
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", isComposing: true, target: { tagName: "TEXTAREA" } },
      { hasActiveSession: false, hasPendingReturn: true },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { key: "Escape", target: { tagName: "DIV" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    null,
  );
  assert.equal(
    matchFocusShortcut(
      { metaKey: true, shiftKey: true, code: "KeyD", target: { tagName: "BODY" } },
      { hasActiveSession: false, hasPendingReturn: false },
    ),
    "toggleOverview",
  );
  assert.equal(
    matchFocusShortcut(
      { altKey: true, shiftKey: true, code: "KeyA", target: { tagName: "BODY" } },
      { hasActiveSession: true, hasPendingReturn: false },
    ),
    "archive",
  );

  // 2. pendingReturn 期间按键/点击自动 cancelReturn，排除纯修饰键、退回快捷键与退回按钮自身
  assert.equal(
    shouldAutoCancelReturnOnKeydown(
      { key: "a", code: "KeyA", target: { tagName: "TEXTAREA" } },
      { hasPendingReturn: true, hasActiveSession: false },
    ),
    true,
  );
  assert.equal(
    shouldAutoCancelReturnOnKeydown(
      { key: "Alt", altKey: true, target: { tagName: "BODY" } },
      { hasPendingReturn: true, hasActiveSession: true },
    ),
    false,
  );
  assert.equal(
    shouldAutoCancelReturnOnKeydown(
      { key: "R", code: "KeyR", altKey: true, shiftKey: true, target: { tagName: "BODY" } },
      { hasPendingReturn: true, hasActiveSession: true },
    ),
    false,
  );
  assert.equal(
    shouldAutoCancelReturnOnPointerdown(
      { target: { getAttribute: () => null } },
      { hasPendingReturn: true },
    ),
    true,
  );
  assert.equal(
    shouldAutoCancelReturnOnPointerdown(
      { target: { closest: (sel) => (sel === "[data-fs-no-auto-cancel]" ? {} : null) } },
      { hasPendingReturn: true },
    ),
    false,
  );

  // 3. 验证 UI 组件渲染（snoozeCount === 0 也常驻渲染「🌙 明日再办」）
  const postedActions = [];
  const postedPins = [];
  let storeSubscriber = null;
  let mockState = {
    snapshot: {
      config: { snoozeMinutes: 5, autoReturnDelayMs: 1200, enabled: true },
      activeSession: {
        sessionId: "s1",
        title: "主线任务",
        phase: "summoned",
        snoozeCount: 0,
        procrastinationWarning: false,
        triggerReason: "turn-end",
        summonOrigin: "auto_moved",
      },
      pinnedSessions: [
        {
          sessionId: "s1",
          title: "主线任务",
          phase: "summoned",
          snoozeCount: 0,
          procrastinationWarning: false,
          pinnedAt: 1000,
        },
      ],
      summonQueue: ["s1"],
      previewSessions: [],
    },
    pendingReturn: null,
    overviewOpen: true,
    toast: null,
    bridge: { accessibilityTrusted: true, mode: "dual", displayCount: 2 },
  };
  const fakeCtx = {
    slots: {
      inject: (_name, fn) => fn(),
      register(meta, component) {
        registered.push({ meta, component });
        return () => {};
      },
    },
    fetch: async (url, reqOpts) => {
      const body = reqOpts?.body ? JSON.parse(reqOpts.body) : {};
      if (url.endsWith("/action")) postedActions.push(body);
      if (url.endsWith("/pin")) postedPins.push(body);
      return { ok: true, json: async () => ({ ok: true, state: mockState.snapshot }) };
    },
  };

  // 通过直接调用 store + apply 覆盖监听器与按钮渲染
  const cleanup = clientMod.apply(fakeCtx);
  try {
    // 核对 keydown / pointerdown 监听器已挂到 window
    assert.equal(typeof winListeners.keydown, "function");
    assert.equal(typeof winListeners.pointerdown, "function");

    const store = clientMod.createClientStore(fakeCtx, {
      fetch: fakeCtx.fetch,
      document: null,
      window: fakeWin,
    });
    const origUseState = fakeReact.useState;
    fakeReact.useState = () => [mockState, (fn) => { storeSubscriber = fn; }];
    const overlaySlot = registered.find((x) => x.meta.id === "dsh-focus-summon-overlay");
    assert.ok(overlaySlot);
    const tree = overlaySlot.component();
    fakeReact.useState = origUseState;
    void storeSubscriber;
    void store;

    const nodes = collectNodes(tree);
    const buttons = nodes.filter((n) => n.type === "button");
    const buttonTexts = buttons.map((b) => nodeText(b));

    // 横幅 + 作战室均包含「🌙 明日再办」
    assert.equal(buttonTexts.filter((t) => t.includes("明日再办")).length, 2);
    // 横幅包含「📌 留在主屏」
    assert.ok(buttonTexts.some((t) => t.includes("留在主屏")));
    // 作战室包含「✖ 取消督办」
    assert.ok(buttonTexts.some((t) => t.includes("取消关注")));
    // 关注列表底栏快捷键文案同步
    const hintText = nodeText(tree);
    assert.match(hintText, /⌘⇧D 关注列表/);
    assert.match(hintText, /⌥⇧A 完成/);
  } finally {
    cleanup();
  }
});
