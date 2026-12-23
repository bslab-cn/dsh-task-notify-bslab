import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  normalizeConfig,
  createFocusSummonStateMachine,
} from "../lib/state-machine.js";

test("配置标准化：越界数值应正确钳位并保留合法布尔项", () => {
  const cfg = normalizeConfig({
    enabled: false,
    idleGuardMs: 999_999,
    previewLeadMs: -10,
    snoozeMinutes: 0,
    autoReturnDelayMs: -50,
    maxPinnedSessions: 99,
    autoReturnOnSubmit: false,
    summonWidthRatio: 0.1,
    summonHeightRatio: 2.5,
  });

  assert.equal(cfg.enabled, false);
  assert.equal(cfg.idleGuardMs, 30_000);
  assert.equal(cfg.previewLeadMs, 0);
  assert.equal(cfg.snoozeMinutes, 1);
  assert.equal(cfg.autoReturnDelayMs, 0);
  assert.equal(cfg.maxPinnedSessions, 10);
  assert.equal(cfg.autoReturnOnSubmit, false);
  assert.equal(cfg.summonWidthRatio, 0.35);
  assert.equal(cfg.summonHeightRatio, 1);
  assert.equal(DEFAULT_CONFIG.idleGuardMs, 2000);
});

test("点亮督办与软限流：超限时仅提示不硬拒，未点亮会话忽略事件", () => {
  const sm = createFocusSummonStateMachine({ maxPinnedSessions: 2 });

  const r1 = sm.pinSession("s1", { title: "线程一" }, 1000);
  assert.equal(r1.ok, true);
  assert.equal(r1.softLimitExceeded, false);

  const r2 = sm.pinSession("s2", { title: "线程二" }, 1100);
  assert.equal(r2.softLimitExceeded, false);

  const r3 = sm.pinSession("s3", { title: "线程三" }, 1200);
  assert.equal(r3.ok, true);
  assert.equal(r3.softLimitExceeded, true);
  assert.match(r3.warningMessage, /建议最多 2 个/);

  // 未点亮的线程 s999 一律忽略
  const ignored = sm.handleSessionEvent(
    "s999",
    { type: "turn/end", data: { reason: { kind: "completed" } } },
    {},
    1300,
  );
  assert.deepEqual(ignored, []);
});

test("完整主循环：完工触发 -> 防打字缓冲 -> 主屏糊脸 -> 提交退回副屏", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 2000, autoReturnDelayMs: 300 });
  sm.pinSession("s1", { title: "重构调度器" }, 1000);

  // 缓存助手最后一段正文摘要（截断到 100 字）
  sm.handleSessionEvent(
    "s1",
    {
      type: "assistant/message",
      data: {
        message: {
          content: [
            { type: "thinking", text: "思考中" },
            { type: "text", text: "已完成核心状态机与桥接脚本，请审阅修改摘要。" },
          ],
        },
      },
    },
    {},
    1500,
  );

  // turn/end 触发进入 waiting_idle
  sm.handleSessionEvent(
    "s1",
    { type: "turn/end", data: { reason: { kind: "completed" } } },
    {},
    2000,
  );

  let snap = sm.getSnapshot(2000);
  assert.equal(snap.waitingSessions.length, 1);
  assert.equal(snap.pinnedSessions[0].phase, "waiting_idle");
  assert.equal(snap.pinnedSessions[0].lastSummary, "已完成核心状态机与桥接脚本，请审阅修改摘要。");

  // 正在打字（idleMs = 450 < 2000）：只亮预告条，不弹窗
  const tick1 = sm.evaluateTick({ idleMs: 450, now: 2400 });
  assert.deepEqual(tick1, []);
  snap = sm.getSnapshot(2400);
  assert.equal(snap.previewSessions.length, 1);
  assert.equal(snap.activeSummonedSessionId, null);

  // 停手满 2 秒（idleMs = 2100 >= 2000）：跃迁 summoned
  const tick2 = sm.evaluateTick({ idleMs: 2100, now: 4100 });
  assert.equal(tick2.length, 1);
  assert.equal(tick2[0].type, "summon_window");
  assert.equal(tick2[0].sessionId, "s1");

  snap = sm.getSnapshot(4100);
  assert.equal(snap.activeSummonedSessionId, "s1");
  assert.equal(snap.activeSession.phase, "summoned");
  assert.equal(snap.previewSessions.length, 0);

  // 人工输入下一轮消息：回归 watching 并触发延迟 300ms 退回副屏
  const submitEffects = sm.handleSessionEvent(
    "s1",
    { type: "user/message", data: { source: { kind: "user" } } },
    {},
    6000,
  );
  assert.deepEqual(submitEffects, [
    { type: "return_window", sessionId: "s1", delayMs: 300, reason: "submitted" },
  ]);

  snap = sm.getSnapshot(6000);
  assert.equal(snap.activeSummonedSessionId, null);
  assert.equal(snap.pinnedSessions[0].phase, "watching");
});

