import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createFocusSummonController } from "../index.js";

function createMockBridge({ idleMs = 3000 } = {}) {
  return {
    async status() {
      return {
        ok: true,
        supported: true,
        mode: "dual",
        displayCount: 2,
        accessibilityTrusted: true,
      };
    },
    async idleMs() {
      return { ok: true, idleMs };
    },
    async summon() {
      return { ok: true, mode: "dual" };
    },
    async returnWindow() {
      return { ok: true, mode: "dual" };
    },
    async requestAccessibility() {
      return { ok: true, accessibilityTrusted: true };
    },
  };
}

function createMockHostContext({ rejectedStatus = undefined } = {}) {
  const routes = new Map();
  const listeners = new Map();
  let currentRejection = rejectedStatus;

  const webServer = {
    register(route) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
  const connection = {
    requestRejection() {
      return currentRejection;
    },
  };
  const ctx = {
    get(key) {
      if (key === "webServer") return webServer;
      if (key === "connection") return connection;
      return undefined;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) {
        fn(...args);
      }
    },
  };

  return {
    ctx,
    routes,
    setRejectedStatus(status) {
      currentRejection = status;
    },
  };
}

async function startRouteServer(routes) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handler = routes.get(url.pathname);
    if (!handler) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function requestHttpJson(baseUrl, pathname, { method = "GET", body } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function connectSseClient(port, path = "/plugins/focus-summon/events") {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let keepalives = 0;
    let buffer = "";
    let closedResolve;
    const closed = new Promise((r) => {
      closedResolve = r;
    });

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!block.trim()) continue;
            if (block.startsWith(":")) {
              keepalives += 1;
              continue;
            }
            const parsed = { id: null, event: "message", data: null, raw: block };
            const dataLines = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("id:")) {
                parsed.id = line.slice(3).trim();
              } else if (line.startsWith("event:")) {
                parsed.event = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              const rawJson = dataLines.join("\n");
              try {
                parsed.data = JSON.parse(rawJson);
              } catch {
                parsed.data = rawJson;
              }
            }
            events.push(parsed);
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
              const w = waiters[i];
              if (w.predicate(parsed)) {
                waiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(parsed);
              }
            }
          }
        });
        res.on("end", () => closedResolve("end"));
        res.on("close", () => closedResolve("close"));
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          events,
          get keepalives() {
            return keepalives;
          },
          closed,
          waitForEvent(predicate, timeoutMs = 2000) {
            const existing = events.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((resWait, rejWait) => {
              const timer = setTimeout(() => {
                const pos = waiters.indexOf(entry);
                if (pos >= 0) waiters.splice(pos, 1);
                rejWait(new Error(`等待 SSE 事件超时（${timeoutMs}ms）`));
              }, timeoutMs);
              const entry = { predicate, resolve: resWait, timer };
              waiters.push(entry);
            });
          },
          abort() {
            req.destroy();
          },
        });
      },
    );

    req.on("error", (err) => {
      closedResolve("error");
      reject(err);
    });
    req.end();
  });
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function loadClientModule() {
  let capturedFactory = null;
  const prevWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        capturedFactory = def.factory;
      },
    },
  };
  try {
    await import(`../client.js?round2=${Date.now()}-${Math.random()}`);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  assert.equal(typeof capturedFactory, "function", "应成功捕获 client.js 模块工厂");
  return capturedFactory(() => null);
}

test("SSE 路由鉴权拦截：未授权请求返回 401/403，授权请求可建立事件流", async (t) => {
  const { ctx, routes, setRejectedStatus } = createMockHostContext({ rejectedStatus: 401 });
  const controller = createFocusSummonController(ctx, {
    stateFile: null,
    bridge: createMockBridge(),
  });
  const cleanup = controller.start();
  const srv = await startRouteServer(routes);

  t.after(async () => {
    cleanup();
    await srv.close();
  });

  const unauth401 = await requestHttpJson(srv.baseUrl, "/plugins/focus-summon/events");
  assert.equal(unauth401.status, 401);
  assert.equal(unauth401.text, "unauthorized");

  setRejectedStatus(403);
  const unauth403 = await requestHttpJson(srv.baseUrl, "/plugins/focus-summon/events");
  assert.equal(unauth403.status, 403);
  assert.equal(unauth403.text, "forbidden");

  setRejectedStatus(undefined);
  const sse = await connectSseClient(srv.port);
  t.after(() => sse.abort());

  assert.equal(sse.statusCode, 200);
  assert.match(String(sse.headers["content-type"]), /text\/event-stream/);
  assert.equal(sse.headers["x-accel-buffering"], "no");
  const initEvt = await sse.waitForEvent((e) => e.event === "state");
  assert.equal(initEvt.data.ok, true);
  assert.equal(initEvt.data.version, 1);
  assert.ok(initEvt.data.state);
  assert.ok(initEvt.data.pendingWork);
});

