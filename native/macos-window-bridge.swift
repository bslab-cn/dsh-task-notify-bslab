import Cocoa
import ApplicationServices
import Foundation

// MARK: - 持久化数据结构

struct BridgeRect: Codable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double

    init(cgRect: CGRect) {
        self.x = Double(cgRect.origin.x)
        self.y = Double(cgRect.origin.y)
        self.width = Double(cgRect.size.width)
        self.height = Double(cgRect.size.height)
    }

    var cgRect: CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }
}

struct PreviousAppRecord: Codable {
    var pid: Int32
    var bundleId: String?
    var name: String?
}

struct BridgeState: Codable {
    var savedSidecarFrame: BridgeRect?
    var savedDisplayId: UInt32?
    var savedPrimaryFrame: BridgeRect?
    var originOnPrimary: Bool?
    var previousApp: PreviousAppRecord?
    var summonedAtMs: Int64?
}

struct CLIOptions {
    var command: String = "status"
    var stateFile: String = ""
    var widthRatio: Double = 0.72
    var heightRatio: Double = 0.86
    var warpCursor: Bool = false
    var targetPid: Int32? = nil
    var promptAX: Bool = false
    var forceResize: Bool = false
    var inPlace: Bool = false
}

// MARK: - 主程序入口（兼容 Swift 6 严格并发检查）

@main
enum FocusSummonBridgeCLI {
    static func main() {
        let code = run(args: Array(CommandLine.arguments.dropFirst()))
        Foundation.exit(code)
    }

