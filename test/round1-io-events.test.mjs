import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFocusSummonController } from "../index.js";
import { DEFAULT_CONFIG, createFocusSummonStateMachine } from "../lib/state-machine.js";

function createMockReq({ url = "/", method = "GET", body = null } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = {};
  queueMicrotask(() => {
    if (body !== null) {
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      req.emit("data", Buffer.from(payload, "utf8"));
    }
    req.emit("end");
  });
  return req;
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    headersSent: false,
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk = "") {
      this.body += String(chunk);
    },
  };
}

function createMockBridge() {
  const calls = [];
  return {
    calls,
    async status() {
      return { ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true };
    },
    async idleMs() {
      return { ok: true, idleMs: 5000 };
    },
    async summon(opts) {
      calls.push(["summon", opts]);
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      calls.push("return");
      return { ok: true, mode: "dual" };
    },
    async requestAccessibility() {
      return { ok: true, accessibilityTrusted: true };
    },
  };
}

function createMockCtx() {
  const routes = new Map();
  const listeners = new Map();
  const disposedEvents = [];
  const ctx = {
    routes,
    listeners,
    disposedEvents,
    get(key) {
      if (key === "webServer") {
        return {
          register({ path: p, handler }) {
            routes.set(p, handler);
            return () => routes.delete(p);
          },
        };
      }
      if (key === "connection") {
        return { requestRejection: () => undefined };
      }
      if (key === "sessions") {
        return {
          get(sid) {
            return { title: `会话-${sid}`, cwd: "/tmp/workspace" };
          },
        };
      }
      return null;
    },
    on(eventName, cb) {
      listeners.set(eventName, cb);
      return () => {
        listeners.delete(eventName);
        disposedEvents.push(eventName);
      };
    },
  };
  return ctx;
}

