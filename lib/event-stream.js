/**
 * SSE 实时事件流中心模块
 * 管理连接池上限与最老淘汰、首帧推送、200ms 节流广播、25s 零空转心跳及慢客户端背压控制。
 */

const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;

export function formatSseEvent(eventName, payload, id) {
  const lines = [];
  if (id !== undefined && id !== null) {
    lines.push(`id: ${id}`);
  }
  if (eventName) {
    lines.push(`event: ${eventName}`);
  }
  lines.push(`data: ${JSON.stringify(payload)}`);
  return `${lines.join("\n")}\n\n`;
}

function detachClientListeners(client) {
  if (!client) return;
  const { req, res, onClose, onDrain } = client;
  if (onClose) {
    if (typeof req?.off === "function") req.off("close", onClose);
    else if (typeof req?.removeListener === "function") req.removeListener("close", onClose);
    if (typeof res?.off === "function") res.off("close", onClose);
    else if (typeof res?.removeListener === "function") res.removeListener("close", onClose);
    if (typeof res?.off === "function") res.off("error", onClose);
    else if (typeof res?.removeListener === "function") res.removeListener("error", onClose);
    client.onClose = null;
  }
  if (onDrain) {
    if (typeof res?.off === "function") res.off("drain", onDrain);
    else if (typeof res?.removeListener === "function") res.removeListener("drain", onDrain);
    client.onDrain = null;
  }
  if (client.drainTimer !== null && client.drainTimer !== undefined) {
    clearTimeout(client.drainTimer);
    client.drainTimer = null;
  }
}

