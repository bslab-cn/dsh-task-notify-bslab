import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  matchPolicyForCwd,
  normalizeCwdPath,
  readExternalPolicy,
  writeProcrastinationSignal,
} from "../lib/external-policy.js";
import {
  DEFAULT_CONFIG,
  createFocusSummonStateMachine,
  normalizeConfig,
} from "../lib/state-machine.js";
import { createFocusSummonController } from "../index.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-focus-policy-"));
}

function createFakeBridge() {
  return {
    async status() {
      return { ok: true, supported: true, mode: "dual", accessibilityTrusted: true };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 3000,
        accessibilityTrusted: true,
        scene: { locked: false, fullscreen: false, frontmostApp: "" },
        window: { mode: "dual", displayCount: 2, dshHasWindow: true, dshOnPrimary: false },
      };
    },
    async summonWindow() {
      return { ok: true };
    },
    async returnWindow() {
      return { ok: true };
    },
    async focusSession() {
      return { ok: true };
    },
    getHealth() {
      return { circuitOpen: false };
    },
  };
}

function createMockReq(body, headers = {}) {
  return {
    method: "POST",
    url: "/",
    headers: { origin: "http://127.0.0.1:3000", ...headers },
    on(event, fn) {
      if (event === "data") fn(Buffer.from(JSON.stringify(body)));
      if (event === "end") fn();
    },
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    headersSent: false,
    writeHead(code, hdrs) {
      this.statusCode = code;
      this.headers = hdrs || {};
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk) this.body += chunk;
    },
  };
}

test("external-policy: readExternalPolicy 安全兜底与 mtime 缓存刷新", () => {
  const dir = makeTempDir();
  const missing = readExternalPolicy(path.join(dir, "missing.json"));
  assert.deepEqual(missing.rules, []);
  assert.equal(missing.defaultBehavior.autoPin, false);

  const corruptFile = path.join(dir, "corrupt.json");
  fs.writeFileSync(corruptFile, "{bad json", "utf8");
  assert.deepEqual(readExternalPolicy(corruptFile).rules, []);

  const wrongVersion = path.join(dir, "wrong-ver.json");
  fs.writeFileSync(wrongVersion, JSON.stringify({ version: 2, rules: [{ cwdPrefix: "/a", autoPin: true }] }));
  assert.deepEqual(readExternalPolicy(wrongVersion).rules, []);

  const policyFile = path.join(dir, "focus-policy.json");
  fs.writeFileSync(
    policyFile,
    JSON.stringify({
      version: 1,
      generatedAt: "2026-12-13T00:00:00Z",
      defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 10, blockWhenHigherActive: false },
      rules: [{ cwdPrefix: "/work/alpha", autoPin: true, priority: 80, tag: "primary" }],
    }),
  );

  const p1 = readExternalPolicy(policyFile);
  const p2 = readExternalPolicy(policyFile);
  assert.equal(p1, p2);
  assert.equal(p1.rules.length, 1);
  assert.equal(p1.rules[0].priority, 80);

  // 更新策略内容与时间戳后应自动失效缓存
  const nextTime = new Date(Date.now() + 5000);
  fs.writeFileSync(
    policyFile,
    JSON.stringify({
      version: 1,
      generatedAt: "2026-12-13T00:01:00Z",
      defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 10, blockWhenHigherActive: false },
      rules: [
        { cwdPrefix: "/work/alpha", autoPin: true, priority: 90, tag: "primary" },
        { cwdPrefix: "/work/beta", autoPin: false, priority: 20, tag: "observer" },
      ],
    }),
  );
  fs.utimesSync(policyFile, nextTime, nextTime);
  const p3 = readExternalPolicy(policyFile);
  assert.notEqual(p3, p1);
  assert.equal(p3.rules.length, 2);
  assert.equal(p3.rules[0].priority, 90);
});

