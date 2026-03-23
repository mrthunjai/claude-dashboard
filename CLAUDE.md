# Claude Dashboard - Dev Guide

## Commands
- `npm run dev` -- build + launch dev app (green icon, separate from prod)
- `npm run dmg` -- build production DMG
- `npm start` -- run Electron from source (no packaging)
- `npm run rebuild` -- rebuild native modules (node-pty) for Electron

## Architecture
- Single HTML file (`public/index.html`) contains all UI, CSS, and client JS
- `main.js` is the Electron main process (PTY management, session scanning, IPC)
- `preload.js` is the context bridge (exposes API to renderer)
- `public/js/sidebar.js` -- sidebar grouping/collapsing
- `public/js/notification-sound.js` -- sound picker component
- `public/css/themes.css` -- theme definitions

## Key patterns
- xterm.js 6.0 loaded via CDN (not npm) -- check `public/index.html` script tags
- `fitTerminal()` resizes terminal without scrolling (never call scrollToBottom on resize)
- Shell areas are stashed/restored to `#term-holder` when switching sessions
- PTY data is batched per animation frame via `ptyWriteBuffers` + `flushPtyWrites`
- Approval detection strips whitespace before matching (TUI concatenates words)
- `pty_toggle_yolo` uses generation counter to prevent old onExit from tearing down session
