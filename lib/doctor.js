/**
 * 脱敏一键健康体检诊断与中文 Markdown 报告生成模块
 * 用于 /plugins/focus-summon/doctor 路由及 /focus doctor、/focus stats 命令。
 */

import os from "node:os";

const SCHEDULER_MODE_LABELS = Object.freeze({
  off: "零空转待机 (off)",
  waiting: "停手缓冲检测 (waiting)",
  snoozed: "缓刑倒计时 (snoozed)",
  reconcile: "物理窗口对账 (reconcile)",
});

const SCENE_REASON_LABELS = Object.freeze({
  screen_locked: "锁屏/屏保",
  system_dialog: "系统认证弹窗",
  fullscreen_app: "全屏应用",
  meeting_app: "会议/录屏软件",
  quiet_hours: "免打扰时段",
});

const STATUS_ICON = Object.freeze({
  pass: "✅",
  warn: "⚠️",
  fail: "❌",
});

const OVERALL_LABELS = Object.freeze({
  healthy: "🟢 健康 (healthy)",
  degraded: "🟡 降级运行 (degraded)",
  unhealthy: "🔴 存在异常 (unhealthy)",
});

/**
 * 脱敏折叠本地路径中的用户主目录及用户名（如 /Users/<name>/ -> ~/），便于直接贴到 Issue 排障。
 */