test("第 1 轮压测：1000 条高频流式 session/event 合并写盘 <= 2 次且耗时 < 200ms", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r1-perf-"));
  const stateFile = path.join(tmpDir, "state.json");
  let injectedWrites = 0;

  const ctx = createMockCtx();
  const controller = createFocusSummonController(ctx, {
    stateFile,
    bridge: createMockBridge(),
    persistDebounceMs: 1200,
    writeFileImpl(filePath, content, encoding) {
      injectedWrites += 1;
      writeFileSync(filePath, content, encoding);
    },
  });
  const cleanup = controller.start();

  try {
    controller.stateMachine.pinSession("s_perf", { title: "压测线程" }, 1000);
    const onSessionEvent = ctx.listeners.get("session/event");

    const t0 = performance.now();
    for (let i = 1; i <= 1000; i += 1) {
      if (i % 2 === 1) {
        const msgNo = Math.ceil(i / 2);
        onSessionEvent(
          { header: { id: "s_perf" } },
          {
            type: "assistant/message",
            data: {
              message: {
                content: [{ type: "text", text: `流式输出进度片段 #${msgNo}` }],
              },
            },
          },
        );
      } else {
        onSessionEvent(
          { header: { id: "s_perf" } },
          {
            type: "tool/call",
            data: { name: "read_file", arguments: JSON.stringify({ path: `f_${i}.js` }) },
          },
        );
      }
    }
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 200, `1000 条高频事件耗时应 < 200ms，实际 ${elapsedMs.toFixed(2)}ms`);
    assert.equal(injectedWrites, 0, "防抖窗口内不应提前同步写盘");
    assert.equal(controller.getPersistenceStats().dirty, true);

    cleanup();

    const stats = controller.getPersistenceStats();
    assert.ok(injectedWrites <= 2, `实际写盘次数应 <= 2，实际 ${injectedWrites}`);
    assert.equal(injectedWrites, 1);
    assert.equal(stats.writeCount, 1);
    assert.equal(stats.dirty, false);

    const disk = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(disk.sessions[0].lastSummary, "流式输出进度片段 #500");
  } finally {
    cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("分级防抖与脏检查去重：连续相同状态跳过写盘且定时器可正常自动落盘", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r1-dirty-"));
  const stateFile = path.join(tmpDir, "state.json");
  let injectedWrites = 0;

  const ctx = createMockCtx();
  const controller = createFocusSummonController(ctx, {
    stateFile,
    bridge: createMockBridge(),
    persistDebounceMs: 40,
    writeFileImpl(filePath, content, encoding) {
      injectedWrites += 1;
      writeFileSync(filePath, content, encoding);
    },
  });
  const cleanup = controller.start();

  try {
    controller.stateMachine.pinSession("s_dirty", { title: "去重线程" }, 1000);
    assert.equal(controller.flushPersistSync(), true);
    assert.equal(injectedWrites, 1);

    // 连续推送相同内容与无状态变化的 tool/call，应全部被 dirty check 跳过
    const onSessionEvent = ctx.listeners.get("session/event");
    onSessionEvent(
      { header: { id: "s_dirty" } },
      { type: "tool/call", data: { name: "grep_search", arguments: "{}" } },
    );
    onSessionEvent(
      { header: { id: "s_dirty" } },
      { type: "assistant/text", data: { text: "稳定摘要文本" } },
    );

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(injectedWrites, 2, "新增摘要在防抖到期后应自动落盘一次");

    // 再次推送完全相同摘要与重复 flush，应命中 dirty check 不重复写盘
    onSessionEvent(
      { header: { id: "s_dirty" } },
      { type: "assistant/text", data: { text: "稳定摘要文本" } },
    );
    onSessionEvent(
      { header: { id: "s_dirty" } },
      { type: "tool/call", data: { name: "read_file", arguments: "{}" } },
    );
    assert.equal(controller.flushPersistSync(), false);

    const stats = controller.getPersistenceStats();
    assert.equal(stats.writeCount, 2);
    assert.ok(stats.skippedUnchangedCount >= 3, `应累计跳过重复写盘，实际 ${stats.skippedUnchangedCount}`);
    assert.equal(stats.dirty, false);

    cleanup();
    assert.equal(injectedWrites, 2, "cleanup 时若无新脏数据不应重复写盘");
  } finally {
    cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("非人类自动注入消息隔离：system/schedule/heartbeat/subagent/cron/goal 绝不踢回 summoned 窗口", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 500, autoReturnOnSubmit: true });
  sm.pinSession("s_auto", { title: "自动来源隔离" }, 1000);

  // 先进入 summoned 状态占住主屏
  sm.handleSessionEvent("s_auto", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 1100);
  const summonEffects = sm.evaluateTick({ idleMs: 1000, now: 1200 });
  assert.equal(summonEffects[0].type, "summon_window");
  assert.equal(sm.getSnapshot(1200).activeSummonedSessionId, "s_auto");

  const nonHumanKinds = ["goal", "system", "schedule", "heartbeat", "subagent", "cron"];
  let ts = 1300;
  for (const kind of nonHumanKinds) {
    const msgEffects = sm.handleSessionEvent(
      "s_auto",
      { type: "user/message", data: { source: { kind } } },
      {},
      ts,
    );
    const startEffects = sm.handleSessionEvent("s_auto", { type: "turn/start" }, {}, ts + 10);
    assert.deepEqual(msgEffects, [], `${kind} user/message 不应触发 return_window`);
    assert.deepEqual(startEffects, [], `${kind} turn/start 不应触发 return_window`);
    assert.equal(sm.getSnapshot(ts + 10).activeSummonedSessionId, "s_auto");
    assert.equal(sm.getSnapshot(ts + 10).pinnedSessions[0].phase, "summoned");
    ts += 100;
  }

  // 验证仅 goal 置位 isGoalAutoTurn：在 watching 状态，goal 中间轮 turn/end 跳过，但 cron turn/end 正常提醒
  sm.dismissToSidecar("s_auto", {}, ts);
  sm.handleSessionEvent("s_auto", { type: "user/message", data: { source: { kind: "goal" } } }, {}, ts + 10);
  sm.handleSessionEvent("s_auto", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, ts + 20);
  assert.equal(sm.getSnapshot(ts + 20).pinnedSessions[0].phase, "watching");

  sm.handleSessionEvent("s_auto", { type: "user/message", data: { source: { kind: "cron" } } }, {}, ts + 30);
  sm.handleSessionEvent("s_auto", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, ts + 40);
  assert.equal(sm.getSnapshot(ts + 40).pinnedSessions[0].phase, "waiting_idle");

  // 真实人类消息仍可正常触发退回副屏
  sm.evaluateTick({ idleMs: 1000, now: ts + 50 });
  const humanEffects = sm.handleSessionEvent(
    "s_auto",
    { type: "user/message", data: { source: { kind: "user" } } },
    {},
    ts + 60,
  );
  assert.equal(humanEffects[0].type, "return_window");
});

