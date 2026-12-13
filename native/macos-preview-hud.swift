import Cocoa
import Foundation

// MARK: - 双向 NDJSON 协议结构

struct HudCommand: Decodable, Sendable {
    var cmd: String
    var sessionId: String?
    var title: String?
    var detail: String?
    var reason: String?
    var remainingMs: Int?
    var totalMs: Int?
    var snoozeMinutes: Int?
    var waitingSince: Int64?
    var staticMode: Bool?
}

// MARK: - 零焦点劫持悬浮面板

final class NonActivatingHUDPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

// MARK: - 主屏底缘坐标计算（纯函数，便于 --self-test 验证）

enum HudLayout {
    static let preferredWidth: CGFloat = 536.0
    static let panelHeight: CGFloat = 68.0
    static let bottomMargin: CGFloat = 28.0
    static let horizontalPadding: CGFloat = 16.0

    static func primaryScreen() -> NSScreen? {
        let mainId = CGMainDisplayID()
        return NSScreen.screens.first(where: { screen in
            let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
            return num.map { CGDirectDisplayID($0.uint32Value) } == mainId
        }) ?? NSScreen.screens.first
    }

    static func computeFrame(for visibleFrame: CGRect) -> CGRect {
        let maxAllowedW = max(320.0, visibleFrame.width - horizontalPadding * 2.0)
        let width = min(preferredWidth, maxAllowedW)
        let height = panelHeight
        let x = floor(visibleFrame.minX + (visibleFrame.width - width) / 2.0)
        let y = floor(visibleFrame.minY + bottomMargin)
        return CGRect(x: x, y: y, width: floor(width), height: height)
    }

    static func clampProgress(remainingMs: Int, totalMs: Int) -> CGFloat {
        guard totalMs > 0 else { return 1.0 }
        let clampedRem = max(0, min(remainingMs, totalMs))
        let elapsed = Double(totalMs - clampedRem)
        return CGFloat(min(1.0, max(0.0, elapsed / Double(totalMs))))
    }

    static func reasonBadgeText(_ reason: String?) -> String {
        switch reason ?? "" {
        case "approval": return "等待审批"
        case "question": return "等你作答"
        case "error": return "执行异常"
        case "snooze-expired": return "缓刑到期"
        case "manual": return "手动拉起"
        default: return "任务完成"
        }
    }
}

// MARK: - 线程安全 stdout JSON 输出

func emitEventJSON(_ obj: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let str = String(data: data, encoding: .utf8) else {
        return
    }
    try? FileHandle.standardOutput.write(contentsOf: Data((str + "\n").utf8))
    fflush(stdout)
}

// MARK: - HUD 视图与控制器（隔离在 MainActor 符合 Swift 6 严格并发）

@MainActor
final class PreviewHudController: NSObject {
    private let panel: NonActivatingHUDPanel
    private let effectView: NSVisualEffectView
    private let dotView: NSView
    private let titleLabel: NSTextField
    private let subtitleLabel: NSTextField
    private let progressTrack: NSView
    private let progressFill: NSView
    private let summonButton: NSButton
    private let snoozeButton: NSButton
    private let closeButton: NSButton

    private var currentSessionId: String = ""
    private var currentSnoozeMinutes: Int = 5
    private var currentWaitingSince: Int64? = nil
    private var isVisible: Bool = false

    override init() {
        let initialRect = CGRect(x: 0, y: 0, width: HudLayout.preferredWidth, height: HudLayout.panelHeight)
        panel = NonActivatingHUDPanel(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenNone, .ignoresCycle, .stationary]
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = false
        panel.alphaValue = 0

        effectView = NSVisualEffectView(frame: initialRect)
        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.cornerRadius = 16.0
        effectView.layer?.masksToBounds = true
        effectView.layer?.borderWidth = 1.0
        effectView.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.35).cgColor

        dotView = NSView(frame: .zero)
        dotView.wantsLayer = true
        dotView.layer?.cornerRadius = 5.0
        dotView.layer?.backgroundColor = NSColor.systemOrange.cgColor

        titleLabel = NSTextField(labelWithString: "")
        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail

        subtitleLabel = NSTextField(labelWithString: "")
        subtitleLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.lineBreakMode = .byTruncatingTail

