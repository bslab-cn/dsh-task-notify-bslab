/**
 * 第 7 轮：安全红线加固、竞态防重入锁、损坏自愈与原生桥故障熔断器
 * 覆盖 HTTP 方法强校验、同源防伪造、请求体防滥用、状态文件损坏自愈、三态熔断混沌测试与并发风暴去重。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  createFocusSummonController,
  isAllowedOrigin,
  sanitizeSessionId,
} from "../index.js";
import { createWindowBridge } from "../lib/window-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeReq({ method, headers = {}, body, url = "/" } = {}) {
  const req = new EventEmitter();
  if (method !== undefined) req.method = method;
  req.headers = headers;
  req.url = url;
  if (body !== undefined) req.body = body;
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = {};
  res.body = "";
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (code, headers = {}) => {
    res.statusCode = code;
    res.headers = { ...headers };
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.body += String(chunk);
    return true;
  };
  res.end = (chunk) => {
    if (chunk) res.body += String(chunk);
    res.writableEnded = true;
  };
  res.json = () => JSON.parse(res.body);
  return res;
}

function makeHudStub() {
  return {
    show() {},
    hide() {},
    getStatus: () => null,
    setActionHandler() {},
    dispose() {},
  };
}

function makeMockBridge(overrides = {}) {
  const calls = { summon: 0, returnWindow: 0, status: 0 };
  const bridge = {
    calls,
    async status() {
      calls.status += 1;
      return { ok: true, supported: true, accessibilityTrusted: true, mode: "dual", displayCount: 2 };
    },
    async summon() {
      calls.summon += 1;
      await delay(30);
      return { ok: true, action: "summon" };
    },
    async returnWindow() {
      calls.returnWindow += 1;
      await delay(30);
      return { ok: true, action: "return" };
    },
    async probeTick() {
      return { ok: true, idleMs: 0, scene: null };
    },
    async requestAccessibility() {
      return { ok: true };
    },
    ...overrides,
  };
  return bridge;
}

function createController(options = {}) {
  return createFocusSummonController(
    {},
    {
      stateFile: null,
      bridge: options.bridge ?? makeMockBridge(),
      previewHud: makeHudStub(),
      persistDebounceMs: 0,
      ...options,
    },
  );
}

// ---------------------------------------------------------------------------
// 1. HTTP 方法强校验
// ---------------------------------------------------------------------------

test("第7轮：写路由用 GET 调用返回 405 且 Allow: POST", async () => {
  const controller = createController();
  try {
    const handlers = [
      controller.handlePinRequest,
      controller.handleActionRequest,
      controller.handleConfigRequest,
    ];
    for (const handler of handlers) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const res = makeRes();
        await handler(makeReq({ method, body: {} }), res);
        assert.equal(res.statusCode, 405);
        assert.equal(res.headers.Allow, "POST");
        assert.deepEqual(res.json(), { ok: false, error: "method_not_allowed" });
      }
    }
    assert.equal(controller.bridge.calls.summon, 0);
  } finally {
    controller.cleanup();
  }
});

test("第7轮：读路由用 POST 调用返回 405 且 Allow: GET；缺省 method 仍放行", async () => {
  const controller = createController();
  try {
    for (const handler of [controller.handleStateRequest, controller.handleEventsRequest]) {
      for (const method of ["POST", "DELETE"]) {
        const res = makeRes();
        await handler(makeReq({ method }), res);
        assert.equal(res.statusCode, 405);
        assert.equal(res.headers.Allow, "GET");
        assert.equal(res.json().error, "method_not_allowed");
      }
    }
    assert.equal(controller.getSseStats().activeClients, 0);

    const okRes = makeRes();
    await controller.handleStateRequest(makeReq({ url: "/plugins/focus-summon/state" }), okRes);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.json().ok, true);

    const getRes = makeRes();
    await controller.handleStateRequest(makeReq({ method: "GET" }), getRes);
    assert.equal(getRes.statusCode, 200);
  } finally {
    controller.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. 同源防伪造（Origin 校验）
// ---------------------------------------------------------------------------

test("第7轮：isAllowedOrigin 纯函数判定", () => {
  assert.equal(isAllowedOrigin(undefined, "127.0.0.1:62564"), true);
  assert.equal(isAllowedOrigin("", "127.0.0.1:62564"), true);
  assert.equal(isAllowedOrigin("null", "127.0.0.1:62564"), false);
  assert.equal(isAllowedOrigin("https://evil.example", "127.0.0.1:62564"), false);
  assert.equal(isAllowedOrigin("http://127.0.0.1:62564", "127.0.0.1:62564"), true);
  assert.equal(isAllowedOrigin("http://localhost:3000", "127.0.0.1:62564"), true);
  assert.equal(isAllowedOrigin("http://[::1]:8080", "127.0.0.1:62564"), true);
  assert.equal(isAllowedOrigin("dsh-app://local", "127.0.0.1:62564"), true);
  assert.equal(isAllowedOrigin("https://dsh.example:8443", "dsh.example:8443"), true);
  assert.equal(isAllowedOrigin("https://dsh.example.evil.com", "dsh.example:8443"), false);
  assert.equal(isAllowedOrigin("not a url", "127.0.0.1"), false);
  assert.equal(isAllowedOrigin("file:///etc/passwd", "127.0.0.1"), false);
});

test("第7轮：恶意 Origin 调写路由返回 403，可信来源正常放行", async () => {
  const controller = createController();
  try {
    const handlers = [
      [controller.handlePinRequest, { sessionId: "s-origin", action: "pin" }],
      [controller.handleActionRequest, { action: "cancelReturn" }],
      [controller.handleConfigRequest, {}],
    ];
    for (const [handler, body] of handlers) {
      for (const origin of ["https://evil.example", "null"]) {
        const res = makeRes();
        await handler(
          makeReq({ method: "POST", headers: { origin, host: "127.0.0.1:62564" }, body }),
          res,
        );
        assert.equal(res.statusCode, 403, `来源 ${origin} 必须被拒绝`);
        assert.deepEqual(res.json(), { ok: false, error: "forbidden_origin" });
      }
    }
    assert.equal(controller.stateMachine.getSnapshot(Date.now()).pinnedSessions.length, 0);

    for (const origin of ["http://127.0.0.1:62564", "http://localhost:3000", "dsh-app://local"]) {
      const res = makeRes();
      await controller.handleConfigRequest(
        makeReq({ method: "POST", headers: { origin, host: "127.0.0.1:62564" }, body: {} }),
        res,
      );
      assert.equal(res.statusCode, 200, `来源 ${origin} 应放行`);
      assert.equal(res.json().ok, true);
    }
  } finally {
    controller.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. 请求体防滥用
// ---------------------------------------------------------------------------

test("第7轮：超过 64KB 载荷返回 413 payload_too_large", async () => {
  const controller = createController();
  try {
    const req = makeReq({ method: "POST" });
    const res = makeRes();
    const pending = controller.handlePinRequest(req, res);
    req.emit("data", Buffer.alloc(70 * 1024, 0x61));
    req.emit("end");
    await pending;
    assert.equal(res.statusCode, 413);
    assert.deepEqual(res.json(), { ok: false, error: "payload_too_large" });
  } finally {
    controller.cleanup();
  }
});

test("第7轮：含控制字符或超长 sessionId 返回 400 invalid_session_id", async () => {
  assert.equal(sanitizeSessionId("abc\u0007def"), null);
  assert.equal(sanitizeSessionId("x".repeat(250)), null);
  assert.equal(sanitizeSessionId("  ok-1  "), "ok-1");
  assert.equal(sanitizeSessionId("y".repeat(200)), "y".repeat(200));

  const controller = createController();
  try {
    for (const bad of ["abc\u0007def", "line\nbreak", "x".repeat(250), "del\u007f"]) {
      const res = makeRes();
      await controller.handlePinRequest(
        makeReq({ method: "POST", body: { sessionId: bad, action: "pin" } }),
        res,
      );
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error, "invalid_session_id");

      const actionRes = makeRes();
      await controller.handleActionRequest(
        makeReq({ method: "POST", body: { sessionId: bad, action: "summon" } }),
        actionRes,
      );
      assert.equal(actionRes.statusCode, 400);
      assert.equal(actionRes.json().error, "invalid_session_id");
    }

    const missingRes = makeRes();
    await controller.handlePinRequest(makeReq({ method: "POST", body: { action: "pin" } }), missingRes);
    assert.equal(missingRes.statusCode, 400);
    assert.equal(missingRes.json().error, "missing_session_id");

    assert.equal(controller.stateMachine.getSnapshot(Date.now()).pinnedSessions.length, 0);
  } finally {
    controller.cleanup();
  }
});

test("第7轮：永不结束的慢速请求体触发 408 request_timeout", async () => {
  const controller = createController({ bodyTimeoutMs: 60 });
  try {
    const req = makeReq({ method: "POST" });
    const res = makeRes();
    const pending = controller.handleActionRequest(req, res);
    req.emit("data", Buffer.from('{"action":'));
    const startedAt = Date.now();
    // 看门狗定时器已 unref，这里保持一个常规定时器防止事件循环提前退出
    const keepAlive = setTimeout(() => {}, 5000);
    try {
      await pending;
    } finally {
      clearTimeout(keepAlive);
    }
    assert.ok(Date.now() - startedAt < 2000);
    assert.equal(res.statusCode, 408);
    assert.deepEqual(res.json(), { ok: false, error: "request_timeout" });
  } finally {
    controller.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. 状态文件损坏自动备份自愈
// ---------------------------------------------------------------------------

test("第7轮：截断坏 JSON 自动备份、控制器正常启动并上报恢复信息，写盘权限收敛为 0600", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-round7-"));
  const stateFile = path.join(dir, "state.json");
  const corruptRaw = '{"pinnedSessions": [{"sessionId": "s1", "phase": "watch';
  writeFileSync(stateFile, corruptRaw, "utf8");

  let controller;
  try {
    assert.doesNotThrow(() => {
      controller = createController({ stateFile });
    });

    const backups = readdirSync(dir).filter((f) => f.startsWith("state.json.corrupt."));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(path.join(dir, backups[0]), "utf8"), corruptRaw);

    const recovery = controller.getRecoveryInfo();
    assert.equal(recovery.recoveredFromCorrupt, true);
    assert.equal(recovery.reason, "invalid_json");
    assert.equal(recovery.backupPath, path.join(dir, backups[0]));

    const res = makeRes();
    await controller.handleStateRequest(makeReq({ method: "GET" }), res);
    assert.equal(res.statusCode, 200);
    const payload = res.json();
    assert.equal(payload.health.recovery.recoveredFromCorrupt, true);
    assert.equal(payload.state.pinnedSessions.length, 0);

    // 真实写盘：配置变更后立即落盘，文件权限仅属主可读写
    const cfgRes = makeRes();
    await controller.handleConfigRequest(
      makeReq({ method: "POST", body: { snoozeMinutes: 10 } }),
      cfgRes,
    );
    assert.equal(cfgRes.statusCode, 200);
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persisted.userConfig.snoozeMinutes, 10);
    if (process.platform !== "win32") {
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    }
  } finally {
    controller?.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("第7轮：顶层非对象的状态文件同样触发备份自愈", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-round7-"));
  const stateFile = path.join(dir, "state.json");
  writeFileSync(stateFile, "[1,2,3]", "utf8");
  let controller;
  try {
    controller = createController({ stateFile });
    const recovery = controller.getRecoveryInfo();
    assert.equal(recovery.recoveredFromCorrupt, true);
    assert.equal(recovery.reason, "not_object");
    assert.equal(readdirSync(dir).filter((f) => f.startsWith("state.json.corrupt.")).length, 1);
  } finally {
    controller?.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. 三态熔断器混沌测试
// ---------------------------------------------------------------------------

function makeChaosBridge() {
  const ctl = { clock: 1_000_000, mode: "timeout", execCount: 0 };
  const bridge = createWindowBridge({
    platform: "darwin",
    binaryPath: "/fake/macos-window-bridge",
    stateFile: "/fake/bridge-state.json",
    existsSyncImpl: () => true,
    now: () => ctl.clock,
    execFileImpl: async () => {
      ctl.execCount += 1;
      if (ctl.mode === "timeout") {
        return {
          error: Object.assign(new Error("调度桥超时"), { killed: true }),
          stdout: "",
          stderr: "",
        };
      }
      if (ctl.mode === "garbage") {
        return { error: null, stdout: "not json at all", stderr: "" };
      }
      if (ctl.mode === "ax_denied") {
        return {
          error: null,
          stdout: JSON.stringify({ ok: false, error: "accessibility_not_trusted", accessibilityTrusted: false }),
          stderr: "",
        };
      }
      return {
        error: null,
        stdout: JSON.stringify({ ok: true, accessibilityTrusted: true, mode: "dual" }),
        stderr: "",
      };
    },
  });
  return { bridge, ctl };
}

test("第7轮：连续 4 次超时熔断，短路不再调用子进程，冷却后半开探测成功恢复", async () => {
  const { bridge, ctl } = makeChaosBridge();
  assert.equal(bridge.getHealth().circuitState, "closed");

  for (let i = 1; i <= 4; i += 1) {
    const res = await bridge.status();
    assert.equal(res.error, "bridge_timeout");
    assert.equal(res.circuitOpen, undefined);
  }
  let health = bridge.getHealth();
  assert.equal(health.circuitState, "open");
  assert.equal(health.consecutiveFailures, 4);
  assert.equal(health.openUntil, ctl.clock + 30_000);
  assert.equal(health.totalFailures, 4);
  assert.equal(health.lastError.code, "bridge_timeout");
  assert.equal(ctl.execCount, 4);

  ctl.clock += 1000;
  const shorted = await bridge.status();
  assert.equal(ctl.execCount, 4, "熔断期间不得调用子进程");
  assert.equal(shorted.ok, false);
  assert.equal(shorted.circuitOpen, true);
  assert.equal(shorted.error, "bridge_circuit_open");
  assert.equal(shorted.supported, true);
  assert.equal(shorted.binaryMissing, false);
  assert.equal(shorted.retryAfterMs, 29_000);
  assert.match(shorted.message, /熔断/);

  // 挪窗动作同样被短路
  const shortedSummon = await bridge.summon({});
  assert.equal(shortedSummon.error, "bridge_circuit_open");
  assert.equal(ctl.execCount, 4);

  // 冷却期满：半开放行一次探测，成功后切回关闭
  ctl.clock += 29_000;
  ctl.mode = "ok";
  const probe = await bridge.status();
  assert.equal(probe.ok, true);
  assert.equal(ctl.execCount, 5);
  health = bridge.getHealth();
  assert.equal(health.circuitState, "closed");
  assert.equal(health.consecutiveFailures, 0);
  assert.equal(health.lastSuccessAt, ctl.clock);
  assert.equal(health.totalCalls, 5);
});

test("第7轮：半开探测再次进程级故障立即重新熔断并续期", async () => {
  const { bridge, ctl } = makeChaosBridge();
  ctl.mode = "garbage";
  for (let i = 0; i < 4; i += 1) {
    const res = await bridge.probeTick();
    assert.equal(res.error, "invalid_bridge_output");
  }
  assert.equal(bridge.getHealth().circuitState, "open");

  ctl.clock += 30_000;
  ctl.mode = "timeout";
  const probe = await bridge.status();
  assert.equal(probe.error, "bridge_timeout");
  const health = bridge.getHealth();
  assert.equal(health.circuitState, "open");
  assert.equal(health.openUntil, ctl.clock + 30_000);
  assert.equal(ctl.execCount, 5);

  const shorted = await bridge.status();
  assert.equal(shorted.error, "bridge_circuit_open");
  assert.equal(ctl.execCount, 5);
});

test("第7轮：业务级 accessibility_not_trusted 连续 6 次绝不触发熔断", async () => {
  const { bridge, ctl } = makeChaosBridge();
  ctl.mode = "ax_denied";
  for (let i = 0; i < 6; i += 1) {
    const res = await bridge.status();
    assert.equal(res.ok, false);
    assert.equal(res.error, "accessibility_not_trusted");
    assert.equal(res.circuitOpen, undefined);
  }
  const health = bridge.getHealth();
  assert.equal(health.circuitState, "closed");
  assert.equal(health.consecutiveFailures, 0);
  assert.equal(health.totalFailures, 0);
  assert.equal(ctl.execCount, 6);

  // 业务级成功返回会清零此前累积的进程级故障
  ctl.mode = "timeout";
  await bridge.status();
  await bridge.status();
  await bridge.status();
  assert.equal(bridge.getHealth().consecutiveFailures, 3);
  ctl.mode = "ax_denied";
  await bridge.status();
  assert.equal(bridge.getHealth().consecutiveFailures, 0);
  assert.equal(bridge.getHealth().circuitState, "closed");
});

test("第7轮：resetBridge 路由即时复位熔断并广播最新健康状态", async () => {
  const { bridge, ctl } = makeChaosBridge();
  for (let i = 0; i < 4; i += 1) await bridge.status();
  assert.equal(bridge.getHealth().circuitState, "open");

  const controller = createController({ bridge });
  try {
    const stateRes = makeRes();
    await controller.handleStateRequest(makeReq({ method: "GET", url: "/?force=1" }), stateRes);
    const openPayload = stateRes.json();
    assert.equal(openPayload.health.bridge.circuitState, "open");
    assert.equal(openPayload.bridge.circuitOpen, true);
    assert.equal(ctl.execCount, 4);

    ctl.mode = "ok";
    const res = makeRes();
    await controller.handleActionRequest(
      makeReq({ method: "POST", body: { action: "reset-bridge" } }),
      res,
    );
    assert.equal(res.statusCode, 200);
    const payload = res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "resetBridge");
    assert.equal(payload.health.bridge.circuitState, "closed");
    assert.equal(payload.health.bridge.consecutiveFailures, 0);
    assert.equal(payload.bridge.ok, true);
    assert.equal(ctl.execCount, 5);
    assert.ok(payload.version > openPayload.version);

    const aliasRes = makeRes();
    await controller.handleActionRequest(
      makeReq({ method: "POST", body: { action: "resetBridge" } }),
      aliasRes,
    );
    assert.equal(aliasRes.json().action, "resetBridge");
  } finally {
    controller.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. 并发风暴防重入 + 权限撤回感知
// ---------------------------------------------------------------------------

test("第7轮：并发 10 次拉起与退回动作，在途合并，底层调用各仅一次", async () => {
  const bridge = makeMockBridge();
  const controller = createController({ bridge });
  try {
    const summonResponses = Array.from({ length: 10 }, () => makeRes());
    await Promise.all(
      summonResponses.map((res) =>
        controller.handleActionRequest(makeReq({ method: "POST", body: { action: "testSummon" } }), res),
      ),
    );
    assert.equal(bridge.calls.summon, 1);
    for (const res of summonResponses) {
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().bridgeRes.ok, true);
    }

    const returnResponses = Array.from({ length: 10 }, () => makeRes());
    await Promise.all(
      returnResponses.map((res) =>
        controller.handleActionRequest(makeReq({ method: "POST", body: { action: "testReturn" } }), res),
      ),
    );
    assert.equal(bridge.calls.returnWindow, 1);
    for (const res of returnResponses) {
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().ok, true);
    }

    const stats = controller.getConcurrencyStats();
    assert.equal(stats.summonInFlight, false);
    assert.equal(stats.returnInFlight, false);
    assert.equal(stats.dedupedWindowActionCount, 18);

    // 在途结束后再次调用应重新下发
    const res = makeRes();
    await controller.handleActionRequest(makeReq({ method: "POST", body: { action: "testSummon" } }), res);
    assert.equal(bridge.calls.summon, 2);
  } finally {
    controller.cleanup();
  }
});

test("第7轮：并发风暴中底层抛错也零崩溃，且锁被释放", async () => {
  let attempts = 0;
  const bridge = makeMockBridge({
    async summon() {
      attempts += 1;
      await delay(10);
      throw new Error("模拟原生桥崩溃");
    },
  });
  const controller = createController({ bridge });
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        controller.handleActionRequest(makeReq({ method: "POST", body: { action: "testSummon" } }), makeRes()),
      ),
    );
    assert.equal(attempts, 1);
    assert.equal(results.length, 10);
    assert.equal(controller.getConcurrencyStats().summonInFlight, false);
  } finally {
    controller.cleanup();
  }
});

test("第7轮：辅助功能权限中途撤回时递增版本并更新缓存", async () => {
  let trusted = true;
  const bridge = makeMockBridge({
    async status() {
      return { ok: true, supported: true, accessibilityTrusted: trusted, mode: "dual" };
    },
  });
  const controller = createController({ bridge });
  try {
    const first = makeRes();
    await controller.handleStateRequest(makeReq({ method: "GET", url: "/?force=1" }), first);
    const v1 = first.json().version;
    assert.equal(first.json().bridge.accessibilityTrusted, true);

    const same = makeRes();
    await controller.handleStateRequest(makeReq({ method: "GET", url: "/?force=1" }), same);
    assert.equal(same.json().version, v1, "权限未变化时不应递增版本");

    trusted = false;
    const second = makeRes();
    await controller.handleStateRequest(makeReq({ method: "GET", url: "/?force=1" }), second);
    assert.ok(second.json().version > v1);
    assert.equal(second.json().bridge.accessibilityTrusted, false);
    assert.equal(controller.getAccessibilityStats().accessibilityChangeCount, 1);
  } finally {
    controller.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 前端：健康状态保存与提示文案
// ---------------------------------------------------------------------------

function loadClientModule() {
  const source = readFileSync(path.join(__dirname, "..", "client.js"), "utf8");
  let exported = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          exported = def.factory((name) => {
            throw new Error(`未提供依赖：${name}`);
          });
        },
      },
    },
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: "client.js" });
  return exported;
}

test("第7轮：前端保存 health 并生成熔断与权限撤销提示", async () => {
  const client = loadClientModule();
  const payload = {
    ok: true,
    version: 3,
    state: { pinnedSessions: [{ sessionId: "s1", phase: "watching" }] },
    bridge: { ok: false, accessibilityTrusted: false },
    health: {
      bridge: { circuitState: "open", consecutiveFailures: 4, openUntil: Date.now() + 20_000 },
      recovery: null,
    },
  };
  const store = client.createClientStore(
    {},
    {
      fetch: async () => ({ ok: true, json: async () => payload }),
    },
  );
  await store.refresh(false);
  const st = store.getState();
  assert.equal(st.health.bridge.circuitState, "open");

  const notice = client.formatCircuitNotice(st.health);
  assert.match(notice, /熔断/);
  assert.equal(client.formatCircuitNotice({ bridge: { circuitState: "closed" } }), "");
  assert.equal(client.formatCircuitNotice(null), "");

  assert.equal(client.shouldWarnAccessibilityRevoked(st.bridge, st.snapshot), true);
  assert.equal(
    client.shouldWarnAccessibilityRevoked({ accessibilityTrusted: true }, st.snapshot),
    false,
  );
  assert.equal(
    client.shouldWarnAccessibilityRevoked({ accessibilityTrusted: false }, { pinnedSessions: [] }),
    false,
  );
  store.dispose();
});
