import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_BODY_BYTES,
  DEFAULT_BODY_TIMEOUT_MS,
  checkDshConnectionRejection,
  guardDshRouteHandler,
  isAllowedOrigin,
  sanitizeSessionId,
  sendJson,
  parseQueryParams,
  readJsonBody,
  enforceMethodAndOrigin,
} from "../lib/http-guard.js";
import {
  getDefaultStateFile,
  readPersistedSnapshot,
  createPersistenceManager,
} from "../lib/persistence.js";
import { formatSseEvent, createSseHub } from "../lib/event-stream.js";
import { DEFAULT_CONFIG, normalizeConfig } from "../lib/state-machine.js";
import * as hostEntry from "../index.js";

function createMockResponse() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = null;
  res.chunks = [];
  res.body = "";
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.flushed = false;
  res.writeHead = (code, headers = {}) => {
    res.statusCode = code;
    res.headers = headers;
    res.headersSent = true;
  };
  res.flushHeaders = () => {
    res.flushed = true;
  };
  res.write = (chunk) => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    res.chunks.push(str);
    res.body += str;
    return true;
  };
  res.end = (chunk = "") => {
    if (chunk) res.write(chunk);
    res.writableEnded = true;
  };
  return res;
}

async function loadClientExports() {
  const prevWindow = globalThis.window;
  let captured = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        captured = def;
      },
    },
  };
  try {
    await import(`../client.js?round8=${Date.now()}-${Math.random()}`);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
  assert.ok(captured && typeof captured.factory === "function", "client.js 应通过 __ModuleLoader__.load 注册工厂");
  return captured.factory(() => null);
}

