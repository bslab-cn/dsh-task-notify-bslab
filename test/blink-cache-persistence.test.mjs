import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readExternalPolicy,
  readProcrastinationSignals,
  writeProcrastinationSignal,
} from "../lib/external-policy.js";
import { createPersistenceManager } from "../lib/persistence.js";

async function loadClientModule() {
  let registeredDef = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        registeredDef = def;
      },
    },
  };
  await import(`../client.js?t=${Date.now()}-${Math.random()}`);
  assert.ok(registeredDef, "client.js 应通过 window.__ModuleLoader__.load 注册模块");
  return registeredDef.factory(() => null);
}

const client = await loadClientModule();

function makeTempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("标题前缀剥离幂等且防止双重叠加", () => {
  assert.equal(client.stripFallbackTitlePrefix("会话 A"), "会话 A");
  assert.equal(client.stripFallbackTitlePrefix("📌 待处理 · 会话 A"), "会话 A");
  assert.equal(
    client.stripFallbackTitlePrefix("📌 待处理 · 📌 待处理 · 会话 A"),
    "会话 A",
  );
  assert.equal(client.stripFallbackTitlePrefix("🔔【任务完成】会话 A"), "会话 A");
  assert.equal(
    client.stripFallbackTitlePrefix("📌 待处理 · 🔔【等待审批】会话 A"),
    "会话 A",
  );
  assert.equal(
    client.stripFallbackTitlePrefix(client.stripFallbackTitlePrefix("📌 待处理 · 会话 B")),
    "会话 B",
  );
  assert.equal(
    client.formatFallbackTitle(
      "📌 待处理 · DeepSeek Harness",
      { sessionId: "s1", title: "测试", triggerReason: "completed" },
      1,
    ),
    "📌 待处理 · DeepSeek Harness",
  );
});

test("标题闪烁中途宿主更新 document.title 时实时跟随并在停止后精准还原", async () => {
  const titleHistory = [];
  let currentTitle = "旧会话标题";
  const mockDoc = {
    hidden: true,
    get title() {
      return currentTitle;
    },
    set title(val) {
      currentTitle = val;
      titleHistory.push(val);
    },
  };

  let payloadIdx = 0;
  const payloads = [
    {
      version: 1,
      instanceId: "inst-blink",
      bridge: { supported: true, accessibilityTrusted: true },
      health: { bridge: { circuitState: "closed" } },
      state: {
        config: { enableNativeBridge: true },
        activeSummonedSessionId: "s-1",
        activeSession: {
          sessionId: "s-1",
          title: "后台关注线程",
          phase: "summoned",
          triggerReason: "approval",
        },
        pinnedSessions: [{ sessionId: "s-1", title: "后台关注线程", phase: "summoned" }],
        waitingSessions: [],
      },
    },
    {
      version: 2,
      instanceId: "inst-blink",
      bridge: { supported: true, accessibilityTrusted: true },
      health: { bridge: { circuitState: "closed" } },
      state: {
        config: { enableNativeBridge: true },
        activeSummonedSessionId: null,
        activeSession: null,
        pinnedSessions: [],
        waitingSessions: [],
      },
    },
  ];

  const store = client.createClientStore(
    { get: () => null },
    {
      document: mockDoc,
      window: { focus() {} },
      Notification: null,
      AudioContext: null,
      titleBlinkIntervalMs: 20,
      fetch: async () => ({
        ok: true,
        json: async () => payloads[Math.min(payloadIdx++, payloads.length - 1)],
      }),
    },
  );

  try {
    await store.refresh(false);
    assert.equal(mockDoc.title, "🔔【等待审批】后台关注线程");

    // 模拟用户在闪烁期间切换到新会话，宿主更新了 document.title
    mockDoc.title = "新会话标题";
    await new Promise((r) => setTimeout(r, 35));
    assert.ok(
      titleHistory.includes("📌 待处理 · 新会话标题"),
      `应实时跟随新标题闪烁，实际记录: ${JSON.stringify(titleHistory)}`,
    );
    assert.equal(
      titleHistory.includes("📌 待处理 · 旧会话标题"),
      false,
      "不应再把旧标题写回页面",
    );

    // 再次模拟宿主切到第三个带残留前缀的会话，然后停止闪烁
    mockDoc.title = "📌 待处理 · 第三会话标题";
    await store.refresh(false);
    assert.equal(mockDoc.title, "第三会话标题");

    // 验证闪烁中途直接 dispose() 也会跟随最新宿主标题而非旧标题
    payloadIdx = 0;
    payloads[0] = {
      ...payloads[0],
      version: 3,
      state: { ...payloads[0].state },
    };
    await store.refresh(false);
    mockDoc.title = "最终会话标题";
    store.dispose();
    assert.equal(mockDoc.title, "最终会话标题");
  } finally {
    store.dispose();
  }
});

