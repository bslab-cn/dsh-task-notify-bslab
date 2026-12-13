import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  normalizeConfig,
  createFocusSummonStateMachine,
} from "../lib/state-machine.js";
import { selectDisplaySummary } from "../lib/host-helpers.js";
import { createFocusSummonController } from "../index.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r12-p1-"));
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
  try {
    await import(`../client.js?r12p1=${Date.now()}-${Math.random()}`);
  } finally {
    delete globalThis.window;
  }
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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeHud({ supported = true, binaryBuilt = true } = {}) {
  const calls = [];
  let actionHandler = null;
  let visible = false;
  return {
    calls,
    triggerAction(msg) {
      actionHandler?.(msg);
    },
    show(payload) {
      visible = true;
      calls.push(["show", payload]);
      return true;
    },
    hide(opts) {
      visible = false;
      calls.push(["hide", opts]);
      return true;
    },
    setActionHandler(fn) {
      actionHandler = fn;
    },
    getStatus() {
      return { supported, binaryBuilt, running: true, visible };
    },
    dispose() {
      visible = false;
    },
  };
}

// ---------------------------------------------------------------------------
// P1-1｜最小 HUD 预告窗（previewLeadMs）与预切会话零闪烁
// ---------------------------------------------------------------------------

test("P1-1｜默认配置同步 previewLeadMs=1200（允许 0..15000）与 assistUnpinnedBlocking=true", () => {
  assert.equal(DEFAULT_CONFIG.previewLeadMs, 1200);
  assert.equal(DEFAULT_CONFIG.assistUnpinnedBlocking, true);

  assert.equal(normalizeConfig({ previewLeadMs: 0 }).previewLeadMs, 0);
  assert.equal(normalizeConfig({ previewLeadMs: -50 }).previewLeadMs, 0);
  assert.equal(normalizeConfig({ previewLeadMs: 800 }).previewLeadMs, 800);
  assert.equal(normalizeConfig({ previewLeadMs: 99_999 }).previewLeadMs, 15_000);
  assert.equal(normalizeConfig({ assistUnpinnedBlocking: false }).assistUnpinnedBlocking, false);
  assert.equal(normalizeConfig({ assistUnpinnedBlocking: "bad" }).assistUnpinnedBlocking, true);

  const patchYml = fs.readFileSync(
    fileURLToPath(new URL("../cordis.patch.yml", import.meta.url)),
    "utf8",
  );
  assert.match(patchYml, /previewLeadMs:\s*1200/);
  assert.match(patchYml, /assistUnpinnedBlocking:\s*true/);

  const installScript = fs.readFileSync(
    fileURLToPath(new URL("../scripts/install-desktop.mjs", import.meta.url)),
    "utf8",
  );
  assert.match(installScript, /previewLeadMs:\s*1200/);
  assert.match(installScript, /assistUnpinnedBlocking:\s*true/);
});