test("lib/http-guard：鉴权、同源校验、SessionId 校验、JSON 读取与方法门禁", async () => {
  assert.equal(MAX_BODY_BYTES, 64 * 1024);
  assert.equal(DEFAULT_BODY_TIMEOUT_MS, 5000);

  // Origin 校验
  assert.equal(isAllowedOrigin(undefined, "127.0.0.1:3000"), true);
  assert.equal(isAllowedOrigin("null", "127.0.0.1:3000"), false);
  assert.equal(isAllowedOrigin("dsh-app://desktop", "example.com"), true);
  assert.equal(isAllowedOrigin("http://localhost:5173", "example.com"), true);
  assert.equal(isAllowedOrigin("https://evil.example.com", "127.0.0.1:3000"), false);
  assert.equal(isAllowedOrigin("https://dsh.internal:8443", "dsh.internal:8443"), true);

  // sanitizeSessionId
  assert.equal(sanitizeSessionId("  sess-01  "), "sess-01");
  assert.equal(sanitizeSessionId(12345), "12345");
  assert.equal(sanitizeSessionId("   "), null);
  assert.equal(sanitizeSessionId("bad\nid"), null);
  assert.equal(sanitizeSessionId("a".repeat(201)), null);

  // 鉴权守卫
  assert.equal(checkDshConnectionRejection(null, {}), 401);
  const guarded403 = guardDshRouteHandler(
    { requestRejection: () => 403 },
    () => {
      throw new Error("不应进入内部处理函数");
    },
  );
  const res403 = createMockResponse();
  guarded403({}, res403);
  assert.equal(res403.statusCode, 403);
  assert.equal(res403.body, "forbidden");

  // parseQueryParams 与 sendJson
  const params = parseQueryParams("/plugins/focus-summon/state?force=1&tab=main");
  assert.equal(params.get("force"), "1");
  const jsonRes = createMockResponse();
  sendJson(jsonRes, 200, { ok: true });
  assert.equal(jsonRes.statusCode, 200);
  assert.deepEqual(JSON.parse(jsonRes.body), { ok: true });

  // enforceMethodAndOrigin
  const res405 = createMockResponse();
  assert.equal(
    enforceMethodAndOrigin({ method: "GET", headers: {} }, res405, { method: "POST", checkOrigin: true }),
    false,
  );
  assert.equal(res405.statusCode, 405);
  assert.equal(res405.headers.Allow, "POST");

  const resOrigin403 = createMockResponse();
  assert.equal(
    enforceMethodAndOrigin(
      { method: "POST", headers: { origin: "https://attacker.test", host: "127.0.0.1:3000" } },
      resOrigin403,
      { method: "POST", checkOrigin: true },
    ),
    false,
  );
  assert.equal(resOrigin403.statusCode, 403);

  const resPass = createMockResponse();
  assert.equal(
    enforceMethodAndOrigin(
      { method: "POST", headers: { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" } },
      resPass,
      { method: "POST", checkOrigin: true },
    ),
    true,
  );

  // readJsonBody 正常、非法 JSON、超大负载、超时
  const okReq = new EventEmitter();
  const okPromise = readJsonBody(okReq);
  okReq.emit("data", '{"sessionId":"s1"}');
  okReq.emit("end");
  assert.deepEqual(await okPromise, { sessionId: "s1" });

  const badReq = new EventEmitter();
  const badPromise = readJsonBody(badReq);
  badReq.emit("data", "{broken");
  badReq.emit("end");
  await assert.rejects(badPromise, /invalid_json/);

  const bigReq = new EventEmitter();
  const bigPromise = readJsonBody(bigReq, { maxBytes: 8 });
  bigReq.emit("data", "0123456789");
  await assert.rejects(bigPromise, /payload_too_large/);

  const slowReq = new EventEmitter();
  await assert.rejects(readJsonBody(slowReq, { timeoutMs: 15 }), /request_timeout/);
});

test("lib/persistence：损坏快照备份自愈、原子写盘与分级防抖", async () => {
  assert.ok(getDefaultStateFile().endsWith(path.join(".dsh", "focus-summon", "state.json")));

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dsh-fs-r8-persist-"));
  try {
    const stateFile = path.join(tmpDir, "state.json");
    writeFileSync(stateFile, "{corrupt json!!!", "utf8");

    const readBad = readPersistedSnapshot(stateFile);
    assert.equal(readBad.snapshot, null);
    assert.equal(readBad.recovery?.recoveredFromCorrupt, true);
    assert.equal(readBad.recovery?.reason, "invalid_json");
    assert.ok(readBad.recovery?.backupPath && existsSync(readBad.recovery.backupPath));

    let counter = 0;
    const pm = createPersistenceManager({
      stateFile,
      persistDebounceMs: 400,
      urgentPersistDelayMs: 15,
      serializeFn: () => JSON.stringify({ count: counter }),
    });

    // 首次同步落盘与 0o600 权限校验
    counter = 1;
    assert.equal(pm.flushPersistSync(), true);
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).count, 1);
    const mode = statSync(stateFile).mode & 0o777;
    assert.equal(mode, 0o600);

    // 脏检查：未变更则跳过落盘
    assert.equal(pm.flushPersistSync(), false);
    assert.equal(pm.schedulePersist({ urgent: false }), false);
    pm.recordSkippedUnchanged();
    assert.equal(pm.getStats().skippedUnchangedCount, 3);

    // 加急防抖优先，不被非加急覆盖延迟
    counter = 2;
    assert.equal(pm.schedulePersist({ urgent: true }), true);
    assert.equal(pm.schedulePersist({ urgent: false }), true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(pm.getStats().writeCount, 2);
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).count, 2);

    // dispose 后阻止新定时调度
    counter = 3;
    pm.dispose();
    assert.equal(pm.schedulePersist({ urgent: true }), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("lib/event-stream：SSE 帧格式、连接淘汰、节流广播、心跳与回收", async () => {
  const frame = formatSseEvent("state", { ok: true }, 9);
  assert.equal(frame, 'id: 9\nevent: state\ndata: {"ok":true}\n\n');

  let version = 1;
  const hub = createSseHub({
    maxClients: 2,
    throttleMs: 20,
    heartbeatMs: 20,
    buildPayload: () => ({ ok: true, version }),
  });

  try {
    const req1 = new EventEmitter();
    const res1 = createMockResponse();
    const req2 = new EventEmitter();
    const res2 = createMockResponse();
    const req3 = new EventEmitter();
    const res3 = createMockResponse();

    assert.equal(hub.handleConnect(req1, res1), true);
    assert.equal(res1.statusCode, 200);
    assert.match(res1.body, /event: state/);

    assert.equal(hub.handleConnect(req2, res2), true);
    assert.equal(hub.getStats().activeClients, 2);

    // 超出 maxClients=2 时淘汰最早的 res1
    assert.equal(hub.handleConnect(req3, res3), true);
    assert.equal(res1.writableEnded, true);
    assert.equal(hub.getStats().activeClients, 2);

    // 心跳帧推送
    await new Promise((r) => setTimeout(r, 45));
    assert.ok(res2.body.includes(": keepalive\n\n"));

    // 节流广播合并多次通知
    version = 2;
    hub.broadcast();
    version = 3;
    hub.broadcast();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(hub.getStats().totalBroadcasts, 1);
    assert.match(res3.body, /"version":3/);

    // 主动断开全部连接
    hub.closeAll();
    assert.equal(hub.getStats().activeClients, 0);
    assert.equal(res2.writableEnded, true);
    assert.equal(res3.writableEnded, true);
  } finally {
    hub.closeAll();
  }
});

test("index.js 重构后导出完整、结构精简且保留全量编排能力", () => {
  const requiredExports = [
    "name",
    "inject",
    "apply",
    "default",
    "checkDshConnectionRejection",
    "guardDshRouteHandler",
    "isAllowedOrigin",
    "sanitizeSessionId",
    "createFocusSummonController",
  ];
  for (const key of requiredExports) {
    assert.ok(key in hostEntry, `index.js 必须保留导出 ${key}`);
  }

  const indexSource = readFileSync(fileURLToPath(new URL("../index.js", import.meta.url)), "utf8");
  const lineCount = indexSource.split(/\r?\n/).length;
  assert.ok(lineCount < 1450, `重构后 index.js 应显著瘦身，当前行数：${lineCount}`);
  assert.match(indexSource, /\.\/lib\/http-guard\.js/);
  assert.match(indexSource, /\.\/lib\/persistence\.js/);
  assert.match(indexSource, /\.\/lib\/event-stream\.js/);

  // 校验新增默认配置与归一化兼容性
  assert.equal(DEFAULT_CONFIG.enableWebNotification, true);
  assert.equal(DEFAULT_CONFIG.enableSoundCue, false);
  const cfg = normalizeConfig({ enableWebNotification: false, enableSoundCue: true });
  assert.equal(cfg.enableWebNotification, false);
  assert.equal(cfg.enableSoundCue, true);
  const fallbackCfg = normalizeConfig({ enableWebNotification: "bad", enableSoundCue: 123 });
  assert.equal(fallbackCfg.enableWebNotification, true);
  assert.equal(fallbackCfg.enableSoundCue, false);

  const patchSource = readFileSync(
    fileURLToPath(new URL("../cordis.patch.yml", import.meta.url)),
    "utf8",
  );
  assert.match(patchSource, /enableWebNotification:\s*true/);
  assert.match(patchSource, /enableSoundCue:\s*false/);
});

test("client.js 跨平台优雅降级：4 种降级条件、标题闪烁精准还原、桌面通知与柔和提示音", async () => {
  const client = await loadClientExports();

  // 1. shouldUseFallbackAlerts 四种降级条件 + 正常 macOS
  assert.equal(client.shouldUseFallbackAlerts({ bridge: { supported: false } }), true);
  assert.equal(
    client.shouldUseFallbackAlerts({ bridge: { supported: true }, config: { enableNativeBridge: false } }),
    true,
  );
  assert.equal(
    client.shouldUseFallbackAlerts({ bridge: { supported: true, binaryMissing: true } }),
    true,
  );
  assert.equal(
    client.shouldUseFallbackAlerts({
      bridge: { supported: true, binaryMissing: false },
      health: { bridge: { circuitState: "open" } },
      config: { enableNativeBridge: true },
    }),
    true,
  );
  assert.equal(
    client.shouldUseFallbackAlerts({
      bridge: { supported: true, binaryMissing: false },
      health: { bridge: { circuitState: "closed" } },
      config: { enableNativeBridge: true },
    }),
    false,
  );

  // 2. formatFallbackTitle 交替闪烁与无活跃线程原样返回
  assert.equal(client.formatFallbackTitle("DeepSeek Harness", null, 0), "DeepSeek Harness");
  assert.equal(
    client.formatFallbackTitle(
      "DeepSeek Harness",
      { sessionId: "s1", title: "重构调度器", triggerReason: "approval" },
      0,
    ),
    "🔔【等待审批】重构调度器",
  );
  assert.equal(
    client.formatFallbackTitle(
      "DeepSeek Harness",
      { sessionId: "s1", title: "重构调度器", triggerReason: "approval" },
      1,
    ),
    "📌 督办待批 · DeepSeek Harness",
  );

  // 3. dispatchBrowserNotification 权限守卫与点击跳转
  const createdNotices = [];
  class GrantedNotification {
    static permission = "granted";
    constructor(title, opts) {
      this.title = title;
      this.opts = opts;
      this.closed = false;
      this.onclick = null;
      createdNotices.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  class DeniedNotification {
    static permission = "denied";
    constructor() {
      throw new Error("未授权不应实例化通知");
    }
  }
  assert.equal(
    client.dispatchBrowserNotification({
      NotificationCtor: DeniedNotification,
      session: { sessionId: "s1", title: "线程一", triggerReason: "turn-end" },
    }),
    null,
  );
  let clickedSid = null;
  const notice = client.dispatchBrowserNotification({
    NotificationCtor: GrantedNotification,
    session: {
      sessionId: "s1",
      title: "线程一",
      triggerReason: "question",
      lastSummary: "请确认下一步策略",
    },
    onClick: (sid) => {
      clickedSid = sid;
    },
  });
  assert.ok(notice);
  assert.equal(notice.title, "📌 督办：线程一");
  assert.match(notice.opts.body, /等待确认/);
  assert.match(notice.opts.body, /请确认下一步策略/);
  notice.onclick();
  assert.equal(notice.closed, true);
  assert.equal(clickedSid, "s1");

  // 4. playGentleSoundCue 模拟 AudioContext 合成与缺省安全降级
  assert.equal(client.playGentleSoundCue(null), false);
  assert.equal(
    client.playGentleSoundCue(function BrokenCtx() {
      throw new Error("blocked");
    }),
    false,
  );

  const oscRecords = [];
  const gainRecords = [];
  class MockAudioContext {
    constructor() {
      this.currentTime = 1.0;
      this.state = "suspended";
      this.destination = { kind: "speakers" };
      this.resumed = false;
    }
    resume() {
      this.resumed = true;
      return Promise.resolve();
    }
    createOscillator() {
      const osc = {
        type: "",
        starts: [],
        stops: [],
        freqs: [],
        frequency: {
          setValueAtTime: (freq, at) => osc.freqs.push({ freq, at }),
        },
        connect: () => {},
        start: (t) => osc.starts.push(t),
        stop: (t) => osc.stops.push(t),
      };
      oscRecords.push(osc);
      return osc;
    }
    createGain() {
      const g = {
        ramps: [],
        gain: {
          setValueAtTime: () => {},
          linearRampToValueAtTime: (val, at) => g.ramps.push({ val, at }),
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
      };
      gainRecords.push(g);
      return g;
    }
  }
  assert.equal(client.playGentleSoundCue(MockAudioContext), true);
  assert.equal(oscRecords.length, 2);
  assert.equal(oscRecords[0].freqs[0].freq, 587);
  assert.equal(oscRecords[1].freqs[0].freq, 880);
  assert.equal(gainRecords[0].ramps[0].val, 0.06);
  const totalDuration = oscRecords[1].stops[0] - oscRecords[0].starts[0];
  assert.ok(totalDuration > 0 && totalDuration < 0.28, `提示音总时长应小于 0.28s，实际 ${totalDuration}`);

  // 5. createClientStore 全链路集成：非 macOS 降级通知 + 轻音 + 标题闪烁 + 精准还原原始 title
  const mockDoc = new EventEmitter();
  let currentTitle = "DeepSeek Harness 工作台";
  const titleHistory = [];
  Object.defineProperty(mockDoc, "title", {
    get: () => currentTitle,
    set: (val) => {
      currentTitle = val;
      titleHistory.push(val);
    },
  });
  mockDoc.hidden = false;
  mockDoc.addEventListener = mockDoc.on.bind(mockDoc);
  mockDoc.removeEventListener = mockDoc.off.bind(mockDoc);

  const mockWin = new EventEmitter();
  let focused = 0;
  mockWin.focus = () => {
    focused += 1;
  };
  mockWin.addEventListener = mockWin.on.bind(mockWin);
  mockWin.removeEventListener = mockWin.off.bind(mockWin);

  const openedSessions = [];
  const storeNotices = [];
  class StoreNotification {
    static permission = "granted";
    constructor(title, opts) {
      this.title = title;
      this.opts = opts;
      this.onclick = null;
      storeNotices.push(this);
    }
    close() {}
  }

  let soundCallCount = 0;
  class StoreAudioContext extends MockAudioContext {
    constructor() {
      super();
      soundCallCount += 1;
    }
  }

  let payloadIdx = 0;
  const payloads = [
    {
      version: 2,
      bridge: { supported: false, mode: "unsupported" },
      health: { bridge: null, recovery: null },
      state: {
        config: { enableWebNotification: true, enableSoundCue: true, enableNativeBridge: true },
        activeSummonedSessionId: "s-win-1",
        activeSession: {
          sessionId: "s-win-1",
          title: "Windows 跨平台线程",
          triggerReason: "turn-end",
          lastSummary: "构建完成",
        },
        pinnedSessions: [
          { sessionId: "s-win-1", title: "Windows 跨平台线程", phase: "summoned" },
        ],
        waitingSessions: [],
      },
    },
    {
      version: 3,
      bridge: { supported: false, mode: "unsupported" },
      health: { bridge: null, recovery: null },
      state: {
        config: { enableWebNotification: true, enableSoundCue: true, enableNativeBridge: true },
        activeSummonedSessionId: null,
        activeSession: null,
        pinnedSessions: [
          { sessionId: "s-win-1", title: "Windows 跨平台线程", phase: "watching" },
        ],
        waitingSessions: [],
      },
    },
    {
      version: 4,
      bridge: { supported: true, binaryMissing: false, mode: "dual" },
      health: { bridge: { circuitState: "closed" }, recovery: null },
      state: {
        config: { enableWebNotification: true, enableSoundCue: false, enableNativeBridge: true },
        activeSummonedSessionId: "s-mac-1",
        activeSession: {
          sessionId: "s-mac-1",
          title: "后台标签页线程",
          triggerReason: "approval",
          lastSummary: "等待批准",
        },
        pinnedSessions: [
          { sessionId: "s-mac-1", title: "后台标签页线程", phase: "summoned" },
        ],
        waitingSessions: [],
      },
    },
  ];

  const store = client.createClientStore(
    {
      get(key) {
        if (key === "uiWorkspace") {
          return {
            openSession(sid) {
              openedSessions.push(sid);
            },
          };
        }
        return null;
      },
    },
    {
      document: mockDoc,
      window: mockWin,
      Notification: StoreNotification,
      AudioContext: StoreAudioContext,
      titleBlinkIntervalMs: 15,
      fetch: async () => ({
        ok: true,
        json: async () => payloads[Math.min(payloadIdx++, payloads.length - 1)],
      }),
    },
  );

  try {
    await store.refresh(false);
    assert.equal(openedSessions[0], "s-win-1");
    assert.equal(storeNotices.length, 1);
    assert.equal(soundCallCount, 1);
    assert.equal(mockDoc.title, "🔔【任务完成】Windows 跨平台线程");

    // 点击桌面通知应触发 window.focus() 与 openSession()
    storeNotices[0].onclick();
    assert.equal(focused, 1);
    assert.equal(openedSessions.length, 2);
    assert.equal(openedSessions[1], "s-win-1");

    // 等待闪烁滴答，确认出现交替标题
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(titleHistory.includes("📌 督办待批 · DeepSeek Harness 工作台"));

    // 处理完毕（activeSession 清空）后，100% 精准还原原始标题
    await store.refresh(false);
    assert.equal(mockDoc.title, "DeepSeek Harness 工作台");

    // 正常 macOS 但在 document.hidden=true 时闪烁，闪烁途中 dispose() 必须 100% 还原原始标题
    mockDoc.hidden = true;
    await store.refresh(false);
    assert.equal(mockDoc.title, "🔔【等待审批】后台标签页线程");
    store.dispose();
    assert.equal(mockDoc.title, "DeepSeek Harness 工作台");
  } finally {
    store.dispose();
  }
});
