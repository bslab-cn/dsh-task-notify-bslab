import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkDshConnectionRejection,
  guardDshRouteHandler,
  createFocusSummonController,
} from "../index.js";
import { createWindowBridge } from "../lib/window-bridge.js";
import {
  installToProfile,
  uninstallFromProfile,
  getProfileStatus,
  parseInstallArgs,
} from "../scripts/install-desktop.mjs";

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

test("Host 鉴权守卫：无连接或拒绝连接时返回 401/403，放行时正常执行", () => {
  assert.equal(checkDshConnectionRejection(null, {}), 401);
  assert.equal(checkDshConnectionRejection({ requestRejection: () => 403 }, {}), 403);
  assert.equal(checkDshConnectionRejection({ admit: () => ({ rejection: 401 }) }, {}), 401);
  assert.equal(checkDshConnectionRejection({ admit: () => ({ ok: true }) }, {}), undefined);

  const guarded = guardDshRouteHandler({ requestRejection: () => 403 }, () => {
    throw new Error("should not reach handler");
  });
  const res = createMockRes();
  guarded({}, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body, "forbidden");
});

test("Host 路由与事件控制器：完整走通 pin -> event -> tick -> action -> config 闭环", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-host-"));
  const stateFile = path.join(tmpDir, "state.json");
  const bridgeCalls = [];
  let fakeIdleMs = 2500;
  let fakeNow = 10_000;

  const mockBridge = {
    async status() {
      bridgeCalls.push("status");
      return { ok: true, mode: "dual", displayCount: 2, accessibilityTrusted: true };
    },
    async idleMs() {
      bridgeCalls.push("idleMs");
      return { ok: true, idleMs: fakeIdleMs };
    },
    async summon(opts) {
      bridgeCalls.push(["summon", opts]);
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      bridgeCalls.push("return");
      return { ok: true, mode: "dual" };
    },
    async requestAccessibility() {
      bridgeCalls.push("requestAccessibility");
      return { ok: true, accessibilityTrusted: true };
    },
  };

  const routes = new Map();
  const eventListeners = new Map();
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
        return { requestRejection: () => undefined };
      }
      if (key === "sessions") {
        return {
          get(sid) {
            return sid === "sess_1" ? { title: "测试护航线程", cwd: "/tmp/proj" } : null;
          },
        };
      }
      return null;
    },
    on(eventName, cb) {
      eventListeners.set(eventName, cb);
      return () => eventListeners.delete(eventName);
    },
  };

  const controller = createFocusSummonController(ctx, {
    stateFile,
    bridge: mockBridge,
    now: () => fakeNow,
    config: { autoReturnDelayMs: 50, previewLeadMs: 0 },
  });
  const cleanup = controller.start();

  try {
    // 1. POST /pin 点亮护航
    const pinRes = createMockRes();
    routes.get("/plugins/focus-summon/pin")(
      createMockReq({ method: "POST", body: { sessionId: "sess_1", action: "pin" } }),
      pinRes,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pinRes.statusCode, 200);
    const pinJson = JSON.parse(pinRes.body);
    assert.equal(pinJson.state.pinnedCount, 1);
    assert.equal(pinJson.state.pinnedSessions[0].title, "测试护航线程");

    // 2. 派发 turn/end 并运行 tick 触发 summon
    const onSessionEvent = eventListeners.get("session/event");
    onSessionEvent({ header: { id: "sess_1" } }, { type: "turn/end", data: { reason: { kind: "completed" } } });
    await controller.runSchedulerTick();
    assert.ok(bridgeCalls.some((c) => Array.isArray(c) && c[0] === "summon"));

    // 3. GET /state 读取状态
    const stateRes = createMockRes();
    routes.get("/plugins/focus-summon/state")(createMockReq({ url: "/plugins/focus-summon/state" }), stateRes);
    await new Promise((r) => setTimeout(r, 20));
    const stateJson = JSON.parse(stateRes.body);
    assert.equal(stateJson.state.activeSummonedSessionId, "sess_1");
    assert.equal(stateJson.bridge.mode, "dual");

    // 4. POST /config 更新配置
    const cfgRes = createMockRes();
    routes.get("/plugins/focus-summon/config")(
      createMockReq({ method: "POST", body: { snoozeMinutes: 10 } }),
      cfgRes,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(JSON.parse(cfgRes.body).config.snoozeMinutes, 10);

    // 5. POST /action 缓刑退回
    const actRes = createMockRes();
    routes.get("/plugins/focus-summon/action")(
      createMockReq({ method: "POST", body: { action: "snooze", sessionId: "sess_1", minutes: 3 } }),
      actRes,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(JSON.parse(actRes.body).state.activeSummonedSessionId, null);
    assert.ok(bridgeCalls.includes("return"));
    assert.equal(existsSync(stateFile), true);
  } finally {
    cleanup();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("window-bridge 封装：平台检查、缺二进制保护、JSON 安全解析与串行化", async () => {
  const nonDarwin = createWindowBridge({ platform: "linux" });
  const nonDarwinRes = await nonDarwin.status();
  assert.equal(nonDarwinRes.ok, false);
  assert.equal(nonDarwinRes.error, "unsupported_platform");

  const missingBin = createWindowBridge({
    platform: "darwin",
    binaryPath: "/non/existent/bridge",
    existsSyncImpl: () => false,
  });
  const missingRes = await missingBin.idleMs();
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.binaryMissing, true);

  const callOrder = [];
  const bridge = createWindowBridge({
    platform: "darwin",
    binaryPath: "/fake/bridge",
    stateFile: "/tmp/fake-state.json",
    existsSyncImpl: () => true,
    async execFileImpl(_bin, args) {
      const cmd = args[0];
      callOrder.push(`start:${cmd}`);
      await new Promise((r) => setTimeout(r, cmd === "summon" ? 30 : 5));
      callOrder.push(`end:${cmd}`);
      return {
        error: null,
        stdout: JSON.stringify({ ok: true, cmd }),
        stderr: "",
      };
    },
  });

  // 并发发起 summon 与 return，验证窗口移动操作严格串行完成
  const [r1, r2] = await Promise.all([
    bridge.summon({ widthRatio: 0.72, heightRatio: 0.86 }),
    bridge.returnWindow(),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.deepEqual(callOrder, ["start:summon", "end:summon", "start:return", "end:return"]);
});

test("install-desktop 脚本：备份原文件、幂等锚点写入、状态核查与干净卸载", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-profile-"));
  const pkgPath = path.join(tmpDir, "package.json");
  const patchPath = path.join(tmpDir, "cordis.patch.yml");

  writeFileSync(
    pkgPath,
    JSON.stringify({
      name: "dsh-profile-desktop",
      dependencies: { "other-plugin": "^1.0.0" },
      dsh: { profile: { bundles: ["other-plugin"] } },
    }),
    "utf8",
  );
  writeFileSync(patchPath, "- id: other\n  name: other-plugin\n", "utf8");

  try {
    const parsed = parseInstallArgs(["--profile", tmpDir, "--status"]);
    assert.equal(parsed.mode, "status");
    assert.equal(parsed.profileDir, tmpDir);

    const status1 = installToProfile({ profileDir: tmpDir });
    assert.equal(status1.installed, true);
    assert.equal(status1.dependencyLinked, true);
    assert.equal(status1.bundleRegistered, true);
    assert.equal(status1.symlinkValid, true);
    assert.equal(status1.patchPresent, true);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    assert.equal(existsSync(`${pkgPath}.bak-before-focus-summon-${stamp}`), true);
    assert.equal(existsSync(`${patchPath}.bak-before-focus-summon-${stamp}`), true);

    // 幂等第二次安装：不重复生成多份区块，且配置区块不含重复 - insert
    installToProfile({ profileDir: tmpDir });
    const patchContent = readFileSync(patchPath, "utf8");
    assert.equal(patchContent.match(/dsh-focus-summon begin/g)?.length, 1);
    assert.match(patchContent, /id: other/);
    assert.doesNotMatch(patchContent, /- insert:/);

    const checked = getProfileStatus({ profileDir: tmpDir });
    assert.equal(checked.installed, true);

    // 卸载后保留用户原有的 other-plugin 和 other 配置
    const afterUninstall = uninstallFromProfile({ profileDir: tmpDir });
    assert.equal(afterUninstall.installed, false);
    assert.equal(afterUninstall.symlinkValid, false);
    assert.equal(afterUninstall.patchPresent, false);

    const finalPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    assert.equal(finalPkg.dependencies["other-plugin"], "^1.0.0");
    assert.equal(finalPkg.dependencies["dsh-focus-summon"], undefined);
    assert.deepEqual(finalPkg.dsh.profile.bundles, ["other-plugin"]);

    const finalPatch = readFileSync(patchPath, "utf8");
    assert.match(finalPatch, /id: other/);
    assert.doesNotMatch(finalPatch, /dsh-focus-summon/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