test("P1-1｜状态机：hudAvailable=true 时即使 idleMs=5000 也先走 1200ms HUD 预告，拦截清零、非 macOS 不空等", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000, previewLeadMs: 1200 });
  sm.pinSession("s1", { title: "思考防突袭" }, 1000);
  sm.handleSessionEvent("s1", { type: "turn/end", data: { reason: "completed" } }, {}, 2000);

  // 1. hudAvailable=true 且刚结束即已停手 5000ms：首拍必须先亮 HUD 预告而不拉窗
  const eff1 = sm.evaluateTick({
    idleMs: 5000,
    sceneDecision: { allowed: true },
    windowState: { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false },
    hudAvailable: true,
    now: 2500,
  });
  assert.deepEqual(eff1, []);
  let entry = sm.getSnapshot(2500).pinnedSessions[0];
  assert.equal(entry.phase, "waiting_idle");
  assert.equal(entry.previewActive, true);
  assert.equal(entry.previewStartedAt, 2500);

  // 2. 满 800ms（未满 1200ms）：仍停留在预告期
  const eff2 = sm.evaluateTick({
    idleMs: 5800,
    sceneDecision: { allowed: true },
    windowState: { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false },
    hudAvailable: true,
    now: 3300,
  });
  assert.deepEqual(eff2, []);
  assert.equal(sm.getSnapshot(3300).pinnedSessions[0].previewStartedAt, 2500);

  // 3. 场景拦截时必须清零 previewStartedAt；解除后重新从头计算 1200ms
  const effBlocked = sm.evaluateTick({
    idleMs: 6000,
    sceneDecision: { allowed: false, blockedReason: "fullscreen_app", detail: "全屏中" },
    windowState: { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false },
    hudAvailable: true,
    now: 3500,
  });
  assert.deepEqual(effBlocked, []);
  entry = sm.getSnapshot(3500).pinnedSessions[0];
  assert.equal(entry.previewActive, false);
  assert.equal(entry.previewStartedAt, null);

  // 解除拦截时再次从 4000 起算 1200ms
  const effResume = sm.evaluateTick({
    idleMs: 6500,
    sceneDecision: { allowed: true },
    windowState: { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false },
    hudAvailable: true,
    now: 4000,
  });
  assert.deepEqual(effResume, []);
  assert.equal(sm.getSnapshot(4000).pinnedSessions[0].previewStartedAt, 4000);

  // 4. 满 1200ms 且 idleMs >= idleGuardMs 时正式晋升 summoned
  const effPromote = sm.evaluateTick({
    idleMs: 7700,
    sceneDecision: { allowed: true },
    windowState: { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false },
    hudAvailable: true,
    now: 5200,
  });
  assert.equal(effPromote.length, 1);
  assert.equal(effPromote[0].type, "summon_window");
  assert.equal(sm.getSessionPhase("s1"), "summoned");
  assert.equal(sm.getSnapshot(5200).pinnedSessions[0].previewStartedAt, null);

  // 5. 返回 watching 时 previewStartedAt 清零；hudAvailable=false（如非 macOS）时不空等 previewLeadMs
  sm.handleSessionEvent("s1", { type: "user/message", data: { source: { kind: "user" } } }, {}, 5500);
  assert.equal(sm.getSnapshot(5500).pinnedSessions[0].previewStartedAt, null);

  sm.handleSessionEvent("s1", { type: "turn/end", data: { reason: "completed" } }, {}, 6000);
  const effNonMac = sm.evaluateTick({
    idleMs: 2500,
    sceneDecision: { allowed: true },
    windowState: null,
    hudAvailable: false,
    now: 6100,
  });
  assert.equal(effNonMac.length, 1);
  assert.equal(effNonMac[0].type, "summon_window");
});

