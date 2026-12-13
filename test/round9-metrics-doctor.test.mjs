import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  createMetricsTracker,
  formatDateKey,
  computeMedian,
} from "../lib/metrics.js";
import {
  buildDoctorReport,
  formatDoctorMarkdown,
  formatStatsMarkdown,
  redactSensitivePath,
} from "../lib/doctor.js";
import { createFocusSummonController } from "../index.js";

function createMockReq({ url = "/", method = "GET", body = null, headers = {} } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = headers;
  if (body !== null) {
    queueMicrotask(() => {
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      req.emit("data", Buffer.from(payload, "utf8"));
      req.emit("end");
    });
  } else {
    queueMicrotask(() => req.emit("end"));
  }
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

function loadClientModule() {
  let exported = null;
  const code = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          exported = spec.factory(() => null);
        },
      },
    },
    globalThis: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Set,
    Map,
  };
  vm.runInNewContext(code, sandbox, { filename: "client.js" });
  return exported;
}

// =========================================================================
// 1. lib/metrics.js 单元测试
// =========================================================================

test("metrics: formatDateKey 与 computeMedian 边界与精确性", () => {
  const localMorning = new Date(2026, 4, 9, 8, 30, 0).getTime();
  assert.equal(formatDateKey(localMorning), "2026-05-09");

  assert.equal(computeMedian([]), null);
  assert.equal(computeMedian(null), null);
  assert.equal(computeMedian([300, 100, 200]), 200);
  assert.equal(computeMedian([400, 100, 200, 300]), 250);
  assert.equal(computeMedian([10, Number.NaN, 20]), 15);
});

test("metrics: 全量埋点、收尾率、Top5 缓刑与有界裁剪（100样本 / 30天 / 50会话）", () => {
  const baseDay = new Date(2026, 11, 13, 10, 0, 0).getTime();
  const tracker = createMetricsTracker();

  tracker.recordPin(baseDay);
  tracker.recordPin(baseDay);
  tracker.recordSummon({ origin: "auto_moved" }, baseDay);
  tracker.recordSummon({ origin: "already_on_primary" }, baseDay);
  tracker.recordSummon({ origin: "manual" }, baseDay);
  tracker.recordArchive(baseDay);
  tracker.recordAutoReturn(baseDay);
  tracker.recordDeferred("meeting_app", baseDay);
  tracker.recordDeferred("quiet_hours", baseDay);

  // 非法响应耗时忽略，合法值入账
  assert.equal(tracker.recordResponse(0), false);
  assert.equal(tracker.recordResponse(-100), false);
  assert.equal(tracker.recordResponse(86_400_001), false);
  assert.equal(tracker.recordResponse(1000), true);
  assert.equal(tracker.recordResponse(3000), true);

  // 100 条响应样本环形裁剪：再写入 120 条（值 10..129），仅留最后 100 条（30..129）
  for (let i = 10; i < 130; i += 1) {
    assert.equal(tracker.recordResponse(i), true);
  }
  const exportedAfterSamples = tracker.exportData();
  assert.equal(exportedAfterSamples.responseSamplesMs.length, 100);
  assert.equal(exportedAfterSamples.responseSamplesMs[0], 30);
  assert.equal(exportedAfterSamples.responseSamplesMs[99], 129);

  // 30 天日桶裁剪：模拟跨 35 天埋点
  for (let d = 0; d < 35; d += 1) {
    const dayTs = baseDay - d * 86_400_000;
    tracker.recordArchive(dayTs);
  }
  const exportedBuckets = tracker.exportData().dailyBuckets;
  const bucketKeys = Object.keys(exportedBuckets).sort();
  assert.equal(bucketKeys.length, 30);
  assert.equal(bucketKeys[bucketKeys.length - 1], formatDateKey(baseDay));

  // 缓刑大户 50 条上限淘汰与 Top 5 排序
  for (let s = 1; s <= 60; s += 1) {
    const sid = `sess_${s}`;
    const repeats = s === 55 ? 5 : s === 58 ? 3 : s === 52 ? 4 : 1;
    for (let r = 0; r < repeats; r += 1) {
      tracker.recordSnooze({ sessionId: sid, title: `线程-${s}` }, baseDay + s * 1000 + r);
    }
  }
  const exportedSnoozes = tracker.exportData().sessionSnoozeTotals;
  assert.equal(Object.keys(exportedSnoozes).length, 50);
  assert.equal(exportedSnoozes.sess_1, undefined);

  const summary = tracker.getSummary(baseDay);
  assert.equal(summary.totals.pinned, 2);
  assert.equal(summary.totals.summoned, 3);
  assert.equal(summary.totals.summonedAutoMoved, 1);
  assert.equal(summary.totals.summonedAlreadyOnPrimary, 1);
  assert.equal(summary.totals.returnedAuto, 1);
  assert.equal(summary.totals.deferredByScene, 2);
  assert.equal(summary.deferredByReason.meeting_app, 1);
  assert.equal(summary.deferredByReason.quiet_hours, 1);
  assert.equal(summary.sampleCount, 100);
  assert.equal(summary.medianResponseMs, 79.5);
  assert.equal(summary.avgResponseMs, 80);
  assert.equal(summary.last7Days.length, 7);
  assert.equal(summary.last7Days[6].date, formatDateKey(baseDay));
  assert.equal(summary.topSnoozedSessions.length, 5);
  assert.equal(summary.topSnoozedSessions[0].sessionId, "sess_55");
  assert.equal(summary.topSnoozedSessions[0].snoozeCount, 5);
  assert.equal(summary.topSnoozedSessions[1].sessionId, "sess_52");
  assert.equal(summary.topSnoozedSessions[2].sessionId, "sess_58");

  // 导出水合往返还原
  const restored = createMetricsTracker();
  restored.hydrate(tracker.exportData());
  assert.deepEqual(restored.getSummary(baseDay), summary);

  // reset 清零
  restored.reset();
  const emptySummary = restored.getSummary(baseDay);
  assert.equal(emptySummary.totals.pinned, 0);
  assert.equal(emptySummary.totals.summoned, 0);
  assert.equal(emptySummary.archiveRate, 0);
  assert.equal(emptySummary.medianResponseMs, null);
  assert.equal(emptySummary.topSnoozedSessions.length, 0);
});

