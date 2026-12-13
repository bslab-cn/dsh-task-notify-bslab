import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createPreviewHudController } from "../lib/preview-hud.js";
import { createFocusSummonController } from "../index.js";

function createFakeChildProcess() {
  const proc = new EventEmitter();
  proc.killed = false;
  proc.writtenLines = [];
  proc.stdin = {
    destroyed: false,
    writable: true,
    write(chunk) {
      proc.writtenLines.push(String(chunk));
      return true;
    },
    end() {
      this.writable = false;
    },
  };
  proc.stdout = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
    proc.emit("exit", 0);
  };
  return proc;
}

test("第4轮｜preview-hud：非 macOS 与缺二进制优雅降级，不启子进程", () => {
  let spawned = 0;
  const nonMac = createPreviewHudController({
    platform: "linux",
    spawnImpl: () => {
      spawned += 1;
      return createFakeChildProcess();
    },
  });
  assert.equal(nonMac.show({ sessionId: "s1", title: "测试" }), false);
  assert.equal(nonMac.getStatus().supported, false);
  assert.equal(spawned, 0);

  const missingBin = createPreviewHudController({
    platform: "darwin",
    binaryPath: "/non/existent/hud",
    existsSyncImpl: () => false,
    spawnImpl: () => {
      spawned += 1;
      return createFakeChildProcess();
    },
  });
  assert.equal(missingBin.show({ sessionId: "s1", title: "测试" }), false);
  assert.equal(missingBin.getStatus().binaryBuilt, false);
  assert.equal(spawned, 0);
});

test("第4轮｜preview-hud：按需启动、NDJSON 协议、点击回传、本轮暂隐防骚扰与空闲回收", async () => {
  const procs = [];
  const actions = [];
  const hud = createPreviewHudController({
    platform: "darwin",
    binaryPath: "/fake/macos-preview-hud",
    existsSyncImpl: () => true,
    idleShutdownMs: 60,
    spawnImpl: () => {
      const p = createFakeChildProcess();
      procs.push(p);
      return p;
    },
    onAction: (msg) => actions.push(msg),
  });

  // 平时零驻留
  assert.equal(procs.length, 0);
  assert.equal(hud.getStatus().running, false);

  // 首次 show 按需拉起子进程并写入 NDJSON
  assert.equal(
    hud.show({
      sessionId: "s1",
      title: "重构调度器",
      detail: "已完成 12 个文件",
      reason: "turn-end",
      remainingMs: 1400,
      totalMs: 2000,
      snoozeMinutes: 5,
      waitingSince: 1000,
    }),
    true,
  );
  assert.equal(procs.length, 1);
  assert.equal(hud.getStatus().visible, true);

  const cmd1 = JSON.parse(procs[0].writtenLines[0].trim());
  assert.equal(cmd1.cmd, "show");
  assert.equal(cmd1.sessionId, "s1");
  assert.equal(cmd1.remainingMs, 1400);

  // 模拟用户点击 ×（dismiss_hud）：本轮同一 waitingSince 内不再反复弹回
  procs[0].stdout.emit(
    "data",
    Buffer.from(`${JSON.stringify({ event: "action", action: "dismiss_hud", sessionId: "s1" })}\n`),
  );
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action, "dismiss_hud");
  assert.equal(
    hud.show({ sessionId: "s1", title: "重构调度器", remainingMs: 800, totalMs: 2000, waitingSince: 1000 }),
    false,
    "同轮暂隐后不应重复弹出骚扰",
  );

  // 新一轮触发（waitingSince 变化）后允许重新显示
  assert.equal(
    hud.show({ sessionId: "s1", title: "重构调度器", remainingMs: 1900, totalMs: 2000, waitingSince: 5000 }),
    true,
  );

  // hide 后在 idleShutdownMs 到期自动发送 quit 并回收子进程
  assert.equal(hud.hide(), true);
  assert.equal(JSON.parse(procs[0].writtenLines.at(-1).trim()).cmd, "hide");
  await new Promise((r) => setTimeout(r, 95));
  assert.equal(procs[0].killed, true);
  assert.equal(hud.getStatus().running, false);
  hud.dispose();
});