test("goal 自动续跑中间轮跳过，但完成/受阻或审批/提问照常触发", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 1000 });
  sm.pinSession("g1", { title: "长程目标" }, 1000);

  // goal 自动续跑轮：不触发 waiting_idle
  sm.handleSessionEvent("g1", { type: "user/message", data: { source: { kind: "goal" } } }, {}, 1100);
  sm.handleSessionEvent("g1", { type: "turn/start" }, {}, 1150);
  sm.handleSessionEvent("g1", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 2000);
  assert.equal(sm.getSnapshot(2000).pinnedSessions[0].phase, "watching");

  // goal 轮中调用 update_goal(complete)：结束后触发督办
  sm.handleSessionEvent("g1", { type: "user/message", data: { source: { kind: "goal" } } }, {}, 2100);
  sm.handleSessionEvent(
    "g1",
    {
      type: "tool/call",
      data: { name: "update_goal", arguments: JSON.stringify({ action: "complete" }) },
    },
    {},
    2200,
  );
  sm.handleSessionEvent("g1", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 2300);
  assert.equal(sm.getSnapshot(2300).pinnedSessions[0].phase, "waiting_idle");

  // 人工退回后，测试 aborted 不触发
  sm.dismissToSidecar("g1", {}, 2400);
  sm.handleSessionEvent("g1", { type: "turn/end", data: { reason: { kind: "aborted" } } }, {}, 2500);
  assert.equal(sm.getSnapshot(2500).pinnedSessions[0].phase, "watching");

  // 测试 ask_user_question 与 tool/result 按 callId 解除
  sm.handleSessionEvent(
    "g1",
    {
      type: "tool/call",
      data: {
        name: "ask_user_question",
        callId: "call_q1",
        arguments: JSON.stringify({ questions: [{ question: "确认发布到生产环境吗？" }] }),
      },
    },
    {},
    3000,
  );
  assert.equal(sm.getSnapshot(3000).pinnedSessions[0].triggerReason, "question");
  assert.match(sm.getSnapshot(3000).pinnedSessions[0].triggerDetail, /确认发布/);

  const effects = sm.evaluateTick({ idleMs: 1500, now: 3500 });
  assert.equal(effects[0].type, "summon_window");

  // 不匹配的 callId 不解除
  const mismatch = sm.handleSessionEvent(
    "g1",
    { type: "tool/result", data: { callId: "other_call" } },
    {},
    3600,
  );
  assert.deepEqual(mismatch, []);

  // 匹配的 callId 解除并自动退回
  const matched = sm.handleSessionEvent(
    "g1",
    { type: "tool/result", data: { message: { source: { callId: "call_q1" } } } },
    {},
    3700,
  );
  assert.equal(matched[0].type, "return_window");
});

test("approval/asked 与 approval/resolved 闭环及缓刑到期再唤醒", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 500, snoozeMinutes: 5 });
  sm.pinSession("a1", { title: "审批线程" }, 1000);

  sm.handleSessionEvent(
    "a1",
    { type: "approval/asked", data: { toolName: "run_command", reason: "执行部署脚本" } },
    {},
    1100,
  );
  sm.evaluateTick({ idleMs: 600, now: 1200 });
  assert.equal(sm.getSnapshot(1200).activeSummonedSessionId, "a1");

  // 点缓刑 5 分钟 -> 退回副屏
  const snoozeRes = sm.snoozeSession("a1", 5, 2000);
  assert.equal(snoozeRes.ok, true);
  assert.deepEqual(snoozeRes.effects, [
    { type: "return_window", sessionId: "a1", delayMs: 0, reason: "snoozed" },
  ]);
  assert.equal(sm.hasPendingWork(2000).hasSnoozed, true);

  // 未到期不触发
  assert.deepEqual(sm.evaluateTick({ idleMs: 5000, now: 2000 + 4 * 60_000 }), []);

  // 5 分钟到期后重新跃迁并拉回主屏（保留原非空 triggerReason="approval" 与 snoozeExpired 标记）
  const wakeEffects = sm.evaluateTick({ idleMs: 5000, now: 2000 + 5 * 60_000 });
  assert.equal(wakeEffects.length, 1);
  assert.equal(wakeEffects[0].type, "summon_window");
  assert.equal(wakeEffects[0].triggerReason, "approval");
  assert.equal(sm.getSnapshot(2000 + 5 * 60_000).activeSession.snoozeExpired, true);

  // 审批通过后退回副屏
  const resolveEffects = sm.handleSessionEvent("a1", { type: "approval/resolved" }, {}, 400_000);
  assert.equal(resolveEffects[0].type, "return_window");

  // 提问被缓刑到期后再提交答案（tool/result），同样应自动退回副屏
  sm.handleSessionEvent(
    "a1",
    {
      type: "tool/call",
      data: {
        name: "ask_user_question",
        callId: "call_q_snooze",
        arguments: JSON.stringify({ questions: [{ question: "选择部署区域？" }] }),
      },
    },
    {},
    500_000,
  );
  sm.evaluateTick({ idleMs: 600, now: 500_500 });
  sm.snoozeSession("a1", 5, 501_000);
  const qWake = sm.evaluateTick({ idleMs: 5000, now: 501_000 + 5 * 60_000 });
  assert.equal(qWake[0].type, "summon_window");
  const qResolved = sm.handleSessionEvent(
    "a1",
    { type: "tool/result", data: { callId: "call_q_snooze" } },
    {},
    502_000 + 5 * 60_000,
  );
  assert.equal(qResolved[0].type, "return_window");
});

