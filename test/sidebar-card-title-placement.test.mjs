/**
 * 侧栏提醒卡片：显示会话标题、在侧栏里占位而不盖住按钮；多件长任务并行时每件都提醒。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createFocusSummonController } from "../index.js";
import { resolveSessionMeta } from "../lib/host-helpers.js";

async function loadClientModule() {
  let registered = null;
  globalThis.window = { __ModuleLoader__: { load: (def) => (registered = def) } };
  await import(`../client.js?t=${Date.now()}-${Math.random()}`);
  return registered.factory(() => null);
}

test("会话名：当前标题优先，记录里存成编号的不算，最后才退回项目名", async () => {
  const { resolveDisplayTitle } = await loadClientModule();
  const sid = "session-1";
  const list = (row) => ({ byId: { [sid]: row } });
  assert.equal(resolveDisplayTitle({ sessionId: sid, title: sid }, list({ title: "整理照片", displayTitle: "整理照片" })), "整理照片");
  assert.equal(resolveDisplayTitle({ sessionId: sid, title: "旧名字" }, list({ title: "新名字" })), "新名字");
  assert.equal(resolveDisplayTitle({ sessionId: sid, title: "外部策略给的名字" }, list({ displayTitle: "项目名" })), "外部策略给的名字");
  assert.equal(resolveDisplayTitle({ sessionId: sid, title: sid }, list({ displayTitle: "项目名" })), "项目名");
  assert.equal(resolveDisplayTitle({ sessionId: sid, title: sid }, list({ displayTitle: sid })), "未命名会话");
  assert.equal(resolveDisplayTitle({ sessionId: sid, title: "存下的名字" }, null), "存下的名字");
  assert.equal(resolveDisplayTitle(null, null), "未命名会话");
});

test("摘要去掉 Markdown 记号，不动普通文字里的符号", async () => {
  const { toPlainLine } = await loadClientModule();
  assert.equal(toPlainLine("查到了，是**配置缩进**写错，见 [说明](https://a.b) 和 `a.js`"), "查到了，是配置缩进写错，见 说明 和 a.js");
  assert.equal(toPlainLine("## 结论\n> 已修好"), "结论 已修好");
  assert.equal(toPlainLine("3 > 2，C# 与 snake_case 保持原样，[1] 先重启"), "3 > 2，C# 与 snake_case 保持原样，[1] 先重启");
  assert.equal(toPlainLine(null), "");
});

/** 只模拟停靠函数用到的那部分页面。 */
function fakePage({ region, area }) {
  const observers = [];
  class Observer {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    unobserve(target) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  const state = { region, area, visibility: "visible" };
  const vars = new Map();
  const regionEl = { getBoundingClientRect: () => state.region };
  const areaEl = {
    getBoundingClientRect: () => state.area,
    closest: () => (state.region ? { parentElement: regionEl } : null),
  };
  const listeners = new Set();
  return {
    state,
    vars,
    observers,
    listeners,
    notify: () => observers.filter((o) => o.targets.size).forEach((o) => o.callback()),
    doc: {
      body: {},
      documentElement: { style: { setProperty: (k, v) => vars.set(k, v), removeProperty: (k) => vars.delete(k) } },
      querySelector: () => (state.area ? { parentElement: areaEl } : null),
    },
    win: {
      ResizeObserver: Observer,
      MutationObserver: Observer,
      getComputedStyle: () => ({ visibility: state.visibility }),
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn),
    },
  };
}

const SPACE = "--dsh-fs-dock-space";

test("侧栏展开时卡片占位，下面的内容让出同样高的位置；收起后挪到窄栏右边", async () => {
  const { attachSidebarDock } = await loadClientModule();
  const page = fakePage({ region: { left: 15, top: 101, width: 255, right: 270 }, area: { left: 15, width: 255, right: 270 } });
  const dock = { style: {}, offsetHeight: 78 };
  const detach = attachSidebarDock(dock, page.doc, page.win);
  assert.deepEqual(dock.style, { left: "18px", top: "101px", width: "249px", visibility: "visible" });
  assert.equal(page.vars.get(SPACE), "86px");

  dock.offsetHeight = 162;
  page.notify();
  assert.equal(page.vars.get(SPACE), "170px", "多一张卡片就多让一份位置");

  page.state.region = null;
  page.state.area = { left: 10, width: 36, right: 46 };
  page.notify();
  assert.equal(dock.style.left, "72px", "窄栏右边，不压图标");
  assert.equal(dock.style.top, "", "用样式里的默认高度，在标题栏下面");
  assert.equal(page.vars.has(SPACE), false, "收起后不再占位");

  page.state.region = { left: 15, top: 101, width: 255, right: 270 };
  page.notify();
  assert.equal(page.vars.get(SPACE), "170px");

  detach();
  assert.equal(page.vars.has(SPACE), false, "卡片消失后侧栏恢复原样");
  assert.equal(page.listeners.size, 0);
  assert.ok(page.observers.every((o) => o.targets.size === 0));
});

