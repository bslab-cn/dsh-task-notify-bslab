import test from "node:test";
import assert from "node:assert/strict";

async function loadClientModule(mockReact) {
  let registeredDef = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        registeredDef = def;
      },
    },
  };

  // 使用查询参数防 ESM 缓存污染多次装载
  await import(`../client.js?t=${Date.now()}-${Math.random()}`);
  assert.ok(registeredDef, "client.js 应通过 window.__ModuleLoader__.load 注册模块");
  assert.equal(registeredDef.id, "dsh-task-notify-bslab");

  const exports = registeredDef.factory((id) => {
    if (id === "react") return mockReact;
    return null;
  });
  return exports;
}

test("client.js 纯辅助函数：状态徽章、触发文案、倒计时与动态轮询间隔", async () => {
  const clientMod = await loadClientModule(null);

  assert.equal(clientMod.formatPhaseBadge("watching").label, "监听中");
  assert.equal(clientMod.formatPhaseBadge("waiting_idle").label, "待提醒");
  assert.equal(clientMod.formatPhaseBadge("summoned").label, "待处理");
  assert.equal(clientMod.formatPhaseBadge("snoozed", 125_000).label, "推迟 3m");

  assert.equal(clientMod.formatTriggerLabel("turn-end"), "任务完成");
  assert.equal(clientMod.formatTriggerLabel("approval"), "等待审批");
  assert.equal(clientMod.formatTriggerLabel("question"), "等待确认");
  assert.equal(clientMod.formatTriggerLabel("error"), "执行异常");
  assert.equal(clientMod.formatTriggerLabel("snooze-expired"), "提醒到期");

  assert.equal(clientMod.formatCountdownText(90_000), "1 分 30 秒");
  assert.equal(clientMod.formatCountdownText(45_000), "45 秒");

  assert.equal(clientMod.computePollIntervalMs(null), 5000);
  assert.equal(clientMod.computePollIntervalMs({ pinnedSessions: [] }), 5000);
  assert.equal(
    clientMod.computePollIntervalMs({
      pinnedSessions: [{ phase: "watching" }],
      waitingSessions: [],
      activeSession: null,
    }),
    2000,
  );
  assert.equal(
    clientMod.computePollIntervalMs({
      pinnedSessions: [{ phase: "snoozed" }],
      waitingSessions: [],
      activeSession: null,
    }),
    1500,
  );
  assert.equal(
    clientMod.computePollIntervalMs({
      pinnedSessions: [{ phase: "summoned" }],
      waitingSessions: [],
      activeSession: { sessionId: "s1" },
    }),
    600,
  );

  assert.equal(clientMod.shouldAutoOpenSummonedSession(null, "s1"), true);
  assert.equal(clientMod.shouldAutoOpenSummonedSession("s1", "s1"), false);
  assert.equal(clientMod.shouldAutoOpenSummonedSession("s1", null), false);
});

test("client.js apply(ctx)：正确向三大原生插槽注册并干净卸载", async () => {
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props, children };
    },
    useState(init) {
      const val = typeof init === "function" ? init() : init;
      return [val, () => {}];
    },
    useEffect() {},
  };

  const clientMod = await loadClientModule(fakeReact);
  assert.equal(clientMod.name, "dsh-task-notify-bslab");
  assert.deepEqual(clientMod.inject, ["slots"]);

  const registeredSlots = [];
  const disposedFlags = [];

  const ctx = {
    slots: {
      inject(slotName, fn) {
        const dispose = fn();
        return dispose;
      },
      register(meta, component) {
        registeredSlots.push({ meta, component });
        return () => disposedFlags.push(meta.id);
      },
    },
  };

  const cleanup = clientMod.apply(ctx);
  assert.equal(registeredSlots.length, 3);
  assert.deepEqual(
    registeredSlots.map((item) => item.meta.name),
    [
      "conversation.session.header.actions",
      "shell.overlay",
      "settings.general.item",
    ],
  );
  assert.deepEqual(
    registeredSlots.map((item) => item.meta.id),
    [
      "dsh-focus-summon-header-pin",
      "dsh-focus-summon-overlay",
      "focus-summon",
    ],
  );

  // 验证 header action 的 inject 映射
  assert.deepEqual(registeredSlots[0].meta.inject("sess_abc"), { sessionId: "sess_abc" });

  // 卸载清理
  cleanup();
  assert.deepEqual(disposedFlags, [
    "dsh-focus-summon-header-pin",
    "dsh-focus-summon-overlay",
    "focus-summon",
  ]);
});