test("多形态事件兼容：审批/提问扩展、aborted 取消复位、流式文本兜底与 agent/error 订阅", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 500 });
  sm.pinSession("s_compat", { title: "多形态兼容" }, 1000);

  // 1. approval/answered 与 approval/decided
  for (const resolvedType of ["approval/answered", "approval/decided"]) {
    sm.handleSessionEvent("s_compat", { type: "approval/asked", data: { toolName: "bash" } }, {}, 1100);
    sm.evaluateTick({ idleMs: 1000, now: 1200 });
    assert.equal(sm.getSnapshot(1200).activeSummonedSessionId, "s_compat");

    const eff = sm.handleSessionEvent("s_compat", { type: resolvedType }, {}, 1300);
    assert.equal(eff[0].type, "return_window");
    assert.equal(sm.getSnapshot(1300).pinnedSessions[0].phase, "watching");
  }

  // 2. ask_user 与 request_user_input
  for (const [toolName, callId] of [
    ["ask_user", "c_ask_user"],
    ["request_user_input", "c_req_input"],
  ]) {
    sm.handleSessionEvent(
      "s_compat",
      {
        type: "tool/call",
        data: { name: toolName, callId, arguments: JSON.stringify({ prompt: `请确认-${toolName}` }) },
      },
      {},
      1400,
    );
    const snapWait = sm.getSnapshot(1400);
    assert.equal(snapWait.pinnedSessions[0].phase, "waiting_idle");
    assert.equal(snapWait.pinnedSessions[0].triggerReason, "question");
    assert.match(snapWait.pinnedSessions[0].triggerDetail, new RegExp(toolName));

    sm.evaluateTick({ idleMs: 1000, now: 1500 });
    const doneEff = sm.handleSessionEvent("s_compat", { type: "tool/result", data: { callId } }, {}, 1600);
    assert.equal(doneEff[0].type, "return_window");
    assert.equal(sm.getSnapshot(1600).pinnedSessions[0].phase, "watching");
  }

  // 3. 等待审批/提问期间收到 turn/end (aborted / cancelled) 自动复位为 watching，不卡死、不强踢窗口
  sm.handleSessionEvent("s_compat", { type: "approval/asked", data: { toolName: "write_file" } }, {}, 2000);
  sm.evaluateTick({ idleMs: 1000, now: 2100 });
  assert.equal(sm.getSnapshot(2100).activeSummonedSessionId, "s_compat");

  const abortEffects = sm.handleSessionEvent(
    "s_compat",
    { type: "turn/end", data: { reason: { kind: "aborted" } } },
    {},
    2200,
  );
  assert.deepEqual(abortEffects, [], "用户取消阻塞时只释放焦点，不强制踢回窗口");
  let snapAfterAbort = sm.getSnapshot(2200);
  assert.equal(snapAfterAbort.activeSummonedSessionId, null);
  assert.equal(snapAfterAbort.pinnedSessions[0].phase, "watching");
  assert.equal(snapAfterAbort.pinnedSessions[0].blockingKind, null);

  // waiting_idle 状态下的提问被 cancelled 也应干净复位
  sm.handleSessionEvent(
    "s_compat",
    { type: "tool/call", data: { name: "ask_user", callId: "c_cancel" } },
    {},
    2300,
  );
  assert.equal(sm.getSnapshot(2300).pinnedSessions[0].phase, "waiting_idle");
  sm.handleSessionEvent(
    "s_compat",
    { type: "turn/end", data: { reason: { kind: "cancelled" } } },
    {},
    2400,
  );
  snapAfterAbort = sm.getSnapshot(2400);
  assert.equal(snapAfterAbort.pinnedSessions[0].phase, "watching");
  assert.equal(snapAfterAbort.pinnedSessions[0].triggerReason, null);

  // 4. assistant/text 与扁平 data.text 兜底
  sm.handleSessionEvent(
    "s_compat",
    { type: "assistant/text", data: { text: "增量扁平摘要内容" } },
    {},
    2500,
  );
  assert.equal(sm.getSnapshot(2500).pinnedSessions[0].lastSummary, "增量扁平摘要内容");

  sm.handleSessionEvent(
    "s_compat",
    { type: "assistant/message", data: { text: "message 扁平兜底摘要" } },
    {},
    2600,
  );
  assert.equal(sm.getSnapshot(2600).pinnedSessions[0].lastSummary, "message 扁平兜底摘要");

  // 5. 状态机直接处理 agent/error
  const longMsg = "模型上游接口返回错误：".padEnd(130, "X");
  sm.handleSessionEvent(
    "s_compat",
    { type: "agent/error", data: { error: "UpstreamError", message: longMsg } },
    {},
    2700,
  );
  const errSnap = sm.getSnapshot(2700);
  assert.equal(errSnap.pinnedSessions[0].phase, "waiting_idle");
  assert.equal(errSnap.pinnedSessions[0].triggerReason, "error");
  assert.ok(errSnap.pinnedSessions[0].triggerDetail.length <= 100);

  // 6. 控制器 ctx.on("agent/error") 多形态 payload 兼容与 disposers 清理
  const ctx = createMockCtx();
  const controller = createFocusSummonController(ctx, { stateFile: null, bridge: createMockBridge() });
  const cleanup = controller.start();
  try {
    controller.stateMachine.pinSession("s_err_1", { title: "错误线程 1" }, 1000);
    controller.stateMachine.pinSession("s_err_2", { title: "错误线程 2" }, 1000);
    controller.stateMachine.pinSession("s_err_3", { title: "错误线程 3" }, 1000);

    const onAgentError = ctx.listeners.get("agent/error");
    assert.equal(typeof onAgentError, "function");

    onAgentError({ sessionId: "s_err_1", error: "连接断开" });
    onAgentError({ session: { id: "s_err_2" }, message: "上下文超限" });
    onAgentError({ session: { header: { id: "s_err_3" } }, data: { error: { message: "鉴权失败" } } });

    const snap = controller.stateMachine.getSnapshot(2000);
    assert.equal(snap.waitingSessions.length, 3);
    assert.ok(snap.waitingSessions.every((s) => s.triggerReason === "error"));
  } finally {
    cleanup();
    assert.ok(ctx.disposedEvents.includes("agent/error"), "cleanup 应卸载 agent/error 监听");
  }
});

