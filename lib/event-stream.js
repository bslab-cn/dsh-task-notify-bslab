/**
 * SSE 实时事件流中心模块
 * 管理连接池上限与最老淘汰、首帧推送、200ms 节流广播及 25s 零空转心跳。
 */

/**
 * 格式化标准 SSE 事件帧。
 */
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
  if (!client || !client.onClose) return;
  const { req, res, onClose } = client;
  if (typeof req?.off === "function") req.off("close", onClose);
  else if (typeof req?.removeListener === "function") req.removeListener("close", onClose);
  if (typeof res?.off === "function") res.off("close", onClose);
  else if (typeof res?.removeListener === "function") res.removeListener("close", onClose);
  if (typeof res?.off === "function") res.off("error", onClose);
  else if (typeof res?.removeListener === "function") res.removeListener("error", onClose);
  client.onClose = null;
}

/**
 * 创建多连接 SSE 推送中心。
 */
export function createSseHub({
  maxClients = 20,
  throttleMs = 200,
  heartbeatMs = 25_000,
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

  const sseClients = new Set();
  let totalBroadcasts = 0;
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
        try {
          if (!client?.res || client.res.destroyed || client.res.writableEnded) {
            removeClient(client);
            continue;
          }
          client.res.write(": keepalive\n\n");
        } catch {
          removeClient(client);
        }
      }
    }, keepaliveMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  function removeClient(client, { endResponse = false } = {}) {
    if (!client) return;
    sseClients.delete(client);
    detachClientListeners(client);
    if (endResponse && client.res && !client.res.writableEnded && !client.res.destroyed) {
      try {
        client.res.end();
      } catch {
        // 忽略结束响应异常
      }
    }
    syncHeartbeatTimer();
  }

  function flushBroadcast() {
    if (disposed || sseClients.size === 0) return 0;
    const payload = buildPayload();
    const frame = formatSseEvent("state", payload, payload?.version);
    let delivered = 0;
    for (const client of [...sseClients]) {
      try {
        if (!client?.res || client.res.destroyed || client.res.writableEnded) {
          removeClient(client);
          continue;
        }
        client.res.write(frame);
        delivered += 1;
      } catch {
        removeClient(client);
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

    const client = { req, res, onClose: null };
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
    try {
      res.write(initialFrame);
    } catch {
      removeClient(client);
      return false;
    }
    return true;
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

  function getStats() {
    return {
      activeClients: sseClients.size,
      totalBroadcasts,
    };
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

  return {
    handleConnect,
    broadcast,
    getStats,
    closeAll,
  };
}
