/**
 * /focus 斜杠命令注册与处理模块
 */

import { formatDoctorMarkdown, formatStatsMarkdown } from "./doctor.js";
import { resolveSessionMeta } from "./host-helpers.js";

export function registerFocusSlashCommand({
  targetCtx,
  rootCtx,
  sm,
  metrics,
  nowFn,
  runDoctor,
  cancelPendingReturn,
  bumpStateVersion,
  broadcastState,
  commitSlashMutation,
  recordSummonsFromSnapshots,
}) {
  const commands = targetCtx?.get?.("commands") ?? targetCtx?.commands;
  if (!commands || typeof commands.register !== "function") return null;

  try {
    return commands.register({
      name: "focus",
      description:
        "防烂尾·主屏糊脸督办控制（pin / unpin / summon / return / snooze / tomorrow / cancel / status / stats / doctor）",
      handler: async ({ args = "", sessionId = "" } = {}) => {
        const parts = String(args).trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || "toggle").toLowerCase();
        const sid = String(sessionId || "").trim();

        if (sub === "stats") {
          return formatStatsMarkdown(metrics.getSummary(nowFn()));
        }
        if (sub === "doctor") {
          const report = await runDoctor();
          return formatDoctorMarkdown(report);
        }
        if (sub === "status") {
          const s = sm.getSnapshot(nowFn());
          const list = s.pinnedSessions
            .map((item) => `- ${item.title} (${item.phase})`)
            .join("\n");
          return `当前已督办 ${s.pinnedCount} 个线程${list ? `：\n${list}` : "。"}`;
        }
        if (sub === "cancel") {
          const cancelled = cancelPendingReturn({ broadcast: false });
          if (cancelled) {
            bumpStateVersion();
            broadcastState({ immediate: true });
          }
          return cancelled ? "已取消即将执行的自动退回副屏。" : "当前没有正在倒计时的退回任务。";
        }
        if (!sid) {
          return "未识别当前会话编号，请在会话内执行或点击顶栏「📌 督办」按钮。";
        }

        const cmdNow = nowFn();
        const cmdSnapBefore = sm.getSnapshot(cmdNow);
        const cmdEntryBefore =
          cmdSnapBefore.pinnedSessions.find((x) => x.sessionId === sid) || null;

        if (sub === "pin" || (sub === "toggle" && !cmdEntryBefore)) {
          const res = sm.pinSession(sid, resolveSessionMeta(rootCtx, null, sid), cmdNow);
          if (res?.ok && !res.alreadyPinned) {
            metrics.recordPin(cmdNow);
          }
          await commitSlashMutation(res, true);
          return res.warningMessage
            ? `已开启督办护航。${res.warningMessage}`
            : "已为当前线程开启「📌 督办护航」。";
        }
        if (sub === "unpin" || sub === "toggle") {
          const res = sm.unpinSession(sid, cmdNow);
          await commitSlashMutation(res, res.removed !== false);
          return "已取消当前线程的督办护航。";
        }
        if (sub === "archive") {
          const res = sm.archiveSession(sid, cmdNow);
          if (res?.ok !== false && res.removed !== false) {
            if (
              cmdEntryBefore?.phase === "summoned" &&
              typeof cmdEntryBefore.summonedAt === "number"
            ) {
              metrics.recordResponse(cmdNow - cmdEntryBefore.summonedAt);
            }
            metrics.recordArchive(cmdNow);
          }
          await commitSlashMutation(res, res.removed !== false);
          return "已收尾归档当前线程的督办护航。";
        }
        if (sub === "summon") {
          const res = sm.summonNow(sid, cmdNow);
          if (res.ok) {
            recordSummonsFromSnapshots(cmdSnapBefore, sm.getSnapshot(cmdNow), cmdNow);
          }
          await commitSlashMutation(res, Boolean(res.ok));
          return res.ok ? "已立即将当前督办线程拉起至主屏。" : "当前线程尚未开启督办护航。";
        }
        if (sub === "snooze") {
          const mins = Number(parts[1]);
          const res = sm.snoozeSession(sid, Number.isFinite(mins) ? mins : undefined, cmdNow);
          if (res.ok) {
            metrics.recordSnooze(
              { sessionId: sid, title: cmdEntryBefore?.title || sid },
              cmdNow,
            );
          }
          await commitSlashMutation(res, Boolean(res.ok));
          return res.ok ? "已将当前督办线程设为缓刑并退回副屏。" : "当前线程尚未开启督办护航。";
        }
        if (sub === "tomorrow") {
          const res = sm.snoozeUntilTomorrow(sid, cmdNow);
          if (res.ok) {
            metrics.recordSnooze(
              { sessionId: sid, title: cmdEntryBefore?.title || sid },
              cmdNow,
            );
          }
          await commitSlashMutation(res, Boolean(res.ok));
          return res.ok
            ? "已将该线程延至明日上午恢复督办，并退回副屏。"
            : "当前线程尚未开启督办护航。";
        }
        if (sub === "return") {
          const res = sm.dismissToSidecar(sid, {}, cmdNow);
          await commitSlashMutation(res, Boolean(res.ok));
          return res.ok ? "已退回副屏继续观察。" : "当前线程尚未开启督办护航。";
        }
        return "用法：/focus [pin|unpin|summon|return|snooze 分钟|tomorrow|cancel|status|stats|doctor]";
      },
    });
  } catch {
    return null;
  }
}
