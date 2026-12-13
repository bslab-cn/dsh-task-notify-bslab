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

const PURE_RECORDER_KEYWORDS = ["obsproject", "com.loom", "loom.desktop", "screenflow", "camtasia"];
const IM_SHARING_KEYWORDS = ["feishu", "lark", "dingtalk", "wework", "wxwork", "飞书", "钉钉", "企业微信"];

function isPureRecorder(app) {
  if (!app || typeof app !== "object") return false;
  const bid = typeof app.bundleId === "string" ? app.bundleId.toLowerCase() : "";
  const name = typeof app.name === "string" ? app.name.toLowerCase() : "";
  if (PURE_RECORDER_KEYWORDS.some((kw) => (bid && bid.includes(kw)) || (name && name.includes(kw)))) {
    return true;
  }
  return /\bobs\b/.test(name) || /\bloom\b/.test(name) || bid.includes("loom");
}

function isImSharingOverlay(app) {
  if (!app || typeof app !== "object") return false;
  if (app.hasFloatingOverlay !== true && app.hasMeetingHelper !== true) return false;
  const bid = typeof app.bundleId === "string" ? app.bundleId.toLowerCase() : "";
  const name = typeof app.name === "string" ? app.name.toLowerCase() : "";
  return IM_SHARING_KEYWORDS.some((kw) => (bid && bid.includes(kw)) || (name && name.includes(kw)));
}

function hasExtendedWindowFeatures(app) {
  if (!app || typeof app !== "object") return false;
  return (
    typeof app.onScreenWindowCount === "number" ||
    typeof app.hasFloatingOverlay === "boolean" ||
    typeof app.isHidden === "boolean" ||
    typeof app.hasMeetingHelper === "boolean"
  );
}

function isMeetingAppActive(app) {
  if (!hasExtendedWindowFeatures(app)) return true;
  if (app.isFrontmost === true) return true;
  if (app.hasFloatingOverlay === true) return true;
  if (app.hasMeetingHelper === true) return true;
  if (isPureRecorder(app)) return true;
  const winCount =
    typeof app.onScreenWindowCount === "number" && Number.isFinite(app.onScreenWindowCount)
      ? app.onScreenWindowCount
      : 0;
  return app.isHidden !== true && winCount >= 2;
}

function blocked(blockedReason, detail) {
  return { allowed: false, blockedReason, detail };
}

/**
 * 综合判定当前场景是否允许呈报。
 * @param {{ scene?: any, config?: any, now?: number | Date, probeFailed?: boolean, bypassNonLockGuards?: boolean }} input
 */
export function evaluateSceneGuard({
  scene,
  config,
  now,
  probeFailed = false,
  bypassNonLockGuards = false,
} = {}) {
  const cfg = config && typeof config === "object" ? config : {};
  const sc = scene && typeof scene === "object" ? scene : null;
  const bypass = bypassNonLockGuards === true;

  if (
    probeFailed &&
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

    if (!bypass && cfg.avoidWhenFullscreen !== false && sc.frontmostIsFullscreen) {
      return blocked(
        "fullscreen_app",
        `主屏正在全屏运行《${displayAppName(sc.frontmostApp)}》，已防社死暂缓`,
      );
    }

    if (!bypass && cfg.avoidMeetingApps !== false) {
      const patterns = normalizePatterns(cfg.blockedAppPatterns);
      const meetingList = Array.isArray(sc.runningMeetingApps)
        ? sc.runningMeetingApps
        : Array.isArray(sc.runningAppHints)
          ? sc.runningAppHints
          : [];
      const frontHit =
        sc.frontmostApp && appMatchesPatterns(sc.frontmostApp, patterns) ? sc.frontmostApp : null;
      const runningHit =
        frontHit ||
        meetingList.find(
          (app) =>
            (appMatchesPatterns(app, patterns) || (patterns.length > 0 && isImSharingOverlay(app))) &&
            isMeetingAppActive(app),
        );
      if (runningHit) {
        return blocked(
          "meeting_app",
          `检测到会议或录屏软件《${displayAppName(runningHit)}》，已防社死暂缓`,
        );
      }
    }
  }

  if (
    !bypass &&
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