test("SSE 多客户端实时广播（<50ms）、单调版本号与高频摘要节流合并", async (t) => {
  const { ctx, routes } = createMockHostContext();
  const controller = createFocusSummonController(ctx, {
    stateFile: null,
    bridge: createMockBridge({ idleMs: 3000 }),
    sseThrottleMs: 60,
    config: { previewLeadMs: 0 },
  });
  const cleanup = controller.start();
  const srv = await startRouteServer(routes);

  t.after(async () => {
    cleanup();
    await srv.close();
  });

  const c1 = await connectSseClient(srv.port);
  const c2 = await connectSseClient(srv.port);
  t.after(() => {
    c1.abort();
    c2.abort();
  });

  const init1 = await c1.waitForEvent((e) => e.event === "state" && e.data?.version === 1);
  const init2 = await c2.waitForEvent((e) => e.event === "state" && e.data?.version === 1);
  assert.equal(init1.id, "1");
  assert.equal(init2.id, "1");

  // 1) POST /pin 触发版本递增并 < 50ms 实时推送至全部客户端
  const tPin = performance.now();
  const pinRes = await requestHttpJson(srv.baseUrl, "/plugins/focus-summon/pin", {
    method: "POST",
    body: { sessionId: "s-rt", title: "实时流验证" },
  });
  assert.equal(pinRes.status, 200);
  assert.equal(pinRes.json.version, 2);

  const [p1, p2] = await Promise.all([
    c1.waitForEvent((e) => e.data?.version === 2),
    c2.waitForEvent((e) => e.data?.version === 2),
  ]);
  const pinElapsed = performance.now() - tPin;
  assert.ok(pinElapsed < 50, `pin 广播耗时应 < 50ms，实际 ${pinElapsed.toFixed(1)}ms`);
  assert.equal(p1.data.state.pinnedCount, 1);
  assert.equal(p2.data.state.pinnedCount, 1);

  // 2) 高频 assistant/message 摘要更新按节流窗口合并广播
  for (let i = 1; i <= 5; i += 1) {
    ctx.emit(
      "session/event",
      { id: "s-rt", title: "实时流验证" },
      { type: "assistant/message", data: { text: `流式输出片段-${i}` } },
    );
  }
  const throttled = await c1.waitForEvent((e) => e.data?.state?.pinnedSessions?.[0]?.lastSummary === "流式输出片段-5");
  assert.equal(throttled.data.version, 7);
  // 5 次连续文本滚动应被合并，总广播次数仅增加 1 次（pin 1 次 + 节流合并 1 次 = 2）
  assert.equal(controller.getSseStats().totalBroadcasts, 2);

  // 3) turn/end 关键跃迁毫秒级广播
  const tEnd = performance.now();
  ctx.emit(
    "session/event",
    { id: "s-rt", title: "实时流验证" },
    { type: "turn/end", data: { reason: { kind: "completed" } } },
  );
  const [e1, e2] = await Promise.all([
    c1.waitForEvent((e) => e.data?.version === 8),
    c2.waitForEvent((e) => e.data?.version === 8),
  ]);
  const endElapsed = performance.now() - tEnd;
  assert.ok(endElapsed < 50, `turn/end 广播耗时应 < 50ms，实际 ${endElapsed.toFixed(1)}ms`);
  assert.equal(e1.data.state.pinnedSessions[0].phase, "waiting_idle");
  assert.equal(e2.data.state.pinnedSessions[0].phase, "waiting_idle");

  // 4) evaluateTick 跃迁 summoned 毫秒级广播
  const tTick = performance.now();
  await controller.runSchedulerTick();
  const [k1, k2] = await Promise.all([
    c1.waitForEvent((e) => e.data?.version === 9),
    c2.waitForEvent((e) => e.data?.version === 9),
  ]);
  const tickElapsed = performance.now() - tTick;
  assert.ok(tickElapsed < 50, `evaluateTick 广播耗时应 < 50ms，实际 ${tickElapsed.toFixed(1)}ms`);
  assert.equal(k1.data.state.activeSummonedSessionId, "s-rt");
  assert.equal(k2.data.state.activeSummonedSessionId, "s-rt");

  // 5) GET /state 与 POST /config /action 均包含最新 version
  const cfgRes = await requestHttpJson(srv.baseUrl, "/plugins/focus-summon/config", {
    method: "POST",
    body: { snoozeMinutes: 8 },
  });
  assert.equal(cfgRes.json.version, 10);

  const stateRes = await requestHttpJson(srv.baseUrl, "/plugins/focus-summon/state");
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.version, 10);
  assert.equal(stateRes.json.state.config.snoozeMinutes, 8);
});