test("第4轮｜Host 联动：打字缓冲驱动主屏 HUD、点击立即拉起/缓刑与场景禁区自动隐藏", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r4-hud-"));
  const stateFile = path.join(tmpDir, "state.json");
  let fakeNow = 10_000;
  let fakeIdleMs = 500;
  let fakeScene = { screenLocked: false, frontmostIsFullscreen: false, runningMeetingApps: [] };

  const hudCalls = [];
  let registeredActionCb = null;
  let hudDisposed = false;
  const fakeHud = {
    show(payload) {
      hudCalls.push(["show", payload]);
      return true;
    },
    hide(opts) {
      hudCalls.push(["hide", opts]);
      return true;
    },
    setActionHandler(fn) {
      registeredActionCb = fn;
    },
    getStatus() {
      return { supported: true, binaryBuilt: true, running: !hudDisposed, visible: false };
    },
    dispose() {
      hudDisposed = true;
    },
  };

  const bridgeCalls = [];
  const mockBridge = {
    async status() {
      return { ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true };
    },
    async probeTick() {
      return { ok: true, idleMs: fakeIdleMs, scene: fakeScene };
    },
    async summon() {
      bridgeCalls.push("summon");
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      bridgeCalls.push("return");
      return { ok: true, mode: "dual" };
    },
  };

  const listeners = new Map();
  const ctx = {
    get: () => null,
    on(name, cb) {
      listeners.set(name, cb);
      return () => listeners.delete(name);
    },
  };

  const controller = createFocusSummonController(ctx, {
    stateFile,
    bridge: mockBridge,
    previewHud: fakeHud,
    now: () => fakeNow,
    config: { idleGuardMs: 2000, snoozeMinutes: 5, enableNativeHud: true },
  });
  const cleanup = controller.start();

  try {
    controller.stateMachine.pinSession("h1", { title: "主屏HUD测试" }, fakeNow);
    listeners.get("session/event")(
      { header: { id: "h1" } },
      { type: "turn/end", data: { reason: { kind: "completed" } } },
    );

    // 1. 正在打字（idleMs = 500 < 2000）：触发主屏 HUD 展示，剩余 1500ms
    fakeNow += 500;
    await controller.runSchedulerTick();
    const lastShow = hudCalls.filter((c) => c[0] === "show").at(-1);
    assert.ok(lastShow, "打字缓冲期间应展示主屏原生 HUD");
    assert.equal(lastShow[1].sessionId, "h1");
    assert.equal(lastShow[1].remainingMs, 1500);
    assert.equal(lastShow[1].totalMs, 2000);

    // 2. 切入全屏禁区：自动 hide HUD
    fakeScene = { screenLocked: false, frontmostIsFullscreen: true, frontmostApp: { name: "Keynote" } };
    fakeNow += 400;
    await controller.runSchedulerTick();
    assert.equal(hudCalls.at(-1)[0], "hide");

    // 3. 退出全屏继续打字，模拟用户在 HUD 点击「立即查看」
    fakeScene = { screenLocked: false, frontmostIsFullscreen: false };
    fakeNow += 400;
    await controller.runSchedulerTick();
    assert.equal(hudCalls.at(-1)[0], "show");

    assert.equal(typeof registeredActionCb, "function");
    registeredActionCb({ action: "summon", sessionId: "h1" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(controller.stateMachine.getSnapshot(fakeNow).activeSummonedSessionId, "h1");
    assert.ok(bridgeCalls.includes("summon"), "点击 HUD 立即查看应触发主屏拉起");
    assert.equal(hudCalls.at(-1)[0], "hide");

    // 4. 再测试点击 HUD 缓刑
    registeredActionCb({ action: "snooze", sessionId: "h1", minutes: 5 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(controller.stateMachine.getSnapshot(fakeNow).pinnedSessions[0].phase, "snoozed");
    assert.ok(bridgeCalls.includes("return"));

    cleanup();
    assert.equal(hudDisposed, true, "卸载控制器必须彻底回收 HUD 进程");
  } finally {
    cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