test("多督办线程排队平滑交接与持久化水合恢复", () => {
  const sm = createFocusSummonStateMachine({ idleGuardMs: 500 });
  sm.pinSession("s1", { title: "一号" }, 1000);
  sm.pinSession("s2", { title: "二号" }, 1100);

  sm.handleSessionEvent("s1", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 1200);
  sm.handleSessionEvent("s2", { type: "turn/end", data: { reason: { kind: "completed" } } }, {}, 1300);

  // 第一次 tick 拉起一号
  const eff1 = sm.evaluateTick({ idleMs: 1000, now: 2000 });
  assert.equal(eff1.length, 1);
  assert.equal(eff1[0].sessionId, "s1");

  // 第二次 tick 二号也进入 summoned 队列，但不抢一号焦点
  const eff2 = sm.evaluateTick({ idleMs: 1000, now: 2500 });
  assert.deepEqual(eff2, []);
  assert.deepEqual(sm.getSnapshot(2500).summonQueue, ["s1", "s2"]);

  // 归档一号时，自动交接给二号而不是关窗
  const archRes = sm.archiveSession("s1", 3000);
  assert.deepEqual(archRes.effects, [{ type: "focus_session", sessionId: "s2" }]);
  assert.equal(sm.getSnapshot(3000).activeSummonedSessionId, "s2");

  // 持久化导出与新实例恢复：保留钉选清单、配置与待办态，summoned 降级为 waiting_idle 且 5 秒内静默缓冲不乱糊脸
  const exported = sm.exportPersistedState();
  const sm2 = createFocusSummonStateMachine();
  sm2.hydratePersistedState(exported, 4000);
  const restored = sm2.getSnapshot(4000);
  assert.equal(restored.pinnedCount, 1);
  assert.equal(restored.pinnedSessions[0].sessionId, "s2");
  assert.equal(restored.pinnedSessions[0].phase, "waiting_idle");
  assert.equal(restored.activeSummonedSessionId, null);
  assert.deepEqual(sm2.evaluateTick({ idleMs: 5000, now: 4100 }), []);

  // 手动立即拉起 & 收尾全部归档
  const s3Pin = sm2.pinSession("s3", { title: "三号" }, 4100);
  assert.equal(s3Pin.ok, true);
  const manual = sm2.summonNow("s3", 4200);
  assert.equal(manual.effects[0].type, "summon_window");
  assert.equal(sm2.getSnapshot(4200).activeSummonedSessionId, "s3");
});

test("多项审批与问题按 callId 独立结清并跨重启、缓刑保留", () => {
  const sm = createFocusSummonStateMachine({ snoozeMinutes: 5 });
  sm.pinSession("multi", {}, 1000);
  for (const [id, type] of [["a1", "approval/asked"], ["a2", "approval/asked"], ["q1", "tool/call"], ["q2", "tool/call"]]) {
    const data = type === "tool/call" ? { id, name: "ask_question", arguments: JSON.stringify({ question: id }) } : { callId: id, message: id };
    sm.handleSessionEvent("multi", { type, data }, {}, 1100);
  }
  sm.handleSessionEvent("multi", { type: "approval/resolved", data: { callId: "unrelated" } }, {}, 1200);
  sm.handleSessionEvent("multi", { type: "approval/resolved", data: { callId: "a2" } }, {}, 1300);
  let entry = sm.getSnapshot(1300).pinnedSessions[0];
  assert.deepEqual(entry.blockingRequests.map((r) => r.callId), ["a1", "q1", "q2"]);
  sm.snoozeSession("multi", 1400);
  const persisted = sm.exportPersistedState();
  const restored = createFocusSummonStateMachine();
  restored.hydratePersistedState(persisted, 1500);
  entry = restored.getSnapshot(1500).pinnedSessions[0];
  assert.deepEqual(entry.blockingRequests.map((r) => r.callId), ["a1", "q1", "q2"]);
  restored.handleSessionEvent("multi", { type: "tool/result", data: { callId: "q2" } }, {}, 1600);
  assert.deepEqual(restored.getSnapshot(1600).pinnedSessions[0].blockingRequests.map((r) => r.callId), ["a1", "q1"]);
});
