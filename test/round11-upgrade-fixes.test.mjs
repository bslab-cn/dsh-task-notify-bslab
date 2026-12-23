/**
 * 第 11 轮架构加固与缺陷清零专项回归测试
 * 逐项覆盖 Step 1 ～ Step 6 的核心修复点。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFocusSummonController } from "../index.js";
import { writeProcrastinationSignal } from "../lib/external-policy.js";
import { createLongTurnAutoPinTracker, pickConfigPatch } from "../lib/host-helpers.js";
import { createFocusSummonStateMachine } from "../lib/state-machine.js";
import { createPreviewHudController } from "../lib/preview-hud.js";

const TURN_END = { type: "turn/end", data: { reason: { kind: "completed" } } };
const USER_MSG = { type: "user/message", data: { source: { kind: "human" } } };

test("独立 agent/error 提醒长任务，goal 中间轮静默并保留摘要来源", () => {
  let now = 1000;
  const sm = createFocusSummonStateMachine({ autoPinLongTurnSec: 15 });
  const tracker = createLongTurnAutoPinTracker({ sm, nowFn: () => now });
  tracker.maybeAutoPin("err-session", { type: "turn/start", data: { source: { kind: "human" } } }, {});
  now += 18_000;
  assert.equal(tracker.maybeAutoPin("err-session", { type: "agent/error", data: { message: "failed" } }, { title: "long error", cwd: "/tmp/demo" }), true);
  assert.equal(sm.getSnapshot(now).pinnedSessions[0].title, "long error");

  const smGoal = createFocusSummonStateMachine({ autoPinLongTurnSec: 15 });
  const goalTracker = createLongTurnAutoPinTracker({ sm: smGoal, nowFn: () => now });
  goalTracker.maybeAutoPin("goal-session", { type: "turn/start", data: { source: { kind: "goal" } } }, {});
  now += 18_000;
  assert.equal(goalTracker.maybeAutoPin("goal-session", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}), false);
  assert.equal(smGoal.getSnapshot(now).pinnedCount, 0);
});

test("正式控制器保留 goal 来源、摘要与受阻结局，并避免 agent/error 被结束事件覆盖", () => {
  let now = 10_000;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-controller-notify-"));
  const ctrl = createFocusSummonController({}, { now: () => now, stateFile: path.join(tmpDir, "state.json"), config: { autoPinLongTurnSec: 15, enableNativeBridge: false, enableNativeHud: false } });
  ctrl.stateMachine.updateConfig({ autoPinLongTurnSec: 15 });
  const session = (id) => ({ id, header: { id }, title: id });
  try {
    ctrl.onSessionEvent(session("goal-mid"), { type: "user/message", data: { source: { kind: "goal" } } });
    ctrl.onSessionEvent(session("goal-mid"), { type: "turn/start", data: {} });
    now += 18_000;
    ctrl.onSessionEvent(session("goal-mid"), { type: "turn/end", data: { reason: { kind: "completed" } } });
    assert.equal(ctrl.stateMachine.getSnapshot(now).pinnedSessions.filter((x) => x.sessionId === "goal-mid").length, 0);

    ctrl.onSessionEvent(session("goal-blocked"), { type: "user/message", data: { source: { kind: "goal" } } });
    ctrl.onSessionEvent(session("goal-blocked"), { type: "turn/start", data: {} });
    ctrl.onSessionEvent(session("goal-blocked"), { type: "assistant/message", data: { message: { content: [{ type: "text", text: "完成第一项" }] } } });
    ctrl.onSessionEvent(session("goal-blocked"), { type: "tool/call", data: { name: "update_goal", arguments: JSON.stringify({ action: "blocked" }) } });
    now += 18_000;
    ctrl.onSessionEvent(session("goal-blocked"), { type: "turn/end", data: { reason: { kind: "completed" } } });
    const blocked = ctrl.stateMachine.getSnapshot(now).pinnedSessions.find((x) => x.sessionId === "goal-blocked");
    assert.equal(blocked.triggerReason, "error");
    assert.equal(blocked.lastSummary, "完成第一项");

    ctrl.onSessionEvent(session("err"), { type: "turn/start", data: {} });
    now += 18_000;
    ctrl.onAgentError({ sessionId: "err", error: "synthetic" });
    ctrl.onSessionEvent(session("err"), { type: "turn/end", data: { reason: { kind: "completed" } } });
    assert.equal(ctrl.stateMachine.getSnapshot(now).pinnedSessions.find((x) => x.sessionId === "err").triggerReason, "error");
  } finally { ctrl.disposeController?.(); rmSync(tmpDir, { recursive: true, force: true }); }
});

function createMockReq(body, { method = "POST", url = "/", origin = "http://127.0.0.1:3000" } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = origin ? { origin } : {};
  queueMicrotask(() => {
    if (body !== undefined) {
      req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    }
    req.emit("end");
  });
  return req;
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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("Step 1｜HTTP /config 阻断文件路径注入，但保留本地初始化与持久化配置兼容", async () => {
  const directPatch = pickConfigPatch({
    snoozeMinutes: 10,
    externalPolicyFile: "/tmp/p.json",
    procrastinationSignalFile: "/tmp/s.json",
  });
  assert.equal(directPatch.externalPolicyFile, "/tmp/p.json");
  assert.equal(directPatch.procrastinationSignalFile, "/tmp/s.json");

  const httpSafePatch = pickConfigPatch(
    {
      snoozeMinutes: 10,
      externalPolicyFile: "/tmp/evil-p.json",
      procrastinationSignalFile: "/tmp/evil-s.json",
    },
    { allowFilePaths: false },
  );
  assert.equal(httpSafePatch.snoozeMinutes, 10);
  assert.equal("externalPolicyFile" in httpSafePatch, false);
  assert.equal("procrastinationSignalFile" in httpSafePatch, false);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-r11-cfg-"));
  const stateFile = path.join(tmpDir, "state.json");
  const initPolicy = path.join(tmpDir, "local-policy.json");
  const initSignal = path.join(tmpDir, "local-signal.json");
  const ctrl = createFocusSummonController({}, {
    stateFile,
    bridge: {
      async status() {
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
    },
    config: {
      externalPolicyFile: initPolicy,
      procrastinationSignalFile: initSignal,
    },
  });

  try {
    const res = createMockRes();
    await ctrl.handleConfigRequest(
      createMockReq({
        snoozeMinutes: 12,
        externalPolicyFile: "/etc/passwd.json",
        procrastinationSignalFile: "/tmp/hijacked.json",
      }),
      res,
    );
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.config.snoozeMinutes, 12);
    assert.equal(body.config.externalPolicyFile, initPolicy);
    assert.equal(body.config.procrastinationSignalFile, initSignal);
  } finally {
    ctrl.cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Step 1｜writeProcrastinationSignal 拒绝非 .json 与软链（含悬空软链），写盘权限为 0600", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-r11-sig-"));
  try {
    // 1. 拒绝非 .json 路径
    const txtPath = path.join(tmpDir, "bad.txt");
    assert.equal(writeProcrastinationSignal(txtPath, { cwd: "/work/a", count: 3 }), false);
    assert.equal(existsSync(txtPath), false);

    // 2. 拒绝已存在目标的软链
    const realTarget = path.join(tmpDir, "real-target.json");
    writeFileSync(realTarget, JSON.stringify({ untouched: true }), "utf8");
    const liveLink = path.join(tmpDir, "live-link.json");
    symlinkSync(realTarget, liveLink);
    assert.equal(writeProcrastinationSignal(liveLink, { cwd: "/work/a", count: 3 }), false);
    assert.deepEqual(JSON.parse(readFileSync(realTarget, "utf8")), { untouched: true });

    // 3. 拒绝悬空软链（target 不存在）
    const danglingLink = path.join(tmpDir, "dangling-link.json");
    symlinkSync(path.join(tmpDir, "non-existent.json"), danglingLink);
    assert.equal(writeProcrastinationSignal(danglingLink, { cwd: "/work/a", count: 3 }), false);
    assert.equal(existsSync(path.join(tmpDir, "non-existent.json")), false);

    // 4. 正常 .json 文件落盘且权限收敛为 0600
    const validFile = path.join(tmpDir, "signals.json");
    assert.equal(writeProcrastinationSignal(validFile, { cwd: "/work/a", count: 3, title: "A" }), true);
    assert.equal(statSync(validFile).mode & 0o777, 0o600);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Step 1｜manuallyUnpinnedIds 上限 500 条 FIFO 淘汰", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-r11-unpin-cap-"));
  const policyFile = path.join(tmpDir, "policy.json");
  writeFileSync(
    policyFile,
    JSON.stringify({
      version: 1,
      defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 10 },
      rules: [{ cwdPrefix: "/proj/auto", autoPin: true, priority: 70 }],
    }),
    "utf8",
  );

  const ctrl = createFocusSummonController({}, {
    stateFile: null,
    bridge: {
      async status() {
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
    },
    config: {
      externalPolicyFile: policyFile,
      maxPinnedSessions: 10,
    },
  });

  try {
    // 依次自动纳管并手动 unpin 501 个会话（s-0 ~ s-500）
    for (let i = 0; i <= 500; i += 1) {
      const sid = `s-${i}`;
      ctrl.onSessionEvent({ id: sid, title: sid, cwd: "/proj/auto/app" }, TURN_END);
      assert.equal(ctrl.stateMachine.getSessionPhase(sid), "waiting_idle");
      const res = createMockRes();
      await ctrl.handlePinRequest(createMockReq({ action: "unpin", sessionId: sid }), res);
      assert.equal(res.statusCode, 200);
      assert.equal(ctrl.stateMachine.getSessionPhase(sid), null);
    }

    // s-1 仍在 500 条黑名单内，不应再次自动纳管
    ctrl.onSessionEvent({ id: "s-1", title: "s-1", cwd: "/proj/auto/app" }, TURN_END);
    assert.equal(ctrl.stateMachine.getSessionPhase("s-1"), null);

    // 最早的 s-0 已被 FIFO 淘汰，再次收到事件可重新自动纳管
    ctrl.onSessionEvent({ id: "s-0", title: "s-0", cwd: "/proj/auto/app" }, TURN_END);
    assert.equal(ctrl.stateMachine.getSessionPhase("s-0"), "waiting_idle");
  } finally {
    ctrl.cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Step 2 & Step 3 & Step 6｜队列交接刷新 summonedAt / summonToken，保护宽限期并精确计入 totals.summoned 与 byOrigin", async () => {
  // 1. 状态机级验证：交接刷新 summonedAt 与 summonToken，确保新接管线程拥有完整宽限期
  const sm = createFocusSummonStateMachine({ idleGuardMs: 1000, summonGraceMs: 2500 });
  sm.pinSession("A", { title: "线程 A", priority: 80 }, 1000);
  sm.pinSession("B", { title: "线程 B", priority: 60 }, 1000);

  sm.handleSessionEvent("A", TURN_END, {}, 2000);
  const effA = sm.evaluateTick({ idleMs: 2000, now: 5000 });
  assert.equal(effA[0].type, "summon_window");

  sm.handleSessionEvent("B", TURN_END, {}, 6000);
  const effBQueue = sm.evaluateTick({ idleMs: 2000, now: 7000 });
  assert.deepEqual(effBQueue, []);
  const snapBeforeHandover = sm.getSnapshot(7000);
  const bQueued = snapBeforeHandover.pinnedSessions.find((s) => s.sessionId === "B");
  assert.equal(bQueued.summonedAt, 7000);
  const bOldToken = bQueued.summonToken;

  // 在 t = 20_000 时 A 提交退回，交接给 B
  const handoverEffects = sm.handleSessionEvent("A", USER_MSG, {}, 20_000);
  assert.deepEqual(handoverEffects, [{ type: "focus_session", sessionId: "B" }]);
  const snapAfterHandover = sm.getSnapshot(20_000);
  assert.equal(snapAfterHandover.activeSummonedSessionId, "B");
  assert.equal(snapAfterHandover.activeSession.summonedAt, 20_000);
  assert.ok(snapAfterHandover.activeSession.summonToken > bOldToken);

  // 在 t = 20_500（距交接仅 500ms < summonGraceMs 2500ms），旧窗口快照不应误解除 B
  const rec = sm.reconcileWindowState(
    { mode: "dual", dshHasWindow: true, dshOnPrimary: false },
    20_500,
    { expectedSessionId: "B", expectedSummonToken: snapAfterHandover.activeSession.summonToken, probeStartedAt: 20_500 },
  );
  assert.equal(rec.reconciled, false);

  // 2. Host 集成验证：交接触发 onSummonSucceeded 并保留 already_on_primary 来源记账
  let now = 10_000;
  const ctrl = createFocusSummonController({}, {
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 1000, previewLeadMs: 0 },
    bridge: {
      async status() {
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
      async probeTick() {
        return {
          ok: true,
          idleMs: 3000,
          accessibilityTrusted: true,
          scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
          window: {
            mode: "dual",
            displayCount: 2,
            dshHasWindow: true,
            dshOnPrimary: true,
            dshIsFrontmost: true,
          },
        };
      },
      async summon() {
        return { ok: true, mode: "dual" };
      },
      async returnWindow() {
        return { ok: true, mode: "dual" };
      },
    },
  });

  try {
    ctrl.stateMachine.pinSession("A", { title: "主屏 A", priority: 80 }, now);
    ctrl.stateMachine.pinSession("B", { title: "排队 B", priority: 60 }, now);

    ctrl.onSessionEvent({ id: "A" }, TURN_END);
    now += 1000;
    await ctrl.runSchedulerTick();
    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, "A");

    ctrl.onSessionEvent({ id: "B" }, TURN_END);
    now += 1000;
    await ctrl.runSchedulerTick();

    // 结束 A，交接给 B
    now += 5000;
    ctrl.onSessionEvent({ id: "A" }, USER_MSG);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(ctrl.stateMachine.getSnapshot(now).activeSummonedSessionId, "B");
    const summary = ctrl.getMetricsSummary();
    assert.equal(summary.totals.summoned, 2);
    assert.equal(summary.totals.summonedAlreadyOnPrimary, 2);
  } finally {
    ctrl.cleanup();
  }
});

test("Step 2 & Step 6｜退避冷却期内 hasReadyWaitingIdle 为 false，跳过 probeTick；冷却到期恢复探测", async () => {
  let now = 1_000_000;
  let probeTickCalls = 0;
  let summonCalls = 0;

  const ctrl = createFocusSummonController({}, {
    stateFile: null,
    now: () => now,
    config: { idleGuardMs: 1000, previewLeadMs: 0 },
    bridge: {
      async status() {
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
      async probeTick() {
        probeTickCalls += 1;
        return {
          ok: true,
          idleMs: 3000,
          accessibilityTrusted: true,
          scene: { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] },
          window: { mode: "dual", displayCount: 2, dshHasWindow: true, dshOnPrimary: false },
        };
      },
      async summon() {
        summonCalls += 1;
        if (summonCalls === 1) {
          return { ok: false, error: "bridge_timeout", message: "首次拉窗超时" };
        }
        return { ok: true, mode: "dual" };
      },
      async returnWindow() {
        return { ok: true };
      },
    },
  });

  try {
    ctrl.stateMachine.pinSession("s-backoff", { title: "退避线程" }, now);
    ctrl.onSessionEvent({ id: "s-backoff" }, TURN_END);

    // 第 1 次 tick：探测并尝试拉窗 -> 返回 bridge_timeout -> 回滚进入 2000ms 退避冷却
    now += 1000;
    await ctrl.runSchedulerTick();
    assert.equal(probeTickCalls, 1);
    assert.equal(summonCalls, 1);
    assert.equal(ctrl.stateMachine.getSessionPhase("s-backoff"), "waiting_idle");

    const workDuringBackoff = ctrl.stateMachine.hasPendingWork(now);
    assert.equal(workDuringBackoff.hasWaitingIdle, true);
    assert.equal(workDuringBackoff.hasReadyWaitingIdle, false);

    // 退避冷却期内多次 tick 不应调用 probeTick
    now += 500;
    await ctrl.runSchedulerTick();
    now += 500;
    await ctrl.runSchedulerTick();
    assert.equal(probeTickCalls, 1, "退避冷却期内应跳过 probeTick 子进程探测");

    // 冷却期满（累计 +2500ms > 2000ms）后恢复就绪态并完成拉窗
    now += 1500;
    assert.equal(ctrl.stateMachine.hasPendingWork(now).hasReadyWaitingIdle, true);
    await ctrl.runSchedulerTick();
    assert.equal(probeTickCalls, 2);
    assert.equal(summonCalls, 2);
    assert.equal(ctrl.stateMachine.getSessionPhase("s-backoff"), "summoned");
  } finally {
    ctrl.cleanup();
  }
});

test("Step 6｜refreshBridgeStatus 并发去重（非强制请求复用在途 Promise，force=true 可强制刷新）", async () => {
  let statusCalls = 0;
  let deferred = createDeferred();

  const ctrl = createFocusSummonController({}, {
    stateFile: null,
    bridge: {
      async status() {
        statusCalls += 1;
        return deferred.promise;
      },
    },
  });

  try {
    const r1 = createMockRes();
    const r2 = createMockRes();
    const r3 = createMockRes();

    const p1 = ctrl.handleStateRequest(createMockReq(undefined, { method: "GET", url: "/plugins/focus-summon/state" }), r1);
    const p2 = ctrl.handleStateRequest(createMockReq(undefined, { method: "GET", url: "/plugins/focus-summon/state" }), r2);
    const p3 = ctrl.handleStateRequest(createMockReq(undefined, { method: "GET", url: "/plugins/focus-summon/state" }), r3);

    // 3 个并发非强制请求应合并为 1 次底层 bridge.status()
    assert.equal(statusCalls, 1);
    deferred.resolve({ ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true });
    await Promise.all([p1, p2, p3]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r3.statusCode, 200);
    assert.equal(r1.json().bridge.mode, "dual");
    assert.equal(r2.json().bridge.mode, "dual");

    // force=1 仍可穿透缓存并清理 inFlightBridgeStatus
    deferred = createDeferred();
    const rForce = createMockRes();
    const pForce = ctrl.handleStateRequest(
      createMockReq(undefined, { method: "GET", url: "/plugins/focus-summon/state?force=1" }),
      rForce,
    );
    assert.equal(statusCalls, 2);
    deferred.resolve({ ok: true, mode: "single", displayCount: 1, accessibilityTrusted: true });
    await pForce;
    assert.equal(rForce.json().bridge.mode, "single");
  } finally {
    ctrl.cleanup();
  }
});

test("Step 6｜POST /action dismiss/return + snooze:true 记入缓刑账本并触发拖延反哺信号", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-r11-dismiss-snooze-"));
  const signalFile = path.join(tmpDir, "procrastination-signals.json");
  let now = 50_000;

  const ctrl = createFocusSummonController({}, {
    stateFile: null,
    now: () => now,
    bridge: {
      async status() {
        return { ok: true, mode: "dual", accessibilityTrusted: true };
      },
      async returnWindow() {
        return { ok: true, mode: "dual" };
      },
    },
    config: {
      procrastinationSignalFile: signalFile,
      procrastinationThreshold: 2,
    },
  });

  try {
    ctrl.stateMachine.pinSession("s-snz", { title: "缓刑记账测试", cwd: "/proj/snz" }, now);

    const res1 = createMockRes();
    await ctrl.handleActionRequest(
      createMockReq({ action: "dismiss", sessionId: "s-snz", snooze: true }),
      res1,
    );
    assert.equal(res1.statusCode, 200);
    assert.equal(ctrl.getMetricsSummary().totals.snoozed, 1);
    assert.equal(existsSync(signalFile), false);

    now += 2000;
    const res2 = createMockRes();
    await ctrl.handleActionRequest(
      createMockReq({ action: "return", sessionId: "s-snz", snooze: true }),
      res2,
    );
    assert.equal(res2.statusCode, 200);
    assert.equal(ctrl.getMetricsSummary().totals.snoozed, 2);
    assert.equal(existsSync(signalFile), true);
    const sigDoc = JSON.parse(readFileSync(signalFile, "utf8"));
    assert.equal(sigDoc.byCwd["/proj/snz"].count, 2);
    assert.equal(sigDoc.byCwd["/proj/snz"].title, "缓刑记账测试");
  } finally {
    ctrl.cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Step 4｜preview-hud 超大无换行 stdout 触发子进程立即终止与回收", () => {
  const procs = [];
  const hud = createPreviewHudController({
    platform: "darwin",
    binaryPath: "/fake/macos-preview-hud",
    existsSyncImpl: () => true,
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.killed = false;
      proc.exitCode = null;
      proc.stdin = {
        destroyed: false,
        writable: true,
        write() {
          return true;
        },
        end() {
          this.writable = false;
        },
      };
      proc.stdout = new EventEmitter();
      proc.kill = () => {
        proc.killed = true;
        proc.exitCode = 0;
        proc.emit("exit", 0);
      };
      procs.push(proc);
      return proc;
    },
  });

  try {
    assert.equal(hud.show({ sessionId: "s-hud", title: "HUD 内存上限测试", totalMs: 2000 }), true);
    assert.equal(procs.length, 1);
    assert.equal(hud.getStatus().running, true);

    // 连续灌入超过 64KB 无换行垃圾数据
    const bigChunk = "x".repeat(65 * 1024);
    procs[0].stdout.emit("data", Buffer.from(bigChunk));

    assert.equal(procs[0].killed, true);
    assert.equal(hud.getStatus().running, false);
    assert.equal(hud.getStatus().visible, false);
  } finally {
    hud.dispose();
  }
});