test("畸形事件防御：null、空对象、循环引用、坏 JSON arguments 零抛错", () => {
  const ctx = createMockCtx();
  const controller = createFocusSummonController(ctx, { stateFile: null, bridge: createMockBridge() });
  const cleanup = controller.start();

  try {
    controller.stateMachine.pinSession("s_mal", { title: "防御线程" }, 1000);
    const circular = { type: "assistant/message", data: { text: "正常前缀" } };
    circular.self = circular;
    circular.data.loop = circular;

    const badEvents = [
      null,
      undefined,
      "not-an-object",
      42,
      {},
      { type: null, data: "broken" },
      { type: "tool/call", data: { name: "ask_user_question", arguments: "{invalid-json" } },
      { type: "tool/call", data: { name: "update_goal", arguments: "{broken" } },
      { type: "assistant/message", data: { message: { content: "flat-string-content" } } },
      { type: "turn/end", data: { reason: null } },
      circular,
    ];

    const onSessionEvent = ctx.listeners.get("session/event");
    const onAgentError = ctx.listeners.get("agent/error");

    assert.doesNotThrow(() => {
      for (const evt of badEvents) {
        controller.stateMachine.handleSessionEvent("s_mal", evt, null, 2000);
        onSessionEvent({ header: { id: "s_mal" } }, evt);
      }
      onSessionEvent(null, {});
      onSessionEvent("bad-session", {});
      onAgentError(null);
      onAgentError({});
      onAgentError(circular);
    });
  } finally {
    cleanup();
  }
});

test("配置优先级合并：DEFAULT_CONFIG < cordis.patch.yml < persisted.userConfig", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r1-cfg-"));
  const stateFile = path.join(tmpDir, "state.json");

  try {
    // 1. 模拟旧版 state.json 仅保存了自动导出的 config（无 userConfig），不应遮蔽 cordis.patch.yml 新值
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        config: { ...DEFAULT_CONFIG, idleGuardMs: 2000, snoozeMinutes: 5 },
        sessions: [{ sessionId: "s_cfg", title: "配置测试", cwd: "/tmp", pinnedAt: 1000, updatedAt: 1000 }],
      }),
      "utf8",
    );

    const ctx1 = createMockCtx();
    const ctrl1 = createFocusSummonController(ctx1, {
      stateFile,
      bridge: createMockBridge(),
      config: { idleGuardMs: 3600, snoozeMinutes: 9 },
    });
    const cleanup1 = ctrl1.start();

    let cfg1 = ctrl1.stateMachine.getConfig();
    assert.equal(cfg1.idleGuardMs, 3600, "patch config 应覆盖旧版自动保存的默认 config");
    assert.equal(cfg1.snoozeMinutes, 9);

    // 2. 通过 POST /config 显式修改 snoozeMinutes = 15（写入 userConfig）
    const cfgRes = createMockRes();
    ctx1.routes.get("/plugins/focus-summon/config")(
      createMockReq({ method: "POST", body: { snoozeMinutes: 15 } }),
      cfgRes,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cfgRes.statusCode, 200);
    assert.equal(JSON.parse(cfgRes.body).config.snoozeMinutes, 15);
    cleanup1();

    // 3. 再次重启并模拟 cordis.patch.yml 修改了 idleGuardMs 与 snoozeMinutes：
    // idleGuardMs 未在 userConfig 中显式覆盖，应采用 patch 新值 4500；
    // snoozeMinutes 在 userConfig 中显式修改过，应继续保持 15！
    const ctx2 = createMockCtx();
    const ctrl2 = createFocusSummonController(ctx2, {
      stateFile,
      bridge: createMockBridge(),
      config: { idleGuardMs: 4500, snoozeMinutes: 7 },
    });
    const cleanup2 = ctrl2.start();
    const cfg2 = ctrl2.stateMachine.getConfig();
    assert.equal(cfg2.idleGuardMs, 4500);
    assert.equal(cfg2.snoozeMinutes, 15);
    assert.equal(ctrl2.stateMachine.getSnapshot().pinnedCount, 1);
    cleanup2();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
