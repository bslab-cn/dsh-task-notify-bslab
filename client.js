window.__ModuleLoader__.load({
  id: "dsh-task-notify-bslab",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    function resolveReact() {
      try {
        return require("react");
      } catch {
        return null;
      }
    }

    const name = "dsh-task-notify-bslab";
    const inject = ["slots"];
    const STYLE_ELEMENT_ID = "dsh-focus-summon-ui";

    // =========================================================================
    // 纯辅助函数（同步导出以便 Node 单元测试）
    // =========================================================================

    function safeCtxGet(targetCtx, key) {
      if (!targetCtx) return null;
      try {
        if (typeof targetCtx.get === "function") {
          const val = targetCtx.get(key);
          if (val !== undefined) return val;
        }
      } catch {
        // 忽略未注入服务访问异常
      }
      try {
        if (key in targetCtx) return targetCtx[key];
      } catch {
        // 忽略 Cordis 严格代理抛错
      }
      return null;
    }

    function formatPhaseBadge(phase, snoozeRemainingMs = 0) {
      switch (phase) {
        case "watching":
          return { label: "监听中", tone: "watching", icon: "📌" };
        case "waiting_idle":
          return { label: "待提醒", tone: "waiting", icon: "⏳" };
        case "summoned":
          return { label: "待处理", tone: "summoned", icon: "🎯" };
        case "snoozed": {
          const mins = Math.max(1, Math.ceil((Number(snoozeRemainingMs) || 0) / 60000));
          return { label: `推迟 ${mins}m`, tone: "snoozed", icon: "⏰" };
        }
        default:
          return { label: "关注", tone: "idle", icon: "📌" };
      }
    }

    function formatTriggerLabel(reason) {
      switch (reason) {
        case "turn-end":
          return "任务完成";
        case "approval":
          return "等待审批";
        case "question":
          return "等待确认";
        case "error":
          return "执行异常";
        case "snooze-expired":
          return "提醒到期";
        case "manual":
          return "手动拉起";
        default:
          return "等待处理";
      }
    }

    const PRIORITY_DETAIL_REASONS = new Set(["approval", "question", "error"]);

    function truncateDisplaySummary(text, maxLen = 140) {
      if (text.length <= maxLen) return text;
      return `${text.slice(0, maxLen - 1)}…`;
    }

    function selectDisplaySummary(session) {
      if (!session || typeof session !== "object") return "";
      const reason = typeof session.triggerReason === "string" ? session.triggerReason.trim() : "";
      const detail = typeof session.triggerDetail === "string" ? session.triggerDetail.trim() : "";
      const summary = typeof session.lastSummary === "string" ? session.lastSummary.trim() : "";
      if (PRIORITY_DETAIL_REASONS.has(reason)) {
        if (detail && summary && detail !== summary) {
          return truncateDisplaySummary(`${detail} · ${summary}`, 140);
        }
        return truncateDisplaySummary(detail || summary, 140);
      }
      return truncateDisplaySummary(summary || detail, 140);
    }

    /**
     * 提醒里显示的会话名。会话列表里的当前标题最准；关注记录里存的标题可能只是会话编号。
     */
    function resolveDisplayTitle(item, sessionList) {
      const sid = typeof item?.sessionId === "string" ? item.sessionId : "";
      const row = sid ? sessionList?.byId?.[sid] : null;
      const named = (value) => {
        const text = typeof value === "string" ? value.trim() : "";
        return text === sid ? "" : text;
      };
      return named(row?.title) || named(item?.title) || named(row?.displayTitle) || "未命名会话";
    }

    function readSessionList(targetCtx) {
      try {
        return safeCtxGet(targetCtx, "sessions")?.list?.getSnapshot?.() ?? null;
      } catch {
        return null;
      }
    }

    /** 卡片里只有一行位置，去掉摘要里的 Markdown 记号。 */
    function toPlainLine(text) {
      return String(text ?? "")
        .replace(/!?\[([^\]]*)\]\((?:<[^>]*>|[^)]*)\)/g, "$1")
        .replace(/\*\*|__|~~|`/g, "")
        .replace(/^\s*(?:#{1,6}|>)\s+/gm, "")
        .replace(/\s+/g, " ")
        .trim();
    }

    const DOCK_SPACE_VAR = "--dsh-fs-dock-space";
    const DOCK_INSET_PX = 3;
    const DOCK_GAP_PX = 8;

    /**
     * 把提醒卡片摆进侧栏「新会话」与导航图标之间，并让下面的导航和列表让出同样高的位置，
     * 不盖住任何按钮。侧栏收起或隐藏时，改放在窄栏右边、标题栏下面。返回清理函数。
     */
    function attachSidebarDock(dock, doc, win) {
      const root = doc.documentElement;
      let watched = null;
      let resizeObserver = null;
      const place = () => {
        // 列表区在侧栏展开和收起时都在，用它跟踪宽度变化；滚动区的标记只在展开时才有。
        const area = doc.querySelector('[data-slot="sidebar.workspaces"]')?.parentElement ?? null;
        const region = area?.closest("[data-sidebar-scrollport]")?.parentElement ?? null;
        if (area !== watched) {
          if (watched) resizeObserver?.unobserve(watched);
          if (area) resizeObserver?.observe(area);
          watched = area;
        }
        const box = region?.getBoundingClientRect();
        const inSidebar = Boolean(
          box && box.width >= 120 && box.left >= 0 && win.getComputedStyle(region).visibility !== "hidden",
        );
        if (inSidebar) {
          dock.style.left = `${Math.round(box.left) + DOCK_INSET_PX}px`;
          dock.style.top = `${Math.round(box.top)}px`;
          dock.style.width = `${Math.round(box.width) - DOCK_INSET_PX * 2}px`;
          root.style.setProperty(DOCK_SPACE_VAR, `${dock.offsetHeight + DOCK_GAP_PX}px`);
        } else {
          const rail = area?.getBoundingClientRect();
          const hasRail = Boolean(rail && rail.width > 0 && rail.left >= 0);
          dock.style.left = hasRail ? `${Math.round(rail.right) + 26}px` : "";
          dock.style.top = "";
          dock.style.width = "";
          root.style.removeProperty(DOCK_SPACE_VAR);
        }
        dock.style.visibility = "visible";
      };
      if (typeof win.ResizeObserver === "function") {
        resizeObserver = new win.ResizeObserver(place);
        resizeObserver.observe(dock);
      }
      let mutationObserver = null;
      if (typeof win.MutationObserver === "function") {
        mutationObserver = new win.MutationObserver(place);
        mutationObserver.observe(doc.body, {
          subtree: true,
          attributes: true,
          attributeFilter: ["data-sidebar-scrollport", "data-sidebar-collapsed", "data-sidebar-drawer"],
        });
      }
      win.addEventListener("resize", place);
      place();
      return () => {
        win.removeEventListener("resize", place);
        resizeObserver?.disconnect();
        mutationObserver?.disconnect();
        root.style.removeProperty(DOCK_SPACE_VAR);
      };
    }

    function resolveCurrentWorkspaceSessionId(uiWorkspace) {
      if (!uiWorkspace || typeof uiWorkspace !== "object") return null;
      try {
        const fromGetter =
          (typeof uiWorkspace.getActiveSessionId === "function" && uiWorkspace.getActiveSessionId()) ||
          (typeof uiWorkspace.getCurrentSessionId === "function" && uiWorkspace.getCurrentSessionId()) ||
          null;
        if (typeof fromGetter === "string" && fromGetter.trim()) return fromGetter.trim();
        const direct =
          uiWorkspace.activeSessionId ??
          uiWorkspace.currentSessionId ??
          uiWorkspace.selectedSessionId ??
          uiWorkspace.sessionId ??
          null;
        if (typeof direct === "string" && direct.trim()) return direct.trim();
        if (typeof uiWorkspace.getSnapshot === "function") {
          const snap = uiWorkspace.getSnapshot();
          const fromSnap = snap?.activeSessionId ?? snap?.currentSessionId ?? snap?.sessionId ?? null;
          if (typeof fromSnap === "string" && fromSnap.trim()) return fromSnap.trim();
        }
      } catch {
        return null;
      }
      return null;
    }

    function shouldShowSwitchSessionButton(activeSessionId, currentWorkspaceSessionId) {
      if (!currentWorkspaceSessionId) return true;
      return activeSessionId !== currentWorkspaceSessionId;
    }

    function formatCountdownText(ms) {
      const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
      if (totalSec >= 60) {
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
      }
      return `${totalSec} 秒`;
    }

    function formatResponseDuration(ms) {
      const num = Number(ms);
      if (ms === null || ms === undefined || !Number.isFinite(num) || num <= 0) {
        return "--";
      }
      if (num < 1000) {
        return `${Math.round(num)} 毫秒`;
      }
      const totalSec = Math.round(num / 1000);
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

    function computePollIntervalMs(snapshot) {
      if (!snapshot || !Array.isArray(snapshot.pinnedSessions) || snapshot.pinnedSessions.length === 0) {
        return 5000;
      }
      if (
        snapshot.activeSession ||
        (Array.isArray(snapshot.waitingSessions) && snapshot.waitingSessions.length > 0)
      ) {
        return 600;
      }
      if (snapshot.pinnedSessions.some((item) => item.phase === "snoozed")) {
        return 1500;
      }
      return 2000;
    }

    function shouldAutoOpenSummonedSession(prevActiveId, nextActiveId) {
      if (!nextActiveId || typeof nextActiveId !== "string") return false;
      return nextActiveId !== prevActiveId;
    }

    function isPositiveInteger(value) {
      return typeof value === "number" && Number.isInteger(value) && value > 0;
    }

    function shouldApplyVersion(
      currentVersion,
      incomingVersion,
      currentInstanceId = null,
      incomingInstanceId = null,
      retiredInstanceIds = null,
    ) {
      if (
        typeof incomingInstanceId === "string" &&
        incomingInstanceId.trim() &&
        typeof currentInstanceId === "string" &&
        currentInstanceId.trim() &&
        incomingInstanceId !== currentInstanceId
      ) {
        // 拒绝来自已退役旧 Host 实例的迟到响应；接受新重启 Host 实例重建版本基线
        if (retiredInstanceIds && typeof retiredInstanceIds.has === "function") {
          if (retiredInstanceIds.has(incomingInstanceId)) return false;
        }
        return true;
      }
      if (isPositiveInteger(currentVersion) && isPositiveInteger(incomingVersion)) {
        return incomingVersion >= currentVersion;
      }
      return true;
    }

    function computeReconnectDelayMs(attempt, baseMs = 1000, maxMs = 15000) {
      const safeAttempt = Number.isFinite(Number(attempt)) ? Math.max(0, Number(attempt)) : 0;
      const safeBase = Number.isFinite(Number(baseMs)) && Number(baseMs) > 0 ? Number(baseMs) : 1000;
      const safeMax = Number.isFinite(Number(maxMs)) && Number(maxMs) > 0 ? Number(maxMs) : 15000;
      return Math.min(safeMax, safeBase * (2 ** safeAttempt));
    }

    function formatSceneBlockedLabel(reason) {
      switch (reason) {
        case "screen_locked":
          return "锁屏/屏保";
        case "system_dialog":
          return "系统认证弹窗";
        case "fullscreen_app":
          return "全屏应用";
        case "meeting_app":
          return "会议/录屏";
        case "quiet_hours":
          return "免打扰时段";
        case "probe_failed":
          return "探针暂不可用";
        default:
          return "场景不宜打扰";
      }
    }

    function formatSceneGuardText(sceneGuard) {
      if (!sceneGuard || typeof sceneGuard !== "object") return "";
      if (sceneGuard.allowed !== false) return "";
      return `🔇 场景暂避中：${formatSceneBlockedLabel(sceneGuard.blockedReason)}`;
    }

    const BYPASSABLE_SCENE_REASONS = new Set(["meeting_app", "fullscreen_app", "quiet_hours"]);

    function isBypassableSceneReason(reason) {
      return BYPASSABLE_SCENE_REASONS.has(reason);
    }

    function getSceneBypassRemainingMs(sceneBypassUntil, nowMs = Date.now()) {
      if (typeof sceneBypassUntil !== "number" || !Number.isFinite(sceneBypassUntil)) return 0;
      return Math.max(0, sceneBypassUntil - nowMs);
    }

    function hasBypassableDeferredSession(snapshot, sceneGuard) {
      const pinned = Array.isArray(snapshot?.pinnedSessions) ? snapshot.pinnedSessions : [];
      if (
        pinned.some(
          (item) => item && item.phase === "waiting_idle" && isBypassableSceneReason(item.deferredReason),
        )
      ) {
        return true;
      }
      return Boolean(
        sceneGuard && sceneGuard.allowed === false && isBypassableSceneReason(sceneGuard.blockedReason),
      );
    }

    function formatSceneBypassLabel(remainingMs) {
      const mins = Math.max(1, Math.ceil((Number(remainingMs) || 0) / 60_000));
      return `${mins}m`;
    }

    function formatCircuitNotice(health, nowMs = Date.now()) {
      const bridgeHealth = health && typeof health === "object" ? health.bridge : null;
      if (!bridgeHealth || bridgeHealth.circuitState !== "open") return "";
      const remainMs = Math.max(0, (Number(bridgeHealth.openUntil) || 0) - (Number(nowMs) || 0));
      const failures = Number(bridgeHealth.consecutiveFailures) || 0;
      const remainText = remainMs > 0 ? `，约 ${formatCountdownText(remainMs)}后自动探测恢复` : "，即将自动探测恢复";
      return `⚡ 原生调度桥连续异常 ${failures} 次，已暂时熔断${remainText}`;
    }

    function shouldWarnAccessibilityRevoked(bridge, snapshot) {
      if (!bridge || typeof bridge !== "object") return false;
      if (bridge.accessibilityTrusted !== false) return false;
      const pinned = Array.isArray(snapshot?.pinnedSessions) ? snapshot.pinnedSessions : [];
      return pinned.length > 0;
    }

    function shouldUseFallbackAlerts({ bridge, health, config } = {}) {
      if (bridge?.supported === false) return true;
      if (config?.enableNativeBridge === false) return true;
      if (bridge?.binaryMissing === true) return true;
      if (health?.bridge?.circuitState === "open") return true;
      return false;
    }

    function stripFallbackTitlePrefix(title) {
      const safe = typeof title === "string" ? title : String(title || "");
      let result = safe;
      // 幂等剥除本插件可能添加的前缀（包含多重叠加的情况）
      while (true) {
        const next = result
          .replace(/^📌\s*待处理\s*·\s*/, "")
          .replace(/^🔔【[^】]*】\s*/, "");
        if (next === result) break;
        result = next;
      }
      return result;
    }

    function formatFallbackTitle(baseTitle, activeSession, tick = 0) {
      const safeBase = typeof baseTitle === "string" ? baseTitle : String(baseTitle || "");
      if (!activeSession || typeof activeSession !== "object") return safeBase;
      const safeTick = Number.isFinite(Number(tick)) ? Math.floor(Number(tick)) : 0;
      if (safeTick % 2 === 0) {
        const label = formatTriggerLabel(activeSession.triggerReason);
        const title = activeSession.title || activeSession.sessionId || "关注线程";
        return `🔔【${label}】${title}`;
      }
      return `📌 待处理 · ${stripFallbackTitlePrefix(safeBase)}`;
    }

    function setAudioParam(param, value, atTime, rampTo, rampEndTime, endValue, stopTime) {
      if (!param || typeof param !== "object") return;
      if (typeof param.setValueAtTime === "function") {
        param.setValueAtTime(value, atTime);
        if (rampTo !== undefined && typeof param.linearRampToValueAtTime === "function") {
          param.linearRampToValueAtTime(rampTo, rampEndTime);
        }
        if (endValue !== undefined && typeof param.exponentialRampToValueAtTime === "function") {
          param.exponentialRampToValueAtTime(endValue, stopTime);
        }
      } else {
        param.value = rampTo !== undefined ? rampTo : value;
      }
    }

    function playGentleSoundCue(AudioCtxCtor) {
      const Ctor =
        AudioCtxCtor !== undefined
          ? AudioCtxCtor
          : typeof window !== "undefined"
            ? window.AudioContext || window.webkitAudioContext
            : typeof globalThis !== "undefined"
              ? globalThis.AudioContext || globalThis.webkitAudioContext
              : null;
      if (typeof Ctor !== "function") return false;

      try {
        const audioCtx = new Ctor();
        if (
          !audioCtx ||
          typeof audioCtx.createOscillator !== "function" ||
          typeof audioCtx.createGain !== "function"
        ) {
          if (typeof audioCtx?.close === "function") {
            try {
              const p = audioCtx.close();
              if (p && typeof p.catch === "function") p.catch(() => {});
            } catch {
              // 忽略关闭异常
            }
          }
          return false;
        }

        if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
          try {
            const p = audioCtx.resume();
            if (p && typeof p.catch === "function") p.catch(() => {});
          } catch {
            // 忽略自动播放策略限制
          }
        }

        const now = Number.isFinite(audioCtx.currentTime) ? audioCtx.currentTime : 0;
        // 纯本地 Web Audio 合成柔和双音（587Hz -> 880Hz，峰值音量 0.06，总时长 0.25s < 0.28s）
        const notes = [
          { freq: 587, start: now, end: now + 0.11 },
          { freq: 880, start: now + 0.11, end: now + 0.25 },
        ];
        for (const note of notes) {
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          if (!osc || !gain) return false;
          osc.type = "sine";
          setAudioParam(osc.frequency, note.freq, note.start);
          setAudioParam(gain.gain, 0.0001, note.start, 0.06, note.start + 0.015, 0.0001, note.end);
          if (typeof osc.connect === "function") osc.connect(gain);
          if (typeof gain.connect === "function" && audioCtx.destination !== undefined) {
            gain.connect(audioCtx.destination);
          }
          if (typeof osc.start === "function") osc.start(note.start);
          if (typeof osc.stop === "function") osc.stop(note.end);
        }

        if (typeof audioCtx.close === "function") {
          const closeTimer = setTimeout(() => {
            try {
              const res = audioCtx.close();
              if (res && typeof res.catch === "function") res.catch(() => {});
            } catch {
              // 忽略关闭异常
            }
          }, 350);
          if (typeof closeTimer?.unref === "function") {
            closeTimer.unref();
          }
        }
        return true;
      } catch {
        return false;
      }
    }

    function dispatchBrowserNotification({ NotificationCtor, session, onClick } = {}) {
      if (!session || typeof session !== "object" || !session.sessionId) return null;
      const Ctor =
        NotificationCtor !== undefined
          ? NotificationCtor
          : typeof window !== "undefined" && typeof window.Notification === "function"
            ? window.Notification
            : typeof globalThis !== "undefined" && typeof globalThis.Notification === "function"
              ? globalThis.Notification
              : null;
      if (typeof Ctor !== "function" || Ctor.permission !== "granted") {
        return null;
      }

      const sessionTitle = session.title || session.sessionId;
      const title = `📌 提醒：${sessionTitle}`;
      const reasonLabel = formatTriggerLabel(session.triggerReason);
      const summary = selectDisplaySummary(session) || "等待处理";
      const body = summary === reasonLabel ? reasonLabel : `${reasonLabel} · ${summary}`;

      try {
        const notice = new Ctor(title, {
          body,
          tag: `dsh-focus-summon:${session.sessionId}`,
        });
        if (notice && typeof onClick === "function") {
          notice.onclick = () => {
            try {
              if (typeof notice.close === "function") notice.close();
            } catch {
              // 忽略通知关闭异常
            }
            onClick(session.sessionId);
          };
        }
        return notice;
      } catch {
        return null;
      }
    }

    const QUIET_HOURS_PRESETS = [
      { start: "22:30", end: "08:00" },
      { start: "23:00", end: "07:00" },
      { start: "12:00", end: "14:00" },
    ];

    function isValidHHMM(value) {
      return typeof value === "string" && /^([01]\d|2[0-3]):([0-5]\d)$/.test(value);
    }

    function formatSummonOriginText(origin) {
      if (origin === "already_on_primary") return "当前已在主屏 · 提交后保持不飞走";
      return "";
    }

    function isEditableEventTarget(target) {
      if (!target || typeof target !== "object") return false;
      if (target.isContentEditable === true) return true;
      const rawCe =
        typeof target.getAttribute === "function"
          ? target.getAttribute("contenteditable")
          : target.contentEditable;
      if (typeof rawCe === "string") {
        const ce = rawCe.trim().toLowerCase();
        if (ce === "" || ce === "true" || ce === "plaintext-only") {
          return true;
        }
      }
      const tag = typeof target.tagName === "string" ? target.tagName.trim().toUpperCase() : "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    }

    function matchFocusShortcut(event, options = {}) {
      if (!event || typeof event !== "object") return null;
      if (event.isComposing) return null;

      const hasActiveSession = Boolean(options?.hasActiveSession);
      const hasPendingReturn = Boolean(options?.hasPendingReturn);
      const key = typeof event.key === "string" ? event.key : "";
      const code = typeof event.code === "string" ? event.code : "";

      if (key === "Escape" || code === "Escape") {
        if (event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return null;
        // 退回倒计时期间允许在输入框内按 Esc 立即撤销退回；移除裸按 Esc 误踢窗
        if (hasPendingReturn) return "cancelReturn";
        return null;
      }

      if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey) {
        if (code === "KeyD" || key.toLowerCase() === "d") return "toggleOverview";
      }

      if (isEditableEventTarget(event.target)) return null;

      if (event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey) {
        if (code === "KeyR" && hasActiveSession) return "dismiss";
        if (code === "KeyS" && hasActiveSession) return "snooze";
        if (code === "KeyA" && hasActiveSession) return "archive";
      }

      return null;
    }

    const MODIFIER_ONLY_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

    function shouldAutoCancelReturnOnKeydown(event, options = {}) {
      if (!options?.hasPendingReturn) return false;
      if (!event || typeof event !== "object") return false;
      const key = typeof event.key === "string" ? event.key : "";
      if (MODIFIER_ONLY_KEYS.has(key)) return false;

      const matched = matchFocusShortcut(event, options);
      if (matched === "dismiss" || matched === "snooze" || matched === "archive" || matched === "toggleOverview") {
        return false;
      }
      if (event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey) {
        const code = typeof event.code === "string" ? event.code : "";
        if (code === "KeyR" || code === "KeyS" || code === "KeyA") {
          return false;
        }
      }
      if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey) {
        const code = typeof event.code === "string" ? event.code : "";
        if (code === "KeyD" || key.toLowerCase() === "d") {
          return false;
        }
      }
      return true;
    }

    function hasNoAutoCancelAttr(target) {
      let cur = target;
      while (cur && typeof cur === "object") {
        const attrVal =
          typeof cur.getAttribute === "function"
            ? cur.getAttribute("data-fs-no-auto-cancel")
            : cur.dataset?.fsNoAutoCancel;
        if (attrVal === "true") return true;
        cur = cur.parentElement ?? cur.parentNode ?? null;
      }
      return false;
    }

    function shouldAutoCancelReturnOnPointerdown(event, options = {}) {
      if (!options?.hasPendingReturn) return false;
      if (!event || typeof event !== "object") return false;
      const target = event.target;
      if (target && typeof target.closest === "function") {
        if (target.closest("[data-fs-no-auto-cancel]")) return false;
      } else if (hasNoAutoCancelAttr(target)) {
        return false;
      }
      return true;
    }

    const OVERVIEW_PHASE_ORDER = {
      summoned: 0,
      waiting_idle: 1,
      snoozed: 2,
      watching: 3,
    };

    function sortSessionsForOverview(sessions) {
      if (!Array.isArray(sessions)) return [];
      return [...sessions].sort((a, b) => {
        const pa = Object.prototype.hasOwnProperty.call(OVERVIEW_PHASE_ORDER, a?.phase)
          ? OVERVIEW_PHASE_ORDER[a.phase]
          : 99;
        const pb = Object.prototype.hasOwnProperty.call(OVERVIEW_PHASE_ORDER, b?.phase)
          ? OVERVIEW_PHASE_ORDER[b.phase]
          : 99;
        if (pa !== pb) return pa - pb;
        const ta = Number.isFinite(Number(a?.pinnedAt)) ? Number(a.pinnedAt) : 0;
        const tb = Number.isFinite(Number(b?.pinnedAt)) ? Number(b.pinnedAt) : 0;
        return ta - tb;
      });
    }

    // =========================================================================
    // 原生样式注入
    // =========================================================================

    function ensureStyleInjected() {
      if (typeof document === "undefined") return;
      if (document.getElementById(STYLE_ELEMENT_ID)) return;
      const style = document.createElement("style");
      style.id = STYLE_ELEMENT_ID;
      style.textContent = `
        .dsh-fs-pin-btn {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          height: 28px;
          padding: 0 10px;
          border-radius: 999px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(128, 134, 148, 0.28));
          background: var(--dsw-alias-bg-layer-2, rgba(128, 134, 148, 0.08));
          color: var(--dsw-alias-label-secondary, inherit);
          font-size: 12px;
          font-weight: 500;
          line-height: 1;
          cursor: pointer;
          transition: all 0.16s ease;
          white-space: nowrap;
        }
        .dsh-fs-pin-btn:hover {
          border-color: var(--dsw-alias-state-business-primary, #2563eb);
          color: var(--dsw-alias-label-primary, inherit);
        }
        .dsh-fs-pin-btn[data-tone="watching"] {
          border-color: rgba(37, 99, 235, 0.45);
          background: rgba(37, 99, 235, 0.12);
          color: #3b82f6;
        }
        .dsh-fs-pin-btn[data-tone="waiting"] {
          border-color: rgba(245, 158, 11, 0.55);
          background: rgba(245, 158, 11, 0.14);
          color: #d97706;
        }
        .dsh-fs-pin-btn[data-tone="summoned"] {
          border-color: rgba(220, 38, 38, 0.55);
          background: rgba(220, 38, 38, 0.14);
          color: #ef4444;
        }
        .dsh-fs-pin-btn[data-tone="snoozed"] {
          border-color: rgba(139, 92, 246, 0.48);
          background: rgba(139, 92, 246, 0.12);
          color: #8b5cf6;
        }
        .dsh-fs-pin-btn[data-tone="deferred"] {
          border-color: rgba(100, 116, 139, 0.55);
          background: rgba(100, 116, 139, 0.14);
          color: #64748b;
        }
        .dsh-fs-scene-note {
          font-size: 12px;
          padding: 6px 10px;
          border-radius: 8px;
          border: 1px solid rgba(100, 116, 139, 0.4);
          background: rgba(100, 116, 139, 0.12);
          color: var(--dsw-alias-label-secondary, inherit);
        }
        .dsh-fs-alert {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
          font-size: 12px;
          padding: 8px 10px;
          border-radius: 8px;
          border: 1px solid rgba(239, 68, 68, 0.5);
          background: rgba(239, 68, 68, 0.12);
          color: var(--dsw-alias-label-primary, inherit);
          pointer-events: auto;
        }
        .dsh-fs-overlay-root > .dsh-fs-alert {
          width: min(860px, calc(100vw - 32px));
          margin-top: 8px;
          box-sizing: border-box;
          background: var(--dsw-alias-bg-elevated, rgba(28, 30, 36, 0.94));
        }
        .dsh-fs-section-title {
          font-size: 12px;
          font-weight: 600;
          color: var(--dsw-alias-label-primary, inherit);
          margin-top: 4px;
        }
        .dsh-fs-time-input {
          height: 24px;
          padding: 0 6px;
          border-radius: 6px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.28));
          background: transparent;
          color: var(--dsw-alias-label-primary, inherit);
          font-size: 12px;
        }

        @keyframes dsh-fs-sidebar-enter {
          0% {
            opacity: 0;
            transform: translateY(-6px) scale(0.97);
          }
          100% {
            opacity: 1;
            transform: translateY(0) scale(1);
          }
        }
        @keyframes dsh-fs-ring-ping {
          0% {
            transform: scale(1);
            opacity: 0.72;
          }
          75%, 100% {
            transform: scale(2.4);
            opacity: 0;
          }
        }
        @keyframes dsh-fs-sheen-sweep {
          0%, 62% {
            transform: translateX(-130%) skewX(-18deg);
            opacity: 0;
          }
          72% {
            opacity: 0.45;
          }
          100% {
            transform: translateX(260%) skewX(-18deg);
            opacity: 0;
          }
        }
        :has(> [data-sidebar-scrollport]) {
          padding-top: var(${DOCK_SPACE_VAR}, 0px);
          transition: padding-top 0.18s ease;
        }
        @media (prefers-reduced-motion: reduce) {
          :has(> [data-sidebar-scrollport]) {
            transition: none;
          }
        }
        .dsh-fs-sidebar-dock {
          position: fixed;
          top: 108px;
          left: 12px;
          width: 224px;
          visibility: hidden;
          z-index: 9999;
          pointer-events: none;
          -webkit-app-region: no-drag;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .dsh-fs-sidebar-card {
          position: relative;
          overflow: hidden;
          pointer-events: auto;
          -webkit-app-region: no-drag;
          cursor: pointer;
          text-align: left;
          padding: 8px 10px 8px 13px;
          border-radius: 12px;
          background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-elevated, rgba(255, 255, 255, 0.92)));
          color: var(--dsw-alias-label-primary, #1f2329);
          border: 1px solid var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.1));
          box-shadow:
            0 6px 20px rgba(15, 23, 42, 0.09),
            0 1px 2px rgba(15, 23, 42, 0.05);
          backdrop-filter: blur(18px) saturate(160%);
          -webkit-backdrop-filter: blur(18px) saturate(160%);
          display: flex;
          flex-direction: column;
          gap: 3px;
          --dsh-fs-accent: #10b981;
          --dsh-fs-accent-soft: rgba(16, 185, 129, 0.14);
          transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
          animation: dsh-fs-sidebar-enter 0.24s cubic-bezier(0.22, 1, 0.36, 1) both;
        }
        .dsh-fs-sidebar-card::before {
          content: "";
          position: absolute;
          left: 4px;
          top: 8px;
          bottom: 8px;
          width: 3px;
          border-radius: 999px;
          background: var(--dsh-fs-accent);
        }
        .dsh-fs-sidebar-card::after {
          content: "";
          position: absolute;
          inset: 0;
          width: 48%;
          background: linear-gradient(90deg, transparent, var(--dsh-fs-accent-soft), transparent);
          pointer-events: none;
          animation: dsh-fs-sheen-sweep 3.2s ease-in-out infinite;
        }
        .dsh-fs-sidebar-card[data-reason="approval"],
        .dsh-fs-sidebar-card[data-reason="question"] {
          --dsh-fs-accent: #f59e0b;
          --dsh-fs-accent-soft: rgba(245, 158, 11, 0.16);
        }
        .dsh-fs-sidebar-card[data-reason="error"] {
          --dsh-fs-accent: #ef4444;
          --dsh-fs-accent-soft: rgba(239, 68, 68, 0.16);
        }
        .dsh-fs-sidebar-card:hover {
          transform: translateY(-1px);
          border-color: var(--dsh-fs-accent);
          box-shadow:
            0 8px 24px rgba(15, 23, 42, 0.12),
            0 0 0 1px var(--dsh-fs-accent-soft);
        }
        .dsh-fs-sidebar-card-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        .dsh-fs-sidebar-card-status {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 11px;
          font-weight: 600;
          letter-spacing: 0.01em;
          color: var(--dsh-fs-accent);
        }
        .dsh-fs-sidebar-dot {
          position: relative;
          width: 7px;
          height: 7px;
          border-radius: 999px;
          background: var(--dsh-fs-accent);
          flex: 0 0 auto;
        }
        .dsh-fs-sidebar-dot::after {
          content: "";
          position: absolute;
          inset: 0;
          border-radius: 999px;
          background: var(--dsh-fs-accent);
          animation: dsh-fs-ring-ping 1.6s cubic-bezier(0, 0, 0.2, 1) infinite;
        }
        .dsh-fs-sidebar-card-title {
          font-size: 12.5px;
          font-weight: 600;
          line-height: 1.35;
          color: var(--dsw-alias-label-primary, #1f2329);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dsh-fs-sidebar-card-detail {
          font-size: 11px;
          line-height: 1.35;
          color: var(--dsw-alias-label-secondary, rgba(100, 116, 139, 0.88));
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dsh-fs-sidebar-close {
          position: relative;
          z-index: 2;
          border: none;
          background: transparent;
          color: var(--dsw-alias-label-secondary, #64748b);
          opacity: 0.6;
          cursor: pointer;
          -webkit-app-region: no-drag;
          width: 22px;
          height: 22px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border-radius: 6px;
          font-size: 12px;
          line-height: 1;
          flex: 0 0 auto;
          transition: opacity 0.15s ease, background 0.15s ease;
        }
        .dsh-fs-sidebar-card:hover .dsh-fs-sidebar-close {
          opacity: 0.85;
        }
        .dsh-fs-sidebar-close:hover {
          opacity: 1;
          background: rgba(148, 163, 184, 0.16);
        }

        @keyframes dsh-fs-flash-pulse {
          0%, 100% {
            box-shadow:
              inset 0 0 0 3px var(--dsh-fs-flash-color, rgba(59, 130, 246, 0.92)),
              inset 0 0 26px var(--dsh-fs-flash-glow, rgba(59, 130, 246, 0.42));
            opacity: 1;
          }
          50% {
            box-shadow:
              inset 0 0 0 6px var(--dsh-fs-flash-color, rgba(59, 130, 246, 0.98)),
              inset 0 0 48px var(--dsh-fs-flash-glow, rgba(59, 130, 246, 0.68));
            opacity: 0.72;
          }
        }
        .dsh-fs-flash-frame {
          position: fixed;
          inset: 0;
          pointer-events: none;
          z-index: 1049;
          border-radius: 10px;
          --dsh-fs-flash-color: rgba(59, 130, 246, 0.92);
          --dsh-fs-flash-glow: rgba(59, 130, 246, 0.45);
          animation: dsh-fs-flash-pulse 1.05s ease-in-out infinite;
        }
        .dsh-fs-flash-frame[data-reason="approval"],
        .dsh-fs-flash-frame[data-reason="question"],
        .dsh-fs-flash-frame[data-reason="error"] {
          --dsh-fs-flash-color: rgba(245, 158, 11, 0.96);
          --dsh-fs-flash-glow: rgba(245, 158, 11, 0.52);
        }
        .dsh-fs-banner-flashing {
          box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.45), 0 10px 30px rgba(0, 0, 0, 0.25);
        }

        .dsh-fs-overlay-root {
          position: fixed;
          inset: 0;
          pointer-events: none;
          z-index: 1050;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          align-items: center;
          padding: 52px 16px 18px;
          box-sizing: border-box;
        }
        .dsh-fs-banner,
        .dsh-fs-preview-bar,
        .dsh-fs-toast {
          pointer-events: auto;
          background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base, rgba(28, 30, 36, 0.94)));
          color: var(--dsw-alias-label-primary, inherit);
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.28));
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22);
          backdrop-filter: blur(14px);
          border-radius: 12px;
        }
        .dsh-fs-banner {
          width: min(860px, calc(100vw - 32px));
          padding: 10px 14px;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          border-color: rgba(59, 130, 246, 0.45);
        }
        .dsh-fs-banner-collapsed {
          width: auto;
          max-width: min(580px, calc(100vw - 32px));
          padding: 6px 12px;
          gap: 8px;
          border-radius: 999px;
        }
        .dsh-fs-banner-info {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 220px;
          flex: 1 1 320px;
        }
        .dsh-fs-banner-head {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .dsh-fs-badge {
          display: inline-flex;
          align-items: center;
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 600;
          background: rgba(59, 130, 246, 0.16);
          color: #60a5fa;
        }
        .dsh-fs-badge[data-reason="approval"],
        .dsh-fs-badge[data-reason="question"] {
          background: rgba(245, 158, 11, 0.18);
          color: #f59e0b;
        }
        .dsh-fs-badge[data-reason="error"] {
          background: rgba(239, 68, 68, 0.18);
          color: #f87171;
        }
        .dsh-fs-title {
          font-size: 13px;
          font-weight: 600;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          max-width: 340px;
        }
        .dsh-fs-queue-pill {
          font-size: 11px;
          padding: 2px 7px;
          border-radius: 999px;
          background: var(--dsw-alias-bg-layer-2, rgba(148, 163, 184, 0.16));
          color: var(--dsw-alias-label-secondary, inherit);
        }
        .dsh-fs-summary {
          font-size: 12px;
          color: var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.9));
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .dsh-fs-actions {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .dsh-fs-btn {
          height: 28px;
          padding: 0 10px;
          border-radius: 8px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.3));
          background: var(--dsw-alias-bg-layer-2, rgba(148, 163, 184, 0.12));
          color: var(--dsw-alias-label-primary, inherit);
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          transition: opacity 0.14s ease, transform 0.14s ease;
          white-space: nowrap;
        }
        .dsh-fs-btn:hover {
          opacity: 0.9;
        }
        .dsh-fs-btn:active {
          transform: scale(0.98);
        }
        .dsh-fs-btn-primary {
          border-color: rgba(34, 197, 94, 0.48);
          background: rgba(34, 197, 94, 0.16);
          color: #22c55e;
        }
        .dsh-fs-btn-warn {
          border-color: rgba(139, 92, 246, 0.45);
          background: rgba(139, 92, 246, 0.16);
          color: #a78bfa;
        }

        .dsh-fs-preview-bar {
          margin-top: auto;
          padding: 8px 14px;
          display: flex;
          align-items: center;
          gap: 10px;
          font-size: 12px;
          border-color: rgba(245, 158, 11, 0.45);
        }
        .dsh-fs-toast {
          padding: 7px 14px;
          font-size: 12px;
          border-color: rgba(245, 158, 11, 0.5);
          margin-top: 8px;
        }

        .dsh-fs-settings-card {
          display: flex;
          flex-direction: column;
          gap: 12px;
          padding: 12px 0;
          width: 100%;
        }
        .dsh-fs-settings-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 12px;
        }
        .dsh-fs-settings-title {
          font-size: 14px;
          font-weight: 600;
          color: var(--dsw-alias-label-primary, inherit);
        }
        .dsh-fs-settings-desc {
          font-size: 12px;
          color: var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.9));
          margin-top: 2px;
        }
        .dsh-fs-settings-grid {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding: 10px 12px;
          border-radius: 10px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.22));
          background: var(--dsw-alias-bg-layer-2, rgba(148, 163, 184, 0.06));
        }
        .dsh-fs-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
          font-size: 12px;
        }
        .dsh-fs-seg {
          display: inline-flex;
          gap: 4px;
        }
        .dsh-fs-seg-btn {
          height: 24px;
          padding: 0 9px;
          border-radius: 6px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.28));
          background: transparent;
          color: var(--dsw-alias-label-secondary, inherit);
          font-size: 12px;
          cursor: pointer;
        }
        .dsh-fs-seg-btn[data-active="true"] {
          border-color: var(--dsw-alias-state-business-primary, #2563eb);
          background: rgba(37, 99, 235, 0.16);
          color: var(--dsw-alias-state-business-primary, #3b82f6);
          font-weight: 600;
        }
        .dsh-fs-header-group {
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
        .dsh-fs-overview-btn {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          height: 28px;
          padding: 0 9px;
          border-radius: 999px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(128, 134, 148, 0.28));
          background: var(--dsw-alias-bg-layer-2, rgba(128, 134, 148, 0.1));
          color: var(--dsw-alias-label-secondary, inherit);
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          transition: all 0.16s ease;
          white-space: nowrap;
        }
        .dsh-fs-overview-btn:hover,
        .dsh-fs-overview-btn[data-active="true"] {
          border-color: var(--dsw-alias-state-business-primary, #2563eb);
          background: rgba(37, 99, 235, 0.14);
          color: var(--dsw-alias-label-primary, inherit);
        }
        .dsh-fs-bypass-btn {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          height: 28px;
          padding: 0 10px;
          border-radius: 999px;
          border: 1px solid rgba(245, 158, 11, 0.5);
          background: rgba(245, 158, 11, 0.14);
          color: #f59e0b;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          white-space: nowrap;
        }
        .dsh-fs-bypass-btn[data-active="true"] {
          border-color: rgba(34, 197, 94, 0.5);
          background: rgba(34, 197, 94, 0.14);
          color: #22c55e;
        }
        .dsh-fs-scene-note-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .dsh-fs-procrastination-pill {
          font-size: 11px;
          font-weight: 600;
          padding: 2px 8px;
          border-radius: 999px;
          background: rgba(239, 68, 68, 0.18);
          border: 1px solid rgba(239, 68, 68, 0.42);
          color: #f87171;
        }
        .dsh-fs-btn-tomorrow {
          border-color: rgba(99, 102, 241, 0.5);
          background: rgba(99, 102, 241, 0.18);
          color: #818cf8;
        }
        .dsh-fs-pending-return-bar {
          pointer-events: auto;
          background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base, rgba(28, 30, 36, 0.94)));
          color: var(--dsw-alias-label-primary, inherit);
          border: 1px solid rgba(245, 158, 11, 0.55);
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.24);
          backdrop-filter: blur(14px);
          border-radius: 12px;
          padding: 8px 14px;
          display: flex;
          align-items: center;
          gap: 10px;
          font-size: 12px;
          margin-top: 8px;
        }
        .dsh-fs-overview-backdrop {
          position: fixed;
          inset: 0;
          pointer-events: auto;
          background: rgba(10, 12, 18, 0.45);
          backdrop-filter: blur(5px);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
          z-index: 1060;
        }
        .dsh-fs-overview-card {
          width: min(720px, calc(100vw - 32px));
          max-height: min(78vh, 640px);
          display: flex;
          flex-direction: column;
          background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base, rgba(26, 28, 34, 0.96)));
          color: var(--dsw-alias-label-primary, inherit);
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.28));
          box-shadow: 0 20px 50px rgba(0, 0, 0, 0.38);
          backdrop-filter: blur(18px);
          border-radius: 14px;
          overflow: hidden;
        }
        .dsh-fs-overview-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 16px;
          border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.18));
        }
        .dsh-fs-overview-title {
          font-size: 14px;
          font-weight: 600;
        }
        .dsh-fs-overview-list {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 12px 16px;
          overflow-y: auto;
        }
        .dsh-fs-overview-item {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
          padding: 10px 12px;
          border-radius: 10px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.2));
          background: var(--dsw-alias-bg-layer-2, rgba(148, 163, 184, 0.08));
        }
        .dsh-fs-overview-item-warn {
          border-color: rgba(239, 68, 68, 0.45);
          background: rgba(239, 68, 68, 0.08);
        }
        .dsh-fs-overview-item-info {
          display: flex;
          flex-direction: column;
          gap: 4px;
          min-width: 220px;
          flex: 1 1 260px;
        }
        .dsh-fs-overview-item-top {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-wrap: wrap;
        }
        .dsh-fs-overview-footer {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
          padding: 10px 16px;
          border-top: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.18));
          font-size: 12px;
        }
        .dsh-fs-shortcut-hint {
          font-size: 11px;
          color: var(--dsw-alias-label-secondary, rgba(148, 163, 184, 0.85));
        }
        .dsh-fs-stats-grid {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 8px;
        }
        .dsh-fs-stat-card {
          display: flex;
          flex-direction: column;
          gap: 2px;
          padding: 8px 10px;
          border-radius: 8px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.2));
          background: var(--dsw-alias-bg-layer-2, rgba(148, 163, 184, 0.08));
        }
        .dsh-fs-stat-val {
          font-size: 14px;
          font-weight: 600;
          color: var(--dsw-alias-label-primary, inherit);
        }
        .dsh-fs-stat-label {
          font-size: 11px;
          color: var(--dsw-alias-label-secondary, rgba(148, 163, 184, 0.85));
        }
        .dsh-fs-doctor-list {
          display: flex;
          flex-direction: column;
          gap: 6px;
          margin-top: 4px;
        }
        .dsh-fs-doctor-item {
          display: flex;
          flex-direction: column;
          gap: 2px;
          padding: 6px 10px;
          border-radius: 8px;
          font-size: 12px;
          border: 1px solid var(--dsw-alias-border-l2, rgba(148, 163, 184, 0.22));
          background: var(--dsw-alias-bg-layer-2, rgba(148, 163, 184, 0.06));
        }
        .dsh-fs-doctor-item[data-status="pass"] {
          border-color: rgba(34, 197, 94, 0.35);
          background: rgba(34, 197, 94, 0.08);
        }
        .dsh-fs-doctor-item[data-status="warn"] {
          border-color: rgba(245, 158, 11, 0.42);
          background: rgba(245, 158, 11, 0.08);
        }
        .dsh-fs-doctor-item[data-status="fail"] {
          border-color: rgba(239, 68, 68, 0.48);
          background: rgba(239, 68, 68, 0.1);
        }
        .dsh-fs-doctor-hint {
          font-size: 11px;
          color: var(--dsw-alias-label-secondary, rgba(148, 163, 184, 0.9));
        }
      `;
      document.head.appendChild(style);
    }

    function removeStyleInjected() {
      if (typeof document === "undefined") return;
      const el = document.getElementById(STYLE_ELEMENT_ID);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }

    // =========================================================================
    // 客户端共享状态与通信控制器
    // =========================================================================

    function createClientStore(ctx, options = {}) {
      let state = {
        snapshot: null,
        bridge: null,
        hud: null,
        sceneGuard: null,
        sceneBypassUntil: null,
        pendingReturn: null,
        health: null,
        metrics: null,
        doctorReport: null,
        doctorLoading: false,
        overviewOpen: false,
        toast: null,
        loading: false,
        transport: "idle", // "sse" | "polling" | "idle"
        lastVersion: null,
      };
      let prevActiveId = null;
      let lastVersion = null;
      let lastInstanceId = null;
      const retiredInstanceIds = new Set();
      let lastAutoOpenedKey = null;
      let lastPreFocusedId = null;
      let pollTimer = null;
      let reconnectTimer = null;
      let reconnectAttempt = 0;
      let eventSource = null;
      let sseStateListener = null;
      let toastTimer = null;
      let titleBlinkTimer = null;
      let savedBaseTitle = null;
      let lastWrittenBlinkTitle = null;
      let titleBlinkTick = 0;
      let titleBlinkSession = null;
      let disposed = false;
      const listeners = new Set();

      const docObj =
        options?.document !== undefined
          ? options.document
          : typeof document !== "undefined"
            ? document
            : null;
      const winObj =
        options?.window !== undefined
          ? options.window
          : typeof window !== "undefined"
            ? window
            : null;
      const titleBlinkIntervalMs =
        Number.isFinite(Number(options?.titleBlinkIntervalMs)) &&
        Number(options?.titleBlinkIntervalMs) >= 10
          ? Number(options.titleBlinkIntervalMs)
          : 1000;

      const withDisplayTitle = (session) => ({
        ...session,
        title: resolveDisplayTitle(session, readSessionList(ctx)),
      });

      const ctxFetch = safeCtxGet(ctx, "fetch");
      const fetchImpl =
        typeof options?.fetch === "function"
          ? options.fetch
          : typeof ctxFetch === "function"
            ? ctxFetch
            : typeof fetch === "function"
              ? fetch
              : null;

      function resolveNotificationCtor() {
        if (options?.Notification !== undefined) return options.Notification;
        if (winObj && typeof winObj.Notification === "function") return winObj.Notification;
        if (typeof globalThis !== "undefined" && typeof globalThis.Notification === "function") {
          return globalThis.Notification;
        }
        return null;
      }

      function resolveAudioContextCtor() {
        if (options?.AudioContext !== undefined) return options.AudioContext;
        if (winObj) return winObj.AudioContext || winObj.webkitAudioContext || null;
        if (typeof globalThis !== "undefined") {
          return globalThis.AudioContext || globalThis.webkitAudioContext || null;
        }
        return null;
      }

      function resolveEventSourceCtor() {
        if (typeof options?.EventSource === "function") return options.EventSource;
        const fromCtx = safeCtxGet(ctx, "EventSource");
        if (typeof fromCtx === "function") return fromCtx;
        if (typeof window !== "undefined" && typeof window.EventSource === "function") {
          return window.EventSource;
        }
        if (typeof globalThis !== "undefined" && typeof globalThis.EventSource === "function") {
          return globalThis.EventSource;
        }
        return null;
      }

      function notify() {
        for (const fn of listeners) {
          try {
            fn(state);
          } catch {
            // 忽略单组件通知异常
          }
        }
      }

      function setTransport(nextTransport) {
        if (state.transport === nextTransport) return;
        state = { ...state, transport: nextTransport };
        notify();
      }

      function clearPollTimer() {
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
      }

      function clearReconnectTimer() {
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      }

      function closeEventSource() {
        if (!eventSource) return;
        const es = eventSource;
        eventSource = null;
        try {
          if (sseStateListener && typeof es.removeEventListener === "function") {
            es.removeEventListener("state", sseStateListener);
          }
        } catch {
          // 忽略事件移除异常
        }
        sseStateListener = null;
        try {
          es.onopen = null;
          es.onerror = null;
        } catch {
          // 忽略属性清理异常
        }
        try {
          if (typeof es.close === "function") {
            es.close();
          }
        } catch {
          // 忽略关闭连接异常
        }
      }

      function showToast(message) {
        if (!message) return;
        state = { ...state, toast: message };
        notify();
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          toastTimer = null;
          state = { ...state, toast: null };
          notify();
        }, 4200);
      }

      function syncObservedBaseTitle() {
        if (!docObj || typeof docObj.title !== "string") return;
        if (lastWrittenBlinkTitle !== null && docObj.title !== lastWrittenBlinkTitle) {
          savedBaseTitle = stripFallbackTitlePrefix(docObj.title);
        }
      }

      function writeBlinkTitle(nextTitle) {
        if (!docObj) return;
        docObj.title = nextTitle;
        lastWrittenBlinkTitle = typeof docObj.title === "string" ? docObj.title : nextTitle;
      }

      function stopTitleBlink() {
        if (titleBlinkTimer !== null) {
          clearInterval(titleBlinkTimer);
          titleBlinkTimer = null;
        }
        if (savedBaseTitle !== null && docObj) {
          try {
            syncObservedBaseTitle();
            docObj.title = savedBaseTitle;
          } catch {
            // 忽略还原标题异常
          }
        }
        savedBaseTitle = null;
        lastWrittenBlinkTitle = null;
        titleBlinkTick = 0;
        titleBlinkSession = null;
      }

      function syncTitleBlink() {
        if (disposed) {
          stopTitleBlink();
          return;
        }
        const activeSession = state.snapshot?.activeSession || null;
        const isFallback = shouldUseFallbackAlerts({
          bridge: state.bridge,
          health: state.health,
          config: state.snapshot?.config,
        });
        const isHidden = Boolean(docObj && docObj.hidden === true);
        if (!activeSession || (!isFallback && !isHidden) || !docObj || typeof docObj.title !== "string") {
          stopTitleBlink();
          return;
        }

        titleBlinkSession = withDisplayTitle(activeSession);
        if (titleBlinkTimer === null) {
          savedBaseTitle = stripFallbackTitlePrefix(docObj.title);
          titleBlinkTick = 0;
          writeBlinkTitle(formatFallbackTitle(savedBaseTitle, titleBlinkSession, titleBlinkTick));
          titleBlinkTimer = setInterval(() => {
            if (disposed || savedBaseTitle === null || !docObj) return;
            syncObservedBaseTitle();
            titleBlinkTick += 1;
            writeBlinkTitle(formatFallbackTitle(savedBaseTitle, titleBlinkSession, titleBlinkTick));
          }, titleBlinkIntervalMs);
          if (typeof titleBlinkTimer.unref === "function") {
            titleBlinkTimer.unref();
          }
        } else if (savedBaseTitle !== null) {
          syncObservedBaseTitle();
          writeBlinkTitle(formatFallbackTitle(savedBaseTitle, titleBlinkSession, titleBlinkTick));
        }
      }

      function applyPayload(data) {
        if (disposed || !data || typeof data !== "object") return false;
        const incomingVersion = data.version;
        const incomingInstanceId =
          typeof data.instanceId === "string" && data.instanceId.trim()
            ? data.instanceId.trim()
            : null;
        if (
          !shouldApplyVersion(
            lastVersion,
            incomingVersion,
            lastInstanceId,
            incomingInstanceId,
            retiredInstanceIds,
          )
        ) {
          return false;
        }
        if (incomingInstanceId && incomingInstanceId !== lastInstanceId) {
          if (lastInstanceId) {
            retiredInstanceIds.add(lastInstanceId);
            if (retiredInstanceIds.size > 20) {
              const oldest = retiredInstanceIds.values().next().value;
              if (oldest !== undefined) retiredInstanceIds.delete(oldest);
            }
          }
          lastInstanceId = incomingInstanceId;
          lastVersion = isPositiveInteger(incomingVersion) ? incomingVersion : null;
        } else if (isPositiveInteger(incomingVersion)) {
          lastVersion = incomingVersion;
        }

        const nextSnap = data.state || state.snapshot;
        const nextBridge = data.bridge !== undefined ? data.bridge : state.bridge;
        const nextHud = data.hud !== undefined ? data.hud : state.hud;
        const nextSceneGuard = data.sceneGuard !== undefined ? data.sceneGuard : state.sceneGuard;
        const nextSceneBypassUntil =
          data.sceneBypassUntil !== undefined ? data.sceneBypassUntil : state.sceneBypassUntil;
        const nextPendingReturn =
          data.pendingReturn !== undefined ? data.pendingReturn : state.pendingReturn;
        const nextHealth = data.health !== undefined ? data.health : state.health;
        const nextMetrics = data.metrics !== undefined ? data.metrics : state.metrics;
        const nextActiveId = nextSnap?.activeSummonedSessionId || null;
        const preFocusSid =
          typeof data.preFocusSessionId === "string" && data.preFocusSessionId.trim()
            ? data.preFocusSessionId.trim()
            : null;
        const nextActiveSession = nextActiveId
          ? nextSnap?.activeSession ||
            nextSnap?.pinnedSessions?.find((item) => item.sessionId === nextActiveId) ||
            null
          : null;
        const autoOpenKey = nextActiveId
          ? `${nextActiveId}:${nextActiveSession?.summonToken || nextActiveSession?.summonedAt || nextActiveSession?.waitingSince || ""}`
          : null;

        const isSidebarBounceMode =
          nextSnap?.config?.summonPresentation === "sidebar_pin_bounce" ||
          nextActiveSession?.summonOrigin === "sidebar_pin_bounce";

        if (!isSidebarBounceMode && preFocusSid && preFocusSid !== lastPreFocusedId) {
          lastPreFocusedId = preFocusSid;
          try {
            ctx?.get?.("uiWorkspace")?.openSession?.(preFocusSid);
          } catch {
            // 安全防御，避免宿主接口变化影响插件
          }
        }

        if (shouldAutoOpenSummonedSession(prevActiveId, nextActiveId) && autoOpenKey !== lastAutoOpenedKey) {
          lastAutoOpenedKey = autoOpenKey;
          if (!isSidebarBounceMode && nextActiveId !== lastPreFocusedId) {
            try {
              ctx?.get?.("uiWorkspace")?.openSession?.(nextActiveId);
            } catch {
              // 安全防御，避免宿主接口变化影响插件
            }
          }

          const isFallback = shouldUseFallbackAlerts({
            bridge: nextBridge,
            health: nextHealth,
            config: nextSnap?.config,
          });
          if (
            isFallback &&
            nextSnap?.config?.enableWebNotification !== false &&
            nextActiveSession
          ) {
            dispatchBrowserNotification({
              NotificationCtor: resolveNotificationCtor(),
              session: withDisplayTitle(nextActiveSession),
              onClick: (sid) => {
                if (disposed) return;
                try {
                  winObj?.focus?.();
                } catch {
                  // 忽略窗口聚焦异常
                }
                try {
                  ctx?.get?.("uiWorkspace")?.openSession?.(sid);
                } catch {
                  // 忽略切换线程异常
                }
              },
            });
          }
          if (nextSnap?.config?.enableSoundCue === true) {
            playGentleSoundCue(resolveAudioContextCtor());
          }
        }
        if (!nextActiveId && !preFocusSid) {
          lastAutoOpenedKey = null;
          lastPreFocusedId = null;
        } else if (!nextActiveId) {
          lastAutoOpenedKey = null;
        }
        prevActiveId = nextActiveId;
        state = {
          ...state,
          snapshot: nextSnap,
          bridge: nextBridge,
          hud: nextHud,
          sceneGuard: nextSceneGuard,
          sceneBypassUntil: nextSceneBypassUntil,
          pendingReturn: nextPendingReturn,
          health: nextHealth,
          metrics: nextMetrics,
          lastVersion,
        };
        syncTitleBlink();
        notify();
        return true;
      }

      function setOverviewOpen(nextOpen) {
        const resolved = Boolean(nextOpen);
        if (state.overviewOpen === resolved) return;
        state = { ...state, overviewOpen: resolved };
        notify();
      }

      function toggleOverview() {
        setOverviewOpen(!state.overviewOpen);
      }

      async function requestJson(url, reqOptions = {}) {
        if (!fetchImpl) {
          throw new Error("fetch_unavailable");
        }
        const res = await fetchImpl(url, {
          credentials: "same-origin",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
          },
          ...reqOptions,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return res.json();
      }

      async function refresh(force = false) {
        if (disposed) return;
        try {
          const url = force
            ? "/plugins/focus-summon/state?force=1"
            : "/plugins/focus-summon/state";
          const data = await requestJson(url, { method: "GET" });
          applyPayload(data);
        } catch {
          // 轮询出错静默忽略，待下次恢复
        } finally {
          if (!disposed && state.transport !== "sse") {
            scheduleNextPoll();
          }
        }
      }

      function scheduleNextPoll() {
        if (disposed || listeners.size === 0 || state.transport === "sse") return;
        clearPollTimer();
        const interval = computePollIntervalMs(state.snapshot);
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void refresh(false);
        }, interval);
      }

      function scheduleReconnect() {
        if (disposed || listeners.size === 0) return;
        if (reconnectTimer !== null) return;
        const delay = computeReconnectDelayMs(reconnectAttempt);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!disposed && listeners.size > 0) {
            connectSse();
          }
        }, delay);
      }

      function connectSse() {
        if (disposed || listeners.size === 0) return;
        const EventSourceCtor = resolveEventSourceCtor();
        if (!EventSourceCtor) {
          setTransport("polling");
          void refresh(false);
          return;
        }

        clearReconnectTimer();
        closeEventSource();

        const es = new EventSourceCtor("/plugins/focus-summon/events", {
          withCredentials: true,
        });
        eventSource = es;

        sseStateListener = (evt) => {
          if (disposed || eventSource !== es) return;
          try {
            const raw = typeof evt?.data === "string" ? evt.data : "";
            if (!raw) return;
            const parsed = JSON.parse(raw);
            applyPayload(parsed);
          } catch {
            // 忽略非法 JSON 事件帧
          }
        };

        if (typeof es.addEventListener === "function") {
          es.addEventListener("state", sseStateListener);
        }

        es.onopen = () => {
          if (disposed || eventSource !== es) return;
          reconnectAttempt = 0;
          clearReconnectTimer();
          clearPollTimer();
          setTransport("sse");
        };

        es.onerror = () => {
          if (disposed || eventSource !== es) return;
          closeEventSource();
          setTransport("polling");
          scheduleNextPoll();
          scheduleReconnect();
        };
      }

      async function postPin(payload) {
        if (disposed) return null;
        try {
          const data = await requestJson("/plugins/focus-summon/pin", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          if (disposed) return null;
          applyPayload(data);
          if (data?.result?.softLimitExceeded && data?.result?.warningMessage) {
            showToast(data.result.warningMessage);
          }
          return data;
        } catch (err) {
          if (!disposed) showToast(`切换关注状态失败：${err?.message || "请重试"}`);
          return null;
        }
      }

      async function postAction(payload) {
        if (disposed) return null;
        try {
          const data = await requestJson("/plugins/focus-summon/action", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          if (disposed) return null;
          applyPayload(data);
          if (payload.action === "resetMetrics" || payload.action === "reset-metrics") {
            showToast("已清空本地防烂尾复盘统计");
          }
          if (payload.action === "resetBridge") {
            showToast(
              data?.health?.bridge?.circuitState === "open"
                ? "调度桥仍未恢复，请稍后再试"
                : "已重置原生调度桥，调度恢复正常",
            );
          }
          if (payload.action === "bypassScene" || payload.action === "bypass-scene") {
            const mins = Number(payload.minutes) || 60;
            showToast(`已临时放行会议/全屏/免打扰限制 ${mins} 分钟（锁屏与系统弹窗仍严格保护）`);
          }
          if (payload.action === "clearSceneBypass" || payload.action === "clear-scene-bypass") {
            showToast("已恢复防社死场景守卫");
          }
          if (payload.action === "testSummon" || payload.action === "testReturn") {
            if (data?.bridgeRes?.ok) {
              showToast(
                payload.action === "testSummon"
                  ? "已测试拉起至主屏居中位置"
                  : "已测试退回副屏并还原焦点",
              );
            } else {
              showToast(data?.bridgeRes?.message || "原生窗口调度未就绪，请检查辅助功能权限");
            }
          }
          return data;
        } catch (err) {
          if (!disposed) showToast(`提醒操作执行失败：${err?.message || "请重试"}`);
          return null;
        }
      }

      async function fetchDoctor() {
        if (disposed) return null;
        state = { ...state, doctorLoading: true };
        notify();
        try {
          const data = await requestJson("/plugins/focus-summon/doctor", { method: "GET" });
          if (disposed) return null;
          state = {
            ...state,
            doctorLoading: false,
            doctorReport: data?.report || null,
          };
          notify();
          return data;
        } catch (err) {
          if (disposed) return null;
          state = { ...state, doctorLoading: false };
          notify();
          showToast(`运行健康体检失败：${err?.message || "请重试"}`);
          return null;
        }
      }

      async function postConfig(patch) {
        if (disposed) return null;
        try {
          const data = await requestJson("/plugins/focus-summon/config", {
            method: "POST",
            body: JSON.stringify(patch),
          });
          if (disposed) return null;
          applyPayload(data);
          return data;
        } catch (err) {
          if (!disposed) showToast(`更新配置失败：${err?.message || "请重试"}`);
          return null;
        }
      }

      function subscribe(fn) {
        if (disposed) return () => {};
        listeners.add(fn);
        if (listeners.size === 1) {
          if (resolveEventSourceCtor()) {
            connectSse();
          } else {
            setTransport("polling");
            void refresh(false);
          }
        }
        return () => {
          listeners.delete(fn);
          if (listeners.size === 0) {
            clearPollTimer();
            clearReconnectTimer();
            closeEventSource();
            setTransport("idle");
          }
        };
      }

      let focusListener = null;
      let visibilityListener = null;

      function attachWindowWakeListeners() {
        if (winObj && typeof winObj.addEventListener === "function") {
          focusListener = () => {
            if (!disposed && listeners.size > 0 && state.transport !== "sse") {
              void refresh(false);
            }
          };
          winObj.addEventListener("focus", focusListener);
        }
        if (docObj && typeof docObj.addEventListener === "function") {
          visibilityListener = () => {
            if (!disposed) {
              syncTitleBlink();
            }
            if (!disposed && listeners.size > 0 && !docObj.hidden && state.transport !== "sse") {
              void refresh(false);
            }
          };
          docObj.addEventListener("visibilitychange", visibilityListener);
        }
      }

      attachWindowWakeListeners();

      function dispose() {
        disposed = true;
        stopTitleBlink();
        clearPollTimer();
        clearReconnectTimer();
        closeEventSource();
        if (toastTimer) {
          clearTimeout(toastTimer);
          toastTimer = null;
        }
        if (focusListener && winObj && typeof winObj.removeEventListener === "function") {
          winObj.removeEventListener("focus", focusListener);
        }
        if (visibilityListener && docObj && typeof docObj.removeEventListener === "function") {
          docObj.removeEventListener("visibilitychange", visibilityListener);
        }
        listeners.clear();
        state = { ...state, transport: "idle" };
      }

      return {
        getState: () => state,
        subscribe,
        refresh,
        fetchDoctor,
        postPin,
        postAction,
        postConfig,
        setOverviewOpen,
        toggleOverview,
        showToast,
        dispose,
      };
    }

    function apply(ctx) {
      const ReactMod = resolveReact();
      const h = ReactMod?.createElement;
      if (!h || typeof ReactMod?.useState !== "function" || typeof ReactMod?.useEffect !== "function") {
        return () => {};
      }
      function useStoreSnapshot(storeObj) {
        const [snap, setSnap] = ReactMod.useState(() => storeObj.getState());
        ReactMod.useEffect(() => {
          setSnap(storeObj.getState());
          return storeObj.subscribe((next) => setSnap(next));
        }, [storeObj]);
        return snap;
      }
      ensureStyleInjected();
      const store = createClientStore(ctx);

      function useSceneBypassRemaining(sceneBypassUntil) {
        const [nowMs, setNowMs] = ReactMod.useState(() => Date.now());
        ReactMod.useEffect(() => {
          if (typeof sceneBypassUntil !== "number" || sceneBypassUntil <= Date.now()) {
            return undefined;
          }
          setNowMs(Date.now());
          const timer = setInterval(() => setNowMs(Date.now()), 15_000);
          return () => clearInterval(timer);
        }, [sceneBypassUntil]);
        return getSceneBypassRemainingMs(sceneBypassUntil, nowMs);
      }

      function HeaderPinButton({ sessionId }) {
        const snap = useStoreSnapshot(store);
        const bypassRemainingMs = useSceneBypassRemaining(snap.sceneBypassUntil);
        const sid = String(sessionId || "").trim();
        if (!sid) return null;

        const pinnedItem = snap.snapshot?.pinnedSessions?.find((s) => s.sessionId === sid) || null;
        const isDeferred = Boolean(
          pinnedItem && pinnedItem.phase === "waiting_idle" && pinnedItem.deferredReason,
        );
        const hasBypassable = hasBypassableDeferredSession(snap.snapshot, snap.sceneGuard);
        const badge = isDeferred
          ? {
              label: `场景暂避中：${formatSceneBlockedLabel(pinnedItem.deferredReason)}`,
              tone: "deferred",
              icon: "🔇",
            }
          : pinnedItem
            ? formatPhaseBadge(pinnedItem.phase, pinnedItem.snoozeRemainingMs)
            : { label: "关注", tone: "idle", icon: "📌" };

        const handleClick = () => {
          if (isDeferred) {
            store.setOverviewOpen(true);
            return;
          }
          let title = "";
          try {
            title =
              ctx.get?.("sessions")?.list?.getSnapshot?.()?.byId?.[sid]?.title || "";
          } catch {
            title = "";
          }
          void store.postPin({
            sessionId: sid,
            action: "toggle",
            title,
          });
        };

        const pinnedCount =
          snap.snapshot?.pinnedCount ?? snap.snapshot?.pinnedSessions?.length ?? 0;

        return h(
          "div",
          { className: "dsh-fs-header-group" },
          isDeferred
            ? h(
                "span",
                {
                  className: "dsh-fs-pin-btn",
                  "data-tone": badge.tone,
                  role: "status",
                  title: `${pinnedItem.deferredDetail || "当前场景不宜打扰"}；场景解除或临时放行后将自动补呈报`,
                },
                h("span", null, badge.icon),
                h("span", null, badge.label),
              )
            : h(
                "button",
                {
                  type: "button",
                  className: "dsh-fs-pin-btn",
                  "data-tone": badge.tone,
                  title: pinnedItem
                    ? "点击取消当前线程的完成提醒"
                    : "开启完成提醒：后台跑完或需要审批时主动提醒你",
                  onClick: handleClick,
                },
                h("span", null, badge.icon),
                h("span", null, badge.label),
              ),
          bypassRemainingMs > 0
            ? h(
                "button",
                {
                  type: "button",
                  className: "dsh-fs-bypass-btn",
                  "data-active": "true",
                  "data-fs-action": "clearSceneBypass",
                  title: `已临时放行非锁屏场景限制，剩余 ${formatCountdownText(bypassRemainingMs)}，点击取消放行`,
                  onClick: () => void store.postAction({ action: "clearSceneBypass" }),
                },
                `🔓 放行中 ${formatSceneBypassLabel(bypassRemainingMs)} ✕`,
              )
            : hasBypassable
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-bypass-btn",
                    "data-fs-action": "bypassScene",
                    title: "临时放行会议/全屏/免打扰限制 60 分钟并立即补呈报（锁屏与系统弹窗仍严格保护）",
                    onClick: () => void store.postAction({ action: "bypassScene", minutes: 60 }),
                  },
                  "🔓 临时放行 60m",
                )
              : null,
          pinnedCount > 0
            ? h(
                "button",
                {
                  type: "button",
                  className: "dsh-fs-overview-btn",
                  "data-active": String(Boolean(snap.overviewOpen)),
                  title: "打开关注列表（管理全部正在监听的线程）",
                  onClick: () => store.toggleOverview(),
                },
                `📋 ${pinnedCount}`,
              )
            : null,
        );
      }

      function FocusSummonOverlay({ useSessions } = {}) {
        const snap = useStoreSnapshot(store);
        const active = snap.snapshot?.activeSession || null;
        const queue = snap.snapshot?.summonQueue || [];
        const previews = snap.snapshot?.previewSessions || [];
        const pinnedSessions = snap.snapshot?.pinnedSessions || [];
        const cfg = snap.snapshot?.config || {};
        const pendingReturn = snap.pendingReturn || null;
        const overviewOpen = Boolean(snap.overviewOpen);
        const snoozeMins = cfg.snoozeMinutes ?? 5;
        const extraQueueCount = Math.max(0, queue.length - 1);
        const axRevoked = shouldWarnAccessibilityRevoked(snap.bridge, snap.snapshot);
        const bypassRemainingMs = useSceneBypassRemaining(snap.sceneBypassUntil);
        const hasBypassableDeferred = hasBypassableDeferredSession(snap.snapshot, snap.sceneGuard);
        const [collapsedBannerKey, setCollapsedBannerKey] = ReactMod.useState(null);
        const [ackedFlashKey, setAckedFlashKey] = ReactMod.useState(null);
        const [dismissedCardKeys, setDismissedCardKeys] = ReactMod.useState(() => ({}));
        const [dockEl, setDockEl] = ReactMod.useState(null);
        const liveSessions = typeof useSessions === "function" ? useSessions((list) => list) : null;
        const titleOf = (item) => resolveDisplayTitle(item, liveSessions || readSessionList(ctx));

        ReactMod.useEffect(() => {
          if (!dockEl || typeof window === "undefined" || typeof document === "undefined") return undefined;
          return attachSidebarDock(dockEl, document, window);
        }, [dockEl]);
        const activeBannerKey = active
          ? `${active.sessionId}:${active.summonToken || ""}`
          : null;
        const isSidebarBounceMode = Boolean(
          cfg.summonPresentation === "sidebar_pin_bounce" ||
            active?.summonOrigin === "sidebar_pin_bounce",
        );
        const makeCardKey = (item) =>
          `${item?.sessionId || ""}:${item?.summonToken || item?.summonedAt || ""}`;
        const sidebarReadySessions = isSidebarBounceMode
          ? pinnedSessions.filter(
              (s) => s && s.phase === "summoned" && !dismissedCardKeys[makeCardKey(s)],
            )
          : [];
        const dismissSidebarCard = (item) => {
          const cardKey = makeCardKey(item);
          setDismissedCardKeys((prev) => ({ ...prev, [cardKey]: true }));
          void store.postAction({
            action: "dismiss",
            sessionId: item.sessionId,
            keepWindow: true,
          });
        };
        const isInPlaceFlashActive = Boolean(
          !isSidebarBounceMode &&
            active &&
            activeBannerKey &&
            ackedFlashKey !== activeBannerKey &&
            (active.summonOrigin === "in_place_flash" || cfg.summonPresentation === "in_place_flash"),
        );

        ReactMod.useEffect(() => {
          if (!isInPlaceFlashActive || typeof window === "undefined") return;
          const stopFlash = () => setAckedFlashKey(activeBannerKey);
          window.addEventListener("pointerdown", stopFlash, true);
          window.addEventListener("keydown", stopFlash, true);
          return () => {
            window.removeEventListener("pointerdown", stopFlash, true);
            window.removeEventListener("keydown", stopFlash, true);
          };
        }, [isInPlaceFlashActive, activeBannerKey]);

        const bannerCollapsed =
          Boolean(activeBannerKey) &&
          typeof collapsedBannerKey === "string" &&
          collapsedBannerKey === activeBannerKey;

        if (!active && previews.length === 0 && !snap.toast && !pendingReturn && !overviewOpen) {
          return null;
        }

        const openSession = (sid) => {
          try {
            ctx.get?.("uiWorkspace")?.openSession?.(sid);
          } catch {
            // 忽略异常
          }
        };

        const currentWorkspaceSid = resolveCurrentWorkspaceSessionId(ctx.get?.("uiWorkspace"));
        const showSwitchBtn = active ? shouldShowSwitchSessionButton(active.sessionId, currentWorkspaceSid) : false;
        const activeSummaryText = active ? selectDisplaySummary(active) : "";

        const sortedOverviewSessions = overviewOpen ? sortSessionsForOverview(pinnedSessions) : [];

        return h(
          "div",
          { className: "dsh-fs-overlay-root" },
          isSidebarBounceMode && sidebarReadySessions.length > 0
            ? h(
                "div",
                {
                  className: "dsh-fs-sidebar-dock",
                  ref: setDockEl,
                  "aria-live": "polite",
                },
                sidebarReadySessions.slice(0, 4).map((item) => {
                  const summary = toPlainLine(selectDisplaySummary(item)) || "点击查看详情";
                  const cardTitle = titleOf(item);
                  return h(
                    "div",
                    {
                      key: `${item.sessionId}:${item.summonToken || ""}`,
                      className: "dsh-fs-sidebar-card",
                      "data-reason": item.triggerReason || "turn-end",
                      role: "button",
                      tabIndex: 0,
                      onClick: (ev) => {
                        ev.stopPropagation();
                        openSession(item.sessionId);
                        dismissSidebarCard(item);
                      },
                      onKeyDown: (ev) => {
                        if (ev.key === "Enter" || ev.key === " ") {
                          ev.preventDefault();
                          ev.stopPropagation();
                          openSession(item.sessionId);
                          dismissSidebarCard(item);
                        }
                      },
                    },
                    h(
                      "div",
                      { className: "dsh-fs-sidebar-card-head" },
                      h(
                        "span",
                        { className: "dsh-fs-sidebar-card-status" },
                        h("span", { className: "dsh-fs-sidebar-dot" }),
                        formatTriggerLabel(item.triggerReason),
                      ),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "dsh-fs-sidebar-close",
                          title: "忽略提醒",
                          onPointerDown: (ev) => ev.stopPropagation(),
                          onClick: (ev) => {
                            ev.stopPropagation();
                            dismissSidebarCard(item);
                          },
                        },
                        "✕",
                      ),
                    ),
                    h("div", { className: "dsh-fs-sidebar-card-title", title: cardTitle }, cardTitle),
                    h("div", { className: "dsh-fs-sidebar-card-detail" }, summary),
                  );
                }),
              )
            : null,
          isInPlaceFlashActive
            ? h("div", {
                className: "dsh-fs-flash-frame",
                "data-reason": active?.triggerReason || "turn-end",
                "aria-hidden": "true",
              })
            : null,
          active && !isSidebarBounceMode
            ? bannerCollapsed
              ? h(
                  "div",
                  {
                    className: `dsh-fs-banner dsh-fs-banner-collapsed${isInPlaceFlashActive ? " dsh-fs-banner-flashing" : ""}`,
                    onMouseEnter: () => {
                      if (snap.pendingReturn) {
                        void store.postAction({ action: "cancelReturn" });
                      }
                    },
                  },
                  h(
                    "span",
                    {
                      className: "dsh-fs-badge",
                      "data-reason": active.triggerReason || "turn-end",
                    },
                    formatTriggerLabel(active.triggerReason),
                  ),
                  h("span", { className: "dsh-fs-title" }, titleOf(active)),
                  h(
                    "div",
                    { className: "dsh-fs-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn",
                        "data-fs-no-auto-cancel": "true",
                        onClick: () =>
                          void store.postAction({
                            action: "dismiss",
                            sessionId: active.sessionId,
                          }),
                      },
                      "↩️ 退回",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-primary",
                        "data-fs-no-auto-cancel": "true",
                        onClick: () =>
                          void store.postAction({
                            action: "archive",
                            sessionId: active.sessionId,
                          }),
                      },
                      "✅ 完成",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn",
                        "data-fs-action": "expandBanner",
                        title: "展开完整提醒横幅",
                        onClick: () => setCollapsedBannerKey(null),
                      },
                      "▾ 展开",
                    ),
                  ),
                )
              : h(
                  "div",
                  {
                    className: "dsh-fs-banner",
                    onMouseEnter: () => {
                      if (snap.pendingReturn) {
                        void store.postAction({ action: "cancelReturn" });
                      }
                    },
                  },
                  h(
                    "div",
                    { className: "dsh-fs-banner-info" },
                    h(
                      "div",
                      { className: "dsh-fs-banner-head" },
                      h(
                        "span",
                        {
                          className: "dsh-fs-badge",
                          "data-reason": active.triggerReason || "turn-end",
                        },
                        formatTriggerLabel(active.triggerReason),
                      ),
                      h("span", { className: "dsh-fs-title" }, titleOf(active)),
                      active.procrastinationWarning
                        ? h(
                            "span",
                            { className: "dsh-fs-procrastination-pill" },
                            `🔥 已连续推迟 ${active.snoozeCount} 次`,
                          )
                        : null,
                      formatSummonOriginText(active.summonOrigin)
                        ? h(
                            "span",
                            { className: "dsh-fs-queue-pill", "data-origin": active.summonOrigin },
                            formatSummonOriginText(active.summonOrigin),
                          )
                        : null,
                      extraQueueCount > 0
                        ? h(
                            "span",
                            { className: "dsh-fs-queue-pill" },
                            `另有 ${extraQueueCount} 个待批`,
                          )
                        : null,
                    ),
                    activeSummaryText
                      ? h(
                          "div",
                          { className: "dsh-fs-summary" },
                          activeSummaryText,
                        )
                      : null,
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-actions" },
                    showSwitchBtn
                      ? h(
                          "button",
                          {
                            type: "button",
                            className: "dsh-fs-btn",
                            onClick: () => openSession(active.sessionId),
                          },
                          "🎯 切到该线程",
                        )
                      : null,
                    active.summonOrigin !== "already_on_primary"
                      ? h(
                          "button",
                          {
                            type: "button",
                            className: "dsh-fs-btn",
                            "data-fs-action": "keepOnPrimary",
                            onClick: () =>
                              void store.postAction({
                                action: "keepOnPrimary",
                                sessionId: active.sessionId,
                              }),
                          },
                          "📌 留在主屏",
                        )
                      : null,
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn",
                        "data-fs-no-auto-cancel": "true",
                        onClick: () =>
                          void store.postAction({
                            action: "dismiss",
                            sessionId: active.sessionId,
                          }),
                      },
                      "↩️ 退回副屏",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-warn",
                        "data-fs-no-auto-cancel": "true",
                        onClick: () =>
                          void store.postAction({
                            action: "snooze",
                            sessionId: active.sessionId,
                            minutes: snoozeMins,
                          }),
                      },
                      `⏰ 稍后提醒 (${snoozeMins}m)`,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-tomorrow",
                        "data-fs-no-auto-cancel": "true",
                        onClick: () =>
                          void store.postAction({
                            action: "snoozeTomorrow",
                            sessionId: active.sessionId,
                          }),
                      },
                      "🌙 明日再办",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-primary",
                        "data-fs-no-auto-cancel": "true",
                        onClick: () =>
                          void store.postAction({
                            action: "archive",
                            sessionId: active.sessionId,
                          }),
                      },
                      "✅ 标记完成",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn",
                        "data-fs-action": "collapseBanner",
                        title: "折叠为迷你胶囊",
                        onClick: () => setCollapsedBannerKey(activeBannerKey),
                      },
                      "▴ 收起",
                    ),
                  ),
                )
            : null,
          pendingReturn
            ? h(
                "div",
                { className: "dsh-fs-pending-return-bar" },
                h("span", null, "⏳ 即将自动退回副屏"),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn dsh-fs-btn-primary",
                    onClick: () => void store.postAction({ action: "cancelReturn" }),
                  },
                  "✋ 留下别走",
                ),
              )
            : null,
          snap.toast ? h("div", { className: "dsh-fs-toast" }, snap.toast) : null,
          axRevoked
            ? h(
                "div",
                { className: "dsh-fs-alert", "data-kind": "ax-revoked" },
                h("span", null, "⚠️ 辅助功能权限已被撤销，暂时无法自动调整窗口"),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn dsh-fs-btn-warn",
                    onClick: () => void store.postAction({ action: "requestAccessibility" }),
                  },
                  "一键去授权",
                ),
              )
            : null,
          previews.length > 0
            ? h(
                "div",
                { className: "dsh-fs-preview-bar" },
                h(
                  "span",
                  null,
                  `⏳ 「${titleOf(previews[0])}」已就绪，停手后自动弹至主屏`,
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn",
                    onClick: () =>
                      void store.postAction({
                        action: "summon",
                        sessionId: previews[0].sessionId,
                      }),
                  },
                  "立即拉起",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn dsh-fs-btn-warn",
                    "data-fs-no-auto-cancel": "true",
                    onClick: () =>
                      void store.postAction({
                        action: "snooze",
                        sessionId: previews[0].sessionId,
                        minutes: snoozeMins,
                      }),
                  },
                  "稍后",
                ),
              )
            : null,
          overviewOpen
            ? h(
                "div",
                {
                  className: "dsh-fs-overview-backdrop",
                  onClick: (evt) => {
                    if (evt.target === evt.currentTarget) {
                      store.setOverviewOpen(false);
                    }
                  },
                },
                h(
                  "div",
                  { className: "dsh-fs-overview-card" },
                  h(
                    "div",
                    { className: "dsh-fs-overview-head" },
                    h(
                      "div",
                      { className: "dsh-fs-overview-title" },
                      `📌 关注列表（${sortedOverviewSessions.length}）`,
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn",
                        onClick: () => store.setOverviewOpen(false),
                      },
                      "✕ 关闭",
                    ),
                  ),
                  bypassRemainingMs > 0 || hasBypassableDeferred
                    ? h(
                        "div",
                        { className: "dsh-fs-scene-note dsh-fs-scene-note-row" },
                        h(
                          "span",
                          null,
                          bypassRemainingMs > 0
                            ? `🔓 已临时放行会议/全屏/免打扰，剩余 ${formatCountdownText(bypassRemainingMs)}（锁屏与系统弹窗仍保护）`
                            : "🔇 存在因会议/全屏/免打扰暂避的线程，可临时放行",
                        ),
                        bypassRemainingMs > 0
                          ? h(
                              "button",
                              {
                                type: "button",
                                className: "dsh-fs-btn",
                                "data-fs-action": "clearSceneBypass",
                                onClick: () => void store.postAction({ action: "clearSceneBypass" }),
                              },
                              "取消放行",
                            )
                          : h(
                              "button",
                              {
                                type: "button",
                                className: "dsh-fs-btn dsh-fs-btn-warn",
                                "data-fs-action": "bypassScene",
                                onClick: () =>
                                  void store.postAction({ action: "bypassScene", minutes: 60 }),
                              },
                              "🔓 临时放行 60m",
                            ),
                      )
                    : null,
                  h(
                    "div",
                    { className: "dsh-fs-overview-list" },
                    sortedOverviewSessions.length === 0
                      ? h(
                          "div",
                          { className: "dsh-fs-summary" },
                          "暂无正在监听的线程。",
                        )
                      : sortedOverviewSessions.map((item) => {
                          const itemDeferred = Boolean(
                            item.phase === "waiting_idle" && item.deferredReason,
                          );
                          const itemBadge = itemDeferred
                            ? {
                                label: `暂避：${formatSceneBlockedLabel(item.deferredReason)}`,
                                icon: "🔇",
                              }
                            : formatPhaseBadge(item.phase, item.snoozeRemainingMs);
                          const detailText =
                            item.phase === "snoozed"
                              ? `稍后提醒剩余 ${formatCountdownText(item.snoozeRemainingMs)}`
                              : selectDisplaySummary(item) || "后台监听中";

                          return h(
                            "div",
                            {
                              key: item.sessionId,
                              className: item.procrastinationWarning
                                ? "dsh-fs-overview-item dsh-fs-overview-item-warn"
                                : "dsh-fs-overview-item",
                            },
                            h(
                              "div",
                              { className: "dsh-fs-overview-item-info" },
                              h(
                                "div",
                                { className: "dsh-fs-overview-item-top" },
                                h(
                                  "span",
                                  { className: "dsh-fs-badge" },
                                  `${itemBadge.icon} ${itemBadge.label}`,
                                ),
                                h(
                                  "span",
                                  { className: "dsh-fs-title" },
                                  titleOf(item),
                                ),
                                item.procrastinationWarning
                                  ? h(
                                      "span",
                                      { className: "dsh-fs-procrastination-pill" },
                                      `🔥 连续推迟 ${item.snoozeCount} 次`,
                                    )
                                  : item.snoozeCount > 0
                                    ? h(
                                        "span",
                                        { className: "dsh-fs-queue-pill" },
                                        `推迟 ${item.snoozeCount} 次`,
                                      )
                                    : null,
                              ),
                              h("div", { className: "dsh-fs-summary" }, detailText),
                            ),
                            h(
                              "div",
                              { className: "dsh-fs-actions" },
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "dsh-fs-btn",
                                  onClick: () => {
                                    openSession(item.sessionId);
                                    store.setOverviewOpen(false);
                                  },
                                },
                                "🎯 跳转",
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "dsh-fs-btn",
                                  onClick: () => {
                                    void store.postAction({
                                      action: "summon",
                                      sessionId: item.sessionId,
                                    });
                                    store.setOverviewOpen(false);
                                  },
                                },
                                "⚡ 拉起",
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "dsh-fs-btn dsh-fs-btn-warn",
                                  "data-fs-no-auto-cancel": "true",
                                  onClick: () =>
                                    void store.postAction({
                                      action: "snooze",
                                      sessionId: item.sessionId,
                                      minutes: snoozeMins,
                                    }),
                                },
                                "⏰ 稍后",
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "dsh-fs-btn dsh-fs-btn-tomorrow",
                                  "data-fs-no-auto-cancel": "true",
                                  onClick: () =>
                                    void store.postAction({
                                      action: "snoozeTomorrow",
                                      sessionId: item.sessionId,
                                    }),
                                },
                                "🌙 明日再办",
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "dsh-fs-btn dsh-fs-btn-primary",
                                  "data-fs-no-auto-cancel": "true",
                                  onClick: () =>
                                    void store.postAction({
                                      action: "archive",
                                      sessionId: item.sessionId,
                                    }),
                                },
                                "✅ 完成",
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "dsh-fs-btn",
                                  "data-fs-no-auto-cancel": "true",
                                  onClick: () =>
                                    void store.postPin({
                                      sessionId: item.sessionId,
                                      action: "unpin",
                                    }),
                                },
                                "✖ 取消关注",
                              ),
                            ),
                          );
                        }),
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-overview-footer" },
                    h(
                      "span",
                      { className: "dsh-fs-shortcut-hint" },
                      "快捷键：Esc 撤销退回/关面板 · ⌘⇧D 关注列表 · ⌥⇧R 退回 · ⌥⇧S 稍后 · ⌥⇧A 完成",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-seg-btn",
                        "data-active": String(cfg.enabled !== false),
                        onClick: () => void store.postConfig({ enabled: cfg.enabled === false }),
                      },
                      cfg.enabled !== false ? "⏸ 暂停提醒" : "▶ 恢复提醒",
                    ),
                  ),
                ),
              )
            : null,
        );
      }

      function FocusSummonSettingsRow() {
        const snap = useStoreSnapshot(store);
        ReactMod.useEffect(() => {
          void store.refresh(true);
        }, []);

        const cfg = snap.snapshot?.config || {
          enabled: true,
          autoReturnOnSubmit: true,
          autoReturnDelayMs: 1200,
          idleGuardMs: 2000,
          previewLeadMs: 1200,
          snoozeMinutes: 5,
          procrastinationThreshold: 3,
          maxPinnedSessions: 2,
          assistUnpinnedBlocking: true,
          summonPresentation: "sidebar_pin_bounce",
          autoPinLongTurnSec: 15,
          enableWebNotification: true,
          enableSoundCue: false,
        };
        const notifCtor =
          typeof window !== "undefined" && typeof window.Notification === "function"
            ? window.Notification
            : typeof globalThis !== "undefined" && typeof globalThis.Notification === "function"
              ? globalThis.Notification
              : null;
        const [notifPermission, setNotifPermission] = ReactMod.useState(() =>
          notifCtor && typeof notifCtor.permission === "string"
            ? notifCtor.permission
            : "unsupported",
        );
        const bridge = snap.bridge || {};
        const fallbackModeActive = shouldUseFallbackAlerts({
          bridge,
          health: snap.health,
          config: cfg,
        });
        const displayModeText =
          bridge.supported === false
            ? "非 macOS（纯前端提示模式）"
            : bridge.binaryMissing
              ? "原生调度桥未编译"
              : bridge.mode === "dual"
                ? `双屏物理调度（共 ${bridge.displayCount || 2} 块屏幕）`
                : bridge.mode === "single"
                  ? "单屏兼容模式"
                  : "正在检测屏幕状态";

        const axText =
          bridge.accessibilityTrusted === true
            ? "已授权 ✅"
            : bridge.accessibilityTrusted === false
              ? "未授权 ⚠️（需开启辅助功能权限）"
              : "未知";

        const transportText =
          snap.transport === "sse"
            ? "实时推送（SSE）"
            : snap.transport === "polling"
              ? "兜底轮询"
              : "待机";

        const sceneGuardText = formatSceneGuardText(snap.sceneGuard);
        const bypassRemainingMs = useSceneBypassRemaining(snap.sceneBypassUntil);
        const hasBypassableDeferred = hasBypassableDeferredSession(snap.snapshot, snap.sceneGuard);
        const circuitNotice = formatCircuitNotice(snap.health);
        const axRevokedInSettings = shouldWarnAccessibilityRevoked(bridge, snap.snapshot);
        const quietStart = isValidHHMM(cfg.quietHoursStart) ? cfg.quietHoursStart : "22:30";
        const quietEnd = isValidHHMM(cfg.quietHoursEnd) ? cfg.quietHoursEnd : "08:00";

        const renderToggleRow = (label, key, value) =>
          h(
            "div",
            { className: "dsh-fs-row" },
            h("span", null, label),
            h(
              "button",
              {
                type: "button",
                className: "dsh-fs-seg-btn",
                "data-active": String(Boolean(value)),
                onClick: () => void store.postConfig({ [key]: !value }),
              },
              value ? "开启" : "关闭",
            ),
          );

        const renderTimeInput = (key, value) =>
          h("input", {
            type: "time",
            className: "dsh-fs-time-input",
            value,
            onChange: (evt) => {
              const next = String(evt?.target?.value || "").slice(0, 5);
              if (isValidHHMM(next) && next !== value) {
                void store.postConfig({ [key]: next });
              }
            },
          });

        return h(
          "div",
          { className: "dsh-fs-settings-card" },
          h(
            "div",
            { className: "dsh-fs-settings-header" },
            h(
              "div",
              null,
              h("div", { className: "dsh-fs-settings-title" }, "后台任务完成提醒（Focus Summon）"),
              h(
                "div",
                { className: "dsh-fs-settings-desc" },
                "后台长任务跑完或需要审批时，默认在左侧工作区顶部弹出清透提醒卡片（零打断），也可按需切换原地闪动或跨屏拉至主屏。",
              ),
            ),
            h(
              "button",
              {
                type: "button",
                className: "dsh-fs-seg-btn",
                "data-active": String(Boolean(cfg.enabled)),
                onClick: () => void store.postConfig({ enabled: !cfg.enabled }),
              },
              cfg.enabled ? "已启用" : "已暂停",
            ),
          ),
          h(
            "div",
            { className: "dsh-fs-settings-grid" },
            circuitNotice
              ? h(
                  "div",
                  { className: "dsh-fs-alert", "data-kind": "circuit-open" },
                  h("span", null, circuitNotice),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "dsh-fs-btn dsh-fs-btn-primary",
                      onClick: () => void store.postAction({ action: "resetBridge" }),
                    },
                    "🔄 立即恢复调度桥",
                  ),
                )
              : null,
            axRevokedInSettings
              ? h(
                  "div",
                  { className: "dsh-fs-alert", "data-kind": "ax-revoked" },
                  h("span", null, "⚠️ 辅助功能权限已被撤销，当前暂时无法自动调整窗口"),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "dsh-fs-btn dsh-fs-btn-warn",
                      onClick: () => void store.postAction({ action: "requestAccessibility" }),
                    },
                    "一键去授权",
                  ),
                )
              : null,
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "批完自动退回副屏"),
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-fs-seg-btn",
                  "data-active": String(Boolean(cfg.autoReturnOnSubmit)),
                  onClick: () =>
                    void store.postConfig({
                      autoReturnOnSubmit: !cfg.autoReturnOnSubmit,
                    }),
                },
                cfg.autoReturnOnSubmit ? "开启" : "关闭",
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "批完退回延迟"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [300, 1200, 2500].map((ms) =>
                  h(
                    "button",
                    {
                      key: ms,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String((cfg.autoReturnDelayMs ?? 1200) === ms),
                      onClick: () => void store.postConfig({ autoReturnDelayMs: ms }),
                    },
                    `${ms / 1000}s`,
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "防打字停手缓冲"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [1000, 2000, 3000, 5000].map((ms) =>
                  h(
                    "button",
                    {
                      key: ms,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String(cfg.idleGuardMs === ms),
                      onClick: () => void store.postConfig({ idleGuardMs: ms }),
                    },
                    `${ms / 1000}s`,
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "主屏拉窗前 HUD 预告"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [0, 800, 1200, 2000].map((ms) =>
                  h(
                    "button",
                    {
                      key: ms,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String((cfg.previewLeadMs ?? 1200) === ms),
                      onClick: () => void store.postConfig({ previewLeadMs: ms }),
                    },
                    ms === 0 ? "0s" : `${ms / 1000}s`,
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "默认稍后提醒时长"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [3, 5, 10, 15].map((mins) =>
                  h(
                    "button",
                    {
                      key: mins,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String(cfg.snoozeMinutes === mins),
                      onClick: () => void store.postConfig({ snoozeMinutes: mins }),
                    },
                    `${mins}m`,
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "连续推迟提醒阈值"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [2, 3, 5].map((cnt) =>
                  h(
                    "button",
                    {
                      key: cnt,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String((cfg.procrastinationThreshold ?? 3) === cnt),
                      onClick: () => void store.postConfig({ procrastinationThreshold: cnt }),
                    },
                    `${cnt} 次`,
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "建议同时关注上限（软提醒）"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [1, 2, 3].map((cnt) =>
                  h(
                    "button",
                    {
                      key: cnt,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String(cfg.maxPinnedSessions === cnt),
                      onClick: () => void store.postConfig({ maxPinnedSessions: cnt }),
                    },
                    `${cnt} 个`,
                  ),
                ),
              ),
            ),
            renderToggleRow(
              "手动拖回副屏自动对账",
              "reconcileManualReturn",
              cfg.reconcileManualReturn !== false,
            ),
            cfg.reconcileManualReturn !== false
              ? h(
                  "div",
                  { className: "dsh-fs-row" },
                  h("span", null, "手动推回后动作"),
                  h(
                    "div",
                    { className: "dsh-fs-seg" },
                    [
                      { value: "dismiss", label: "结束本轮" },
                      { value: "snooze", label: "自动稍后提醒" },
                    ].map((opt) =>
                      h(
                        "button",
                        {
                          key: opt.value,
                          type: "button",
                          className: "dsh-fs-seg-btn",
                          "data-active": String(
                            (cfg.manualReturnBehavior === "snooze" ? "snooze" : "dismiss") === opt.value,
                          ),
                          onClick: () => void store.postConfig({ manualReturnBehavior: opt.value }),
                        },
                        opt.label,
                      ),
                    ),
                  ),
                )
              : null,
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, `调度模式：${displayModeText}`),
              h("span", null, `辅助功能：${axText}`),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, `通道：${transportText}`),
              snap.lastVersion ? h("span", null, `状态版本：v${snap.lastVersion}`) : null,
            ),
            h("div", { className: "dsh-fs-section-title" }, "防社死智能避让"),
            sceneGuardText || bypassRemainingMs > 0 || hasBypassableDeferred
              ? h(
                  "div",
                  { className: "dsh-fs-scene-note dsh-fs-scene-note-row" },
                  h(
                    "span",
                    null,
                    bypassRemainingMs > 0
                      ? `🔓 已临时放行非锁屏场景限制，剩余 ${formatCountdownText(bypassRemainingMs)}（锁屏与系统弹窗仍严格保护）`
                      : `${sceneGuardText || "🔇 当前有线程因防社死规则暂避中"}${snap.sceneGuard?.detail ? `（${snap.sceneGuard.detail}）` : ""}`,
                  ),
                  bypassRemainingMs > 0
                    ? h(
                        "button",
                        {
                          type: "button",
                          className: "dsh-fs-btn",
                          "data-fs-action": "clearSceneBypass",
                          onClick: () => void store.postAction({ action: "clearSceneBypass" }),
                        },
                        "取消放行",
                      )
                    : hasBypassableDeferred
                      ? h(
                          "button",
                          {
                            type: "button",
                            className: "dsh-fs-btn dsh-fs-btn-warn",
                            "data-fs-action": "bypassScene",
                            onClick: () =>
                              void store.postAction({ action: "bypassScene", minutes: 60 }),
                          },
                          "🔓 临时放行 60m",
                        )
                      : null,
                )
              : null,
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", { className: "dsh-fs-label" }, "呈报方式"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [
                  { value: "sidebar_pin_bounce", label: "左侧工作区置顶跳动（零打断）" },
                  { value: "in_place_flash", label: "原地窗口闪动" },
                  { value: "move_to_primary", label: "跨屏拉至主屏" },
                ].map((opt) =>
                  h(
                    "button",
                    {
                      key: opt.value,
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String((cfg.summonPresentation || "move_to_primary") === opt.value),
                      onClick: () => void store.postConfig({ summonPresentation: opt.value }),
                    },
                    opt.label,
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", { className: "dsh-fs-label" }, "后台长任务自动提醒（免手动关注）"),
              h(
                "div",
                { className: "dsh-fs-seg" },
                [
                  { value: 0, label: "关闭" },
                  { value: 10, label: "10秒" },
                  { value: 15, label: "15秒" },
                  { value: 30, label: "30秒" },
                ].map((opt) =>
                  h(
                    "button",
                    {
                      key: String(opt.value),
                      type: "button",
                      className: "dsh-fs-seg-btn",
                      "data-active": String((Number(cfg.autoPinLongTurnSec) || 0) === opt.value),
                      onClick: () => void store.postConfig({ autoPinLongTurnSec: opt.value }),
                    },
                    opt.label,
                  ),
                ),
              ),
            ),
            renderToggleRow(
              `主屏原生防打字 HUD 浮条（绝不抢焦点${snap.hud?.binaryBuilt ? " · 已就绪" : ""}）`,
              "enableNativeHud",
              cfg.enableNativeHud !== false,
            ),
            renderToggleRow(
              "未关注线程遇审批/提问时底缘轻提醒",
              "assistUnpinnedBlocking",
              cfg.assistUnpinnedBlocking !== false,
            ),
            renderToggleRow("锁屏 / 系统认证弹窗时避让", "avoidWhenLocked", cfg.avoidWhenLocked !== false),
            renderToggleRow("全屏应用运行时避让", "avoidWhenFullscreen", cfg.avoidWhenFullscreen !== false),
            renderToggleRow("会议 / 录屏软件运行时避让", "avoidMeetingApps", cfg.avoidMeetingApps !== false),
            renderToggleRow("免打扰时段", "quietHoursEnabled", cfg.quietHoursEnabled === true),
            cfg.quietHoursEnabled === true
              ? h(
                  "div",
                  { className: "dsh-fs-row" },
                  h(
                    "div",
                    { className: "dsh-fs-seg" },
                    QUIET_HOURS_PRESETS.map((preset) =>
                      h(
                        "button",
                        {
                          key: `${preset.start}-${preset.end}`,
                          type: "button",
                          className: "dsh-fs-seg-btn",
                          "data-active": String(quietStart === preset.start && quietEnd === preset.end),
                          onClick: () =>
                            void store.postConfig({
                              quietHoursStart: preset.start,
                              quietHoursEnd: preset.end,
                            }),
                        },
                        `${preset.start}–${preset.end}`,
                      ),
                    ),
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-seg" },
                    h("span", null, "自定义"),
                    renderTimeInput("quietHoursStart", quietStart),
                    h("span", null, "至"),
                    renderTimeInput("quietHoursEnd", quietEnd),
                  ),
                )
              : null,
            h("div", { className: "dsh-fs-section-title" }, "跨平台与辅助提醒"),
            fallbackModeActive
              ? h(
                  "div",
                  { className: "dsh-fs-scene-note" },
                  "💡 当前处于跨平台 / 降级提醒模式：触发提醒时将自动通过标签页标题闪烁、桌面通知与可选轻音提示。",
                )
              : null,
            h(
              "div",
              { className: "dsh-fs-row" },
              h(
                "span",
                null,
                notifPermission === "denied"
                  ? "浏览器桌面通知（当前权限已被浏览器拦截）"
                  : "浏览器桌面通知（降级或后台时弹窗提醒）",
              ),
              h(
                "div",
                { className: "dsh-fs-actions" },
                notifPermission === "default" &&
                notifCtor &&
                typeof notifCtor.requestPermission === "function"
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-warn",
                        onClick: () => {
                          void Promise.resolve(notifCtor.requestPermission())
                            .then((perm) => {
                              const nextPerm =
                                typeof perm === "string"
                                  ? perm
                                  : notifCtor?.permission || "default";
                              setNotifPermission(nextPerm);
                              if (nextPerm === "granted") {
                                store.showToast("已开启浏览器桌面通知权限");
                              } else if (nextPerm === "denied") {
                                store.showToast("浏览器通知权限被拒绝，可在站点设置中重新允许");
                              }
                            })
                            .catch(() => {
                              store.showToast("请求浏览器通知权限失败");
                            });
                        },
                      },
                      "🔔 允许浏览器通知",
                    )
                  : null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-seg-btn",
                    "data-active": String(cfg.enableWebNotification !== false),
                    onClick: () =>
                      void store.postConfig({
                        enableWebNotification: !(cfg.enableWebNotification !== false),
                      }),
                  },
                  cfg.enableWebNotification !== false ? "开启" : "关闭",
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "柔和双音轻提示（纯本地合成，无外部音频）"),
              h(
                "div",
                { className: "dsh-fs-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn",
                    onClick: () => {
                      if (!playGentleSoundCue()) {
                        store.showToast("当前环境不支持 Web Audio 提示音");
                      }
                    },
                  },
                  "🔊 试听提示音",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-seg-btn",
                    "data-active": String(cfg.enableSoundCue === true),
                    onClick: () =>
                      void store.postConfig({
                        enableSoundCue: !(cfg.enableSoundCue === true),
                      }),
                  },
                  cfg.enableSoundCue === true ? "开启" : "关闭",
                ),
              ),
            ),
            h(
              "div",
              { className: "dsh-fs-row" },
              h("span", null, "实时物理验证"),
              h(
                "div",
                { className: "dsh-fs-actions" },
                bridge.accessibilityTrusted === false
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-warn",
                        onClick: () =>
                          void store.postAction({ action: "requestAccessibility" }),
                      },
                      "一键去授权",
                    )
                  : null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn",
                    onClick: () => void store.postAction({ action: "testSummon" }),
                  },
                  "试拉至主屏",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-fs-btn",
                    onClick: () => void store.postAction({ action: "testReturn" }),
                  },
                  "试退回副屏",
                ),
              ),
            ),
            h("div", { className: "dsh-fs-section-title" }, "📊 防烂尾复盘与体检"),
            (() => {
              const m = snap.metrics || null;
              const t = m?.totals || {};
              const ratePct = Math.round((Number(m?.archiveRate) || 0) * 100);
              const report = snap.doctorReport || null;
              const overallBadge =
                report?.overallStatus === "healthy"
                  ? "🟢 状态健康"
                  : report?.overallStatus === "degraded"
                    ? "🟡 降级运行"
                    : report?.overallStatus === "unhealthy"
                      ? "🔴 存在异常"
                      : "";

              return h(
                "div",
                { className: "dsh-fs-settings-grid" },
                h(
                  "div",
                  { className: "dsh-fs-stats-grid" },
                  h(
                    "div",
                    { className: "dsh-fs-stat-card" },
                    h("div", { className: "dsh-fs-stat-val" }, String(t.summoned ?? 0)),
                    h("div", { className: "dsh-fs-stat-label" }, "主屏呈报"),
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-stat-card" },
                    h(
                      "div",
                      { className: "dsh-fs-stat-val" },
                      `${t.archived ?? 0}（${ratePct}%）`,
                    ),
                    h("div", { className: "dsh-fs-stat-label" }, "已完成"),
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-stat-card" },
                    h("div", { className: "dsh-fs-stat-val" }, String(t.deferredByScene ?? 0)),
                    h("div", { className: "dsh-fs-stat-label" }, "防社死拦截"),
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-stat-card" },
                    h(
                      "div",
                      { className: "dsh-fs-stat-val" },
                      formatResponseDuration(m?.medianResponseMs),
                    ),
                    h("div", { className: "dsh-fs-stat-label" }, "中位响应耗时"),
                  ),
                ),
                h(
                  "div",
                  { className: "dsh-fs-row" },
                  h(
                    "span",
                    { className: "dsh-fs-shortcut-hint" },
                    report
                      ? `${overallBadge} · 通过 ${report.summaryCounts?.pass ?? 0} / 提醒 ${report.summaryCounts?.warn ?? 0} / 异常 ${report.summaryCounts?.fail ?? 0}`
                      : "纯本地统计，零云端上报；也可用 /focus stats 或 /focus doctor",
                  ),
                  h(
                    "div",
                    { className: "dsh-fs-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn dsh-fs-btn-primary",
                        disabled: Boolean(snap.doctorLoading),
                        onClick: () => void store.fetchDoctor(),
                      },
                      snap.doctorLoading ? "🩺 体检中..." : "🩺 一键体检",
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "dsh-fs-btn",
                        onClick: () => void store.postAction({ action: "resetMetrics" }),
                      },
                      "清空统计",
                    ),
                  ),
                ),
                report && Array.isArray(report.checks)
                  ? h(
                      "div",
                      { className: "dsh-fs-doctor-list" },
                      report.checks.map((chk) =>
                        h(
                          "div",
                          {
                            key: chk.id,
                            className: "dsh-fs-doctor-item",
                            "data-status": chk.status,
                          },
                          h(
                            "div",
                            null,
                            `${chk.status === "pass" ? "✅" : chk.status === "warn" ? "⚠️" : "❌"} ${chk.name}：${chk.summary}`,
                          ),
                          chk.fixHint
                            ? h("div", { className: "dsh-fs-doctor-hint" }, `建议：${chk.fixHint}`)
                            : null,
                        ),
                      ),
                    )
                  : null,
              );
            })(),
          ),
        );
      }

      const disposers = [];
      if (ctx?.slots?.inject && ctx?.slots?.register) {
        disposers.push(
          ctx.slots.inject("conversation.session.header.actions", () =>
            ctx.slots.register(
              {
                name: "conversation.session.header.actions",
                id: "dsh-focus-summon-header-pin",
                order: 15,
                inject: (sessionId) => ({ sessionId }),
              },
              HeaderPinButton,
            ),
          ),
        );
        disposers.push(
          ctx.slots.inject("shell.overlay", () =>
            ctx.slots.register(
              {
                name: "shell.overlay",
                id: "dsh-focus-summon-overlay",
                order: 1050,
              },
              FocusSummonOverlay,
            ),
          ),
        );
        disposers.push(
          ctx.slots.inject("settings.general.item", () =>
            ctx.slots.register(
              {
                name: "settings.general.item",
                id: "focus-summon",
                order: 14,
              },
              FocusSummonSettingsRow,
            ),
          ),
        );
      }

      let keydownListener = null;
      let pointerdownListener = null;
      let lastAutoCancelledReturnKey = null;

      function triggerPendingReturnCancelOnce(pending) {
        if (!pending) return;
        const key = `${pending.sessionId || ""}:${pending.scheduledAt || ""}`;
        if (lastAutoCancelledReturnKey === key) return;
        lastAutoCancelledReturnKey = key;
        void store.postAction({ action: "cancelReturn" });
      }

      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        keydownListener = (evt) => {
          const cur = store.getState();
          const activeSid = cur.snapshot?.activeSession?.sessionId || null;
          const hasPendingReturn = Boolean(cur.pendingReturn);
          if (!hasPendingReturn) {
            lastAutoCancelledReturnKey = null;
          }
          const action = matchFocusShortcut(evt, {
            hasActiveSession: Boolean(activeSid),
            hasPendingReturn,
          });
          if (action === "cancelReturn") {
            evt.preventDefault?.();
            triggerPendingReturnCancelOnce(cur.pendingReturn);
            return;
          }
          if (
            cur.overviewOpen &&
            (evt?.key === "Escape" || evt?.code === "Escape") &&
            !isEditableEventTarget(evt?.target) &&
            !evt?.isComposing &&
            !hasPendingReturn
          ) {
            evt.preventDefault?.();
            store.setOverviewOpen(false);
            return;
          }
          if (action === "toggleOverview") {
            evt.preventDefault?.();
            store.toggleOverview();
            return;
          }
          if (action === "dismiss" && activeSid) {
            evt.preventDefault?.();
            void store.postAction({ action: "dismiss", sessionId: activeSid });
            return;
          }
          if (action === "snooze" && activeSid) {
            evt.preventDefault?.();
            const mins = cur.snapshot?.config?.snoozeMinutes ?? 5;
            void store.postAction({ action: "snooze", sessionId: activeSid, minutes: mins });
            return;
          }
          if (action === "archive" && activeSid) {
            evt.preventDefault?.();
            void store.postAction({ action: "archive", sessionId: activeSid });
            return;
          }
          if (
            hasPendingReturn &&
            shouldAutoCancelReturnOnKeydown(evt, {
              hasActiveSession: Boolean(activeSid),
              hasPendingReturn: true,
            })
          ) {
            triggerPendingReturnCancelOnce(cur.pendingReturn);
          }
        };
        pointerdownListener = (evt) => {
          const cur = store.getState();
          if (!cur.pendingReturn) {
            lastAutoCancelledReturnKey = null;
            return;
          }
          if (shouldAutoCancelReturnOnPointerdown(evt, { hasPendingReturn: true })) {
            triggerPendingReturnCancelOnce(cur.pendingReturn);
          }
        };
        window.addEventListener("keydown", keydownListener);
        window.addEventListener("pointerdown", pointerdownListener, true);
      }

      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (
          keydownListener &&
          typeof window !== "undefined" &&
          typeof window.removeEventListener === "function"
        ) {
          window.removeEventListener("keydown", keydownListener);
          keydownListener = null;
        }
        if (
          pointerdownListener &&
          typeof window !== "undefined" &&
          typeof window.removeEventListener === "function"
        ) {
          window.removeEventListener("pointerdown", pointerdownListener, true);
          pointerdownListener = null;
        }
        for (const dispose of disposers) {
          try {
            if (typeof dispose === "function") dispose();
            else dispose?.dispose?.();
          } catch {
            // 忽略卸载异常
          }
        }
        store.dispose();
        removeStyleInjected();
      };

      if (ctx && typeof ctx.effect === "function") {
        ctx.effect(() => cleanup);
        return undefined;
      }

      return cleanup;
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    exports.createClientStore = createClientStore;
    exports.formatPhaseBadge = formatPhaseBadge;
    exports.formatTriggerLabel = formatTriggerLabel;
    exports.selectDisplaySummary = selectDisplaySummary;
    exports.resolveDisplayTitle = resolveDisplayTitle;
    exports.toPlainLine = toPlainLine;
    exports.attachSidebarDock = attachSidebarDock;
    exports.resolveCurrentWorkspaceSessionId = resolveCurrentWorkspaceSessionId;
    exports.shouldShowSwitchSessionButton = shouldShowSwitchSessionButton;
    exports.formatCountdownText = formatCountdownText;
    exports.formatResponseDuration = formatResponseDuration;
    exports.computePollIntervalMs = computePollIntervalMs;
    exports.shouldAutoOpenSummonedSession = shouldAutoOpenSummonedSession;
    exports.shouldApplyVersion = shouldApplyVersion;
    exports.computeReconnectDelayMs = computeReconnectDelayMs;
    exports.formatSceneBlockedLabel = formatSceneBlockedLabel;
    exports.formatSceneGuardText = formatSceneGuardText;
    exports.isBypassableSceneReason = isBypassableSceneReason;
    exports.getSceneBypassRemainingMs = getSceneBypassRemainingMs;
    exports.hasBypassableDeferredSession = hasBypassableDeferredSession;
    exports.formatSceneBypassLabel = formatSceneBypassLabel;
    exports.formatSummonOriginText = formatSummonOriginText;
    exports.isEditableEventTarget = isEditableEventTarget;
    exports.matchFocusShortcut = matchFocusShortcut;
    exports.shouldAutoCancelReturnOnKeydown = shouldAutoCancelReturnOnKeydown;
    exports.shouldAutoCancelReturnOnPointerdown = shouldAutoCancelReturnOnPointerdown;
    exports.sortSessionsForOverview = sortSessionsForOverview;
    exports.formatCircuitNotice = formatCircuitNotice;
    exports.shouldWarnAccessibilityRevoked = shouldWarnAccessibilityRevoked;
    exports.shouldUseFallbackAlerts = shouldUseFallbackAlerts;
    exports.stripFallbackTitlePrefix = stripFallbackTitlePrefix;
    exports.formatFallbackTitle = formatFallbackTitle;
    exports.playGentleSoundCue = playGentleSoundCue;
    exports.dispatchBrowserNotification = dispatchBrowserNotification;

    return module.exports;
  },
});
