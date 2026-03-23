# Claude Dashboard

An Electron app for monitoring and managing multiple Claude Code sessions from a single window.

## Features

- **Session monitoring** -- auto-discovers running Claude Code sessions and shows their status, activity, and last tool calls
- **Interactive terminals** -- launch and manage Claude Code instances with full xterm.js terminal emulation
- **Chat mode** -- read session transcripts in a formatted chat view, send messages
- **Embedded shell** -- split-pane shell terminals (multi-tab) in the same working directory as Claude Code
- **Approval notifications** -- system notifications when Claude is waiting for input, with custom sound support
- **Skip perms toggle** -- restart a session with/without `--dangerously-skip-permissions` without losing context
- **Sidebar grouping** -- sessions grouped by project folder, collapsible sections
- **Keyboard shortcuts** -- Cmd+1-9 to switch sessions, Cmd+B to toggle sidebar, Cmd+[ / ] to navigate, and more
- **Themes** -- Ember, Phantom, Night Owl, GitHub Dark
- **Drag & drop** -- drop files/folders onto the terminal to paste their path

## Prerequisites

- **macOS** (arm64) -- the app uses `node-pty` and macOS-specific features (`afplay` for notification sounds)
- **Node.js** >= 18
- **Claude Code** installed and available in PATH (`claude` CLI)

## Setup

```bash
npm install
```

If `node-pty` fails to build, rebuild native modules for Electron:

```bash
npm run rebuild
```

## Development

### Dev build (recommended for development)

```bash
npm run dev
```

This:
1. Kills any running "Claude Dashboard Dev" instance
2. Packages a dev build to `dist-dev/` with a green dot icon
3. Launches the dev app as "Claude Dashboard Dev"

The dev app is a **separate application** from production -- it has its own name and icon, so it won't interfere with the production app running alongside it.

### Quick start (no packaging)

```bash
npm start
```

Runs Electron directly from source. Faster iteration but no app icon or proper macOS integration.

### Dev server (unused in current workflow)

```bash
npm run server
```

Starts a local web server for the UI (legacy, not typically needed).

## Production

### Build the app bundle

```bash
npm run package
```

Outputs to `dist/Claude Dashboard-darwin-arm64/Claude Dashboard.app`.

### Build a DMG

```bash
npm run dmg
```

Runs `npm run package` first, then creates `dist/ClaudeDashboard.dmg`.

### Install / update

1. Run `npm run dmg`
2. Open `dist/ClaudeDashboard.dmg`
3. Drag "Claude Dashboard" to Applications (or run directly from `dist/`)

To update a running production app:

```bash
npm run dmg
# Then kill and reopen:
pkill -f 'Claude Dashboard.app'
open "dist/Claude Dashboard-darwin-arm64/Claude Dashboard.app"
```

## Project Structure

```
claude-dashboard/
  main.js              # Electron main process -- PTY management, session scanning,
                       #   IPC handlers, notifications, title generation
  preload.js           # Context bridge -- exposes IPC API to renderer
  public/
    index.html         # Single-file UI -- all HTML, CSS, and main JS
    css/
      themes.css       # Theme definitions (CSS custom properties)
    js/
      sidebar.js       # Sidebar grouping, collapsible sections
      notification-sound.js  # Sound picker popover component
  icon.icns            # Production app icon
  icon-dev.icns        # Dev app icon (green dot variant)
  server.js            # Legacy dev server (not used in normal workflow)
```

### Architecture

- **Single HTML file** -- `public/index.html` contains all UI markup, styles, and client-side JavaScript. This keeps the app self-contained and easy to inspect.
- **Main process** (`main.js`) handles:
  - Scanning `~/.claude/projects/` for active sessions (JSONL transcript parsing)
  - Spawning interactive PTY sessions via `node-pty`
  - File watching for real-time session updates
  - Approval detection (output buffer pattern matching)
  - Title generation via `claude -p` with Haiku model
  - System notifications
- **Preload** (`preload.js`) bridges main and renderer with `contextBridge.exposeInMainWorld`
- **xterm.js 6.0** with WebGL addon for terminal rendering, FitAddon for auto-sizing

### Key data paths

| Data | Location |
|------|----------|
| Session transcripts | `~/.claude/projects/*/` (JSONL files) |
| Title cache | `~/.claude/dashboard-titles.json` |
| Sound config | `~/.claude/dashboard-sound.json` |
| Theme preference | `localStorage` (in Electron's userData) |

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Cmd+1-9 | Switch to session by position |
| Cmd+[ / Cmd+] | Previous / next session |
| Cmd+B | Toggle sidebar |
| Cmd+Shift+M | Toggle Terminal / Chat mode |
| Cmd+K | Focus search |
| ? | Show shortcuts help |

## Troubleshooting

**App won't start / blank screen**
- Ensure `claude` CLI is installed: `which claude`
- Check if `node-pty` needs rebuilding: `npm run rebuild`

**No sessions detected**
- Claude Code stores sessions in `~/.claude/projects/`. Ensure Claude Code has been run at least once.
- Try the reload button in the topbar.

**Terminal rendering issues**
- The app uses xterm.js 6.0 with WebGL. If you see rendering glitches, check that GPU acceleration is enabled in your system settings.

**Notification sound not playing**
- Sound is played via macOS `afplay` command. Ensure the selected audio file still exists at its original path.