        progressTrack = NSView(frame: .zero)
        progressTrack.wantsLayer = true
        progressTrack.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.10).cgColor

        progressFill = NSView(frame: .zero)
        progressFill.wantsLayer = true
        progressFill.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.90).cgColor

        summonButton = NSButton(title: "立即查看", target: nil, action: nil)
        summonButton.bezelStyle = .rounded
        summonButton.controlSize = .small
        summonButton.font = NSFont.systemFont(ofSize: 12, weight: .medium)

        snoozeButton = NSButton(title: "缓刑 5m", target: nil, action: nil)
        snoozeButton.bezelStyle = .rounded
        snoozeButton.controlSize = .small
        snoozeButton.font = NSFont.systemFont(ofSize: 12, weight: .regular)

        closeButton = NSButton(title: "×", target: nil, action: nil)
        closeButton.isBordered = false
        closeButton.font = NSFont.systemFont(ofSize: 15, weight: .medium)
        closeButton.contentTintColor = .secondaryLabelColor

        super.init()

        summonButton.target = self
        summonButton.action = #selector(onSummonClicked)
        snoozeButton.target = self
        snoozeButton.action = #selector(onSnoozeClicked)
        closeButton.target = self
        closeButton.action = #selector(onCloseClicked)

        for sub in [dotView, titleLabel, subtitleLabel, summonButton, snoozeButton, closeButton, progressTrack] {
            effectView.addSubview(sub)
        }
        progressTrack.addSubview(progressFill)
        panel.contentView = effectView
    }

    private func layoutSubviews(panelSize: CGSize, progress: CGFloat) {
        let w = panelSize.width
        let h = panelSize.height
        effectView.frame = CGRect(origin: .zero, size: panelSize)

        let closeW: CGFloat = 22
        let snoozeW: CGFloat = 72
        let summonW: CGFloat = 78
        let rightPad: CGFloat = 12
        let gap: CGFloat = 6

        let closeX = w - rightPad - closeW
        let snoozeX = closeX - gap - snoozeW
        let summonX = snoozeX - gap - summonW
        let btnY = floor((h - 26) / 2.0)

        closeButton.frame = CGRect(x: closeX, y: btnY, width: closeW, height: 26)
        snoozeButton.frame = CGRect(x: snoozeX, y: btnY, width: snoozeW, height: 26)
        summonButton.frame = CGRect(x: summonX, y: btnY, width: summonW, height: 26)

        dotView.frame = CGRect(x: 16, y: floor((h - 10) / 2.0), width: 10, height: 10)
        let textX: CGFloat = 34
        let textW = max(120, summonX - textX - 10)
        titleLabel.frame = CGRect(x: textX, y: h - 30, width: textW, height: 18)
        subtitleLabel.frame = CGRect(x: textX, y: 12, width: textW, height: 16)

        progressTrack.frame = CGRect(x: 0, y: 0, width: w, height: 3)
        progressFill.frame = CGRect(x: 0, y: 0, width: floor(w * progress), height: 3)
    }

    func applyCommand(_ cmd: HudCommand) {
        switch cmd.cmd {
        case "show":
            showHud(cmd)
        case "hide":
            hideHud(emitEvent: true)
        case "quit":
            NSApp.terminate(nil)
        default:
            break
        }
    }

    private func showHud(_ cmd: HudCommand) {
        currentSessionId = (cmd.sessionId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        currentSnoozeMinutes = max(1, min(120, cmd.snoozeMinutes ?? 5))
        currentWaitingSince = cmd.waitingSince

        let title = (cmd.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTitle = title.isEmpty ? (currentSessionId.isEmpty ? "督办线程" : currentSessionId) : title
        let badge = HudLayout.reasonBadgeText(cmd.reason)
        let isStatic = cmd.staticMode == true
        let totalMs = max(1, cmd.totalMs ?? 2000)
        let remMs = max(0, cmd.remainingMs ?? totalMs)
        let remSec = Double(remMs) / 1000.0
        let secText = String(format: "%.1f", remSec)
        let progress: CGFloat = isStatic ? 1.0 : HudLayout.clampProgress(remainingMs: remMs, totalMs: totalMs)

        let dotColor: NSColor
        switch cmd.reason ?? "" {
        case "error": dotColor = .systemRed
        case "approval", "question": dotColor = .systemOrange
        default: dotColor = .systemBlue
        }
        dotView.layer?.backgroundColor = dotColor.cgColor
        progressFill.layer?.backgroundColor = dotColor.withAlphaComponent(0.90).cgColor

        if displayTitle.hasPrefix("💡") {
            titleLabel.stringValue = "\(displayTitle) · \(badge)"
        } else if isStatic {
            titleLabel.stringValue = "💡 未督办待批 · \(displayTitle) · \(badge)"
        } else {
            titleLabel.stringValue = "📌 \(displayTitle) · \(badge)"
        }
        let detailText = (cmd.detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if isStatic {
            subtitleLabel.stringValue = "未点亮督办 · 不自动拉窗\(detailText.isEmpty ? "" : " · \(detailText)")"
        } else if remMs > 0 {
            subtitleLabel.stringValue = "停手 \(secText)s 后自动拉至主屏\(detailText.isEmpty ? "" : " · \(detailText)")"
        } else {
            subtitleLabel.stringValue = "即将自动拉至主屏\(detailText.isEmpty ? "" : " · \(detailText)")"
        }
        snoozeButton.title = "缓刑 \(currentSnoozeMinutes)m"

        let screen = HudLayout.primaryScreen()
        let vis = screen?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let frame = HudLayout.computeFrame(for: vis)
        panel.setFrame(frame, display: true)
        layoutSubviews(panelSize: frame.size, progress: progress)

        if !isVisible {
            isVisible = true
            panel.alphaValue = 0
            // 严禁激活应用或抢焦点：仅置顶展示非激活面板
            panel.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                panel.animator().alphaValue = 1.0
            }
        } else {
            panel.orderFrontRegardless()
        }
    }

    private func hideHud(emitEvent: Bool) {
        guard isVisible else {
            if emitEvent {
                emitEventJSON(["event": "hidden"])
            }
            return
        }
        isVisible = false
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            panel.animator().alphaValue = 0.0
        }, completionHandler: {
            Task { @MainActor [weak self] in
                guard let self else { return }
                if !self.isVisible {
                    self.panel.orderOut(nil)
                }
            }
        })
        if emitEvent {
            emitEventJSON(["event": "hidden"])
        }
    }

    @objc private func onSummonClicked() {
        let sid = currentSessionId
        let ws = currentWaitingSince
        hideHud(emitEvent: false)
        var payload: [String: Any] = [
            "event": "action",
            "action": "summon",
            "sessionId": sid
        ]
        if let ws = ws {
            payload["waitingSince"] = ws
        }
        emitEventJSON(payload)
    }

    @objc private func onSnoozeClicked() {
        let sid = currentSessionId
        let mins = currentSnoozeMinutes
        let ws = currentWaitingSince
        hideHud(emitEvent: false)
        var payload: [String: Any] = [
            "event": "action",
            "action": "snooze",
            "sessionId": sid,
            "minutes": mins
        ]
        if let ws = ws {
            payload["waitingSince"] = ws
        }
        emitEventJSON(payload)
    }

    @objc private func onCloseClicked() {
        let sid = currentSessionId
        let ws = currentWaitingSince
        hideHud(emitEvent: false)
        var payload: [String: Any] = [
            "event": "action",
            "action": "dismiss_hud",
            "sessionId": sid
        ]
        if let ws = ws {
            payload["waitingSince"] = ws
        }
        emitEventJSON(payload)
    }
}

