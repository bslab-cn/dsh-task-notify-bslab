/**
 * HTTP 鉴权、同源校验、请求体读取与安全响应工具模块
 */

export const MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_BODY_TIMEOUT_MS = 5000;
export const MAX_SESSION_ID_LENGTH = 200;
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function firstHeaderValue(value) {
  if (Array.isArray(value)) return value.length > 0 ? value[0] : undefined;
  return value;
}

/**
 * 同源校验（防跨站请求伪造）：
 * - 未携带 Origin（同源导航或本机脚本）放行；
 * - 沙箱跨域产生的字面量 "null" 拒绝；
 * - 放行 dsh-app:// 协议、本机回环主机名，以及与 Host 头完全一致的源。
 */
export function isAllowedOrigin(originHeader, hostHeader) {
  const origin = firstHeaderValue(originHeader);
  if (origin === undefined || origin === null) return true;
  const raw = String(origin).trim();
  if (raw === "") return true;
  if (raw.toLowerCase() === "null") return false;
  if (raw.toLowerCase().startsWith("dsh-app://")) return true;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return true;
  const host = firstHeaderValue(hostHeader);
  if (typeof host === "string" && host.trim() && parsed.host.toLowerCase() === host.trim().toLowerCase()) {
    return true;
  }
  return false;
}

/**
 * 会话编号净洁校验：禁止控制字符，去除首尾空白后长度须在 1..200 之间。
 * 合法时返回规范化后的字符串，否则返回 null。
 */
export function sanitizeSessionId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const str = String(raw);
  if (CONTROL_CHAR_PATTERN.test(str)) return null;
  const trimmed = str.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SESSION_ID_LENGTH) return null;
  return trimmed;
}

/**
 * 复用 DSH connection 鉴权器判定请求是否被拒绝。
 */
export function checkDshConnectionRejection(connection, req) {
  if (!connection) return 401;
  if (typeof connection.requestRejection === "function") {
    return connection.requestRejection(req);
  }
  if (typeof connection.admit === "function") {
    const admission = connection.admit(req);
    return admission && "rejection" in admission ? admission.rejection : undefined;
  }
  return 401;
}

/**
 * 包装路由处理函数，挂载 DSH 鉴权守卫。
 * 优先信任 DSH 0.3.0+ webServer 已鉴权透传的活跃 peer，向下兼容 0.2.x connection.admit/requestRejection。
 */
export function guardDshRouteHandler(connection, handler) {
  return (req, res, peer) => {
    const preAdmitted = Boolean(peer && typeof peer === "object" && !peer.signal?.aborted);
    if (!preAdmitted) {
      const rejection = checkDshConnectionRejection(connection, req);
      if (rejection !== undefined) {
        res.writeHead(rejection, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(rejection === 401 ? "unauthorized" : "forbidden");
        return;
      }
    }
    return handler(req, res, peer);
  };
}

/**
 * 写回 JSON 响应并禁用缓存。
 */
export function sendJson(res, statusCode, payload, extraHeaders = null) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(extraHeaders || {}),
  });
  res.end(JSON.stringify(payload));
}

/**
 * 解析请求 URL 查询参数。
 */
export function parseQueryParams(reqUrl) {
  try {
    const url = new URL(reqUrl || "/", "http://127.0.0.1");
    return url.searchParams;
  } catch {
    return new URLSearchParams();
  }
}

/**
 * 统一执行 HTTP 方法与同源校验。
 * 返回 true 表示校验通过，可以继续执行；返回 false 表示已写回 405 或 403，调用方应立即 return。
 */
export function enforceMethodAndOrigin(req, res, methodOrOptions = {}) {
  const opts =
    typeof methodOrOptions === "string"
      ? { method: methodOrOptions }
      : methodOrOptions && typeof methodOrOptions === "object"
        ? methodOrOptions
        : {};
  const allowed = opts.method ? String(opts.method).trim().toUpperCase() : "";
  const shouldCheckOrigin =
    typeof opts.checkOrigin === "boolean"
      ? opts.checkOrigin
      : allowed !== "" && allowed !== "GET" && allowed !== "HEAD";

  if (allowed) {
    const raw = req?.method;
    if (raw !== undefined && raw !== null && raw !== "") {
      const method = String(raw).trim().toUpperCase();
      if (method !== allowed) {
        sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: allowed });
        return false;
      }
    }
  }

  if (shouldCheckOrigin) {
    const headers = req?.headers && typeof req.headers === "object" ? req.headers : {};
    if (!isAllowedOrigin(headers.origin, headers.host)) {
      sendJson(res, 403, { ok: false, error: "forbidden_origin" });
      return false;
    }
  }

  return true;
}

/**
 * 将请求体读取异常映射为标准 HTTP 状态码并写回。
 */
export function sendBodyError(res, err) {
  const code = err?.message;
  if (code === "payload_too_large") {
    sendJson(res, 413, { ok: false, error: "payload_too_large" });
  } else if (code === "request_timeout") {
    sendJson(res, 408, { ok: false, error: "request_timeout" });
  } else {
    sendJson(res, 400, { ok: false, error: "invalid_json" });
  }
}

/**
 * 带大小上限与慢速读取超时看门狗的 JSON 请求体解析。
 */
export function readJsonBody(
  req,
  { timeoutMs = DEFAULT_BODY_TIMEOUT_MS, maxBytes = MAX_BODY_BYTES } = {},
) {
  const limitBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes)
    : MAX_BODY_BYTES;

  return new Promise((resolve, reject) => {
    if (req && req.body && typeof req.body === "object") {
      resolve(req.body);
      return;
    }
    if (!req || typeof req.on !== "function") {
      resolve({});
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    let watchdog = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      fn(value);
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      // 读取看门狗：防止慢速请求体长期占用连接（settle 时立即 clearTimeout）
      watchdog = setTimeout(() => {
        watchdog = null;
        settle(reject, new Error("request_timeout"));
      }, timeoutMs);
    }

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > limitBytes) {
        chunks.length = 0;
        settle(reject, new Error("payload_too_large"));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        settle(resolve, {});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settle(resolve, parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        settle(reject, new Error("invalid_json"));
      }
    });

    req.on("error", (err) => {
      settle(reject, err);
    });
  });
}