export function createSseHub({
  maxClients = 20,
  throttleMs = 200,
  heartbeatMs = 25_000,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  buildPayload = () => ({}),
} = {}) {
  const clientLimit = Number.isFinite(Number(maxClients))
    ? Math.max(1, Math.floor(Number(maxClients)))
    : 20;
  const broadcastThrottleMs = Number.isFinite(Number(throttleMs))
    ? Math.max(0, Number(throttleMs))
    : 200;
  const keepaliveMs = Number.isFinite(Number(heartbeatMs))
    ? Math.max(10, Number(heartbeatMs))
    : 25_000;
  const maxDrainWaitMs = Number.isFinite(Number(drainTimeoutMs))
    ? Math.max(20, Number(drainTimeoutMs))
    : DEFAULT_DRAIN_TIMEOUT_MS;

  const sseClients = new Set();
  let totalBroadcasts = 0;
  let droppedSlowClients = 0;
  let heartbeatTimer = null;
  let broadcastTimer = null;
  let disposed = false;

  function syncHeartbeatTimer() {
    if (disposed || sseClients.size === 0) {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      return;
    }
    if (heartbeatTimer !== null) return;
    heartbeatTimer = setInterval(() => {
      if (disposed || sseClients.size === 0) {
        syncHeartbeatTimer();
        return;
      }
      for (const client of [...sseClients]) {
        if (!client?.res || client.res.destroyed || client.res.writableEnded) {
          removeClient(client);
          continue;
        }
        // 背压暂停期间跳过心跳，不堆积无意义数据
        if (client.draining) continue;
        writeWithBackpressure(client, ": keepalive\n\n", { coalesceOnDrain: false });
      }
    }, keepaliveMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  function removeClient(client, { endResponse = false, destroyResponse = false } = {}) {
    if (!client) return;
    sseClients.delete(client);
    detachClientListeners(client);
    client.pendingFrame = null;
    client.draining = false;
    if (destroyResponse && client.res) {
      // 慢客户端背压超时必须主动销毁响应与底层 socket，防止滞留缓冲长期占用内存
      try {
        if (typeof client.res.destroy === "function" && !client.res.destroyed) {
          client.res.destroy();
        } else if (!client.res.writableEnded && typeof client.res.end === "function") {
          client.res.end();
        }
      } catch {
        // 忽略销毁响应异常
      }
      try {
        if (client.res.socket && typeof client.res.socket.destroy === "function" && !client.res.socket.destroyed) {
          client.res.socket.destroy();
        }
      } catch {
        // 忽略销毁底层流异常
      }
    } else if (endResponse && client.res && !client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end();
      } catch {
        // 忽略结束响应异常
      }
    }
    syncHeartbeatTimer();
  }

  function enterBackpressure(client) {
    client.draining = true;
    if (client.drainTimer !== null) return;

    const onDrain = () => {
      if (client.drainTimer !== null) {
        clearTimeout(client.drainTimer);
        client.drainTimer = null;
      }
      client.onDrain = null;
      client.draining = false;
      if (disposed || !sseClients.has(client)) return;
      if (client.pendingFrame) {
        const nextFrame = client.pendingFrame;
        client.pendingFrame = null;
        writeWithBackpressure(client, nextFrame, { coalesceOnDrain: true });
      }
    };
    client.onDrain = onDrain;
    if (typeof client.res?.once === "function") {
      client.res.once("drain", onDrain);
    }

    client.drainTimer = setTimeout(() => {
      client.drainTimer = null;
      if (sseClients.has(client) && client.draining) {
        droppedSlowClients += 1;
        removeClient(client, { destroyResponse: true });
      }
    }, maxDrainWaitMs);
    if (typeof client.drainTimer.unref === "function") {
      client.drainTimer.unref();
    }
  }

  function writeWithBackpressure(client, frame, { coalesceOnDrain = true } = {}) {
    if (!client?.res || client.res.destroyed || client.res.writableEnded) {
      removeClient(client);
      return false;
    }
    if (client.draining) {
      // 每个慢客户端最多仅覆盖保留最新一份状态快照，防止发送缓冲区无限增长
      if (coalesceOnDrain) {
        client.pendingFrame = frame;
      }
      return true;
    }
    try {
      const ok = client.res.write(frame);
      if (ok === false) {
        enterBackpressure(client);
      }
      return true;
    } catch {
      removeClient(client);
      return false;
    }
  }

  function flushBroadcast() {
    if (disposed || sseClients.size === 0) return 0;
    const payload = buildPayload();
    const frame = formatSseEvent("state", payload, payload?.version);
    let delivered = 0;
    for (const client of [...sseClients]) {
      if (writeWithBackpressure(client, frame, { coalesceOnDrain: true })) {
        delivered += 1;
      }
    }
    if (delivered > 0) {
      totalBroadcasts += 1;
    }
    return delivered;
  }

  function handleConnect(req, res) {
    if (disposed || req?.destroyed || res?.destroyed || res?.writableEnded) {
      if (res && !res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(503, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end("service unavailable");
      }
      return false;
    }

    while (sseClients.size >= clientLimit) {
      const oldest = sseClients.values().next().value;
      if (!oldest) break;
      removeClient(oldest, { endResponse: true });
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }

    const client = {
      req,
      res,
      onClose: null,
      onDrain: null,
      drainTimer: null,
      draining: false,
      pendingFrame: null,
    };
    const onClose = () => {
      removeClient(client);
    };
    client.onClose = onClose;
    if (typeof req?.on === "function") req.on("close", onClose);
    if (typeof res?.on === "function") {
      res.on("close", onClose);
      res.on("error", onClose);
    }
    sseClients.add(client);
    syncHeartbeatTimer();

    const initialPayload = buildPayload();
    const initialFrame = formatSseEvent("state", initialPayload, initialPayload?.version);
    return writeWithBackpressure(client, initialFrame, { coalesceOnDrain: true });
  }

  function broadcast({ immediate = false } = {}) {
    if (disposed) return false;
    if (sseClients.size === 0) {
      if (broadcastTimer !== null) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      return false;
    }
    if (immediate || broadcastThrottleMs === 0) {
      if (broadcastTimer !== null) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      return flushBroadcast() > 0;
    }
    if (broadcastTimer !== null) {
      return true;
    }
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (!disposed) {
        flushBroadcast();
      }
    }, broadcastThrottleMs);
    if (typeof broadcastTimer.unref === "function") {
      broadcastTimer.unref();
    }
    return true;
  }

  function closeAll() {
    disposed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (broadcastTimer !== null) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    for (const client of [...sseClients]) {
      removeClient(client, { endResponse: true });
    }
    sseClients.clear();
  }

  function getStats() {
    let drainingClients = 0;
    for (const c of sseClients) {
      if (c.draining) drainingClients += 1;
    }
    return {
      activeClients: sseClients.size,
      totalBroadcasts,
      drainingClients,
      droppedSlowClients,
    };
  }

  return {
    handleConnect,
    broadcast,
    flushBroadcast,
    closeAll,
    getStats,
  };
}
