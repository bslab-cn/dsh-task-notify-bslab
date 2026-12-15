# dsh-focus-summon

> **Non-intrusive background task completion & approval alerts for DeepSeek Harness (DSH).**
>
> Stay in flow while multiple AI threads work in the background. When a long task finishes, errors out, or pauses for tool approval, a clean frosted card gently appears at the top of your left sidebar — **never switching your active chat or stealing keyboard focus**. You can also switch to in-place window glow or dual-monitor primary-screen summoning in Settings.
>
> [简体中文文档](./README.md) · [MIT License](./LICENSE)

---

## Why This Plugin Exists

Async AI workflows stall for two opposite reasons:

1. A background thread finishes or blocks on an approval prompt, and a quiet corner toast gets missed for 30 minutes;
2. An aggressive popup or forced tab switch interrupts the exact sentence you are writing right now.

`dsh-focus-summon` solves both with calm, configurable attention alerts:

- **Default: Left Sidebar Frosted Cards (Zero Interruption)**: Ready or approval-blocked threads float cleanly at the top of the left sidebar with theme-aware frosted glass, adaptive width, a soft ping dot, and a subtle sheen. Click a card when *you* are ready to switch — or hit `✕` to dismiss instantly.
- **Default: 15s Long-Task & Approval Auto-Watch**: Any background turn running `>= 15s` or pausing on `approval/asked` / `ask_user` is watched automatically without needing to click **📌 Watch** every time, while quick chats stay completely silent.
- **Three Presentation Modes in Settings**:
  1. **Sidebar Top Cards (Default · Zero Interruption)**
  2. **In-Place Window Flash** (stays on its current screen, no focus stealing)
  3. **Move to Primary Display (macOS)** (typing-safe bottom HUD preview + auto-return after 1.2s with focus restoration)
- **Smart Snooze & Privacy Guard**: Snooze for 5 minutes or until tomorrow morning (`09:30`, persisted across restarts), open the Watchlist anytime via **`Cmd+Shift+D`**, and automatically stay quiet during screen lock, fullscreen presentations, or active meetings/screen sharing (with a one-click 60m temporary bypass).

---

## Key Features

- **Real-time SSE Transport**: Authenticated Server-Sent Events (`GET /plugins/focus-summon/events`) with 200ms coalescing, idle keepalive, `instanceId`-aware restart resync, slow-client backpressure destruction, and automatic polling fallback.
- **5-Layer Presentation & Privacy Guard**: Automatically defers summoning during screen lock/screensaver, macOS system auth sheets, fullscreen apps/presentations, active meeting/recording apps (Zoom, WeMeet, Teams, OBS, Loom, FaceTime, etc.), and quiet hours — failing closed if the native probe times out.
- **Non-Activating Native macOS HUD**: Dedicated Swift 6 `NSPanel` (`.nonactivatingPanel`, `canBecomeKey = false`) spawned on demand and auto-reclaimed when idle, with `waitingSince` round-binding to prevent stale clicks.
- **Dual-Monitor Physical Reconciliation**: Detects when you are already watching DSH on the primary display (`already_on_primary`) so it never moves or kicks the window away; reconciles manual drag-back and display hot-plugs in real time.
- **Hardened HTTP, Concurrency & Storage**: DSH connection auth guard, strict HTTP methods (405), Origin checks (403), 64KB payload & body timeout guards (408/413), 3-state native bridge circuit breaker, orthogonal epoch sequencing for window operations, atomic `0600` persistence with automatic corrupt-snapshot backup recovery.
- **Cross-Platform Graceful Fallback**: On Linux/Windows or when macOS Accessibility is unavailable, seamlessly falls back to clickable browser notifications, tab-title blinking with exact restore, and a zero-dependency Web Audio chime.
- **Local Metrics & Redacted Doctor**: Bounded local focus ledger (100 response samples / 30 daily buckets / 50 sessions) and 7-check `/focus doctor` diagnostics with strict allowlist redaction safe for GitHub issues.

---

## Quick Start

### Prerequisites
- DeepSeek Harness `>= 0.2.2-rc.5`
- Node.js `>= 20`
- On macOS: Xcode Command Line Tools (`swiftc`) and Accessibility permission for native window movement

### Build & Install to Local DSH Profile

```bash
# Build native macOS window bridge & non-activating HUD (skipped automatically on non-macOS)
npm run build:bridge

# Transactionally install into ~/.dsh/profiles/desktop (backs up existing files, never kills DSH)
npm run install:desktop

# Verify installation & binary status
npm run status:desktop
```

Restart DeepSeek Harness manually when convenient. To uninstall cleanly and restore original files:

```bash
npm run uninstall:desktop
```

---

## Slash Commands & Shortcuts

### `/focus` Commands
- `/focus` / `/focus toggle` — Toggle supervision for the current session
- `/focus pin` / `/focus unpin` — Pin or unpin the current session
- `/focus summon` / `/focus return` — Move to primary screen or return to side screen immediately
- `/focus snooze [minutes]` — Snooze for N minutes (default 5)
- `/focus tomorrow` — Defer until next morning resume time (default 09:30)
- `/focus cancel` — Cancel a pending auto-return countdown
- `/focus archive` — Complete and archive supervision for the current session
- `/focus status` / `/focus stats` / `/focus doctor` — View queue, local metrics, or 7-check redacted diagnostics

### Keyboard Shortcuts (never hijacks inputs or editors)
- `Esc` — Close overview overlay, or cancel a pending auto-return (works even while typing in the input box during countdown)
- `Alt + Shift + D` — Toggle Focus War Room overview overlay
- `Alt + Shift + R` — Return active window to side monitor
- `Alt + Shift + S` — Snooze active thread
- `Alt + Shift + A` — Archive active supervised session

---

## Testing

The repository ships with **110 automated tests** covering state machine invariants, 1000-event debounce benchmarks, SSE backpressure, privacy guards, native HUD protocols, physical reconciliation, security & circuit breakers, transactional installation, external policy hooks, and cross-family red-team concurrency regressions:

```bash
npm test
```

## License

[MIT](./LICENSE)