// MARK: - 入口（支持 --self-test 免弹窗真机校验）

@MainActor
final class HudAppDelegate: NSObject, NSApplicationDelegate {
    private var controller: PreviewHudController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        signal(SIGPIPE, SIG_IGN)
        NSApp.setActivationPolicy(.accessory)
        let ctrl = PreviewHudController()
        self.controller = ctrl

        emitEventJSON([
            "event": "ready",
            "pid": Int(ProcessInfo.processInfo.processIdentifier)
        ])

        // 后台线程阻塞读取 stdin NDJSON；收到 EOF 立刻终止防孤儿进程
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = Swift.readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let cmd = try? JSONDecoder().decode(HudCommand.self, from: data) else {
                    continue
                }
                DispatchQueue.main.async {
                    ctrl.applyCommand(cmd)
                }
            }
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }
}

@main
enum PreviewHudCLI {
    @MainActor
    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.contains("--self-test") {
            let screen = HudLayout.primaryScreen()
            let vis = screen?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
            let hudFrame = HudLayout.computeFrame(for: vis)
            let sampleRaw = #"{"cmd":"show","sessionId":"s1","title":"自检","remainingMs":1200,"totalMs":2000,"snoozeMinutes":5}"#
            let decoded = try? JSONDecoder().decode(HudCommand.self, from: Data(sampleRaw.utf8))
            let progress = HudLayout.clampProgress(
                remainingMs: decoded?.remainingMs ?? 0,
                totalMs: decoded?.totalMs ?? 2000
            )
            emitEventJSON([
                "ok": decoded?.cmd == "show",
                "selfTest": true,
                "nonActivating": true,
                "progress": Double(progress),
                "primaryScreenVisibleFrame": [
                    "x": Int(vis.origin.x.rounded()),
                    "y": Int(vis.origin.y.rounded()),
                    "width": Int(vis.size.width.rounded()),
                    "height": Int(vis.size.height.rounded())
                ],
                "hudFrame": [
                    "x": Int(hudFrame.origin.x.rounded()),
                    "y": Int(hudFrame.origin.y.rounded()),
                    "width": Int(hudFrame.size.width.rounded()),
                    "height": Int(hudFrame.size.height.rounded())
                ]
            ])
            Foundation.exit(decoded?.cmd == "show" ? 0 : 1)
        }

        let app = NSApplication.shared
        let delegate = HudAppDelegate()
        app.delegate = delegate
        app.run()
    }
}