// =========================================================================
// 2. lib/doctor.js 单元测试
// =========================================================================

test("doctor: healthy / degraded / unhealthy 三态判定与 7 项路径脱敏", () => {
  const baseSnapshot = {
    pinnedCount: 1,
    deferredSessions: [],
    config: {
      enableNativeBridge: true,
      enableNativeHud: true,
      avoidWhenLocked: true,
      avoidWhenFullscreen: true,
      avoidMeetingApps: true,
      quietHoursEnabled: false,
    },
  };

  // (1) healthy
  const healthy = buildDoctorReport({
    platform: "darwin",
    snapshot: baseSnapshot,
    bridge: { ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true },
    hud: {
      supported: true,
      binaryBuilt: true,
      binaryPath: "/Users/alice/dsh-focus-summon/native/bin/macos-preview-hud",
      running: false,
    },
    health: { bridge: { circuitState: "closed", totalCalls: 4, totalFailures: 0 }, recovery: null },
    persistenceStats: { writeCount: 3, skippedUnchangedCount: 5, dirty: false },
    sseStats: { activeClients: 1, totalBroadcasts: 2, version: 6 },
    schedulerMode: "off",
    now: 123456,
  });
  assert.equal(healthy.overallStatus, "healthy");
  assert.equal(healthy.checks.length, 7);
  assert.equal(healthy.summaryCounts.pass, 7);
  assert.equal(healthy.summaryCounts.fail, 0);
  const hudCheck = healthy.checks.find((c) => c.id === "preview-hud");
  assert.ok(hudCheck.detail.includes("~/dsh-focus-summon/native/bin/macos-preview-hud"));
  assert.equal(hudCheck.detail.includes("/Users/alice/"), false);

  // (2) degraded（非 macOS + 损坏恢复路径脱敏）
  const degraded = buildDoctorReport({
    platform: "linux",
    snapshot: baseSnapshot,
    bridge: { ok: false, supported: false, error: "unsupported_platform" },
    hud: { supported: false, binaryBuilt: false },
    health: {
      bridge: null,
      recovery: {
        recoveredFromCorrupt: true,
        backupPath: "/home/bob/.dsh/focus-summon/state.json.corrupt.999",
        reason: "invalid_json",
      },
    },
    persistenceStats: { writeCount: 1, skippedUnchangedCount: 0, dirty: false },
    sseStats: { activeClients: 0, totalBroadcasts: 0, version: 1 },
    schedulerMode: "waiting",
  });
  assert.equal(degraded.overallStatus, "degraded");
  const persistenceChk = degraded.checks.find((c) => c.id === "persistence");
  assert.equal(persistenceChk.status, "warn");
  assert.ok(persistenceChk.detail.includes("~/.dsh/focus-summon/state.json.corrupt.999"));
  assert.equal(persistenceChk.detail.includes("/home/bob/"), false);

  const md = formatDoctorMarkdown(degraded);
  assert.match(md, /健康体检报告/);
  assert.match(md, /降级运行/);
  assert.equal(md.includes("/home/bob/"), false);

  // (3) unhealthy（缺二进制 + 辅助功能未授权）
  const unhealthy = buildDoctorReport({
    platform: "darwin",
    snapshot: baseSnapshot,
    bridge: { ok: false, supported: true, binaryMissing: true, accessibilityTrusted: false },
    hud: { supported: true, binaryBuilt: false },
    health: { bridge: { circuitState: "closed" }, recovery: null },
  });
  assert.equal(unhealthy.overallStatus, "unhealthy");
  assert.equal(unhealthy.summaryCounts.fail, 2);

  assert.equal(redactSensitivePath("/Users/secretuser/work/test"), "~/work/test");

  const statsMd = formatStatsMarkdown({
    totals: {
      pinned: 4,
      summoned: 6,
      summonedAutoMoved: 4,
      summonedAlreadyOnPrimary: 2,
      archived: 3,
      returnedAuto: 2,
      snoozed: 2,
      deferredByScene: 1,
    },
    archiveRate: 0.75,
    avgResponseMs: 12000,
    medianResponseMs: 9000,
    sampleCount: 3,
    deferredByReason: {
      screen_locked: 0,
      system_dialog: 0,
      fullscreen_app: 0,
      meeting_app: 1,
      quiet_hours: 0,
    },
    topSnoozedSessions: [{ sessionId: "s1", title: "关键线程", snoozeCount: 2 }],
    last7Days: [{ date: "2026-12-13", summoned: 6, archived: 3, snoozed: 2, deferred: 1 }],
  });
  assert.match(statsMd, /75%/);
  assert.match(statsMd, /关键线程/);
  assert.match(statsMd, /2026-12-13/);
});

