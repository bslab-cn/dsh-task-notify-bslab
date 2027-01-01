# BSLab · Non-Intrusive Task Alerts & Focus Notify (`dsh-task-notify-bslab` v0.1.5)

[![npm version](https://img.shields.io/npm/v/dsh-task-notify-bslab?style=flat-square&color=e5b869&label=npm)](https://www.npmjs.com/package/dsh-task-notify-bslab)
[![npm downloads](https://img.shields.io/npm/dm/dsh-task-notify-bslab?style=flat-square&color=34d399&label=downloads)](https://www.npmjs.com/package/dsh-task-notify-bslab)
[![GitHub stars](https://img.shields.io/github/stars/bslab-cn/dsh-task-notify-bslab?style=flat-square&color=60a5fa)](https://github.com/bslab-cn/dsh-task-notify-bslab)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b5cf6?style=flat-square)](./LICENSE)

> [简体中文](./README.md) | **English** | Website: [bslab.cn](https://bslab.cn) | [MIT License](./LICENSE)
>
> **v0.1.5 Highlights**: Dynamically tracks host `document.title` changes during fallback title blinking so session switches are never overwritten by stale base titles; caches external policy files by `mtime + size` and upgrades state persistence to coalesced async atomic writes.
>
> **Non-intrusive background task completion, approval alerts & multi-monitor focus control for DeepSeek Harness (DSH) — BSLab Suite.**
>
> Running multiple AI threads in parallel fails in two annoying ways: either a finished task or approval prompt sits unnoticed for 30 minutes, or an aggressive popup steals focus and ruins the sentence you are typing.
>
> `dsh-task-notify-bslab` solves both with **theme-aware frosted cards at the top of your left sidebar** — never switching your active chat, never stealing keyboard focus, automatically watching any long task (`>= 15s`) or approval prompt, staying silent during meetings/screen sharing, and persisting "Snooze until tomorrow 09:30" across restarts.

---

## Visual Showcase

| Frosted Sidebar Alert Cards (Zero Switch · Zero Focus Theft) | Typing-Safe Dual-Screen HUD · Meeting Shield · Tomorrow 09:30 |
| :---: | :---: |
| <img src="https://raw.githubusercontent.com/bslab-cn/dsh-task-notify-bslab/main/docs/assets/sidebar-cards.png" alt="Frosted breathing alert cards at the top of the left sidebar with zero focus theft" width="440" /> | <img src="https://raw.githubusercontent.com/bslab-cn/dsh-task-notify-bslab/main/docs/assets/hud-shield.png" alt="Typing-safe dual-screen HUD and zero-permission active meeting shield" width="440" /> |
| Breathing cards pinned to the left sidebar · click to jump · `✕` 0ms dismiss | Non-activating bottom HUD · meeting/screen-share shield · persistent 09:30 snooze |

---

## Why Install It? (3-Second Comparison)

| Scenario | OS Corner Toast | Aggressive Focus Popup | **`dsh-task-notify-bslab`** |
| :--- | :--- | :--- | :--- |
| Typing in another chat or IDE | Easily missed in the corner | Hijacks keyboard & switches tabs | **Frosted left-sidebar card with soft ping dot — zero interruption** |
| Forgot to manually watch a thread | Stalls on approval forever | Spams even on 2s quick replies | **15s auto-watch for long tasks & approval/question blocks; silent on quick chats** |
| In a Zoom / Teams / Screen Share | Pops up during presentation | Flashes private chat on shared screen | **Zero-permission active meeting & screen-share shield (plus 60m one-click bypass)** |
| Busy right now, handle tomorrow | Dismissed & forgotten | Lost on restart | **Persistent Snooze & Tomorrow `09:30` resume — survives overnight restarts** |

### Three Presentation Modes (Settings → General)
1. **Left Sidebar Frosted Cards (Default · Zero Interruption)** — adaptive width, follows light/dark theme, click to jump or `✕` to dismiss in 0ms;
2. **In-Place Window Flash** — stays on its current display without stealing keyboard focus;
3. **Move to Primary Display (macOS)** — typing-safe bottom HUD preview + auto-return after 1.2s with previous app focus restoration.

### BSLab DSH Plugin Suite ([bslab.cn](https://bslab.cn))
- **`dsh-task-notify-bslab`** (this plugin): Non-intrusive task completion, approval alerts & multi-monitor focus
- **`dsh-compact-preview-bslab`**: 65% auto `/compact`, live task progress, HTML error canvas & universal preview
- **`dsh-image-video-canvas-bslab`**: Multi-engine AI image & video creation canvas
- **`dsh-quota-gemini-bslab`**: Quota monitor & free Gemini hub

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

### Install via npm or GitHub

```bash
# Install via npm (Recommended)
dsh plugin add dsh-task-notify-bslab

# Or install directly from GitHub
dsh plugin add github:bslab-cn/dsh-task-notify-bslab
```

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

## Changelog

### v0.1.5
- Fixed session switches during fallback title blinking being overwritten by stale base titles, dynamically tracking host `document.title` updates.
- Cached external policy and signal files by `mtime + size` and upgraded state persistence to coalesced async atomic writes.

### v0.1.4
- Refreshed bilingual documentation, marketplace description, search keywords, and dual icon metadata.

### v0.1.3
- Preserved goal-resume origin and task error summaries for clearer follow-ups.
- Fixed multiple approval pending items and long-task notification handling.

### v0.1.2
- Prioritized DSH 0.3.0 peer authentication passthrough in `guardDshRouteHandler`.
- Unified BSLab repository metadata and aligned client module IDs, config, and unit tests to `dsh-task-notify-bslab`.

## License

[MIT](./LICENSE)