test("侧栏抽屉隐藏或页面里没有侧栏时不占位", async () => {
  const { attachSidebarDock } = await loadClientModule();
  const hidden = fakePage({ region: { left: -280, top: 101, width: 255, right: -25 }, area: { left: -280, width: 255, right: -25 } });
  const dock = { style: {}, offsetHeight: 78 };
  attachSidebarDock(dock, hidden.doc, hidden.win);
  assert.equal(hidden.vars.has(SPACE), false);
  assert.equal(dock.style.left, "", "用样式里的默认位置");

  const none = fakePage({ region: null, area: null });
  attachSidebarDock(dock, none.doc, { ...none.win, ResizeObserver: undefined, MutationObserver: undefined });
  assert.equal(none.vars.has(SPACE), false);
  assert.equal(dock.style.visibility, "visible");
});

test("后台从官方标题服务取会话名，服务缺失或出错都不影响提醒", () => {
  const session = { id: "s1", header: { id: "s1", cwd: "/tmp/a" } };
  const ctx = (sessionTitle, sessions) => ({ get: (key) => ({ sessionTitle, sessions })[key] });
  assert.deepEqual(resolveSessionMeta(ctx({ get: (s) => (s === session ? { title: " 整理照片 " } : undefined) }), session, "s1"), {
    title: "整理照片",
    cwd: "/tmp/a",
  });
  const viaStore = ctx({ get: () => ({ title: "从会话库找到" }) }, { get: (id) => (id === "s1" ? session : undefined) });
  assert.equal(resolveSessionMeta(viaStore, null, "s1").title, "从会话库找到");
  assert.equal(resolveSessionMeta(ctx({ get: () => undefined }), session, "s1").title, "");
  const broken = ctx({
    get() {
      throw new Error("not live");
    },
  });
  assert.equal(resolveSessionMeta(broken, session, "s1").title, "");
  assert.equal(resolveSessionMeta(ctx(undefined), session, "s1").title, "");
});

test("几件长任务同时跑，先完成的一件不会让后面几件漏掉提醒", async () => {
  let now = 10_000;
  const bus = new EventEmitter();
  const ctrl = createFocusSummonController(
    { on: (event, fn) => (bus.on(event, fn), () => bus.off(event, fn)) },
    {
      stateFile: null,
      now: () => now,
      bridge: {
        status: async () => ({ ok: true }),
        probeTick: async () => ({ ok: true, idleMs: 0, scene: {}, window: {} }),
        summon: async () => ({ ok: true }),
        returnWindow: async () => ({ ok: true }),
        getHealth: () => ({ circuitState: "closed" }),
      },
      previewHud: { show() {}, hide() {}, dispose() {}, isAvailable: () => false },
      config: { summonPresentation: "sidebar_pin_bounce", autoPinLongTurnSec: 15, enableNativeBridge: false },
    },
  );
  ctrl.start();
  try {
    const emit = (id, type) =>
      bus.emit("session/event", { id, header: { id } }, { type, data: type === "turn/end" ? { reason: { kind: "completed" } } : {} });
    for (const id of ["a", "b", "c"]) {
      emit(id, "turn/start");
      now += 3000;
    }
    now += 12_000;
    for (const [i, id] of ["a", "b", "c"].entries()) {
      emit(id, "turn/end");
      assert.equal(ctrl.stateMachine.getSnapshot(now).pinnedCount, i + 1, `${id} 完成后应该加入提醒`);
      now += 3000;
      await ctrl.runSchedulerTick?.();
    }
  } finally {
    (ctrl.dispose ?? ctrl.stop)?.call(ctrl);
  }
});