// =========================================================================
// 3. Host 端集成：真实埋点、防社死去重、/doctor 强鉴权 & 405、reset-metrics、/focus 命令
// =========================================================================

test("Host 集成: 全链路埋点、防社死同一等待不重复累加、/doctor 鉴权与 405、/focus stats|doctor", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-round9-"));
  const stateFile = path.join(tmpDir, "state.json");
  let fakeNow = new Date(2026, 11, 13, 14, 0, 0).getTime();
  let fakeScene = {
    screenLocked: false,
    screensaverActive: false,
    frontmostIsSystemAgent: false,
    frontmostIsFullscreen: false,
    frontmostApp: { bundleId: "us.zoom.xos", name: "Zoom" },
    runningMeetingApps: [{ bundleId: "us.zoom.xos", name: "Zoom" }],
  };

  const mockBridge = {
    async status() {
      return { ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true };
    },
    async probeTick() {
      return {
        ok: true,
        idleMs: 3000,
        accessibilityTrusted: true,
        scene: fakeScene,
        window: { mode: "dual", displayCount: 2, dshHasWindow: true, dshOnPrimary: false },
      };
    },
    async summon() {
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true, mode: "dual" };
    },
    getHealth() {
      return { circuitState: "closed", consecutiveFailures: 0, totalCalls: 3, totalFailures: 0 };
    },
  };

  const routes = new Map();
  const eventListeners = new Map();
  const commands = new Map();
  const ctx = {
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
        return {
          requestRejection: (req) => (req?.headers?.["x-reject"] ? 401 : undefined),
        };
      }
      if (key === "commands") {
        return {
          register(cmd) {
            commands.set(cmd.name, cmd);
            return () => commands.delete(cmd.name);
          },
        };
      }
      if (key === "sessions") {
        return {
          get(sid) {
            return sid === "s_r9" ? { title: "第九轮复盘线程", cwd: tmpDir } : null;
          },
        };
      }
      return null;
    },
    on(evt, cb) {
      eventListeners.set(evt, cb);
      return () => eventListeners.delete(evt);
    },
  };

  const controller = createFocusSummonController(ctx, {
    stateFile,
    bridge: mockBridge,
    platform: "darwin",
    now: () => fakeNow,
    config: { autoReturnDelayMs: 0, idleGuardMs: 2000, previewLeadMs: 0 },
  });
  const cleanup = controller.start();

  try {
    // (1) POST /pin：首次 pin 计 1，重复 pin 不重复累加
    const pinRes1 = createMockRes();
    routes.get("/plugins/focus-summon/pin")(
      createMockReq({ method: "POST", body: { sessionId: "s_r9", action: "pin" } }),
      pinRes1,
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pinRes1.statusCode, 200);

    const pinRes2 = createMockRes();
    routes.get("/plugins/focus-summon/pin")(
      createMockReq({ method: "POST", body: { sessionId: "s_r9", action: "pin" } }),
      pinRes2,
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(controller.getMetricsSummary().totals.pinned, 1);

    // (2) 完工进入 waiting_idle + 场景守卫连续拦截 3 次：同 waitingSince + meeting_app 仅计 1 次！
    const onEvent = eventListeners.get("session/event");
    onEvent({ header: { id: "s_r9" } }, { type: "turn/end", data: { reason: { kind: "completed" } } });
    await controller.runSchedulerTick();
    fakeNow += 400;
    await controller.runSchedulerTick();
    fakeNow += 400;
    await controller.runSchedulerTick();

    let summary = controller.getMetricsSummary();
    assert.equal(summary.totals.deferredByScene, 1);
    assert.equal(summary.deferredByReason.meeting_app, 1);

    // (3) 解除场景阻塞，进入 summoned，然后人工提交推进回到 watching 触发 return_window
    fakeScene = {
      screenLocked: false,
      screensaverActive: false,
      frontmostIsSystemAgent: false,
      frontmostIsFullscreen: false,
      frontmostApp: { bundleId: "com.apple.Safari", name: "Safari" },
      runningMeetingApps: [],
    };
    fakeNow += 500;
    await controller.runSchedulerTick();
    summary = controller.getMetricsSummary();
    assert.equal(summary.totals.summoned, 1);
    assert.equal(summary.totals.summonedAutoMoved, 1);

    fakeNow += 4500; // 响应耗时 4500ms
    onEvent({ header: { id: "s_r9" } }, { type: "user/message", data: { source: { kind: "user" } } });
    await new Promise((r) => setTimeout(r, 20));
    summary = controller.getMetricsSummary();
    assert.equal(summary.sampleCount, 1);
    assert.equal(summary.medianResponseMs, 4500);
    assert.equal(summary.totals.returnedAuto, 1);

    // (4) snooze + 手动 summon + archive
    const snoozeRes = createMockRes();
    routes.get("/plugins/focus-summon/action")(
      createMockReq({ method: "POST", body: { action: "snooze", sessionId: "s_r9", minutes: 5 } }),
      snoozeRes,
    );
    await new Promise((r) => setTimeout(r, 15));

    const summonRes = createMockRes();
    routes.get("/plugins/focus-summon/action")(
      createMockReq({ method: "POST", body: { action: "summon", sessionId: "s_r9" } }),
      summonRes,
    );
    await new Promise((r) => setTimeout(r, 15));

    fakeNow += 2500; // 第二次响应耗时 2500ms
    const archRes = createMockRes();
    routes.get("/plugins/focus-summon/action")(
      createMockReq({ method: "POST", body: { action: "archive", sessionId: "s_r9" } }),
      archRes,
    );
    await new Promise((r) => setTimeout(r, 15));

    summary = controller.getMetricsSummary();
    assert.equal(summary.totals.snoozed, 1);
    assert.equal(summary.totals.summoned, 2);
    assert.equal(summary.totals.archived, 1);
    assert.equal(summary.sampleCount, 2);
    assert.equal(summary.medianResponseMs, 3500);
    assert.equal(summary.topSnoozedSessions[0].title, "第九轮复盘线程");

    // (5) GET /state 附带 metrics，且持久化到 state.json 后新控制器可水合恢复
    const stateRes = createMockRes();
    routes.get("/plugins/focus-summon/state")(createMockReq({ url: "/plugins/focus-summon/state" }), stateRes);
    await new Promise((r) => setTimeout(r, 15));
    const stateJson = JSON.parse(stateRes.body);
    assert.equal(stateJson.metrics.totals.archived, 1);

    const persistedRaw = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persistedRaw.metrics.totals.archived, 1);

    // 模拟重启恢复：新开控制器从 state.json 水合，复盘统计应完整保留
    const restoredController = createFocusSummonController(ctx, {
      stateFile,
      bridge: mockBridge,
      platform: "darwin",
      now: () => fakeNow,
    });
    const restoredSummary = restoredController.getMetricsSummary();
    assert.equal(restoredSummary.totals.archived, 1);
    assert.equal(restoredSummary.totals.summoned, 2);
    assert.equal(restoredSummary.medianResponseMs, 3500);
    restoredController.cleanup();

    // (6) GET /doctor 强鉴权、405 拦截与正常返回
    const doctorHandler = routes.get("/plugins/focus-summon/doctor");
    assert.equal(typeof doctorHandler, "function");

    const unauthRes = createMockRes();
    doctorHandler(createMockReq({ headers: { "x-reject": "1" } }), unauthRes);
    assert.equal(unauthRes.statusCode, 401);

    const methodErrRes = createMockRes();
    doctorHandler(createMockReq({ method: "POST" }), methodErrRes);
    assert.equal(methodErrRes.statusCode, 405);

    const doctorOkRes = createMockRes();
    doctorHandler(createMockReq({ method: "GET" }), doctorOkRes);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(doctorOkRes.statusCode, 200);
    const doctorJson = JSON.parse(doctorOkRes.body);
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.report.checks.length, 7);
    assert.match(doctorJson.markdown, /健康体检报告/);

    // (7) /focus stats 与 /focus doctor 斜杠命令
    const focusCmd = commands.get("focus");
    assert.ok(focusCmd);
    const statsText = await focusCmd.handler({ args: "stats" });
    assert.match(statsText, /本地复盘统计/);
    assert.match(statsText, /第九轮复盘线程/);

    const doctorText = await focusCmd.handler({ args: "doctor" });
    assert.match(doctorText, /7 项诊断明细/);

    // (8) reset-metrics 动作清空账本
    const resetRes = createMockRes();
    routes.get("/plugins/focus-summon/action")(
      createMockReq({ method: "POST", body: { action: "reset-metrics" } }),
      resetRes,
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(resetRes.statusCode, 200);
    const resetJson = JSON.parse(resetRes.body);
    assert.equal(resetJson.metrics.totals.pinned, 0);
    assert.equal(resetJson.metrics.totals.archived, 0);
  } finally {
    cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. Client 端纯辅助与 store 体检接口测试
// =========================================================================

test("Client: formatResponseDuration 与 store.metrics / fetchDoctor 校验", async () => {
  const client = loadClientModule();
  assert.equal(client.formatResponseDuration(null), "--");
  assert.equal(client.formatResponseDuration(0), "--");
  assert.equal(client.formatResponseDuration(420), "420 毫秒");
  assert.equal(client.formatResponseDuration(12_000), "12 秒");
  assert.equal(client.formatResponseDuration(95_000), "1 分 35 秒");
  assert.equal(client.formatResponseDuration(3_660_000), "1 小时 1 分");

  const calls = [];
  const fakeReport = {
    overallStatus: "healthy",
    summaryCounts: { pass: 7, warn: 0, fail: 0 },
    checks: [{ id: "native-bridge", name: "原生窗口调度桥", status: "pass", summary: "正常" }],
  };
  const store = client.createClientStore(
    {},
    {
      EventSource: null,
      fetch: async (url, init) => {
        calls.push({ url, method: init?.method || "GET" });
        if (url === "/plugins/focus-summon/doctor") {
          return {
            ok: true,
            status: 200,
            async json() {
              return { ok: true, version: 5, report: fakeReport, markdown: "# ok" };
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              version: 4,
              state: { pinnedSessions: [], pinnedCount: 0, config: {} },
              metrics: {
                totals: { summoned: 3, archived: 2, deferredByScene: 1 },
                archiveRate: 0.6667,
                medianResponseMs: 12_000,
              },
            };
          },
        };
      },
    },
  );

  try {
    await store.refresh(false);
    assert.equal(store.getState().metrics.totals.summoned, 3);
    assert.equal(store.getState().metrics.medianResponseMs, 12_000);

    const docRes = await store.fetchDoctor();
    assert.equal(docRes.ok, true);
    assert.equal(store.getState().doctorLoading, false);
    assert.equal(store.getState().doctorReport.overallStatus, "healthy");
    assert.ok(calls.some((c) => c.url === "/plugins/focus-summon/doctor" && c.method === "GET"));
  } finally {
    store.dispose();
  }
});
