# Claude Dashboard

A macOS app for monitoring and managing many Claude Code and Codex CLI sessions from one window.

This is an unofficial tool. It is not affiliated with or endorsed by Anthropic or OpenAI.

## Why it exists

Running several coding-agent sessions in terminal tabs gets hard to follow:

- The CLI lists sessions for the current directory only, so sessions in other projects are easy to lose.
- A terminal tab does not show whether its session is working, idle, or waiting for you to approve something.
- Approval prompts go unnoticed while you are in another tab.

Claude Dashboard reads the session transcripts the CLIs already write to disk and shows every session, across all projects, in one sidebar with its live status. It sends a macOS notification when a session needs you. It runs on your machine: there is no backend server and the app does not upload your transcripts. The terminal and syntax-highlighting libraries (xterm.js, highlight.js) load from the jsDelivr CDN, so the app needs network access to start.

The first version was built in a 24-hour hackathon on developer productivity in March 2026. Codex support and the chat view redesign followed over the next month.

## Features

- **Every session in one sidebar** -- auto-discovers Claude Code sessions under `~/.claude/projects/` and Codex sessions under `~/.codex/sessions/`, grouped by project folder
- **Status at a glance** -- each session shows Working, Thinking, Idle or Needs you, with its current activity and last tool call; sessions waiting for approval sort to the top
- **Approval notifications** -- a macOS notification when a session is waiting for input, with an optional custom sound
- **Interactive terminals** -- launch or resume Claude Code and Codex sessions in a full xterm.js terminal with macOS keybindings
- **Chat view** -- read a session as a formatted conversation with tool cards, code copy buttons and collapsible long messages; send messages and approve or deny requests without switching to the terminal
- **Transcript search** -- type three or more characters in the search box to search across session transcripts
- **New session launcher** -- pick a folder or a recent project, choose Claude or Codex, or create a git worktree and start a session in it
- **Embedded shell** -- split-pane shell terminals (multi-tab) in the session's working directory
- **Skip perms toggle** -- restart a session with or without `--dangerously-skip-permissions` without losing context
- **History range** -- show sessions from the last 24 hours up to the last 30 days
- **Automated sessions hidden** -- headless `claude -p` sessions started by hooks and scripts are hidden by default, with a toggle to show them
- **Auto-generated titles** -- recent sessions get a short title generated with `claude -p`; titles set with `/rename` are picked up too
- **Themes** -- Ember, Phantom, Night Owl, GitHub Dark
- **Drag & drop** -- drop files or folders onto the terminal to paste their path

## Prerequisites

- **macOS** (arm64) -- the app uses `node-pty` and macOS-specific features (`afplay` for notification sounds)
- **Node.js** >= 18
- **Claude Code** installed and available in PATH (`claude` CLI)
- **Codex CLI** (optional) -- Codex sessions appear when `codex` is installed and `~/.codex/sessions/` exists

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

The build is unsigned. If macOS refuses to open the installed app, clear the quarantine flag once:

```bash
xattr -cr /Applications/Claude\ Dashboard.app
```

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
      chat.css         # Chat view styles
    js/
      sidebar.js       # Sidebar grouping, collapsible sections
      chat-renderer.js # Chat view rendering: messages, tool cards, copy, collapse
      notification-sound.js  # Sound picker popover component
  icon.icns            # Production app icon
  icon-dev.icns        # Dev app icon (green dot variant)
  server.js            # Legacy dev server (not used in normal workflow)
```

### Architecture

- **Single HTML file** -- `public/index.html` contains all UI markup, styles, and client-side JavaScript. This keeps the app self-contained and easy to inspect.
- **Main process** (`main.js`) handles:
  - Scanning `~/.claude/projects/` and `~/.codex/sessions/` for sessions (JSONL transcript parsing)
  - Spawning interactive PTY sessions via `node-pty`
  - File watching for real-time session updates
  - Approval and idle/thinking detection (output buffer and prompt pattern matching)
  - Title generation via `claude -p` with Haiku model
  - System notifications
- **Preload** (`preload.js`) bridges main and renderer with `contextBridge.exposeInMainWorld`
- **xterm.js 6.0** with WebGL addon for terminal rendering, FitAddon for auto-sizing

### Key data paths

| Data | Location |
|------|----------|
| Claude Code transcripts | `~/.claude/projects/*/` (JSONL files; the app appends a `custom-title` entry when it generates a title) |
| Codex transcripts | `~/.codex/sessions/` (JSONL files, read only) |
| Title cache | `~/.claude/dashboard-titles.json` |
| Sound config | `~/.claude/dashboard-sound.json` |
| Theme preference | `localStorage` (in Electron's userData) |

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Cmd+N | New session |
| Cmd+W | Close the current terminal session |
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
- Older sessions are hidden by default. Widen the history range in the topbar (up to 30 days).
- Try the reload button in the topbar.

**Codex sessions missing**
- Check that `codex` is on your PATH (`which codex`) and that `~/.codex/sessions/` exists.

**Terminal rendering issues**
- The app uses xterm.js 6.0 with WebGL. If you see rendering glitches, check that GPU acceleration is enabled in your system settings.

**Notification sound not playing**
- Sound is played via macOS `afplay` command. Ensure the selected audio file still exists at its original path.

## Known limitations

- macOS on Apple silicon only; builds are unsigned.
- xterm.js and highlight.js are loaded from a CDN rather than bundled, so the app does not start offline.
- Session titles are generated by running `claude -p` on a session's first messages, which uses your own Claude Code account.
- The chat view can lag on very long, tool-heavy transcripts. Switch to the terminal view for those sessions.
- Status and approval detection match patterns in CLI output and transcripts, so a CLI update can break them until the patterns are adjusted.
- Last active development was April 2026.