test("maxSseClients 上限淘汰、单客户端断开移除与 cleanup 优雅释放全部连接", async (t) => {
  const { ctx, routes } = createMockHostContext();
  const controller = createFocusSummonController(ctx, {
    stateFile: null,
    bridge: createMockBridge(),
    maxSseClients: 2,
    sseHeartbeatMs: 25,
  });
  controller.start();
  const srv = await startRouteServer(routes);

  t.after(async () => {
    controller.cleanup();
    await srv.close();
  });

  const c1 = await connectSseClient(srv.port);
  await c1.waitForEvent((e) => e.event === "state");
  assert.equal(controller.getSseStats().activeClients, 1);

  const c2 = await connectSseClient(srv.port);
  await c2.waitForEvent((e) => e.event === "state");
  assert.equal(controller.getSseStats().activeClients, 2);

  // 第 3 个连接进入时应淘汰最早的 c1，保证活跃数不超过 maxSseClients (2)
  const c3 = await connectSseClient(srv.port);
  await c3.waitForEvent((e) => e.event === "state");
  await c1.closed;
  assert.equal(controller.getSseStats().activeClients, 2);

  // 等待至少一次 keepalive 心跳写入
  await new Promise((r) => setTimeout(r, 70));
  assert.ok(c3.keepalives >= 1, `应收到 keepalive 心跳，实际 ${c3.keepalives}`);

  // 主动关闭 c2 后从活跃集合移除
  c2.abort();
  await c2.closed;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(controller.getSseStats().activeClients, 1);

  // cleanup() 优雅 end() 剩余全部客户端并停掉心跳定时器
  controller.cleanup();
  await c3.closed;
  const statsAfter = controller.getSseStats();
  assert.equal(statsAfter.activeClients, 0);

  const keepalivesAtCleanup = c3.keepalives;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(c3.keepalives, keepalivesAtCleanup);
});

test("Client 纯函数边界校验：shouldApplyVersion 与 computeReconnectDelayMs", async () => {
  const client = await loadClientModule();

  // 版本防乱序校验
  assert.equal(client.shouldApplyVersion(null, 1), true);
  assert.equal(client.shouldApplyVersion(undefined, 1), true);
  assert.equal(client.shouldApplyVersion(0, 1), true);
  assert.equal(client.shouldApplyVersion(3, 3), true);
  assert.equal(client.shouldApplyVersion(3, 4), true);
  assert.equal(client.shouldApplyVersion(4, 3), false);
  assert.equal(client.shouldApplyVersion(5, 1), false);
  assert.equal(client.shouldApplyVersion(5, null), true);
  assert.equal(client.shouldApplyVersion(5, 0), true);
  assert.equal(client.shouldApplyVersion(5, -1), true);

  // 指数退避延迟计算
  assert.equal(client.computeReconnectDelayMs(0), 1000);
  assert.equal(client.computeReconnectDelayMs(1), 2000);
  assert.equal(client.computeReconnectDelayMs(2), 4000);
  assert.equal(client.computeReconnectDelayMs(3), 8000);
  assert.equal(client.computeReconnectDelayMs(4), 15000);
  assert.equal(client.computeReconnectDelayMs(10), 15000);
  assert.equal(client.computeReconnectDelayMs(-3), 1000);
  assert.equal(client.computeReconnectDelayMs(2, 500, 1500), 1500);
});