test("external-policy: matchPolicyForCwd 规范化、最长前缀与同长高优先级胜出", () => {
  assert.equal(normalizeCwdPath("/work/demo///"), "/work/demo");
  assert.equal(normalizeCwdPath("/"), "/");

  const policy = {
    version: 1,
    defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 10, blockWhenHigherActive: false },
    rules: [
      { cwdPrefix: "/work/app/", autoPin: true, suppressAutoPin: false, priority: 60, blockWhenHigherActive: false, tag: "parent" },
      { cwdPrefix: "/work/app/sub", autoPin: true, suppressAutoPin: false, priority: 40, blockWhenHigherActive: true, tag: "child" },
      { cwdPrefix: "/work/same", autoPin: false, suppressAutoPin: true, priority: 30, blockWhenHigherActive: false, tag: "low" },
      { cwdPrefix: "/work/same/", autoPin: true, suppressAutoPin: false, priority: 85, blockWhenHigherActive: false, tag: "high" },
    ],
  };

  // 子目录命中更长前缀
  const childMatch = matchPolicyForCwd(policy, "/work/app/sub/deep/");
  assert.equal(childMatch.matched, true);
  assert.equal(childMatch.tag, "child");
  assert.equal(childMatch.blockWhenHigherActive, true);

  // 相邻前缀不误命中
  const siblingMatch = matchPolicyForCwd(policy, "/work/app-other");
  assert.equal(siblingMatch.matched, false);
  assert.equal(siblingMatch.priority, 10);

  // 同长前缀按 priority 更高者胜出
  const tieMatch = matchPolicyForCwd(policy, "/work/same/src");
  assert.equal(tieMatch.matched, true);
  assert.equal(tieMatch.tag, "high");
  assert.equal(tieMatch.priority, 85);
});

test("external-policy: writeProcrastinationSignal 原子写回与异常静默", () => {
  const dir = makeTempDir();
  const signalFile = path.join(dir, "nested", "procrastination-signals.json");

  assert.equal(writeProcrastinationSignal("", { cwd: "/work/a", count: 3 }), false);
  assert.equal(writeProcrastinationSignal(signalFile, { cwd: "", count: 3 }), false);

  const ok1 = writeProcrastinationSignal(signalFile, {
    cwd: "/work/a/",
    count: 3,
    lastSnoozedAt: "2026-12-13T01:00:00.000Z",
    title: "任务甲",
  });
  assert.equal(ok1, true);

  const ok2 = writeProcrastinationSignal(signalFile, {
    cwd: "/work/b",
    count: 4,
    lastSnoozedAt: "2026-12-13T01:05:00.000Z",
    title: "任务乙",
  });
  assert.equal(ok2, true);

  const parsed = JSON.parse(fs.readFileSync(signalFile, "utf8"));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.byCwd["/work/a"].count, 3);
  assert.equal(parsed.byCwd["/work/a"].title, "任务甲");
  assert.equal(parsed.byCwd["/work/b"].count, 4);
  assert.equal(fs.readdirSync(path.dirname(signalFile)).some((f) => f.endsWith(".tmp")), false);

  // 不可写路径静默返回 false
  const blockingFile = path.join(dir, "not-a-dir");
  fs.writeFileSync(blockingFile, "x");
  assert.equal(
    writeProcrastinationSignal(path.join(blockingFile, "sig.json"), { cwd: "/work/a", count: 3 }),
    false,
  );
});

