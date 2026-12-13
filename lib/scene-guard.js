/**
 * 防社死场景守卫引擎（纯逻辑模块，无外部副作用）
 * 根据原生探针返回的场景快照与用户配置，判定当前是否允许把督办线程弹至主屏。
 * 判定优先级：锁屏/屏保 > 系统认证弹窗 > 全屏独占应用 > 会议/录屏软件 > 免打扰时段。
 */

export const DEFAULT_BLOCKED_APP_PATTERNS = Object.freeze([
  "us.zoom.xos",
  "com.tencent.meeting",
  "wemeet",
  "com.microsoft.teams",
  "com.cisco.webex",
  "com.obsproject.obs-studio",
  "com.loom.desktop",
  "com.apple.facetime",
]);

const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * 严格解析 "HH:MM"（00:00 ～ 23:59），返回当日分钟数；非法返回 null。
 */
export function parseQuietTimeToMinutes(hhmm) {
  if (typeof hhmm !== "string") return null;
  const match = HHMM_PATTERN.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function resolveLocalMinutes(nowDateOrMs) {
  let date;
  if (nowDateOrMs instanceof Date) {
    date = nowDateOrMs;
  } else if (typeof nowDateOrMs === "number" && Number.isFinite(nowDateOrMs)) {
    date = new Date(nowDateOrMs);
  } else {
    date = new Date();
  }
  const t = date.getTime();
  if (!Number.isFinite(t)) return null;
  return date.getHours() * 60 + date.getMinutes();
}

/**
 * 判断当前时刻是否处于免打扰时段。
 * - 当日时段（start < end）：左闭右开 [start, end)
 * - 跨午夜时段（start > end）：cur >= start || cur < end
 * - start === end 或任一非法：返回 false
 */
export function isInQuietHours(startStr, endStr, nowDateOrMs) {
  const start = parseQuietTimeToMinutes(startStr);
  const end = parseQuietTimeToMinutes(endStr);
  if (start === null || end === null || start === end) return false;
  const cur = resolveLocalMinutes(nowDateOrMs);
  if (cur === null) return false;
  if (start < end) {
    return cur >= start && cur < end;
  }
  return cur >= start || cur < end;
}

function normalizePatterns(patterns) {
  const source = Array.isArray(patterns) ? patterns : DEFAULT_BLOCKED_APP_PATTERNS;
  const out = [];
  for (const item of source) {
    if (typeof item !== "string") continue;
    const p = item.trim().toLowerCase();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

function appMatchesPatterns(app, patterns) {
  if (!app || typeof app !== "object" || patterns.length === 0) return false;
  const bid = typeof app.bundleId === "string" ? app.bundleId.toLowerCase() : "";
  const name = typeof app.name === "string" ? app.name.toLowerCase() : "";
  if (!bid && !name) return false;
  return patterns.some((p) => (bid && bid.includes(p)) || (name && name.includes(p)));
}

function displayAppName(app) {
  if (!app || typeof app !== "object") return "未知应用";
  const name = typeof app.name === "string" ? app.name.trim() : "";
  if (name) return name;
  const bid = typeof app.bundleId === "string" ? app.bundleId.trim() : "";
  return bid || "未知应用";
}

function blocked(blockedReason, detail) {
  return { allowed: false, blockedReason, detail };
}

/**
 * 综合判定当前场景是否允许呈报。
 * @param {{ scene?: any, config?: any, now?: number | Date }} input
 */
export function evaluateSceneGuard({ scene, config, now, probeFailed = false } = {}) {
  const cfg = config && typeof config === "object" ? config : {};
  const sc = scene && typeof scene === "object" ? scene : null;

  if (
    probeFailed &&
    !sc &&
    (cfg.avoidWhenLocked !== false ||
      cfg.avoidWhenFullscreen !== false ||
      cfg.avoidMeetingApps !== false)
  ) {
    return blocked("probe_failed", "原生场景探针暂不可用，为防社死已保守暂缓");
  }

  if (sc) {
    if (cfg.avoidWhenLocked !== false && (sc.screenLocked || sc.screensaverActive)) {
      return blocked("screen_locked", "系统处于锁屏或屏保状态，已静默暂缓");
    }

    if (cfg.avoidWhenLocked !== false && sc.frontmostIsSystemAgent) {
      return blocked("system_dialog", "检测到系统安全认证或系统浮窗，已暂缓避免打断");
    }

    if (cfg.avoidWhenFullscreen !== false && sc.frontmostIsFullscreen) {
      return blocked(
        "fullscreen_app",
        `主屏正在全屏运行《${displayAppName(sc.frontmostApp)}》，已防社死暂缓`,
      );
    }

    if (cfg.avoidMeetingApps !== false) {
      const patterns = normalizePatterns(cfg.blockedAppPatterns);
      const candidates = [];
      if (sc.frontmostApp) candidates.push(sc.frontmostApp);
      const meetingList = Array.isArray(sc.runningMeetingApps)
        ? sc.runningMeetingApps
        : Array.isArray(sc.runningAppHints)
          ? sc.runningAppHints
          : [];
      candidates.push(...meetingList);
      const hit = candidates.find((app) => appMatchesPatterns(app, patterns));
      if (hit) {
        return blocked(
          "meeting_app",
          `检测到会议或录屏软件《${displayAppName(hit)}》，已防社死暂缓`,
        );
      }
    }
  }

  if (
    cfg.quietHoursEnabled === true &&
    isInQuietHours(cfg.quietHoursStart, cfg.quietHoursEnd, now)
  ) {
    return blocked(
      "quiet_hours",
      `处于免打扰时段（${cfg.quietHoursStart}–${cfg.quietHoursEnd}），已静默暂缓`,
    );
  }

  return { allowed: true, blockedReason: null, detail: "场景安全，可正常呈报" };
}