    static func run(args: [String]) -> Int32 {
        let opts = parseOptions(args: args)

        switch opts.command {
        case "idle-ms":
            let idle = queryIdleMetrics()
            emitJSON([
                "ok": true,
                "idleMs": idle.idleMs,
                "keyboardIdleMs": idle.keyboardIdleMs,
                "mouseIdleMs": idle.mouseIdleMs,
                "anyIdleMs": idle.anyIdleMs
            ])
            return 0

        case "probe-tick":
            // 合并探针：一次子进程同时返回键鼠空闲、防社死场景与物理窗口态快照
            let idle = queryIdleMetrics()
            let dshPid = lightweightDSHPid(preferredPid: opts.targetPid)
            let windowSnap = queryWindowSnapshot(dshPid: dshPid)
            emitJSON([
                "ok": true,
                "idleMs": idle.idleMs,
                "keyboardIdleMs": idle.keyboardIdleMs,
                "mouseIdleMs": idle.mouseIdleMs,
                "anyIdleMs": idle.anyIdleMs,
                "accessibilityTrusted": windowSnap["accessibilityTrusted"] as? Bool ?? AXIsProcessTrusted(),
                "scene": querySceneSnapshot(dshPid: dshPid),
                "window": windowSnap
            ])
            return 0

        case "scene-check":
            let dshPid = lightweightDSHPid(preferredPid: opts.targetPid)
            emitJSON([
                "ok": true,
                "scene": querySceneSnapshot(dshPid: dshPid)
            ])
            return 0

        case "request-accessibility":
            let trusted = checkAccessibility(prompt: true)
            if !trusted, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(url)
            }
            emitJSON([
                "ok": true,
                "accessibilityTrusted": trusted
            ])
            return 0

        case "status":
            let trusted = checkAccessibility(prompt: false)
            let state = loadState(path: opts.stateFile)
            let screensInfo = describeScreens()
            let dshApp = findDSHApp(preferredPid: opts.targetPid)
            var dshFrameDict: [String: Any]? = nil
            var dshDisplayId: UInt32? = nil
            var onPrimary: Bool? = nil
            var hasWindow = false

            if trusted, let app = dshApp, let win = primaryAXWindow(of: app.processIdentifier), let rect = readAXRect(win) {
                hasWindow = true
                dshFrameDict = rectToDict(rect)
                let primary = primaryDisplayScreen()
                if let pScreen = primary {
                    let primaryHeight = coordinateOriginHeight()
                    let matched = screenContaining(rect: rect, primaryHeight: primaryHeight)
                    if let m = matched {
                        let mId = screenDisplayID(m)
                        dshDisplayId = mId
                        onPrimary = (mId == screenDisplayID(pScreen))
                    }
                }
            }

            var payload: [String: Any] = [
                "ok": true,
                "platform": "darwin",
                "accessibilityTrusted": trusted,
                "displayCount": NSScreen.screens.count,
                "mode": NSScreen.screens.count > 1 ? "dual" : "single",
                "screens": screensInfo,
                "dshRunning": dshApp != nil,
                "dshHasWindow": hasWindow
            ]
            if let pid = dshApp?.processIdentifier { payload["dshPid"] = Int(pid) }
            if let frame = dshFrameDict { payload["dshFrame"] = frame }
            if let did = dshDisplayId { payload["dshDisplayId"] = Int(did) }
            if let primaryFlag = onPrimary { payload["dshOnPrimary"] = primaryFlag }
            if let frontApp = NSWorkspace.shared.frontmostApplication {
                payload["frontmostApp"] = [
                    "pid": Int(frontApp.processIdentifier),
                    "bundleId": frontApp.bundleIdentifier ?? "",
                    "name": frontApp.localizedName ?? ""
                ]
            }
            if let savedFrame = state.savedSidecarFrame {
                payload["savedSidecarFrame"] = rectToDict(savedFrame.cgRect)
            }
            if let primaryFrame = state.savedPrimaryFrame {
                payload["savedPrimaryFrame"] = rectToDict(primaryFrame.cgRect)
            }
            if let originPrimary = state.originOnPrimary {
                payload["originOnPrimary"] = originPrimary
            }
            if let prev = state.previousApp {
                payload["previousApp"] = previousAppToDict(prev)
            }
            payload["scene"] = querySceneSnapshot(dshPid: dshApp?.processIdentifier)
            emitJSON(payload)
            return 0

        case "keep-on-primary":
            var state = loadState(path: opts.stateFile)
            state.originOnPrimary = true
            state.savedSidecarFrame = nil
            state.savedDisplayId = nil
            if let dshApp = findDSHApp(preferredPid: opts.targetPid),
               AXIsProcessTrusted(),
               let win = primaryAXWindow(of: dshApp.processIdentifier),
               let cur = readAXRect(win),
               let primary = primaryDisplayScreen() {
                let primaryHeight = coordinateOriginHeight()
                if let matched = screenContaining(rect: cur, primaryHeight: primaryHeight),
                   screenDisplayID(matched) == screenDisplayID(primary) {
                    state.savedPrimaryFrame = BridgeRect(cgRect: cur)
                }
            }
            saveState(state, path: opts.stateFile)
            emitJSON([
                "ok": true,
                "keptOnPrimary": true
            ])
            return 0

        case "summon":
            return handleSummon(opts: opts)

        case "return":
            return handleReturn(opts: opts)

        default:
            emitJSON([
                "ok": false,
                "error": "unknown_command",
                "message": "不支持的子命令：\(opts.command)"
            ])
            return 2
        }
    }

    // MARK: - 子命令实现

    static func handleSummon(opts: CLIOptions) -> Int32 {
        let trusted = checkAccessibility(prompt: opts.promptAX)
        guard trusted else {
            emitJSON([
                "ok": false,
                "error": "accessibility_not_trusted",
                "accessibilityTrusted": false,
                "message": "未授予 macOS 辅助功能权限，无法跨屏调度窗口"
            ])
            return 1
        }

        guard let dshApp = findDSHApp(preferredPid: opts.targetPid) else {
            emitJSON([
                "ok": false,
                "error": "dsh_not_running",
                "accessibilityTrusted": true,
                "message": "未检测到正在运行的 DeepSeek Harness 主进程"
            ])
            return 1
        }

        var state = loadState(path: opts.stateFile)
        // 记录前序前台应用：绝不把 DSH 自身或系统代理/认证进程误存为前序应用，
        // 命中时保留已有的合法 previousApp 不覆盖
        if let front = NSWorkspace.shared.frontmostApplication,
           front.processIdentifier != dshApp.processIdentifier,
           !isSystemAgent(bundleId: front.bundleIdentifier),
           !isDSHCandidate(front) {
            state.previousApp = PreviousAppRecord(
                pid: front.processIdentifier,
                bundleId: front.bundleIdentifier,
                name: front.localizedName
            )
        }

        if dshApp.isHidden {
            dshApp.unhide()
            usleep(80_000)
        }

        var winOpt = primaryAXWindow(of: dshApp.processIdentifier)
        if winOpt == nil {
            usleep(80_000)
            winOpt = primaryAXWindow(of: dshApp.processIdentifier)
        }
        guard let win = winOpt else {
            // 即使暂未取得 AX 窗口，仍激活应用
            dshApp.activate()
            saveState(state, path: opts.stateFile)
            emitJSON([
                "ok": false,
                "error": "dsh_window_not_found",
                "accessibilityTrusted": true,
                "message": "已找到进程但未获取主窗口句柄"
            ])
            return 1
        }

        unminimizeIfNeeded(win)
        let screens = NSScreen.screens
        let isDual = screens.count > 1

        // 原地置顶不抢焦点模式：绝不搬移屏幕、绝不改窗口尺寸，只原地浮到最上层
        if opts.inPlace {
            if dshApp.isHidden {
                dshApp.unhide()
            }
            let frontBefore = NSWorkspace.shared.frontmostApplication
            let frontIsOther = (frontBefore != nil && frontBefore?.processIdentifier != dshApp.processIdentifier)
            var raised = (AXUIElementPerformAction(win, kAXRaiseAction as CFString) == .success)
            var focusRestored = false

            // 双屏且前台在其他应用时：短促抬升确保副屏 DSH 越过同屏遮挡窗口，随后立即把焦点还给主屏工作软件
            if isDual && frontIsOther {
                _ = dshApp.activate(options: [])
                _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                usleep(20_000)
                if let prev = frontBefore {
                    focusRestored = prev.activate(options: [])
                }
                raised = true
            }

            let cur = readAXRect(win)
            var inPlacePayload: [String: Any] = [
                "ok": true,
                "mode": isDual ? "dual" : "single",
                "inPlace": true,
                "preservedLayout": true,
                "raised": raised,
                "focusRestored": focusRestored,
                "accessibilityTrusted": true
            ]
            if let cur = cur {
                inPlacePayload["targetFrame"] = rectToDict(cur)
            }
            emitJSON(inPlacePayload)
            return 0
        }

        // 热拔插自愈：单屏下残留的副屏坐标已失效，立即清理防止越界
        if !isDual && state.savedSidecarFrame != nil {
            state.savedSidecarFrame = nil
            state.savedDisplayId = nil
        }

        if isDual, let primary = primaryDisplayScreen() {
            let primaryHeight = coordinateOriginHeight()
            let primaryId = screenDisplayID(primary)
            let primaryVisible = visibleQuartzRect(of: primary, primaryHeight: primaryHeight)

            let currentRect = readAXRect(win)
            let currentScreen = currentRect.flatMap { screenContaining(rect: $0, primaryHeight: primaryHeight) }
            let currentDisplayId = currentScreen.map { screenDisplayID($0) }
            let alreadyOnPrimary = (currentDisplayId == primaryId)

            if alreadyOnPrimary, let cur = currentRect {
                // 仅当未记录副屏来源时，标记来源为主屏并记录用户原主屏分屏矩形
                if state.savedSidecarFrame == nil && state.originOnPrimary != false {
                    state.originOnPrimary = true
                    state.savedPrimaryFrame = BridgeRect(cgRect: cur)
                } else if state.originOnPrimary == true {
                    state.savedPrimaryFrame = BridgeRect(cgRect: cur)
                }

                // 用户已在主屏（含分屏左 IDE 右 DSH 且当前焦点在 IDE）：非 --force-resize 时保留用户主屏分屏坐标与尺寸，仅置顶激活
                if !opts.forceResize {
                    let activated = raiseAndActivate(window: win, app: dshApp)
                    if !activated && !dshApp.isActive {
                        emitJSON([
                            "ok": false,
                            "error": "activate_failed",
                            "mode": "dual",
                            "accessibilityTrusted": AXIsProcessTrusted(),
                            "preservedState": true,
                            "message": "主屏置顶激活 DSH 窗口失败，保留原状态未改动"
                        ])
                        return 1
                    }
                    if opts.warpCursor {
                        CGWarpMouseCursorPosition(CGPoint(x: cur.midX, y: cur.midY))
                    }
                    state.summonedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
                    saveState(state, path: opts.stateFile)

                    var keptPayload: [String: Any] = [
                        "ok": true,
                        "mode": "dual",
                        "accessibilityTrusted": true,
                        "alreadyOnPrimary": true,
                        "preservedLayout": true,
                        "activated": activated || dshApp.isActive,
                        "originOnPrimary": state.originOnPrimary ?? true,
                        "targetFrame": rectToDict(cur)
                    ]
                    if let savedFrame = state.savedSidecarFrame {
                        keptPayload["savedSidecarFrame"] = rectToDict(savedFrame.cgRect)
                    }
                    if let primaryFrame = state.savedPrimaryFrame {
                        keptPayload["savedPrimaryFrame"] = rectToDict(primaryFrame.cgRect)
                    }
                    if let prev = state.previousApp {
                        keptPayload["previousApp"] = previousAppToDict(prev)
                    }
                    emitJSON(keptPayload)
                    return 0
                }
            } else if let cur = currentRect {
                // DSH 当前位于副屏：记录来源为副屏并保存副屏原位置，清除陈旧的主屏来源矩形
                state.originOnPrimary = false
                state.savedSidecarFrame = BridgeRect(cgRect: cur)
                state.savedDisplayId = currentDisplayId
                state.savedPrimaryFrame = nil
            }

            let targetWidth = min(1860.0, max(480.0, floor(primaryVisible.width * CGFloat(clampRatio(opts.widthRatio)))))
            let targetHeight = min(1180.0, max(360.0, floor(primaryVisible.height * CGFloat(clampRatio(opts.heightRatio)))))
            let targetX = floor(primaryVisible.minX + (primaryVisible.width - targetWidth) / 2.0)
            let targetY = floor(primaryVisible.minY + (primaryVisible.height - targetHeight) / 2.0)
            let targetRect = clampRect(
                CGRect(x: targetX, y: targetY, width: targetWidth, height: targetHeight),
                into: primaryVisible
            )

            var fsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(win, "AXFullScreen" as CFString, &fsRef) == .success,
               let isFullScreen = fsRef as? Bool, isFullScreen {
                _ = AXUIElementSetAttributeValue(win, "AXFullScreen" as CFString, kCFBooleanFalse)
                usleep(120_000)
            }

            let writeOk = writeAXRect(win, rect: targetRect)
            let verifiedFrame = readAXRect(win)
            let onPrimaryAfter = verifiedFrame.flatMap { screenContaining(rect: $0, primaryHeight: primaryHeight) }
                .map { screenDisplayID($0) == primaryId } ?? false
            // AX 写入失败，或回读位置明确不在主屏时，一律判定失败并保留现场状态
            if !writeOk || (verifiedFrame != nil && !onPrimaryAfter) {
                emitJSON([
                    "ok": false,
                    "error": "ax_write_failed",
                    "mode": "dual",
                    "accessibilityTrusted": AXIsProcessTrusted(),
                    "preservedState": true,
                    "message": "移动窗口至主屏失败或回读未落入主屏，保留原状态未改动"
                ])
                return 1
            }
            let activated = raiseAndActivate(window: win, app: dshApp)
            if !activated && !dshApp.isActive {
                emitJSON([
                    "ok": false,
                    "error": "activate_failed",
                    "mode": "dual",
                    "accessibilityTrusted": AXIsProcessTrusted(),
                    "preservedState": true,
                    "message": "主屏置顶激活 DSH 窗口失败，保留原状态未改动"
                ])
                return 1
            }

            if opts.warpCursor {
                let warpTarget = verifiedFrame ?? targetRect
                CGWarpMouseCursorPosition(CGPoint(x: warpTarget.midX, y: warpTarget.midY))
            }

            state.summonedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
            saveState(state, path: opts.stateFile)

            var payload: [String: Any] = [
                "ok": true,
                "mode": "dual",
                "accessibilityTrusted": true,
                "alreadyOnPrimary": alreadyOnPrimary,
                "preservedLayout": false,
                "activated": activated,
                "verifiedOnPrimary": onPrimaryAfter,
                "targetFrame": rectToDict(verifiedFrame ?? targetRect)
            ]
            if let savedFrame = state.savedSidecarFrame {
                payload["savedSidecarFrame"] = rectToDict(savedFrame.cgRect)
            }
            if let prev = state.previousApp {
                payload["previousApp"] = previousAppToDict(prev)
            }
            emitJSON(payload)
            return 0
        } else {
            // 单屏兼容模式：取消最小化与隐藏并置顶激活
            if dshApp.isHidden {
                dshApp.unhide()
            }
            let activated = raiseAndActivate(window: win, app: dshApp)
            if !activated && dshApp.isHidden {
                emitJSON([
                    "ok": false,
                    "error": "activate_failed",
                    "mode": "single",
                    "accessibilityTrusted": AXIsProcessTrusted(),
                    "preservedState": true,
                    "message": "单屏置顶激活 DSH 窗口失败，保留原状态"
                ])
                return 1
            }
            let cur = readAXRect(win)
            if opts.warpCursor, let c = cur {
                CGWarpMouseCursorPosition(CGPoint(x: c.midX, y: c.midY))
            }
            state.summonedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
            saveState(state, path: opts.stateFile)

            var payload: [String: Any] = [
                "ok": true,
                "mode": "single",
                "accessibilityTrusted": true,
                "activated": activated
            ]
            if let cur = cur {
                payload["targetFrame"] = rectToDict(cur)
            }
            if let prev = state.previousApp {
                payload["previousApp"] = previousAppToDict(prev)
            }
            emitJSON(payload)
            return 0
        }
    }

    static func handleReturn(opts: CLIOptions) -> Int32 {
        let trusted = checkAccessibility(prompt: false)
        var state = loadState(path: opts.stateFile)
        let dshApp = findDSHApp(preferredPid: opts.targetPid)
        let screens = NSScreen.screens
        let isDual = screens.count > 1

        var restoredFrame: CGRect? = nil
        var actionMode = isDual ? "dual" : "single"
        var keptOnPrimary = false

        // 热拔插自愈：单屏下残留的副屏坐标已失效，立即清理防止越界
        if !isDual && state.savedSidecarFrame != nil {
            state.savedSidecarFrame = nil
            state.savedDisplayId = nil
        }

        if isDual {
            // 若来源本身就在主屏或无有效副屏坐标：严禁挪往副屏，仅还原主屏原矩形（若有）并直接还回前序焦点
            if state.originOnPrimary == true || state.savedSidecarFrame == nil {
                keptOnPrimary = true
                if trusted,
                   let pf = state.savedPrimaryFrame,
                   let app = dshApp,
                   let win = primaryAXWindow(of: app.processIdentifier),
                   let primary = primaryDisplayScreen() {
                    unminimizeIfNeeded(win)
                    let primaryHeight = coordinateOriginHeight()
                    let primaryBounds = visibleQuartzRect(of: primary, primaryHeight: primaryHeight)
                    let clamped = clampRect(pf.cgRect, into: primaryBounds)
                    _ = writeAXRect(win, rect: clamped)
                    restoredFrame = readAXRect(win) ?? clamped
                }
            } else {
                guard trusted else {
                    emitJSON([
                        "ok": false,
                        "error": "accessibility_not_trusted",
                        "mode": "dual",
                        "accessibilityTrusted": false,
                        "preservedState": true,
                        "message": "未授予 macOS 辅助功能权限，已保留副屏与前序焦点恢复记录"
                    ])
                    return 1
                }
                guard let app = dshApp, let win = primaryAXWindow(of: app.processIdentifier) else {
                    emitJSON([
                        "ok": false,
                        "error": dshApp == nil ? "dsh_not_running" : "dsh_window_not_found",
                        "mode": "dual",
                        "accessibilityTrusted": true,
                        "preservedState": true,
                        "message": "未找到可退回的 DSH 主窗口，已保留恢复记录"
                    ])
                    return 1
                }
                unminimizeIfNeeded(win)
                let primaryHeight = coordinateOriginHeight()
                guard let sidecarScreen = selectTargetSidecarScreen(savedDisplayId: state.savedDisplayId) else {
                    emitJSON([
                        "ok": false,
                        "error": "sidecar_screen_not_found",
                        "mode": "dual",
                        "accessibilityTrusted": true,
                        "preservedState": true,
                        "message": "未找到副屏显示器，已保留恢复记录"
                    ])
                    return 1
                }
                let bounds = visibleQuartzRect(of: sidecarScreen, primaryHeight: primaryHeight)
                let savedDisplayStillPresent = state.savedDisplayId.map { savedId in
                    NSScreen.screens.contains { screenDisplayID($0) == savedId }
                } ?? true
                let desired = savedDisplayStillPresent ? (state.savedSidecarFrame?.cgRect ?? bounds) : bounds
                let clamped = clampRect(desired, into: bounds)
                let movedOk = writeAXRect(win, rect: clamped)
                let verifiedFrame = readAXRect(win)
                let onSidecarAfter = verifiedFrame.flatMap { screenContaining(rect: $0, primaryHeight: primaryHeight) }
                    .map { screenDisplayID($0) == screenDisplayID(sidecarScreen) } ?? false
                // AX 写入失败，或回读位置明确未落回副屏时，一律判定失败并保留副屏坐标与前序焦点记录
                if !movedOk || (verifiedFrame != nil && !onSidecarAfter) {
                    emitJSON([
                        "ok": false,
                        "error": "ax_write_failed",
                        "mode": "dual",
                        "accessibilityTrusted": AXIsProcessTrusted(),
                        "preservedState": true,
                        "message": "退回副屏窗口写入失败或回读未落入副屏，已保留副屏坐标与前序焦点记录"
                    ])
                    return 1
                }
                restoredFrame = verifiedFrame ?? clamped
            }
        } else {
            // 单屏退回：温和隐藏 DSH 窗口，把主屏还给前序工作应用
            actionMode = "single"
            guard let app = dshApp else {
                emitJSON([
                    "ok": false,
                    "error": "dsh_not_running",
                    "mode": "single",
                    "accessibilityTrusted": trusted,
                    "preservedState": true,
                    "message": "未检测到运行中的 DSH 主进程，已保留恢复记录"
                ])
                return 1
            }
            if !app.isHidden {
                app.hide()
            }
        }

        // 重新激活前序工作应用
        var reactivated = false
        if let prev = state.previousApp {
            let dshPid = dshApp?.processIdentifier ?? -1
            if prev.pid > 0 && prev.pid != dshPid,
               let runningByPid = NSRunningApplication(processIdentifier: prev.pid),
               !runningByPid.isTerminated {
                reactivated = runningByPid.activate()
            } else if let bid = prev.bundleId, !bid.isEmpty {
                let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: bid)
                if let runningByBid = candidates.first(where: { $0.processIdentifier != dshPid && !$0.isTerminated }) {
                    reactivated = runningByBid.activate()
                }
            }
        }

        let prevAppOut = state.previousApp
        state.savedSidecarFrame = nil
        state.savedDisplayId = nil
        state.savedPrimaryFrame = nil
        state.originOnPrimary = nil
        state.previousApp = nil
        state.summonedAtMs = nil
        saveState(state, path: opts.stateFile)

        var payload: [String: Any] = [
            "ok": true,
            "mode": actionMode,
            "accessibilityTrusted": trusted,
            "reactivatedPreviousApp": reactivated
        ]
        if keptOnPrimary {
            payload["keptOnPrimary"] = true
        }
        if let restored = restoredFrame {
            payload["restoredFrame"] = rectToDict(restored)
        }
        if let prev = prevAppOut {
            payload["previousApp"] = previousAppToDict(prev)
        }
        emitJSON(payload)
        return 0
    }

    // MARK: - 参数解析与状态读写

    static func parseOptions(args: [String]) -> CLIOptions {
        var opts = CLIOptions()
        let home = NSHomeDirectory()
        opts.stateFile = (home as NSString).appendingPathComponent(".dsh/focus-summon/bridge-state.json")

        var index = 0
        if index < args.count && !args[index].hasPrefix("--") {
            opts.command = args[index]
            index += 1
        }

        while index < args.count {
            let flag = args[index]
            switch flag {
            case "--state-file":
                if index + 1 < args.count {
                    opts.stateFile = (args[index + 1] as NSString).expandingTildeInPath
                    index += 2
                } else {
                    index += 1
                }
            case "--width-ratio":
                if index + 1 < args.count, let v = Double(args[index + 1]) {
                    opts.widthRatio = v
                    index += 2
                } else {
                    index += 1
                }
            case "--height-ratio":
                if index + 1 < args.count, let v = Double(args[index + 1]) {
                    opts.heightRatio = v
                    index += 2
                } else {
                    index += 1
                }
            case "--warp-cursor":
                if index + 1 < args.count {
                    let raw = args[index + 1].lowercased()
                    opts.warpCursor = (raw == "1" || raw == "true" || raw == "yes")
                    index += 2
                } else {
                    opts.warpCursor = true
                    index += 1
                }
            case "--pid":
                if index + 1 < args.count, let pid = Int32(args[index + 1]) {
                    opts.targetPid = pid
                    index += 2
                } else {
                    index += 1
                }
            case "--prompt-ax":
                opts.promptAX = true
                index += 1
            case "--force-resize":
                opts.forceResize = true
                index += 1
            case "--in-place":
                opts.inPlace = true
                index += 1
            default:
                index += 1
            }
        }
        return opts
    }

    static func loadState(path: String) -> BridgeState {
        let url = URL(fileURLWithPath: path)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(BridgeState.self, from: data) else {
            return BridgeState()
        }
        return decoded
    }

    static func saveState(_ state: BridgeState, path: String) {
        let url = URL(fileURLWithPath: path)
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(state) else { return }
        let tmp = dir.appendingPathComponent(".\(url.lastPathComponent).tmp.\(ProcessInfo.processInfo.processIdentifier)")
        do {
            try data.write(to: tmp, options: .atomic)
            _ = try? FileManager.default.replaceItemAt(url, withItemAt: tmp)
            if !FileManager.default.fileExists(atPath: url.path) {
                try FileManager.default.moveItem(at: tmp, to: url)
            }
        } catch {
            try? FileManager.default.removeItem(at: tmp)
        }
    }

    // MARK: - 权限与键鼠空闲检测

    static func checkAccessibility(prompt: Bool) -> Bool {
        if !prompt {
            return AXIsProcessTrusted()
        }
        let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    static func safeIdleMs(for eventType: CGEventType) -> Int {
        let sec = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: eventType)
        if sec.isNaN || sec.isInfinite || sec < 0 {
            return 0
        }
        let clampedSec = min(sec, 86_400.0)
        return Int(clampedSec * 1000.0)
    }

    static func queryIdleMetrics() -> (idleMs: Int, keyboardIdleMs: Int, mouseIdleMs: Int, anyIdleMs: Int) {
        let keyDownMs = safeIdleMs(for: .keyDown)
        let keyUpMs = safeIdleMs(for: .keyUp)
        let flagsMs = safeIdleMs(for: .flagsChanged)
        let keyboardIdleMs = min(keyDownMs, min(keyUpMs, flagsMs))

        let mouseMoveMs = safeIdleMs(for: .mouseMoved)
        let leftDownMs = safeIdleMs(for: .leftMouseDown)
        let leftDragMs = safeIdleMs(for: .leftMouseDragged)
        let rightDownMs = safeIdleMs(for: .rightMouseDown)
        let scrollMs = safeIdleMs(for: .scrollWheel)
        let mouseIdleMs = min(mouseMoveMs, min(leftDownMs, min(leftDragMs, min(rightDownMs, scrollMs))))

        let anyType = CGEventType(rawValue: UInt32.max) ?? .null
        let anyIdleMs = anyType == .null
            ? min(keyboardIdleMs, mouseIdleMs)
            : min(safeIdleMs(for: anyType), min(keyboardIdleMs, mouseIdleMs))

        let idleMs = min(keyboardIdleMs, anyIdleMs)
        return (idleMs, keyboardIdleMs, mouseIdleMs, anyIdleMs)
    }

    // MARK: - 屏幕与坐标转换

    static func screenDisplayID(_ screen: NSScreen) -> CGDirectDisplayID {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)
            .map { CGDirectDisplayID($0.uint32Value) } ?? 0
    }

    static func primaryDisplayScreen() -> NSScreen? {
        let mainId = CGMainDisplayID()
        return NSScreen.screens.first(where: { screenDisplayID($0) == mainId }) ?? NSScreen.screens.first
    }

    static func coordinateOriginHeight() -> CGFloat {
        let originScreen = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.screens.first
        return originScreen?.frame.height ?? 0
    }

    static func visibleQuartzRect(of screen: NSScreen, primaryHeight: CGFloat) -> CGRect {
        let vf = screen.visibleFrame
        return CGRect(x: vf.minX, y: primaryHeight - vf.maxY, width: vf.width, height: vf.height)
    }

    static func fullQuartzRect(of screen: NSScreen, primaryHeight: CGFloat) -> CGRect {
        let f = screen.frame
        return CGRect(x: f.minX, y: primaryHeight - f.maxY, width: f.width, height: f.height)
    }

    static func screenContaining(rect: CGRect, primaryHeight: CGFloat) -> NSScreen? {
        let center = CGPoint(x: rect.midX, y: rect.midY)
        for screen in NSScreen.screens {
            let qf = fullQuartzRect(of: screen, primaryHeight: primaryHeight)
            if qf.contains(center) {
                return screen
            }
        }
        var bestScreen: NSScreen? = nil
        var bestArea: CGFloat = 0
        for screen in NSScreen.screens {
            let qf = fullQuartzRect(of: screen, primaryHeight: primaryHeight)
            let inter = qf.intersection(rect)
            if !inter.isNull {
                let area = inter.width * inter.height
                if area > bestArea {
                    bestArea = area
                    bestScreen = screen
                }
            }
        }
        return bestScreen ?? primaryDisplayScreen()
    }

    static func selectTargetSidecarScreen(savedDisplayId: UInt32?) -> NSScreen? {
        guard let primary = primaryDisplayScreen() else { return nil }
        let primaryId = screenDisplayID(primary)
        let secondaries = NSScreen.screens.filter { screenDisplayID($0) != primaryId }
        if secondaries.isEmpty { return nil }
        if let savedId = savedDisplayId,
           let matched = secondaries.first(where: { screenDisplayID($0) == savedId }) {
            return matched
        }
        return secondaries.first
    }

    static func clampRect(_ rect: CGRect, into bounds: CGRect) -> CGRect {
        let minW = min(420.0, bounds.width)
        let minH = min(320.0, bounds.height)
        let w = max(minW, min(rect.width, bounds.width))
        let h = max(minH, min(rect.height, bounds.height))
        let maxX = bounds.maxX - w
        let maxY = bounds.maxY - h
        let x = min(max(rect.minX, bounds.minX), maxX)
        let y = min(max(rect.minY, bounds.minY), maxY)
        return CGRect(x: floor(x), y: floor(y), width: floor(w), height: floor(h))
    }

    static func clampRatio(_ ratio: Double) -> Double {
        if ratio.isNaN || ratio.isInfinite { return 0.72 }
        return min(1.0, max(0.35, ratio))
    }

    static func describeScreens() -> [[String: Any]] {
        let primary = primaryDisplayScreen()
        let primaryId = primary.map { screenDisplayID($0) } ?? 0
        let primaryHeight = coordinateOriginHeight()
        return NSScreen.screens.map { screen in
            let did = screenDisplayID(screen)
            let visible = visibleQuartzRect(of: screen, primaryHeight: primaryHeight)
            return [
                "displayId": did,
                "isPrimary": did == primaryId,
                "localizedName": screen.localizedName,
                "scaleFactor": screen.backingScaleFactor,
                "visibleFrame": rectToDict(visible)
            ]
        }
    }

    // MARK: - 进程与 AX 窗口操作

    static func findDSHApp(preferredPid: Int32?) -> NSRunningApplication? {
        let apps = NSWorkspace.shared.runningApplications
        if let pid = preferredPid,
           let exact = apps.first(where: { $0.processIdentifier == pid && !$0.isTerminated }) {
            return exact
        }

        let candidates = apps.filter { isDSHCandidate($0) }

        if let withWin = candidates.first(where: { primaryAXWindow(of: $0.processIdentifier) != nil }) {
            return withWin
        }
        return candidates.first
    }

    static func isDSHCandidate(_ app: NSRunningApplication) -> Bool {
        guard !app.isTerminated, app.activationPolicy == .regular else { return false }
        let bid = (app.bundleIdentifier ?? "").lowercased()
        let name = (app.localizedName ?? "").lowercased()
        return bid.contains("deepseek.dsh")
            || bid.contains("deepseek.harness")
            || name.contains("deepseek harness")
    }

    /// 轻量定位 DSH 进程号（不读取 AX 窗口），供高频探针使用
    static func lightweightDSHPid(preferredPid: Int32?) -> Int32? {
        let apps = NSWorkspace.shared.runningApplications
        if let pid = preferredPid,
           apps.contains(where: { $0.processIdentifier == pid && !$0.isTerminated }) {
            return pid
        }
        return apps.first(where: { isDSHCandidate($0) })?.processIdentifier
    }

    // MARK: - 防社死场景探测

    /// 系统代理 / 认证 / 系统浮窗进程（全部小写，比较时不区分大小写）
    static let systemAgentBundleIds: Set<String> = [
        "com.apple.securityagent",
        "com.apple.loginwindow",
        "com.apple.screensaver.engine",
        "com.apple.notificationcenterui",
        "com.apple.spotlight",
        "com.apple.usernotificationcenter",
        "com.apple.controlcenter",
        "com.apple.windowmanager"
    ]

    /// 常见会议 / 录屏软件特征关键词（keynote 仅在前台全屏演示时单独判定）
    static let meetingKeywords: [String] = [
        "zoom",
        "tencent.meeting",
        "wemeet",
        "teams",
        "webex",
        "obsproject",
        "loom",
        "facetime"
    ]

    /// 日常 IM 关键词：仅在检测到高优先级悬浮共享/通话条（hasFloatingOverlay == true）时才上报投屏线索
    static let imKeywords: [String] = [
        "feishu",
        "lark",
        "dingtalk",
        "wework",
        "wxwork",
        "飞书",
        "钉钉",
        "企业微信"
    ]

    /// 独立投屏辅助进程特征（如 Zoom 屏幕共享守护进程 us.zoom.cpthost）
    static let meetingHelperKeywords: [String] = [
        "us.zoom.cpthost",
        "cpthost",
        "screenshare",
        "sharehost"
    ]

    struct WindowFeatureStats {
        var onScreenWindowCount: Int = 0
        var hasFloatingOverlay: Bool = false
    }

    /// 仅使用零额外权限的窗口层与几何信息聚合各进程在屏窗口特征（严禁读取 kCGWindowName 以免触发录屏权限）
    static func collectWindowFeaturesByPid() -> [Int32: WindowFeatureStats] {
        var result: [Int32: WindowFeatureStats] = [:]
        guard let rawList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return result
        }
        for info in rawList {
            guard let pidNum = info[kCGWindowOwnerPID as String] as? NSNumber else { continue }
            let pid = pidNum.int32Value
            if pid <= 0 { continue }

            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0.05 { continue }

            guard let rawBounds = info[kCGWindowBounds as String],
                  CFGetTypeID(rawBounds as CFTypeRef) == CFDictionaryGetTypeID(),
                  let rect = CGRect(dictionaryRepresentation: (rawBounds as! CFDictionary)) else {
                continue
            }

            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            var stats = result[pid] ?? WindowFeatureStats()
            if layer == 0 {
                if rect.width >= 200 && rect.height >= 160 {
                    stats.onScreenWindowCount += 1
                }
            } else if layer > 0 {
                if rect.width >= 80 && rect.height >= 24 {
                    stats.hasFloatingOverlay = true
                }
            }
            result[pid] = stats
        }
        return result
    }

    static func isSystemAgent(bundleId: String?) -> Bool {
        guard let raw = bundleId else { return false }
        let bid = raw.lowercased()
        if bid.isEmpty { return false }
        return systemAgentBundleIds.contains(bid)
    }

    static func isTruthyFlag(_ value: Any?) -> Bool {
        guard let v = value else { return false }
        if let num = v as? NSNumber { return num.intValue == 1 }
        if let flag = v as? Bool { return flag }
        return false
    }

    static func querySessionLocked() -> Bool {
        guard let raw = CGSessionCopyCurrentDictionary() else { return false }
        let dict = raw as NSDictionary
        if isTruthyFlag(dict["CGSSessionScreenIsLocked"]) {
            return true
        }
        for key in ["kCGSessionOnConsoleKey", "kCGSSessionOnConsoleKey"] {
            if let num = dict[key] as? NSNumber, num.intValue == 0 {
                return true
            }
        }
        return false
    }

    static func rectCoversScreen(_ rect: CGRect) -> Bool {
        let primaryHeight = coordinateOriginHeight()
        guard primaryHeight > 0,
              rect.width > 0, rect.height > 0,
              let screen = screenContaining(rect: rect, primaryHeight: primaryHeight) else {
            return false
        }
        let full = fullQuartzRect(of: screen, primaryHeight: primaryHeight)
        let tolerance: CGFloat = 4
        // 必须完整覆盖所在屏幕（含顶部菜单栏区域），普通最大化窗口不会命中
        return rect.minX <= full.minX + tolerance
            && rect.minY <= full.minY + tolerance
            && rect.maxX >= full.maxX - tolerance
            && rect.maxY >= full.maxY - tolerance
    }

    static func isAppFullscreen(pid: Int32) -> Bool {
        let appElem = AXUIElementCreateApplication(pid)
        // 防止前台应用卡死拖慢探针
        AXUIElementSetMessagingTimeout(appElem, 0.5)
        var windows: [AXUIElement] = []
        for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(appElem, attr as CFString, &ref) == .success,
               let value = ref,
               CFGetTypeID(value) == AXUIElementGetTypeID() {
                windows.append(value as! AXUIElement)
            }
        }
        for win in windows {
            var fsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(win, "AXFullScreen" as CFString, &fsRef) == .success,
               let isFull = fsRef as? Bool, isFull {
                return true
            }
            if let rect = readAXRect(win), rectCoversScreen(rect) {
                return true
            }
        }
        return false
    }

    /// 场景快照：只返回判定所需的最小信息，不泄露用户全部进程列表
    static func querySceneSnapshot(dshPid: Int32?) -> [String: Any] {
        let screenLocked = querySessionLocked()
        let apps = NSWorkspace.shared.runningApplications

        let screensaverActive = apps.contains { app in
            guard !app.isTerminated else { return false }
            let bid = (app.bundleIdentifier ?? "").lowercased()
            let name = app.localizedName ?? ""
            let exe = app.executableURL?.lastPathComponent ?? ""
            return bid == "com.apple.screensaver.engine"
                || name.contains("ScreenSaverEngine")
                || exe.contains("ScreenSaverEngine")
        }

        let front = NSWorkspace.shared.frontmostApplication
        var frontmostApp: Any = NSNull()
        var frontIsAgent = false
        var frontIsFullscreen = false
        var frontPid: Int32 = -1

        if let f = front {
            frontPid = f.processIdentifier
            frontmostApp = [
                "pid": Int(f.processIdentifier),
                "bundleId": f.bundleIdentifier ?? "",
                "name": f.localizedName ?? ""
            ] as [String: Any]
            frontIsAgent = isSystemAgent(bundleId: f.bundleIdentifier)

            var isDSH = isDSHCandidate(f)
            if let d = dshPid, f.processIdentifier == d {
                isDSH = true
            }
            let isFinder = (f.bundleIdentifier ?? "").lowercased() == "com.apple.finder"
            if !isDSH && !isFinder && AXIsProcessTrusted() {
                frontIsFullscreen = isAppFullscreen(pid: f.processIdentifier)
            }
        }

        let windowFeatures = collectWindowFeaturesByPid()
        var activeHelpers: [(bid: String, name: String)] = []
        for app in apps where !app.isTerminated {
            let bid = (app.bundleIdentifier ?? "").lowercased()
            let name = (app.localizedName ?? "").lowercased()
            if meetingHelperKeywords.contains(where: { kw in bid.contains(kw) || name.contains(kw) }) {
                activeHelpers.append((bid: bid, name: name))
            }
        }

        var meetingApps: [[String: Any]] = []
        var seenKeys = Set<String>()
        for app in apps where !app.isTerminated {
            if let d = dshPid, app.processIdentifier == d { continue }
            let rawBid = app.bundleIdentifier ?? ""
            let rawName = app.localizedName ?? ""
            let bid = rawBid.lowercased()
            let name = rawName.lowercased()
            if bid.isEmpty && name.isEmpty { continue }

            let isFront = app.processIdentifier == frontPid
            let stats = windowFeatures[app.processIdentifier] ?? WindowFeatureStats()

            var matched = meetingKeywords.contains { kw in bid.contains(kw) || name.contains(kw) }
            if !matched && (bid.contains("keynote") || name.contains("keynote")) {
                // Keynote 仅在前台全屏时视为演示中
                matched = isFront && frontIsFullscreen
            }
            if !matched && imKeywords.contains(where: { kw in bid.contains(kw) || name.contains(kw) }) {
                // 飞书 / 钉钉 / 企业微信等日常 IM 仅在出现高优先级悬浮共享条时上报投屏线索
                matched = stats.hasFloatingOverlay
            }
            guard matched else { continue }

            let isSelfHelper = meetingHelperKeywords.contains { kw in bid.contains(kw) || name.contains(kw) }
            let matchedBrandKeywords = meetingKeywords.filter { kw in bid.contains(kw) || name.contains(kw) }
            let hasMeetingHelper = isSelfHelper || activeHelpers.contains { helper in
                if helper.bid.contains("us.zoom.cpthost") && (bid.contains("zoom") || name.contains("zoom")) {
                    return true
                }
                return matchedBrandKeywords.contains { kw in helper.bid.contains(kw) || helper.name.contains(kw) }
            }

            let dedupeKey = bid.isEmpty ? name : bid
            if seenKeys.contains(dedupeKey) { continue }
            seenKeys.insert(dedupeKey)
            meetingApps.append([
                "bundleId": rawBid,
                "name": rawName,
                "isFrontmost": isFront,
                "isHidden": app.isHidden,
                "onScreenWindowCount": stats.onScreenWindowCount,
                "hasFloatingOverlay": stats.hasFloatingOverlay,
                "hasMeetingHelper": hasMeetingHelper
            ])
            if meetingApps.count >= 12 { break }
        }

        return [
            "screenLocked": screenLocked,
            "screensaverActive": screensaverActive,
            "frontmostApp": frontmostApp,
            "frontmostIsSystemAgent": frontIsAgent,
            "frontmostIsFullscreen": frontIsFullscreen,
            "runningMeetingApps": meetingApps,
            "runningAppHints": meetingApps
        ]
    }

    /// 读取应用级窗口属性（聚焦窗口 / 主窗口）
    static func copyWindowAttribute(_ appElem: AXUIElement, _ attr: String) -> AXUIElement? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElem, attr as CFString, &ref) == .success,
              let value = ref,
              CFGetTypeID(value) == AXUIElementGetTypeID() else {
            return nil
        }
        return (value as! AXUIElement)
    }

    /// 多窗精准锚定：优先聚焦 / 主窗口中的标准大窗，否则取面积最大的标准主窗口，防止误挪小浮窗
    static func primaryAXWindow(of pid: Int32, messagingTimeout: Float = 0.8) -> AXUIElement? {
        let appElem = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElem, messagingTimeout)

        let focused = copyWindowAttribute(appElem, kAXFocusedWindowAttribute)
        let mainWin = copyWindowAttribute(appElem, kAXMainWindowAttribute)

        if let f = focused, isStandardMainWindow(f) { return f }
        if let m = mainWin, isStandardMainWindow(m) { return m }

        var windows: [AXUIElement] = []
        var windowsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &windowsRef) == .success,
           let list = windowsRef as? [AXUIElement] {
            windows = list
        }

        var best: AXUIElement? = nil
        var bestArea: CGFloat = 0
        for elem in windows {
            guard let rect = standardMainWindowRect(elem) else { continue }
            let area = rect.width * rect.height
            if best == nil || area > bestArea {
                best = elem
                bestArea = area
            }
        }
        if let chosen = best { return chosen }

        // 兜底：没有任何标准大窗时沿用宽松判定，保证仍能拿到可调度窗口
        if let f = focused, isUsableWindow(f) { return f }
        if let m = mainWin, isUsableWindow(m) { return m }
        if let usable = windows.first(where: { isUsableWindow($0) }) { return usable }
        return windows.first
    }

    /// 标准主窗口：角色为窗口、子角色缺省或为标准窗口，且宽 >= 320、高 >= 240；返回单次读取的矩形
    static func standardMainWindowRect(_ win: AXUIElement) -> CGRect? {
        var roleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXRoleAttribute as CFString, &roleRef) == .success,
           let role = roleRef as? String,
           role != (kAXWindowRole as String) {
            return nil
        }
        var subroleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXSubroleAttribute as CFString, &subroleRef) == .success,
           let subrole = subroleRef as? String,
           !subrole.isEmpty,
           subrole != (kAXStandardWindowSubrole as String) {
            return nil
        }
        guard let rect = readAXRect(win), rect.width >= 320 && rect.height >= 240 else {
            return nil
        }
        return rect
    }

    static func isStandardMainWindow(_ win: AXUIElement) -> Bool {
        standardMainWindowRect(win) != nil
    }

    static func isWindowMinimized(_ win: AXUIElement) -> Bool {
        var minRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXMinimizedAttribute as CFString, &minRef) == .success,
           let isMin = minRef as? Bool {
            return isMin
        }
        return false
    }

    /// 物理窗口态快照：供宿主做主屏亲盯识别、手动推回对账与显示器热拔插感应
    static func queryWindowSnapshot(dshPid: Int32?) -> [String: Any] {
        let displayCount = NSScreen.screens.count
        let trusted = AXIsProcessTrusted()
        var snapshot: [String: Any] = [
            "dshRunning": false,
            "dshPid": NSNull(),
            "dshHasWindow": false,
            "dshOnPrimary": false,
            "dshIsFrontmost": false,
            "dshHidden": false,
            "dshMinimized": false,
            "accessibilityTrusted": trusted,
            "displayCount": displayCount,
            "mode": displayCount > 1 ? "dual" : "single"
        ]
        guard let pid = dshPid,
              let dshApp = NSRunningApplication(processIdentifier: pid),
              !dshApp.isTerminated else {
            return snapshot
        }
        snapshot["dshRunning"] = true
        snapshot["dshPid"] = Int(pid)
        snapshot["dshHidden"] = dshApp.isHidden
        snapshot["dshIsFrontmost"] = NSWorkspace.shared.frontmostApplication?.processIdentifier == dshApp.processIdentifier

        guard trusted, let win = primaryAXWindow(of: pid, messagingTimeout: 0.25), let rect = readAXRect(win) else {
            return snapshot
        }
        snapshot["dshHasWindow"] = true
        snapshot["dshMinimized"] = isWindowMinimized(win)

        if displayCount <= 1 {
            snapshot["dshOnPrimary"] = true
        } else if let primary = primaryDisplayScreen(),
                  let matched = screenContaining(rect: rect, primaryHeight: coordinateOriginHeight()) {
            snapshot["dshOnPrimary"] = screenDisplayID(matched) == screenDisplayID(primary)
        }
        return snapshot
    }

    static func isUsableWindow(_ win: AXUIElement) -> Bool {
        var roleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXRoleAttribute as CFString, &roleRef) == .success,
           let role = roleRef as? String,
           role != (kAXWindowRole as String) {
            return false
        }
        if let rect = readAXRect(win) {
            return rect.width >= 120 && rect.height >= 100
        }
        return true
    }

    static func unminimizeIfNeeded(_ win: AXUIElement) {
        var minRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXMinimizedAttribute as CFString, &minRef) == .success,
           let isMin = minRef as? Bool, isMin {
            AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
    }

    @discardableResult
    static func raiseAndActivate(window: AXUIElement, app: NSRunningApplication) -> Bool {
        let raised = AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
        let mained = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue) == .success
        let activated = app.activate()
        return activated || raised || mained
    }

    static func readAXRect(_ window: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posVal = posRef,
              let sizeVal = sizeRef,
              CFGetTypeID(posVal) == AXValueGetTypeID(),
              CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz) else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    @discardableResult
    static func writeAXRect(_ window: AXUIElement, rect: CGRect) -> Bool {
        var pt = rect.origin
        var sz = rect.size
        var posOk = false
        // 跨不同缩放屏幕双写两次，防止 macOS 窗口管理器吸附偏移，并核查 AX 位置写入返回值
        if let p = AXValueCreate(.cgPoint, &pt) {
            if AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, p) == .success {
                posOk = true
            }
        }
        if let s = AXValueCreate(.cgSize, &sz) {
            _ = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, s)
        }
        if let p = AXValueCreate(.cgPoint, &pt) {
            if AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, p) == .success {
                posOk = true
            }
        }
        if let s = AXValueCreate(.cgSize, &sz) {
            _ = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, s)
        }
        return posOk
    }

    // MARK: - JSON 输出辅助

    static func previousAppToDict(_ prev: PreviousAppRecord) -> [String: Any] {
        [
            "pid": Int(prev.pid),
            "bundleId": prev.bundleId ?? "",
            "name": prev.name ?? ""
        ]
    }

    static func rectToDict(_ rect: CGRect) -> [String: Any] {
        [
            "x": Int(rect.origin.x.rounded()),
            "y": Int(rect.origin.y.rounded()),
            "width": Int(rect.size.width.rounded()),
            "height": Int(rect.size.height.rounded())
        ]
    }

    static func emitJSON(_ object: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: []),
              let str = String(data: data, encoding: .utf8) else {
            print("{\"ok\":false,\"error\":\"json_encode_failed\"}")
            return
        }
        print(str)
    }
}