test("state-machine: priority 排序、blockWhenHigherActive 暂缓及持久化兼容", () => {
  assert.equal(DEFAULT_CONFIG.externalPolicyFile, "");
  assert.equal(DEFAULT_CONFIG.procrastinationSignalFile, "");
  const cfg = normalizeConfig({ externalPolicyFile: " /tmp/p.json ", procrastinationSignalFile: 123 });
  assert.equal(cfg.externalPolicyFile, "/tmp/p.json");
  assert.equal(cfg.procrastinationSignalFile, "");

  const sm = createFocusSummonStateMachine({ idleGuardMs: 1000 });
  sm.pinSession("low", { title: "低优", priority: 20, tag: "observer", blockWhenHigherActive: true }, 1000);
  sm.pinSession("high", { title: "高优", priority: 90, tag: "primary", blockWhenHigherActive: false }, 1100);
  sm.pinSession("mid", { title: "中优", priority: 50, tag: "normal", blockWhenHigherActive: false }, 1200);

  // low 先进入 waiting_idle，但 high 后到且优先级更高，应先拉起 high
  sm.handleSessionEvent("low", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 1300);
  sm.handleSessionEvent("high", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 1400);

  const eff1 = sm.evaluateTick({ idleMs: 2000, now: 2000 });
  assert.equal(eff1.length, 1);
  assert.equal(eff1[0].sessionId, "high");

  // 此时 high 处于 summoned，low 因 blockWhenHigherActive: true 被暂缓，绝不被自动拉起
  const eff2 = sm.evaluateTick({ idleMs: 2000, now: 2500 });
  assert.deepEqual(eff2, []);
  let snap = sm.getSnapshot(2500);
  const lowSnap = snap.pinnedSessions.find((s) => s.sessionId === "low");
  assert.equal(lowSnap.phase, "waiting_idle");
  assert.equal(lowSnap.deferredReason, "higher_priority_active");

  // 但未开启 blockWhenHigherActive 的 mid 仍可排队进入 summoned
  sm.handleSessionEvent("mid", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 2600);
  const eff3 = sm.evaluateTick({ idleMs: 2000, now: 3000 });
  assert.deepEqual(eff3, []);
  assert.equal(sm.getSessionPhase("mid"), "summoned");

  // high 与 mid 均人工提交退回 watching 后，low 解除暂缓并被拉起
  sm.handleSessionEvent("high", { type: "user/message", data: { source: { kind: "user" } } }, {}, 3100);
  sm.handleSessionEvent("mid", { type: "user/message", data: { source: { kind: "user" } } }, {}, 3200);
  const eff4 = sm.evaluateTick({ idleMs: 2000, now: 3500 });
  assert.equal(eff4.length, 1);
  assert.equal(eff4[0].sessionId, "low");
  assert.equal(sm.getSnapshot(3500).pinnedSessions.find((s) => s.sessionId === "low").deferredReason, null);

  // 持久化恢复保留 priority / tag / blockWhenHigherActive
  const sm2 = createFocusSummonStateMachine();
  sm2.hydratePersistedState(sm.exportPersistedState(), 4000);
  const restored = sm2.getSnapshot(4000).pinnedSessions;
  assert.equal(restored.find((s) => s.sessionId === "low").blockWhenHigherActive, true);
  assert.equal(restored.find((s) => s.sessionId === "high").priority, 90);
  assert.equal(restored.find((s) => s.sessionId === "high").tag, "primary");
});