test("Client Store：SSE 零轮询、防乱序丢包、故障降级轮询与退避重连及 dispose 清理", async (t) => {
  const client = await loadClientModule();
  const instances = [];

  class MockEventSource {
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.closed = false;
      this.listeners = new Map();
      this.onopen = null;
      this.onerror = null;
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    emitOpen() {
      this.onopen?.({});
    }
    emitState(payload) {
      const evt = { data: JSON.stringify(payload) };
      for (const fn of this.listeners.get("state") || []) {
        fn(evt);
      }
    }
    emitError() {
      this.onerror?.(new Error("sse_error"));
    }
    close() {
      this.closed = true;
    }
  }

  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(url);
    return {
      ok: true,
      async json() {
        return {
          ok: true,
          version: 6,
          state: {
            config: { snoozeMinutes: 5 },
            pinnedSessions: [{ sessionId: "s1", phase: "watching" }],
            activeSummonedSessionId: null,
          },
          bridge: { ok: true, mode: "dual" },
        };
      },
    };
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
  });

  const store = client.createClientStore(
    {},
    { EventSource: MockEventSource, fetch: mockFetch },
  );
  const snapshots = [];
  const unsub = store.subscribe((next) => snapshots.push(next));

  assert.equal(instances.length, 1);
  assert.equal(instances[0].url, "/plugins/focus-summon/events");
  assert.equal(instances[0].init?.withCredentials, true);
  assert.equal(fetchCalls.length, 0);

  // SSE 连通后进入 sse 模式且保持零轮询
  instances[0].emitOpen();
  assert.equal(store.getState().transport, "sse");
  t.mock.timers.tick(10_000);
  assert.equal(fetchCalls.length, 0);

  // 接收版本 5 状态包并刷新视图
  instances[0].emitState({
    ok: true,
    version: 5,
    state: {
      config: { snoozeMinutes: 5 },
      pinnedSessions: [{ sessionId: "s1", phase: "watching" }],
      activeSummonedSessionId: null,
    },
    bridge: { ok: true },
  });
  assert.equal(store.getState().lastVersion, 5);
  assert.equal(store.getState().snapshot.pinnedSessions.length, 1);

  // 收到乱序旧版本包（version: 3）应被丢弃
  const countBeforeStale = snapshots.length;
  instances[0].emitState({
    ok: true,
    version: 3,
    state: {
      config: { snoozeMinutes: 5 },
      pinnedSessions: [],
      activeSummonedSessionId: null,
    },
    bridge: { ok: true },
  });
  assert.equal(store.getState().lastVersion, 5);
  assert.equal(store.getState().snapshot.pinnedSessions.length, 1);
  assert.equal(snapshots.length, countBeforeStale);

  // SSE 断线触发降级轮询与 1000ms 退避重连
  instances[0].emitError();
  assert.equal(instances[0].closed, true);
  assert.equal(store.getState().transport, "polling");

  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2);

  // 第 2 次连接也失败：应按 2000ms 退避重连，同时空档期兜底轮询恢复拉取
  instances[1].emitError();
  assert.equal(instances[1].closed, true);
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2);

  t.mock.timers.tick(1000);
  await flushMicrotasks();
  assert.equal(instances.length, 3);
  assert.ok(fetchCalls.length >= 1, "降级期间兜底轮询应主动拉取状态");
  assert.equal(store.getState().lastVersion, 6);

  // 第 3 次重连成功后切回 sse 并停止后续轮询
  const pollsBeforeOpen = fetchCalls.length;
  instances[2].emitOpen();
  assert.equal(store.getState().transport, "sse");
  t.mock.timers.tick(10_000);
  assert.equal(fetchCalls.length, pollsBeforeOpen);

  // dispose() 彻底关闭 EventSource 并归位 idle
  store.dispose();
  assert.equal(instances[2].closed, true);
  assert.equal(store.getState().transport, "idle");
  unsub();
});

test("Client Store：无 EventSource 时无缝退回兜底轮询并在取消订阅后停表", async (t) => {
  const client = await loadClientModule();
  const prevES = globalThis.EventSource;
  delete globalThis.EventSource;
  t.after(() => {
    if (prevES !== undefined) globalThis.EventSource = prevES;
  });

  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(url);
    return {
      ok: true,
      async json() {
        return {
          ok: true,
          version: 1,
          state: { config: { snoozeMinutes: 5 }, pinnedSessions: [] },
          bridge: { ok: true },
        };
      },
    };
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => {
    t.mock.timers.reset();
  });

  const store = client.createClientStore({}, { fetch: mockFetch });
  const unsub = store.subscribe(() => {});
  await flushMicrotasks();

  assert.equal(store.getState().transport, "polling");
  assert.equal(fetchCalls.length, 1);

  unsub();
  assert.equal(store.getState().transport, "idle");
  t.mock.timers.tick(15_000);
  assert.equal(fetchCalls.length, 1);
  store.dispose();
});