export function redactSensitivePath(input) {
  if (typeof input !== "string" || !input) return "";
  let out = input;

  try {
    const home = os.homedir();
    if (home && home.length > 1 && home !== "/") {
      const normalizedHome = home.replace(/[\\\/]+$/, "");
      if (normalizedHome) {
        out = out.split(normalizedHome).join("~");
      }
    }
  } catch {
    // 忽略获取用户目录异常
  }

  out = out.replace(/\/Users\/[^/\s"'`]+(?=\/|$|\s|["'`])/g, "~");
  out = out.replace(/\/home\/[^/\s"'`]+(?=\/|$|\s|["'`])/g, "~");
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+(?=\\|$|\s|["'`])/gi, "~");
  return out;
}

function formatDurationReadable(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return "暂无样本";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} 毫秒`;
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) {
    return `${totalSec} 秒`;
  }
  const totalMin = Math.floor(totalSec / 60);
  const remainSec = totalSec % 60;
  if (totalMin < 60) {
    return remainSec > 0 ? `${totalMin} 分 ${remainSec} 秒` : `${totalMin} 分钟`;
  }
  const hours = Math.floor(totalMin / 60);
  const remainMin = totalMin % 60;
  return remainMin > 0 ? `${hours} 小时 ${remainMin} 分` : `${hours} 小时`;
}

function sanitizeCheck(check) {
  return {
    id: check.id,
    name: check.name,
    status: check.status,
    summary: redactSensitivePath(check.summary || ""),
    detail: redactSensitivePath(check.detail || ""),
    fixHint: check.fixHint ? redactSensitivePath(check.fixHint) : null,
  };
}

function sanitizeMetricsForDoctor(metrics) {
  if (!metrics || typeof metrics !== "object") return null;
  // 严格字段级白名单脱敏：禁止对外部对象做对象展开，绝不暴露 sessionId、标题、路径或任何注入敏感字段
  const rawTotals = metrics.totals && typeof metrics.totals === "object" ? metrics.totals : null;
  const totals = rawTotals
    ? {
        pinned: Number(rawTotals.pinned) || 0,
        summoned: Number(rawTotals.summoned) || 0,
        summonedAutoMoved: Number(rawTotals.summonedAutoMoved) || 0,
        summonedAlreadyOnPrimary: Number(rawTotals.summonedAlreadyOnPrimary) || 0,
        archived: Number(rawTotals.archived) || 0,
        returnedAuto: Number(rawTotals.returnedAuto) || 0,
        snoozed: Number(rawTotals.snoozed) || 0,
        deferredByScene: Number(rawTotals.deferredByScene) || 0,
      }
    : null;
  const rawDeferred =
    metrics.deferredByReason && typeof metrics.deferredByReason === "object"
      ? metrics.deferredByReason
      : null;
  const deferredByReason = rawDeferred
    ? {
        screen_locked: Number(rawDeferred.screen_locked) || 0,
        system_dialog: Number(rawDeferred.system_dialog) || 0,
        fullscreen_app: Number(rawDeferred.fullscreen_app) || 0,
        meeting_app: Number(rawDeferred.meeting_app) || 0,
        quiet_hours: Number(rawDeferred.quiet_hours) || 0,
        probe_failed: Number(rawDeferred.probe_failed) || 0,
      }
    : null;
  const last7Days = Array.isArray(metrics.last7Days)
    ? metrics.last7Days.map((d) => ({
        date: String(d?.date || ""),
        summoned: Number(d?.summoned) || 0,
        archived: Number(d?.archived) || 0,
        snoozed: Number(d?.snoozed) || 0,
        deferred: Number(d?.deferred) || 0,
      }))
    : [];
  return {
    totals,
    archiveRate: typeof metrics.archiveRate === "number" ? metrics.archiveRate : 0,
    avgResponseMs: typeof metrics.avgResponseMs === "number" ? metrics.avgResponseMs : 0,
    medianResponseMs: typeof metrics.medianResponseMs === "number" ? metrics.medianResponseMs : 0,
    deferredByReason,
    last7Days,
    topSnoozedCount: Array.isArray(metrics.topSnoozedSessions)
      ? metrics.topSnoozedSessions.length
      : 0,
  };
}

/**
 * 执行 7 项结构化健康体检并生成脱敏诊断报告。
 */
export function buildDoctorReport({
  platform = process.platform,
  snapshot = null,
  bridge = null,
  hud = null,
  health = null,
  persistenceStats = null,
  sseStats = null,
  metrics = null,
  schedulerMode = "off",
  sceneGuard = null,
  now = Date.now(),
} = {}) {
  const cfg = snapshot && typeof snapshot === "object" && snapshot.config ? snapshot.config : {};
  const bridgeHealth = health && typeof health === "object" ? health.bridge : null;
  const recovery = health && typeof health === "object" ? health.recovery : null;

  // 1. 原生窗口调度桥
  let nativeBridgeCheck;
  if (cfg.enableNativeBridge === false || bridge?.disabled === true) {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "warn",
      summary: "已关闭原生窗口调度桥，当前使用纯前端轻提醒",
      detail: "enableNativeBridge=false",
      fixHint: "如需双屏物理窗口调度，请在设置面板启用原生窗口调度桥",
    };
  } else if (platform !== "darwin") {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "warn",
      summary: `当前平台（${platform}）不支持 macOS 原生窗口调度，已优雅降级为前端提醒`,
      detail: "跨平台模式：通过标签页标题闪烁、桌面通知与可选轻音提醒",
      fixHint: null,
    };
  } else if (bridge?.binaryMissing === true || bridge?.error === "bridge_binary_missing") {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "fail",
      summary: "未找到 macOS 原生窗口调度桥可执行文件",
      detail: bridge?.message || "missing macos-window-bridge binary",
      fixHint: "请在插件目录运行 npm run build:bridge 编译原生调度桥",
    };
  } else if (bridgeHealth?.circuitState === "open") {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "fail",
      summary: `原生调度桥已触发熔断（连续异常 ${bridgeHealth.consecutiveFailures || 0} 次）`,
      detail: bridgeHealth.lastError?.message || bridgeHealth.lastError?.code || "bridge_circuit_open",
      fixHint: "可在「设置 → 通用 → 防烂尾」点击「立即恢复调度桥」或检查权限后重试",
    };
  } else if (
    bridge &&
    bridge.ok === false &&
    ["bridge_timeout", "bridge_exec_failed", "invalid_bridge_output", "bridge_exception"].includes(
      bridge.error,
    )
  ) {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "fail",
      summary: `原生调度桥执行异常（${bridge.error}）`,
      detail: bridge.message || "",
      fixHint: "请运行 npm run build:bridge 重新编译并重启 DSH",
    };
  } else if (!bridge) {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "warn",
      summary: "尚未探测到原生调度桥状态",
      detail: "bridge status not yet cached",
      fixHint: "请稍后刷新状态或重试诊断",
    };
  } else {
    nativeBridgeCheck = {
      id: "native-bridge",
      name: "原生窗口调度桥",
      status: "pass",
      summary: "原生窗口调度桥运行正常",
      detail: `累计调用 ${bridgeHealth?.totalCalls ?? 0} 次，失败 ${bridgeHealth?.totalFailures ?? 0} 次`,
      fixHint: null,
    };
  }

  // 2. macOS 辅助功能权限
  let accessibilityCheck;
  if (platform !== "darwin") {
    accessibilityCheck = {
      id: "accessibility",
      name: "macOS 辅助功能权限",
      status: "pass",
      summary: "非 macOS 平台，无需辅助功能权限（已跳过）",
      detail: `platform=${platform}`,
      fixHint: null,
    };
  } else if (cfg.enableNativeBridge === false || bridge?.disabled === true) {
    accessibilityCheck = {
      id: "accessibility",
      name: "macOS 辅助功能权限",
      status: "pass",
      summary: "已关闭原生调度桥，跳过辅助功能权限检查",
      detail: "",
      fixHint: null,
    };
  } else if (bridge?.accessibilityTrusted === true) {
    accessibilityCheck = {
      id: "accessibility",
      name: "macOS 辅助功能权限",
      status: "pass",
      summary: "辅助功能权限已授权",
      detail: "AXIsProcessTrusted=true",
      fixHint: null,
    };
  } else if (bridge?.accessibilityTrusted === false) {
    accessibilityCheck = {
      id: "accessibility",
      name: "macOS 辅助功能权限",
      status: "fail",
      summary: "辅助功能权限未授权或已被撤销，无法自动移动窗口",
      detail: "AXIsProcessTrusted=false",
      fixHint: "请前往「系统设置 → 隐私与安全性 → 辅助功能」勾选 DeepSeek Harness，或点击插件内「一键去授权」",
    };
  } else {
    accessibilityCheck = {
      id: "accessibility",
      name: "macOS 辅助功能权限",
      status: "warn",
      summary: "暂未读取到辅助功能权限状态",
      detail: "",
      fixHint: "请点击「试拉至主屏」或刷新状态以探测权限",
    };
  }

  // 3. 主屏原生非抢焦点 HUD 浮条
  let hudCheck;
  if (cfg.enableNativeHud === false) {
    hudCheck = {
      id: "preview-hud",
      name: "主屏原生防打字 HUD 浮条",
      status: "pass",
      summary: "原生 HUD 浮条已关闭（使用网页端预告条）",
      detail: "enableNativeHud=false",
      fixHint: null,
    };
  } else if (platform !== "darwin") {
    hudCheck = {
      id: "preview-hud",
      name: "主屏原生防打字 HUD 浮条",
      status: "pass",
      summary: "非 macOS 平台，使用网页端防打字预告条",
      detail: "",
      fixHint: null,
    };
  } else if (hud?.binaryBuilt === true) {
    hudCheck = {
      id: "preview-hud",
      name: "主屏原生防打字 HUD 浮条",
      status: "pass",
      summary: `原生 HUD 浮条已就绪（${hud.running ? "运行中" : "按需零驻留待命"}）`,
      detail: hud.binaryPath || "",
      fixHint: null,
    };
  } else if (hud && hud.binaryBuilt === false) {
    hudCheck = {
      id: "preview-hud",
      name: "主屏原生防打字 HUD 浮条",
      status: "warn",
      summary: "原生 HUD 浮条尚未编译，当前由网页端预告条兜底",
      detail: hud.binaryPath || "",
      fixHint: "请执行 npm run build:bridge 编译 macos-preview-hud",
    };
  } else {
    hudCheck = {
      id: "preview-hud",
      name: "主屏原生防打字 HUD 浮条",
      status: "warn",
      summary: "尚未获取原生 HUD 浮条状态",
      detail: "",
      fixHint: null,
    };
  }

  // 4. 显示器拓扑识别
  let displaysCheck;
  if (platform !== "darwin" || cfg.enableNativeBridge === false || bridge?.disabled === true) {
    displaysCheck = {
      id: "displays",
      name: "显示器拓扑识别",
      status: "warn",
      summary: "未启用原生显示器拓扑探针（采用跨平台轻提醒）",
      detail: "",
      fixHint: null,
    };
  } else if (bridge?.mode === "dual") {
    const count = Number.isFinite(Number(bridge.displayCount)) ? Number(bridge.displayCount) : 2;
    displaysCheck = {
      id: "displays",
      name: "显示器拓扑识别",
      status: "pass",
      summary: `双屏物理调度模式（共 ${count} 块屏幕）`,
      detail: "支持副屏静默执行 → 主屏居中呈报 → 批完原位退回",
      fixHint: null,
    };
  } else if (bridge?.mode === "single") {
    const count = Number.isFinite(Number(bridge.displayCount)) ? Number(bridge.displayCount) : 1;
    displaysCheck = {
      id: "displays",
      name: "显示器拓扑识别",
      status: "pass",
      summary: `单屏便携模式（共 ${count} 块屏幕）`,
      detail: "支持后台置顶唤醒 → 批完自动隐藏并还原前序应用",
      fixHint: null,
    };
  } else {
    displaysCheck = {
      id: "displays",
      name: "显示器拓扑识别",
      status: "warn",
      summary: "暂未识别当前显示器拓扑信息",
      detail: bridge?.message || "",
      fixHint: "请确认 DeepSeek Harness 窗口已打开后刷新体检",
    };
  }

  // 5. SSE 实时通道与零空转调度器
  const activeClients = sseStats?.activeClients ?? 0;
  const totalBroadcasts = sseStats?.totalBroadcasts ?? 0;
  const stateVer = sseStats?.version ?? 1;
  const modeLabel = SCHEDULER_MODE_LABELS[schedulerMode] || String(schedulerMode || "off");
  const realtimeCheck = {
    id: "realtime-channel",
    name: "SSE 实时通道与调度器",
    status: "pass",
    summary: `SSE 活跃连接 ${activeClients} 个（v${stateVer}），调度器档位：${modeLabel}`,
    detail: `累计广播 ${totalBroadcasts} 次；已督办线程 ${snapshot?.pinnedCount ?? 0} 个`,
    fixHint: null,
  };

  // 6. 状态持久化健康
  const writeCount = persistenceStats?.writeCount ?? 0;
  const skippedCount = persistenceStats?.skippedUnchangedCount ?? 0;
  let persistenceCheck;
  if (recovery?.recoveredFromCorrupt === true) {
    const backupText = recovery.backupPath
      ? `备份路径：${recovery.backupPath}`
      : "损坏文件已隔离跳过";
    persistenceCheck = {
      id: "persistence",
      name: "状态持久化健康",
      status: "warn",
      summary: "历史状态文件曾损坏，已自动保留备份并自愈恢复",
      detail: `${backupText}；当前已写盘 ${writeCount} 次、去重跳过 ${skippedCount} 次`,
      fixHint: "已自动保留原始损坏备份供核查，当前插件运行与新状态落盘正常",
    };
  } else {
    persistenceCheck = {
      id: "persistence",
      name: "状态持久化健康",
      status: "pass",
      summary: `持久化正常（累计写盘 ${writeCount} 次，去重跳过 ${skippedCount} 次）`,
      detail: persistenceStats?.dirty ? "存在待落盘的增量状态" : "状态已同步落盘",
      fixHint: null,
    };
  }

  // 7. 防社死场景守卫
  const guards = [
    { label: "锁屏/屏保", enabled: cfg.avoidWhenLocked !== false },
    { label: "系统认证弹窗", enabled: cfg.avoidWhenLocked !== false },
    { label: "全屏应用", enabled: cfg.avoidWhenFullscreen !== false },
    { label: "会议/录屏", enabled: cfg.avoidMeetingApps !== false },
    { label: "免打扰时段", enabled: cfg.quietHoursEnabled === true },
  ];
  const enabledGuards = guards.filter((g) => g.enabled);
  const deferredList = Array.isArray(snapshot?.deferredSessions) ? snapshot.deferredSessions : [];
  const activeBlockReason =
    sceneGuard && sceneGuard.allowed === false
      ? sceneGuard.blockedReason
      : deferredList[0]?.deferredReason || null;
  const isDeferredNow = Boolean(activeBlockReason);

  let sceneGuardCheck;
  if (isDeferredNow) {
    const reasonText = SCENE_REASON_LABELS[activeBlockReason] || activeBlockReason;
    sceneGuardCheck = {
      id: "scene-guard",
      name: "防社死场景守卫",
      status: "warn",
      summary: `当前处于暂避状态（${reasonText}），已开启 ${enabledGuards.length}/5 道防线`,
      detail: enabledGuards.map((g) => g.label).join("、") || "无",
      fixHint: "场景解除后将自动补呈报待处理线程",
    };
  } else if (enabledGuards.length === 0) {
    sceneGuardCheck = {
      id: "scene-guard",
      name: "防社死场景守卫",
      status: "warn",
      summary: "五道防社死防线均已关闭（0/5）",
      detail: "当前不会自动避让锁屏、全屏或会议场景",
      fixHint: "建议在「设置 → 通用 → 防社死智能避让」中至少开启锁屏与全屏避让",
    };
  } else {
    sceneGuardCheck = {
      id: "scene-guard",
      name: "防社死场景守卫",
      status: "pass",
      summary: `已开启 ${enabledGuards.length}/5 道防社死防线，当前无暂避`,
      detail: `已启用：${enabledGuards.map((g) => g.label).join("、")}`,
      fixHint: null,
    };
  }

  const checks = [
    nativeBridgeCheck,
    accessibilityCheck,
    hudCheck,
    displaysCheck,
    realtimeCheck,
    persistenceCheck,
    sceneGuardCheck,
  ].map(sanitizeCheck);

  const summaryCounts = { pass: 0, warn: 0, fail: 0 };
  for (const item of checks) {
    if (item.status === "fail") summaryCounts.fail += 1;
    else if (item.status === "warn") summaryCounts.warn += 1;
    else summaryCounts.pass += 1;
  }

  const overallStatus =
    summaryCounts.fail > 0
      ? "unhealthy"
      : summaryCounts.warn > 0
        ? "degraded"
        : "healthy";

  return {
    overallStatus,
    checkedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
    platform,
    summaryCounts,
    checks,
    metricsSummary: sanitizeMetricsForDoctor(metrics),
  };
}

/**
 * 将体检报告格式化为简洁清晰的简体中文 Markdown。
 */
export function formatDoctorMarkdown(report) {
  if (!report || typeof report !== "object") {
    return "🩺 **dsh-focus-summon 健康体检**：暂无可用诊断数据。";
  }
  const overallText = OVERALL_LABELS[report.overallStatus] || String(report.overallStatus || "未知");
  const counts = report.summaryCounts || { pass: 0, warn: 0, fail: 0 };
  const lines = [
    `### 🩺 防烂尾督办 · 健康体检报告`,
    ``,
    `- **整体状态**：${overallText}（通过 ${counts.pass} · 提醒 ${counts.warn} · 异常 ${counts.fail}）`,
    `- **运行平台**：${report.platform || "unknown"}`,
    ``,
    `#### 7 项诊断明细`,
  ];

  const checks = Array.isArray(report.checks) ? report.checks : [];
  for (const item of checks) {
    const icon = STATUS_ICON[item.status] || "•";
    lines.push(`- ${icon} **${item.name}**（\`${item.id}\`）：${item.summary}`);
    if (item.detail) {
      lines.push(`  - 详情：${item.detail}`);
    }
    if (item.fixHint) {
      lines.push(`  - 建议：${item.fixHint}`);
    }
  }

  return redactSensitivePath(lines.join("\n"));
}

/**
 * 将纯本地复盘度量摘要格式化为简洁清晰的简体中文 Markdown。
 */
export function formatStatsMarkdown(summary) {
  if (!summary || typeof summary !== "object") {
    return "📊 **防烂尾复盘统计**：暂无可用统计数据。";
  }
  const t = summary.totals || {};
  const d = summary.deferredByReason || {};
  const ratePct = Math.round((Number(summary.archiveRate) || 0) * 100);
  const avgText = formatDurationReadable(summary.avgResponseMs);
  const medianText = formatDurationReadable(summary.medianResponseMs);

  const lines = [
    `### 📊 防烂尾督办 · 本地复盘统计`,
    ``,
    `- **累计开启督办**：${t.pinned ?? 0} 次`,
    `- **主屏糊脸呈报**：${t.summoned ?? 0} 次（跨屏弹主屏 ${t.summonedAutoMoved ?? 0} · 原主屏轻提醒 ${t.summonedAlreadyOnPrimary ?? 0}）`,
    `- **收尾归档完成**：${t.archived ?? 0} 次（收尾率 **${ratePct}%**）`,
    `- **自动退回副屏**：${t.returnedAuto ?? 0} 次`,
    `- **缓刑延后**：${t.snoozed ?? 0} 次`,
    `- **防社死拦截**：${t.deferredByScene ?? 0} 次（锁屏 ${d.screen_locked ?? 0} · 系统弹窗 ${d.system_dialog ?? 0} · 全屏 ${d.fullscreen_app ?? 0} · 会议 ${d.meeting_app ?? 0} · 免打扰 ${d.quiet_hours ?? 0}）`,
    `- **响应耗时**：中位数 **${medianText}** · 平均值 **${avgText}**（样本 ${summary.sampleCount ?? 0} 条）`,
  ];

  const topSnoozed = Array.isArray(summary.topSnoozedSessions) ? summary.topSnoozedSessions : [];
  if (topSnoozed.length > 0) {
    lines.push(``, `#### 🔥 缓刑大户 Top ${topSnoozed.length}`);
    topSnoozed.forEach((item, idx) => {
      lines.push(`${idx + 1}. **${item.title || item.sessionId}** — 缓刑 ${item.snoozeCount} 次`);
    });
  } else {
    lines.push(``, `- **缓刑大户**：暂无缓刑记录`);
  }

  const last7 = Array.isArray(summary.last7Days) ? summary.last7Days : [];
  if (last7.length > 0) {
    lines.push(``, `#### 📅 近 7 日趋势`);
    lines.push(`| 日期 | 呈报 | 归档 | 缓刑 | 防社死拦截 |`);
    lines.push(`| --- | ---: | ---: | ---: | ---: |`);
    for (const day of last7) {
      lines.push(`| ${day.date} | ${day.summoned} | ${day.archived} | ${day.snoozed} | ${day.deferred} |`);
    }
  }

  return lines.join("\n");
}