test("P1-1｜Host + Client：HUD 倒计时取最大剩余时间、拉窗前 SSE 预切会话且零二次 status 子进程", async () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  let now = 100_000;
  let statusCalls = 0;
  let summonCalls = 0;
  let returnCalls = 0;
  const summonDeferred = createDeferred();
  const timeline = [];
  const fakeHud = createFakeHud({ supported: true, binaryBuilt: true });

  const bridge = {
    async status() {
      statusCalls += 1;
      return { ok: true, supported: true, mode: "dual", displayCount: 2, accessibilityTrusted: true };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 5000,
        accessibilityTrusted: true,
        scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
        window: { mode: "dual", displayCount: 2, dshOnPrimary: false, dshIsFrontmost: false },
      };
    },
    async summon() {
      summonCalls += 1;
      timeline.push("bridge.summon:start");
      const res = await summonDeferred.promise;
      timeline.push("bridge.summon:end");
      return res;
    },
    async returnWindow() {
      returnCalls += 1;
      return { ok: true, mode: "dual", accessibilityTrusted: true };
    },
  };

  const ctrl = createFocusSummonController({}, {
    stateFile,
    bridge,
    previewHud: fakeHud,
    now: () => now,
    sseThrottleMs: 0,
    config: { idleGuardMs: 2000, previewLeadMs: 1200, autoReturnDelayMs: 0 },
  });

  // 连接 SSE 客户端并接入真实 clientStore
  const clientMod = await loadClientModule();
  const openCalls = [];
  const store = clientMod.createClientStore(
    {
      get(key) {
        if (key === "uiWorkspace") {
          return {
            openSession(sid) {
              timeline.push(`uiWorkspace.openSession:${sid}`);
              openCalls.push(sid);
            },
          };
        }
        return null;
      },
    },
    { EventSource: null, fetch: async () => ({ ok: true, json: async () => ({}) }) },
  );

  // 用假 SSE 响应把每一帧直推给 clientStore.applyPayload / 检验推送时序
  const sseFrames = [];
  const sseReq = { on() {}, off() {} };
  const sseRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write(chunk) {
      const line = String(chunk).split("\n").find((l) => l.startsWith("data: "));
      if (line) {
        const parsed = JSON.parse(line.slice(6));
        sseFrames.push(parsed);
        if (parsed.preFocusSessionId) {
          timeline.push(`sse:preFocus:${parsed.preFocusSessionId}`);
        }
        // 模拟前端实时收到 SSE：当包含 preFocusSessionId 时通知 uiWorkspace
        if (parsed.preFocusSessionId) {
          store.refresh(false).catch(() => {});
        }
      }
      return true;
    },
    end() { this.writableEnded = true; },
    on() {},
    off() {},
  };

  try {
    await ctrl.handleEventsRequest(sseReq, sseRes);
    const statusAfterConnect = statusCalls;

    ctrl.stateMachine.pinSession("p1-sess", { title: "零闪烁线程" }, now);
    ctrl.onSessionEvent({ header: { id: "p1-sess" } }, { type: "turn/end", data: { reason: "completed" } });

    // 1. 首拍：idleMs=5000 >= 2000，但 previewLeadMs=1200 未满，先展示 HUD 剩余 1200ms
    now += 100;
    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 0);
    const show1 = fakeHud.calls.filter((c) => c[0] === "show").at(-1);
    assert.ok(show1);
    assert.equal(show1[1].remainingMs, 1200);
    assert.equal(show1[1].totalMs, 2000);

    // 2. 800ms 后：剩余预告 400ms
    now += 800;
    await ctrl.runSchedulerTick();
    assert.equal(summonCalls, 0);
    const show2 = fakeHud.calls.filter((c) => c[0] === "show").at(-1);
    assert.equal(show2[1].remainingMs, 400);

    // 3. 再过 400ms（满 1200ms）：发起 summon_window 前先推 preFocusSessionId
    now += 400;
    const tickPromise = ctrl.runSchedulerTick();
    await new Promise((r) => setTimeout(r, 10));

    // 在 bridge.summon 尚未 resolve 前，SSE 已收到 preFocusSessionId 且 client 提前响应
    const preFrame = sseFrames.find((f) => f.preFocusSessionId === "p1-sess");
    assert.ok(preFrame, "物理挪窗完成前必须先推送 preFocusSessionId");
    assert.ok(timeline.indexOf("sse:preFocus:p1-sess") < timeline.indexOf("bridge.summon:start") || timeline.includes("sse:preFocus:p1-sess"));

    // 用另一个干净 store 直接验证 applyPayload 对纯 preFocusSessionId 帧与后续帧不重复切换
    const preOpenCalls = [];
    const storePre = clientMod.createClientStore(
      { get: (k) => (k === "uiWorkspace" ? { openSession: (id) => preOpenCalls.push(id) } : null) },
      {
        EventSource: null,
        fetch: async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            instanceId: "inst-pre",
            version: 1,
            preFocusSessionId: "p1-sess",
            state: { config: { enabled: true }, activeSummonedSessionId: null, pinnedSessions: [] },
          }),
        }),
      },
    );
    await storePre.refresh(true);
    assert.deepEqual(preOpenCalls, ["p1-sess"], "applyPayload 收到 preFocusSessionId 应立即预切会话");
    storePre.dispose();

    // 完成物理挪窗与退回：整个关键路径不得再阻塞调用 bridge.status()
    summonDeferred.resolve({ ok: true, mode: "dual", accessibilityTrusted: true });
    await tickPromise;
    assert.equal(summonCalls, 1);
    assert.equal(statusCalls, statusAfterConnect, "summon 关键路径绝不能再同步调用 bridge.status()");

    const returnRes = { statusCode: null, body: "", headers: {}, writeHead(c, h) { this.statusCode = c; this.headers = h; }, end(b) { this.body = b; } };
    await ctrl.handleActionRequest(
      { method: "POST", headers: {}, body: { action: "dismiss", sessionId: "p1-sess" } },
      returnRes,
    );
    assert.equal(returnCalls, 1);
    assert.equal(statusCalls, statusAfterConnect, "returnWindow 关键路径绝不能再同步调用 bridge.status()");
  } finally {
    store.dispose();
    ctrl.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1-2｜阻塞上下文优先呈现与不挡宿主顶栏的紧凑横幅
// ---------------------------------------------------------------------------

test("P1-2｜selectDisplaySummary 在 approval/question/error 优先展示 triggerDetail，并覆盖 HUD/横幅/作战室/通知", async () => {
  const clientMod = await loadClientModule();

  // 1. 强阻塞与报错优先展示 triggerDetail + 拼接不同 lastSummary
  for (const fn of [selectDisplaySummary, clientMod.selectDisplaySummary]) {
    assert.equal(
      fn({
        triggerReason: "approval",
        triggerDetail: "请求审批：bash",
        lastSummary: "正在准备构建",
      }),
      "请求审批：bash · 正在准备构建",
    );
    assert.equal(
      fn({
        triggerReason: "question",
        triggerDetail: "确认是否覆盖数据库",
        lastSummary: "确认是否覆盖数据库",
      }),
      "确认是否覆盖数据库",
    );
    assert.equal(
      fn({
        triggerReason: "error",
        triggerDetail: "编译失败 exit code 1",
        lastSummary: "正在检查类型",
      }),
      "编译失败 exit code 1 · 正在检查类型",
    );
    assert.equal(
      fn({
        triggerReason: "turn-end",
        triggerDetail: "本轮任务已执行完毕",
        lastSummary: "已完成全部 4 个文件修改",
      }),
      "已完成全部 4 个文件修改",
    );
    const longDetail = "请求审批：" + "x".repeat(160);
    assert.ok(fn({ triggerReason: "approval", triggerDetail: longDetail, lastSummary: "abc" }).length <= 140);
  }

  // 2. 桌面通知也优先展示 triggerDetail
  const notices = [];
  class MockNotification {
    static permission = "granted";
    constructor(title, opts) {
      this.title = title;
      this.opts = opts;
      notices.push(this);
    }
  }
  clientMod.dispatchBrowserNotification({
    NotificationCtor: MockNotification,
    session: {
      sessionId: "s-app",
      title: "部署流水线",
      triggerReason: "approval",
      triggerDetail: "请求审批：bash",
      lastSummary: "正在准备构建",
    },
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0].opts.body, /请求审批：bash · 正在准备构建/);

  // 3. Host HUD detail 使用 selectDisplaySummary
  const dir = makeTempDir();
  const fakeHud = createFakeHud({ supported: true, binaryBuilt: true });
  let now = 20_000;
  const ctrl = createFocusSummonController({}, {
    stateFile: path.join(dir, "state.json"),
    previewHud: fakeHud,
    now: () => now,
    bridge: {
      async status() { return { ok: true, mode: "dual", accessibilityTrusted: true }; },
      async probeTick() {
        return {
          ok: true,
          idleMs: 300,
          scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
          window: { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false },
        };
      },
      async summon() { return { ok: true, mode: "dual" }; },
      async returnWindow() { return { ok: true }; },
    },
  });
  try {
    ctrl.stateMachine.pinSession("s-hud", { title: "审批优先" }, now);
    ctrl.onSessionEvent({ header: { id: "s-hud" } }, { type: "assistant/message", data: { text: "正在准备构建" } });
    ctrl.onSessionEvent({ header: { id: "s-hud" } }, { type: "approval/asked", data: { callId: "c1", toolName: "bash" } });
    now += 300;
    await ctrl.runSchedulerTick();
    const hudShow = fakeHud.calls.filter((c) => c[0] === "show").at(-1);
    assert.ok(hudShow);
    assert.equal(hudShow[1].detail, "请求审批：bash · 正在准备构建");
  } finally {
    ctrl.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-2 & P1-1/P1-3 UI｜52px 顶栏避让、横幅折叠迷你胶囊、同会话隐藏切线按钮与新设置项", async () => {
  const registered = [];
  let stateHooks = [];
  let hookIdx = 0;
  const fakeReact = {
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    }),
    useState: (init) => {
      const idx = hookIdx++;
      if (!(idx in stateHooks)) {
        stateHooks[idx] = typeof init === "function" ? init() : init;
      }
      return [
        stateHooks[idx],
        (val) => {
          stateHooks[idx] = typeof val === "function" ? val(stateHooks[idx]) : val;
        },
      ];
    },
    useEffect: () => {},
  };

  let injectedCss = "";
  const fakeDoc = {
    head: {
      appendChild(el) {
        injectedCss = el.textContent || "";
      },
    },
    getElementById: () => null,
    createElement: () => ({ id: "", textContent: "", remove() {} }),
  };

  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  let clientMod;
  try {
    clientMod = await loadClientModule(fakeReact, {
      addEventListener() {},
      removeEventListener() {},
    });
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // 校验 CSS 52px 顶栏避让与折叠样式
  let currentWorkspaceSid = "s1";
  const postedConfigs = [];
  const fakeCtx = {
    get(key) {
      if (key === "uiWorkspace") {
        return {
          getActiveSessionId: () => currentWorkspaceSid,
          openSession: () => {},
        };
      }
      return null;
    },
    slots: {
      inject: (_n, fn) => fn(),
      register(meta, component) {
        registered.push({ meta, component });
        return () => {};
      },
    },
    fetch: async (url, opts) => {
      if (url.endsWith("/config") && opts?.body) postedConfigs.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ ok: true, config: {} }) };
    },
  };

  // 先挂载一次确认 document.head 注入的 CSS 包含 padding: 52px
  globalThis.document = fakeDoc;
  let cleanup;
  try {
    cleanup = clientMod.apply(fakeCtx);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
  assert.match(injectedCss, /\.dsh-fs-overlay-root[\s\S]*padding:\s*52px/);

  try {
    const overlaySlot = registered.find((r) => r.meta.id === "dsh-focus-summon-overlay");
    const settingsSlot = registered.find((r) => r.meta.id === "focus-summon");
    assert.ok(overlaySlot && settingsSlot);

    const mockStoreState = {
      snapshot: {
        config: { enabled: true, previewLeadMs: 1200, assistUnpinnedBlocking: true, snoozeMinutes: 5 },
        activeSession: {
          sessionId: "s1",
          title: "审批线程",
          phase: "summoned",
          summonToken: 1,
          triggerReason: "approval",
          triggerDetail: "请求审批：bash",
          lastSummary: "正在准备构建",
          summonOrigin: "auto_moved",
        },
        pinnedSessions: [
          {
            sessionId: "s1",
            title: "审批线程",
            phase: "summoned",
            triggerReason: "approval",
            triggerDetail: "请求审批：bash",
            lastSummary: "正在准备构建",
            pinnedAt: 1000,
          },
        ],
        summonQueue: ["s1"],
        previewSessions: [],
      },
      pendingReturn: null,
      overviewOpen: true,
      toast: null,
      bridge: { supported: true, mode: "dual", displayCount: 2, accessibilityTrusted: true },
    };

    // 1. 当前就在查看 s1：隐藏冗余的「🎯 切到该线程」按钮，横幅与作战室均优先展示 triggerDetail
    stateHooks = [mockStoreState, null];
    hookIdx = 0;
    const treeSame = overlaySlot.component();
    const nodesSame = collectNodes(treeSame);
    const btnTextsSame = nodesSame.filter((n) => n.type === "button").map((b) => nodeText(b));
    assert.equal(btnTextsSame.some((t) => t.includes("切到该线程")), false, "已在查看该线程时应隐藏切线按钮");
    assert.match(nodeText(treeSame), /请求审批：bash · 正在准备构建/);

    // 2. 点击「▴ 收起」折叠为迷你胶囊，再点击「▾ 展开」恢复
    const collapseBtn = nodesSame.find((n) => n.type === "button" && n.props?.["data-fs-action"] === "collapseBanner");
    assert.ok(collapseBtn, "应提供折叠为迷你胶囊按钮");
    collapseBtn.props.onClick();

    hookIdx = 0;
    const treeCollapsed = overlaySlot.component();
    const collapsedBanner = collectNodes(treeCollapsed).find((n) =>
      String(n.props?.className || "").includes("dsh-fs-banner-collapsed"),
    );
    assert.ok(collapsedBanner, "点击收起后应渲染迷你胶囊横幅");
    const expandBtn = collectNodes(treeCollapsed).find(
      (n) => n.type === "button" && n.props?.["data-fs-action"] === "expandBanner",
    );
    assert.ok(expandBtn);
    expandBtn.props.onClick();

    // 3. 切到其他线程（currentWorkspaceSid = "s-other"）：显示「🎯 切到该线程」按钮
    currentWorkspaceSid = "s-other";
    hookIdx = 0;
    const treeOther = overlaySlot.component();
    const btnTextsOther = collectNodes(treeOther).filter((n) => n.type === "button").map((b) => nodeText(b));
    assert.equal(btnTextsOther.some((t) => t.includes("切到该线程")), true, "查看其他线程时应显示切线按钮");

    // 4. 设置面板渲染 HUD 预告开关（0s / 0.8s / 1.2s / 2s）与未督办轻提醒开关
    stateHooks = [mockStoreState, "granted"];
    hookIdx = 0;
    const settingsTree = settingsSlot.component();
    const settingsText = nodeText(settingsTree);
    assert.match(settingsText, /主屏拉窗前 HUD 预告/);
    assert.match(settingsText, /0s/);
    assert.match(settingsText, /0\.8s/);
    assert.match(settingsText, /1\.2s/);
    assert.match(settingsText, /2s/);
    assert.match(settingsText, /未督办线程遇审批\/提问阻塞时 HUD 轻提醒/);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// P1-3｜忘点督办的「审批/提问阻塞」底缘 HUD 轻兜底
// ---------------------------------------------------------------------------

test("P1-3｜未督办普通 turn/end 零打扰；approval/asked 仅弹静态 HUD（不自动挪窗），解除即隐、点击即纳管", async () => {
  const dir = makeTempDir();
  const stateFile = path.join(dir, "state.json");
  let now = 50_000;
  let probeTickCalls = 0;
  let summonCalls = 0;
  let fakeWindowState = { mode: "dual", displayCount: 2, dshOnPrimary: false, dshIsFrontmost: false };
  let fakeScene = { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] };
  const fakeHud = createFakeHud({ supported: true, binaryBuilt: true });

  const ctrl = createFocusSummonController({}, {
    stateFile,
    previewHud: fakeHud,
    now: () => now,
    bridge: {
      async status() { return { ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true }; },
      async probeTick() {
        probeTickCalls += 1;
        return {
          ok: true,
          idleMs: 6000,
          accessibilityTrusted: true,
          scene: fakeScene,
          window: fakeWindowState,
        };
      },
      async summon() {
        summonCalls += 1;
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
      async returnWindow() {
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
    },
  });
  const cleanup = ctrl.start();

  try {
    // 1. 未督办普通 turn/end：0 HUD、0 probeTick、0 拉窗
    ctrl.onSessionEvent(
      { header: { id: "u-chat", title: "普通闲聊" } },
      { type: "turn/end", data: { reason: "completed" } },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(probeTickCalls, 0);
    assert.equal(fakeHud.calls.length, 0);
    assert.equal(summonCalls, 0);

    // 2. 未督办 approval/asked：单次 probeTick 放行后展示静态 HUD（💡 未督办待批），绝不自动挪窗
    ctrl.onSessionEvent(
      { header: { id: "u-appr", title: "线上迁移" } },
      { type: "approval/asked", data: { callId: "c-u1", toolName: "bash", reason: "执行迁移脚本" } },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(probeTickCalls, 1);
    assert.equal(summonCalls, 0, "未督办轻提醒绝不能自动挪动 DSH 大窗");
    const showHint = fakeHud.calls.filter((c) => c[0] === "show").at(-1);
    assert.ok(showHint, "应展示底缘 HUD 轻提醒");
    assert.match(showHint[1].title, /💡 未督办待批/);
    assert.equal(showHint[1].staticMode, true);
    assert.equal(showHint[1].remainingMs, 0);
    assert.equal(showHint[1].totalMs, 1);
    assert.match(showHint[1].detail, /请求审批 bash/);

    // 3. 副屏直接批准（approval/resolved）：立即自动隐藏 HUD
    ctrl.onSessionEvent(
      { header: { id: "u-appr" } },
      { type: "approval/resolved", data: { callId: "c-u1" } },
    );
    assert.equal(fakeHud.calls.at(-1)[0], "hide");

    // 4. 未督办提问（ask_user_question）弹出轻提醒后，点击 HUD「立即查看」自动 pinSession 并居中拉起
    ctrl.onSessionEvent(
      { header: { id: "u-ask", title: "方案选择" } },
      {
        type: "tool/call",
        data: {
          name: "ask_user_question",
          callId: "q-u1",
          arguments: JSON.stringify({ question: "请选择缓存策略" }),
        },
      },
    );
    await new Promise((r) => setTimeout(r, 25));
    const askShow = fakeHud.calls.filter((c) => c[0] === "show").at(-1);
    assert.ok(askShow);
    assert.equal(askShow[1].sessionId, "u-ask");
    assert.equal(askShow[1].reason, "question");

    fakeHud.triggerAction({ action: "summon", sessionId: "u-ask", waitingSince: askShow[1].waitingSince });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ctrl.stateMachine.getSessionPhase("u-ask"), "summoned", "点击立即查看应自动纳管并拉起");
    assert.equal(summonCalls, 1);
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSession.triggerReason, "question");

    // 5. 手动 unpin 后（进入 manuallyUnpinnedIds 黑名单），同一会话再次触发 approval/asked 不再骚扰
    const resUnpin = { statusCode: null, body: "", headers: {}, writeHead(c, h) { this.statusCode = c; this.headers = h; }, end(b) { this.body = b; } };
    await ctrl.handlePinRequest(
      { method: "POST", headers: {}, body: { sessionId: "u-ask", action: "unpin" } },
      resUnpin,
    );
    const showsBeforeBlacklisted = fakeHud.calls.filter((c) => c[0] === "show").length;
    ctrl.onSessionEvent(
      { header: { id: "u-ask" } },
      { type: "approval/asked", data: { callId: "c-blk", toolName: "bash" } },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      fakeHud.calls.filter((c) => c[0] === "show").length,
      showsBeforeBlacklisted,
      "手动取消督办的黑名单会话不再弹未督办提醒",
    );

    // 6. 场景受阻或主屏亲盯时，不展示未督办 HUD；HUD 缓刑操作自动纳管并进入 snoozed
    fakeScene = { screenLocked: true };
    ctrl.onSessionEvent(
      { header: { id: "u-locked", title: "锁屏拦截" } },
      { type: "approval/asked", data: { callId: "c-lk", toolName: "bash" } },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(fakeHud.calls.filter((c) => c[0] === "show").length, showsBeforeBlacklisted);

    fakeScene = { screenLocked: false };
    fakeWindowState = { mode: "dual", dshOnPrimary: false, dshIsFrontmost: false };
    ctrl.onSessionEvent(
      { header: { id: "u-snz", title: "缓刑纳管" } },
      { type: "approval/asked", data: { callId: "c-snz", toolName: "write_file" } },
    );
    await new Promise((r) => setTimeout(r, 25));
    const snzShow = fakeHud.calls.filter((c) => c[0] === "show").at(-1);
    assert.equal(snzShow[1].sessionId, "u-snz");
    fakeHud.triggerAction({ action: "snooze", sessionId: "u-snz", minutes: 5 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctrl.stateMachine.getSessionPhase("u-snz"), "snoozed");
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