test("外部策略与拖延信号读取在签名未变时零重读命中缓存，删除或变更即失效，兼容自定义 readFile 桩", () => {
  const dir = makeTempDir("dsh-fs-policy-cache-");
  try {
    const policyFile = path.join(dir, "policy.json");
    const signalFile = path.join(dir, "signals.json");

    // 1. 通过 readFile/stat 桩验证外部策略签名未变时零重读、变更及删除时即时失效
    let policyExists = true;
    let policyMtime = 1000;
    let policyContent = JSON.stringify({
      version: 1,
      defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 20, blockWhenHigherActive: false },
      rules: [{ cwdPrefix: "/work/p1", autoPin: true, priority: 70, tag: "a" }],
    });
    let policyReadCalls = 0;
    const policyStat = () => {
      if (!policyExists) throw new Error("ENOENT");
      return { isFile: () => true, mtimeMs: policyMtime, size: policyContent.length };
    };
    const policyRead = () => {
      policyReadCalls += 1;
      return policyContent;
    };

    const p1 = readExternalPolicy(policyFile, { stat: policyStat, readFile: policyRead });
    const p2 = readExternalPolicy(policyFile, { stat: policyStat, readFile: policyRead });
    assert.equal(p1, p2);
    assert.equal(policyReadCalls, 1);

    // 变更 mtimeMs 后重读
    policyMtime = 2000;
    policyContent = JSON.stringify({
      version: 1,
      defaultBehavior: { autoPin: false, suppressAutoPin: false, priority: 20, blockWhenHigherActive: false },
      rules: [{ cwdPrefix: "/work/p2", autoPin: true, priority: 85, tag: "b" }],
    });
    const p3 = readExternalPolicy(policyFile, { stat: policyStat, readFile: policyRead });
    assert.notEqual(p3, p1);
    assert.equal(policyReadCalls, 2);
    assert.equal(p3.rules[0].tag, "b");

    // 删除后失效，重建（即使同 mtimeMs 和同 size）仍会重读
    policyExists = false;
    assert.deepEqual(
      readExternalPolicy(policyFile, { stat: policyStat, readFile: policyRead }).rules,
      [],
    );
    policyExists = true;
    const p4 = readExternalPolicy(policyFile, { stat: policyStat, readFile: policyRead });
    assert.equal(policyReadCalls, 3);
    assert.equal(p4.rules[0].tag, "b");

    // 2. 仅传自定义 readFile 而无 stat 时保持兼容，每次直接调用桩
    let stubOnlyCalls = 0;
    const stubOnlyRead = () => {
      stubOnlyCalls += 1;
      return policyContent;
    };
    assert.equal(readExternalPolicy(policyFile, { readFile: stubOnlyRead }).rules[0].tag, "b");
    assert.equal(readExternalPolicy(policyFile, { readFile: stubOnlyRead }).rules[0].tag, "b");
    assert.equal(stubOnlyCalls, 2);

    // 3. 拖延信号读取同样支持签名缓存与返回浅拷贝防污染
    let sigContent = JSON.stringify({
      version: 1,
      updatedAt: "2026-12-25T00:00:00.000Z",
      byCwd: { "/work/a": { count: 2, lastSnoozedAt: "2026-12-25T00:00:00.000Z", title: "甲" } },
    });
    let sigMtime = 1000;
    let sigReadCalls = 0;
    const sigStat = () => ({ isFile: () => true, mtimeMs: sigMtime, size: sigContent.length });
    const sigRead = () => {
      sigReadCalls += 1;
      return sigContent;
    };

    const s1 = readProcrastinationSignals(signalFile, { stat: sigStat, readFile: sigRead });
    s1.byCwd["/work/hack"] = { count: 99, lastSnoozedAt: "", title: "污" };
    const s2 = readProcrastinationSignals(signalFile, { stat: sigStat, readFile: sigRead });
    assert.equal(sigReadCalls, 1);
    assert.equal(s2.byCwd["/work/hack"], undefined);
    assert.equal(s2.byCwd["/work/a"].count, 2);

    sigMtime = 3000;
    sigContent = JSON.stringify({
      version: 1,
      updatedAt: "2026-12-25T00:05:00.000Z",
      byCwd: { "/work/a": { count: 5, lastSnoozedAt: "2026-12-25T00:05:00.000Z", title: "甲" } },
    });
    assert.equal(
      readProcrastinationSignals(signalFile, { stat: sigStat, readFile: sigRead }).byCwd["/work/a"].count,
      5,
    );
    assert.equal(sigReadCalls, 2);

    // 4. 真实文件写入拖延信号后立即可读且无临时文件残留
    assert.equal(
      writeProcrastinationSignal(signalFile, { cwd: "/work/real", count: 4, title: "实写" }),
      true,
    );
    assert.equal(readProcrastinationSignals(signalFile).byCwd["/work/real"].count, 4);
    const tNext = new Date(Date.now() + 4000);
    writeFileSync(
      signalFile,
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-25T00:10:00.000Z",
        byCwd: { "/work/ext": { count: 7, lastSnoozedAt: "2026-12-25T00:10:00.000Z", title: "外改" } },
      }),
    );
    utimesSync(signalFile, tNext, tNext);
    assert.equal(readProcrastinationSignals(signalFile).byCwd["/work/ext"].count, 7);
    assert.equal(readdirSync(dir).some((f) => f.endsWith(".tmp")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistence 异步原子合并写入串行不丢最新状态，同步屏障与 dispose 安全收尾", async () => {
  const dir = makeTempDir("dsh-fs-async-persist-");
  try {
    const stateFile = path.join(dir, "state.json");
    let seq = 0;
    const pm = createPersistenceManager({
      stateFile,
      persistDebounceMs: 25,
      urgentPersistDelayMs: 10,
      serializeFn: () => JSON.stringify({ seq }),
    });

    // 1. 并发触发多次异步落盘，应串行合并且最终磁盘值等于最新状态
    seq = 1;
    const p1 = pm.flushPersistAsync();
    seq = 2;
    const p2 = pm.flushPersistAsync();
    seq = 3;
    const p3 = pm.flushPersistAsync();
    seq = 4;
    const p4 = pm.flushPersistAsync();
    await Promise.all([p1, p2, p3, p4]);

    assert.equal(existsSync(stateFile), true);
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).seq, 4);
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    assert.equal(pm.getStats().dirty, false);
    assert.equal(pm.getStats().inFlight, false);
    assert.ok(pm.getStats().writeCount <= 2, `并发写应合并为 <= 2 次，实际 ${pm.getStats().writeCount}`);
    assert.equal(readdirSync(dir).some((f) => f.includes(".tmp.")), false);

    // 2. 防抖定时器在默认文件系统下走异步落盘，不丢失最新状态
    seq = 5;
    assert.equal(pm.schedulePersist({ urgent: false }), true);
    seq = 6;
    assert.equal(pm.schedulePersist({ urgent: true }), true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).seq, 6);
    assert.equal(pm.getStats().dirty, false);

    // 3. 在途异步写入期间调用 flushPersistSync() 应同步抢占屏障并保住最新状态
    seq = 7;
    const inFlight = pm.flushPersistAsync();
    seq = 8;
    assert.equal(pm.flushPersistSync(), true);
    await inFlight;
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).seq, 8);
    assert.equal(readdirSync(dir).some((f) => f.includes(".tmp.")), false);

    // 4. 在途异步写入期间 dispose() 应安全中止且不遗留临时文件
    seq = 9;
    const trailing = pm.flushPersistAsync();
    pm.dispose();
    await trailing;
    assert.equal(pm.schedulePersist({ urgent: true }), false);
    assert.equal(readdirSync(dir).some((f) => f.includes(".tmp.")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