test("index.js 联动闭环：按策略自动纳管、手动 unpin 防反复强绑、拖延达阈值写回反哺信号", async () => {
  const dir = makeTempDir();
  const policyFile = path.join(dir, "focus-policy.json");
  const signalFile = path.join(dir, "procrastination-signals.json");
  const stateFile = path.join(dir, "state.json");

  fs.writeFileSync(
    policyFile,
    JSON.stringify({
      version: 1,
      generatedAt: "2026-12-13T00:00:00Z",
      defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 10, blockWhenHigherActive: false },
      rules: [
        { cwdPrefix: "/proj/main", autoPin: true, suppressAutoPin: false, priority: 85, blockWhenHigherActive: false, tag: "primary" },
        { cwdPrefix: "/proj/suppressed", autoPin: true, suppressAutoPin: true, priority: 50, blockWhenHigherActive: false, tag: "blocked" },
      ],
    }),
  );

  let slashHandler = null;
  const fakeCtx = {
    commands: {
      register(def) {
        slashHandler = def.handler;
        return () => {};
      },
    },
  };

  let now = 10_000;
  const ctrl = createFocusSummonController(fakeCtx, {
    stateFile,
    bridge: createFakeBridge(),
    now: () => now,
    config: {
      externalPolicyFile: policyFile,
      procrastinationSignalFile: signalFile,
      procrastinationThreshold: 2,
    },
  });
  ctrl.start();

  try {
    // 1. 匹配 autoPin && !suppressAutoPin 的会话自动纳管并继承 priority/tag
    ctrl.onSessionEvent(
      { id: "s-auto", title: "主力线程", cwd: "/proj/main/app" },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    let snap = ctrl.stateMachine.getSnapshot(now);
    assert.equal(snap.pinnedCount, 1);
    assert.equal(snap.pinnedSessions[0].sessionId, "s-auto");
    assert.equal(snap.pinnedSessions[0].priority, 85);
    assert.equal(snap.pinnedSessions[0].tag, "primary");
    assert.equal(snap.pinnedSessions[0].phase, "waiting_idle");

    // 2. suppressAutoPin: true 与未命中规则的会话均不自动纳管
    ctrl.onSessionEvent(
      { id: "s-sup", title: "抑制线程", cwd: "/proj/suppressed" },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    ctrl.onSessionEvent(
      { id: "s-none", title: "普通线程", cwd: "/proj/other" },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    assert.equal(ctrl.stateMachine.getSessionPhase("s-sup"), null);
    assert.equal(ctrl.stateMachine.getSessionPhase("s-none"), null);

    // 3. 拖延第 1 次未达阈值(2)，不写反哺信号
    const snooze1Res = createMockRes();
    await ctrl.handleActionRequest(createMockReq({ action: "snooze", sessionId: "s-auto", minutes: 5 }), snooze1Res);
    assert.equal(snooze1Res.statusCode, 200);
    assert.equal(fs.existsSync(signalFile), false);

    // 4. 拖延第 2 次（通过 tomorrow 或斜杠命令）达到阈值(2)，原子写入反哺信号
    now += 1000;
    const snooze2Res = createMockRes();
    await ctrl.handleActionRequest(createMockReq({ action: "snoozeTomorrow", sessionId: "s-auto" }), snooze2Res);
    assert.equal(snooze2Res.statusCode, 200);
    assert.equal(fs.existsSync(signalFile), true);
    const sigDoc = JSON.parse(fs.readFileSync(signalFile, "utf8"));
    assert.equal(sigDoc.version, 1);
    assert.equal(sigDoc.byCwd["/proj/main/app"].count, 2);
    assert.equal(sigDoc.byCwd["/proj/main/app"].title, "主力线程");

    // 5. 手动 unpin 后再收到事件绝不反复强绑
    const unpinRes = createMockRes();
    await ctrl.handlePinRequest(createMockReq({ action: "unpin", sessionId: "s-auto" }), unpinRes);
    assert.equal(unpinRes.statusCode, 200);
    assert.equal(ctrl.stateMachine.getSessionPhase("s-auto"), null);

    ctrl.onSessionEvent(
      { id: "s-auto", title: "主力线程", cwd: "/proj/main/app" },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    assert.equal(ctrl.stateMachine.getSessionPhase("s-auto"), null);

    // 6. 通过斜杠命令 /focus unpin 同样记录防反复强绑
    ctrl.onSessionEvent(
      { id: "s-slash", title: "斜杠测试", cwd: "/proj/main/sub" },
      { type: "user/message", data: { source: { kind: "user" } } },
    );
    assert.equal(ctrl.stateMachine.getSessionPhase("s-slash"), "watching");
    await slashHandler({ args: "unpin", sessionId: "s-slash" });
    assert.equal(ctrl.stateMachine.getSessionPhase("s-slash"), null);
    ctrl.onSessionEvent(
      { id: "s-slash", title: "斜杠测试", cwd: "/proj/main/sub" },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );
    assert.equal(ctrl.stateMachine.getSessionPhase("s-slash"), null);
  } finally {
    ctrl.cleanup();
  }
});
