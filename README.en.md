# dsh-focus-summon

> **Physical-level attention recovery plugin for DeepSeek Harness (DSH).**
>
> Don't let great AI-assisted ideas die in a background tab. Pin your focus thread — when it finishes or needs approval, it cleanly glides onto your primary display once you pause typing, and returns to your side monitor the moment you submit the next turn.
>
> [简体中文文档](./README.md) · [MIT License](./LICENSE)

---

## Why This Plugin Exists

Async AI agent workflows fail less from capability limits and more from attention drift:

1. You kick off an important thread on your side monitor;
2. While waiting, you switch back to your primary display;
3. A subtle corner toast flashes when the agent finishes and gets ignored;
4. Thirty minutes later, context is cold and the idea stalls indefinitely.

`dsh-focus-summon` removes the friction of returning to focus without hijacking active work:

- **Opt-in only**: Only pinned focus threads are watched; ordinary chats never trigger popups.
- **Typing-safe native HUD (macOS)**: While you are actively typing, a non-activating frosted HUD bar slides up along the bottom edge of your primary display without stealing keyboard focus. Only after you pause for the configured idle guard (default 2s) does DSH move to center stage.
- **Auto-return & focus restoration**: After you approve or send the next prompt, DSH glides back to its exact previous coordinates on the side monitor (with a cancellable 1200ms safety window) and restores focus to the app you were using before.
- **Anti-procrastination loop**: Snooze for 5 minutes or until tomorrow morning (`09:30`), inspect everything in the Focus War Room overlay, and only release the thread when you explicitly archive it.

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
