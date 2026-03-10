const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const pty = require("node-pty");
const { exec, execSync } = require("child_process");
const crypto = require("crypto");

const PORT = process.env.PORT || 3456;
const PUBLIC_DIR = path.join(__dirname, "public");
const CLAUDE_HOME = path.join(process.env.HOME, ".claude", "projects");

// ── Session Monitor ──────────────────────────────────────────
// Watches all Claude Code JSONL transcripts to detect active sessions

const sessions = new Map(); // sessionId → session data
const dismissedIds = new Set(); // sessionIds the user dismissed
let pollInterval = null;

function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f]/g, "");
}

function getActivityFromTool(toolName) {
  switch (toolName) {
    case "Read":
    case "Glob":
    case "Grep":
      return "reading";
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return "writing";
    case "Bash":
      return "running";
    case "Agent":
      return "delegating";
    case "WebSearch":
    case "WebFetch":
      return "browsing";
    default:
      return "working";
  }
}

function scanForSessions() {
  if (!fs.existsSync(CLAUDE_HOME)) return;

  try {
    const projectDirs = fs.readdirSync(CLAUDE_HOME).filter((d) => {
      const full = path.join(CLAUDE_HOME, d);
      return fs.statSync(full).isDirectory();
    });

    for (const dir of projectDirs) {
      const projectDir = path.join(CLAUDE_HOME, dir);
      const jsonlFiles = fs
        .readdirSync(projectDir)
        .filter((f) => f.endsWith(".jsonl") && !f.includes("subagent"));

      for (const file of jsonlFiles) {
        const filePath = path.join(projectDir, file);
        const stat = fs.statSync(filePath);
        const sessionId = file.replace(".jsonl", "");

        // Only consider files modified in the last 24 hours
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > 24 * 60 * 60 * 1000) continue;

        if (!sessions.has(sessionId) && !dismissedIds.has(sessionId) && !interactiveSessionIds.has(sessionId)) {
          // New session discovered
          const session = createSession(sessionId, filePath, dir, stat);
          // Skip sessions with no real content (just system/init messages)
          if (!session.lastMessage && !session.lastTool && stat.size < 5000) continue;
          sessions.set(sessionId, session);
          watchSession(session);
          broadcast({ type: "session_added", session: serializeSession(session) });
        }
      }
    }

    // Mark stale sessions (no update in 5 min) as inactive
    for (const [id, session] of sessions) {
      if (session.status === "active") {
        const stat = fs.statSync(session.filePath);
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > 5 * 60 * 1000 && session.status === "active") {
          session.status = "inactive";
          session.activity = "idle";
          broadcast({
            type: "session_updated",
            session: serializeSession(session),
          });
        }
      }
    }
  } catch (err) {
    console.error("Scan error:", err.message);
  }
}

function decodeProjectPath(encoded) {
  // "-Users-mj-ai-drive-fe" → "/Users/mj/ai-drive-fe"
  // Dashes encode "/" but directory names can also contain dashes.
  // Greedily resolve by checking which paths exist on disk.
  const parts = encoded.replace(/^-/, "").split("-");
  let resolved = "";
  let buffer = "";

  for (const part of parts) {
    buffer = buffer ? buffer + "-" + part : part;
    const candidate = resolved + "/" + buffer;

    if (fs.existsSync(candidate)) {
      resolved = candidate;
      buffer = "";
    }
  }

  // Append any remaining unresolved buffer
  if (buffer) {
    resolved = resolved + "/" + buffer;
  }

  return resolved;
}

function createSession(sessionId, filePath, projectKey, stat) {
  const cwd = decodeProjectPath(projectKey);
  const folderName = cwd.split("/").filter(Boolean).pop() || cwd;

  return {
    id: sessionId,
    filePath,
    projectKey,
    cwd,
    folderName,
    status: "active",
    activity: "idle",
    lastMessage: "",
    lastTool: null,
    waitingApproval: false,
    approvalDetail: "",
    gitBranch: "",
    model: "",
    startedAt: stat.birthtimeMs || stat.ctimeMs,
    lastUpdate: stat.mtimeMs,
    fileSize: stat.size,
    watcher: null,
  };
}

function watchSession(session) {
  // Parse the file initially
  parseTranscript(session);

  // Watch for changes
  try {
    session.watcher = fs.watch(session.filePath, () => {
      const stat = fs.statSync(session.filePath);

      // Only re-parse if file actually grew
      if (stat.size > session.fileSize) {
        session.fileSize = stat.size;
        session.lastUpdate = stat.mtimeMs;

        // If was inactive, mark active again
        if (session.status === "inactive") {
          session.status = "active";
        }

        parseTranscriptTail(session);
        broadcast({
          type: "session_updated",
          session: serializeSession(session),
        });
      }
    });
  } catch (err) {
    // File may have been deleted
  }
}

function parseTranscript(session) {
  try {
    const content = fs.readFileSync(session.filePath, "utf-8");
    const lines = content.trim().split("\n");
    parseLines(session, lines.slice(-80)); // Parse last 80 lines
  } catch {
    // ignore
  }
}

function parseTranscriptTail(session) {
  try {
    // Read last 20KB of the file for efficiency
    const stat = fs.statSync(session.filePath);
    const readSize = Math.min(stat.size, 20000);
    const fd = fs.openSync(session.filePath, "r");
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
    fs.closeSync(fd);

    const content = buffer.toString("utf-8");
    // Find the start of the first complete line
    const firstNewline = content.indexOf("\n");
    const trimmed = firstNewline >= 0 ? content.slice(firstNewline + 1) : content;
    const lines = trimmed.trim().split("\n");
    parseLines(session, lines.slice(-30)); // Parse last 30 lines
  } catch {
    // ignore
  }
}

function parseLines(session, lines) {
  let prevWaiting = session.waitingApproval;

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);

      // Extract git branch and model from system entries
      if (entry.gitBranch) session.gitBranch = entry.gitBranch;
      if (entry.message?.model) session.model = entry.message.model;

      // Assistant messages
      if (entry.message?.role === "assistant" && entry.message?.content) {
        session.waitingApproval = false;
        session.approvalDetail = "";

        for (const block of entry.message.content) {
          if (block.type === "text" && block.text) {
            // Get last meaningful sentence
            const sentences = block.text
              .split(/[.\n]/)
              .map((s) => s.trim())
              .filter((s) => s.length > 10);
            if (sentences.length > 0) {
              session.lastMessage = sentences[sentences.length - 1].slice(0, 200);
            }
            session.activity = "thinking";
          }
          if (block.type === "tool_use") {
            session.lastTool = {
              name: block.name,
              input: summarizeToolInput(block.name, block.input),
            };
            session.activity = getActivityFromTool(block.name);
          }
        }
      }

      // User messages (means Claude was waiting and user responded)
      if (entry.message?.role === "user" || entry.type === "user") {
        session.waitingApproval = false;
        session.activity = "thinking";
      }

      // Tool results
      if (entry.type === "tool_result") {
        session.activity = "thinking";
      }

      // Detect idle/waiting state from progress events
      if (entry.type === "progress" && entry.content) {
        const clean = stripAnsi(entry.content);
        if (/waiting|idle|paused/i.test(clean)) {
          session.activity = "idle";
        }
      }
    } catch {
      // Skip malformed lines
    }
  }

  // Determine final state from the last entry
  try {
    const lastLine = lines[lines.length - 1];
    const lastEntry = JSON.parse(lastLine);
    const stat = fs.statSync(session.filePath);
    const staleMs = Date.now() - stat.mtimeMs;

    if (lastEntry.message?.role === "assistant") {
      const content = lastEntry.message.content;
      if (Array.isArray(content)) {
        const lastBlock = content[content.length - 1];

        if (lastBlock?.type === "tool_use" && staleMs > 10000) {
          // Tool use with no result — likely waiting for approval
          session.waitingApproval = true;
          session.activity = "waiting";
          session.approvalDetail = `${lastBlock.name}(${summarizeToolInput(lastBlock.name, lastBlock.input)})`;
        } else if (lastBlock?.type === "text" && staleMs > 5000) {
          // Text response, no more activity — Claude is done, waiting for user
          session.activity = "idle";
        }
      }
    }

    // If file hasn't changed in 2+ minutes, session is idle regardless
    if (staleMs > 120000) {
      session.activity = "idle";
    }
  } catch {
    // ignore
  }

  // Notify if approval state changed
  if (session.waitingApproval && !prevWaiting) {
    broadcast({
      type: "needs_approval",
      sessionId: session.id,
      detail: session.approvalDetail,
      folder: session.folderName,
    });
  }
}

function summarizeToolInput(name, input) {
  if (!input) return "";
  switch (name) {
    case "Bash":
      return (input.command || "").slice(0, 60);
    case "Read":
      return (input.file_path || "").split("/").pop();
    case "Edit":
    case "Write":
      return (input.file_path || "").split("/").pop();
    case "Glob":
      return input.pattern || "";
    case "Grep":
      return input.pattern || "";
    case "Agent":
      return (input.description || input.prompt || "").slice(0, 60);
    default:
      return JSON.stringify(input).slice(0, 60);
  }
}

function richToolSummary(name, input) {
  if (!input) return { name, detail: "" };
  switch (name) {
    case "Edit":
      return {
        name: "Edit",
        file: input.file_path || "",
        detail: input.file_path ? input.file_path.split("/").slice(-2).join("/") : "",
        old_string: (input.old_string || "").slice(0, 300),
        new_string: (input.new_string || "").slice(0, 300),
      };
    case "Write":
      return {
        name: "Write",
        file: input.file_path || "",
        detail: input.file_path ? input.file_path.split("/").slice(-2).join("/") : "",
      };
    case "Read":
      return {
        name: "Read",
        file: input.file_path || "",
        detail: input.file_path ? input.file_path.split("/").slice(-2).join("/") : "",
      };
    case "Bash":
      return {
        name: "Bash",
        detail: (input.command || "").slice(0, 300),
      };
    case "Glob":
      return { name: "Glob", detail: input.pattern || "" };
    case "Grep":
      return { name: "Grep", detail: `${input.pattern || ""}${input.path ? " in " + input.path.split("/").pop() : ""}` };
    case "Agent":
      return { name: "Agent", detail: (input.description || input.prompt || "").slice(0, 200) };
    default:
      return { name, detail: JSON.stringify(input).slice(0, 150) };
  }
}

function serializeSession(s) {
  return {
    id: s.id,
    cwd: s.cwd,
    folderName: s.folderName,
    status: s.status,
    activity: s.activity,
    lastMessage: s.lastMessage,
    lastTool: s.lastTool,
    waitingApproval: s.waitingApproval,
    approvalDetail: s.approvalDetail,
    gitBranch: s.gitBranch,
    model: s.model,
    startedAt: s.startedAt,
    lastUpdate: s.lastUpdate,
    dismissed: s.dismissed || false,
  };
}

function dismissSession(id) {
  const session = sessions.get(id);
  if (session) {
    if (session.watcher) session.watcher.close();
    session.watcher = null;
    session.dismissed = true;
    dismissedIds.add(id);
    broadcast({ type: "session_updated", session: serializeSession(session) });
  }
}

function restoreSession(id) {
  // Don't restore if an interactive PTY owns this session
  if (interactiveSessionIds.has(id)) return;
  const session = sessions.get(id);
  if (session) {
    session.dismissed = false;
    dismissedIds.delete(id);
    watchSession(session);
    broadcast({ type: "session_updated", session: serializeSession(session) });
  }
}

// ── Interactive Sessions (PTY) ────────────────────────────────
// Dashboard-launched sessions with full terminal access

const interactive = new Map(); // id → { pty, cwd, scrollback, ... }
const interactiveSessionIds = new Set(); // JSONL session IDs owned by interactive PTYs
let ptyCounter = 0;

// Batched PTY output — accumulates data for 16ms then flushes as one message
function createOutputBatcher(id) {
  let buffer = "";
  let timer = null;
  return function push(data) {
    buffer += data;
    if (!timer) {
      timer = setTimeout(() => {
        broadcast({ type: "pty_output", id, data: buffer });
        buffer = "";
        timer = null;
      }, 16);
    }
  };
}

function findClaude() {
  try {
    return execSync("which claude", { encoding: "utf-8" }).trim();
  } catch {
    return "claude";
  }
}

const CLAUDE_PATH = findClaude();

// Clean env to avoid CLAUDECODE nesting detection
function cleanEnv() {
  const env = { ...process.env, TERM: "xterm-256color" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAUDE") && key !== "CLAUDE_HOME") delete env[key];
  }
  return env;
}
const CLEAN_ENV = cleanEnv();

function createInteractiveResume(sessionId, cols = 120, rows = 24) {
  const session = sessions.get(sessionId);
  if (!session) return null;

  const cwd = session.cwd;
  const id = `pty-${++ptyCounter}`;
  interactiveSessionIds.add(sessionId);

  const ptyProcess = pty.spawn(CLAUDE_PATH, ["--resume", sessionId], {
    name: "xterm-256color",
    cols,
    rows,
    cwd: fs.existsSync(cwd) ? cwd : process.env.HOME,
    env: CLEAN_ENV,
  });

  const instance = {
    id,
    pty: ptyProcess,
    cwd,
    folderName: session.folderName,
    sessionUuid: sessionId,
    status: "running",
    scrollback: "",
    outputBuffer: "",
    waitingApproval: false,
    activity: "idle",
    lastMessage: "",
    lastTool: null,
    gitBranch: session.gitBranch || "",
    model: session.model || "",
    approvalDetail: "",
    resumedFrom: sessionId,
  };

  const batchOutput = createOutputBatcher(id);
  ptyProcess.onData((data) => {
    instance.scrollback = (instance.scrollback + data).slice(-100000);
    instance.outputBuffer = (instance.outputBuffer + data).slice(-1000);
    batchOutput(data);
    checkPtyApproval(instance);
  });

  ptyProcess.onExit(({ exitCode }) => {
    instance.status = "exited";
    interactiveSessionIds.delete(sessionId);
    broadcast({ type: "pty_exited", id, code: exitCode });
  });

  // Remove the external session card entirely since we're taking over
  if (sessions.has(sessionId)) {
    const s = sessions.get(sessionId);
    if (s.watcher) s.watcher.close();
    sessions.delete(sessionId);
    dismissedIds.delete(sessionId);
    broadcast({ type: "session_removed", id: sessionId });
  }

  interactive.set(id, instance);
  watchInteractiveJsonl(instance);
  return instance;
}

function createInteractive(cwd, cols = 120, rows = 24) {
  const id = `pty-${++ptyCounter}`;
  const sessionUuid = crypto.randomUUID();
  const folderName = cwd.split("/").filter(Boolean).pop() || cwd;
  interactiveSessionIds.add(sessionUuid);

  const ptyProcess = pty.spawn(CLAUDE_PATH, ["--session-id", sessionUuid], {
    name: "xterm-256color",
    cols,
    rows,
    cwd: cwd || process.env.HOME,
    env: CLEAN_ENV,
  });

  const instance = {
    id,
    pty: ptyProcess,
    cwd,
    folderName,
    sessionUuid: sessionUuid,
    status: "running",
    scrollback: "",
    outputBuffer: "",
    waitingApproval: false,
    activity: "idle",
    lastMessage: "",
    lastTool: null,
    gitBranch: "",
    model: "",
    approvalDetail: "",
  };

  const batchOutput = createOutputBatcher(id);
  ptyProcess.onData((data) => {
    instance.scrollback = (instance.scrollback + data).slice(-100000);
    instance.outputBuffer = (instance.outputBuffer + data).slice(-1000);
    batchOutput(data);
    checkPtyApproval(instance);
  });

  ptyProcess.onExit(({ exitCode }) => {
    instance.status = "exited";
    interactiveSessionIds.delete(sessionUuid);
    broadcast({ type: "pty_exited", id, code: exitCode });
  });

  interactive.set(id, instance);
  watchInteractiveJsonl(instance);
  return instance;
}

function checkPtyApproval(instance) {
  const out = stripAnsi(instance.outputBuffer);
  const isApproval = /Do you want to proceed|Esc to cancel/.test(out);
  if (isApproval && !instance.waitingApproval) {
    instance.waitingApproval = true;
    instance.activity = "waiting";
    broadcast({ type: "pty_status", id: instance.id, activity: "waiting",
      lastMessage: instance.lastMessage, lastTool: instance.lastTool,
      waitingApproval: true, approvalDetail: instance.approvalDetail || (instance.lastTool ? `${instance.lastTool.name}(${instance.lastTool.input || ""})` : ""),
      gitBranch: instance.gitBranch, model: instance.model });
  } else if (!isApproval && instance.waitingApproval) {
    // User responded, clear approval state
    instance.waitingApproval = false;
    instance.activity = "thinking";
    instance.outputBuffer = "";
    broadcast({ type: "pty_status", id: instance.id, activity: "thinking",
      lastMessage: instance.lastMessage, lastTool: instance.lastTool,
      waitingApproval: false, approvalDetail: "",
      gitBranch: instance.gitBranch, model: instance.model });
  }
}

function watchInteractiveJsonl(instance) {
  // JSONL path: ~/.claude/projects/<encoded-cwd>/<sessionUuid>.jsonl
  const encodedCwd = instance.cwd.replace(/\//g, "-");
  const jsonlDir = path.join(CLAUDE_HOME, encodedCwd);
  const jsonlPath = path.join(jsonlDir, instance.sessionUuid + ".jsonl");

  let fileSize = 0;
  let watcher = null;

  function parseAndBroadcast(force) {
    try {
      const stat = fs.statSync(jsonlPath);
      if (!force && stat.size <= fileSize) return;
      fileSize = stat.size;

      const readSize = Math.min(stat.size, 20000);
      const fd = fs.openSync(jsonlPath, "r");
      const buffer = Buffer.alloc(readSize);
      fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
      fs.closeSync(fd);

      const content = buffer.toString("utf-8");
      const firstNl = content.indexOf("\n");
      const trimmed = firstNl >= 0 ? content.slice(firstNl + 1) : content;
      const lines = trimmed.trim().split("\n").slice(-30);

      // Reuse parseLines logic but on a temp session object
      const tmp = {
        activity: "idle",
        lastMessage: instance.lastMessage,
        lastTool: instance.lastTool,
        waitingApproval: false,
        approvalDetail: "",
        gitBranch: instance.gitBranch,
        model: instance.model,
        filePath: jsonlPath,
        fileSize: stat.size,
      };
      parseLines(tmp, lines);

      // Also detect approval from PTY output buffer
      if (!tmp.waitingApproval && instance.outputBuffer) {
        const out = stripAnsi(instance.outputBuffer);
        if (/Do you want to proceed|Esc to cancel/.test(out)) {
          tmp.waitingApproval = true;
          tmp.activity = "waiting";
          // Try to extract what tool is pending
          if (!tmp.approvalDetail && instance.lastTool) {
            tmp.approvalDetail = `${instance.lastTool.name}(${instance.lastTool.input || ""})`;
          }
        }
      }

      // Update instance and broadcast if changed
      const changed = instance.activity !== tmp.activity
        || instance.waitingApproval !== tmp.waitingApproval
        || instance.lastMessage !== tmp.lastMessage
        || instance.lastTool?.name !== tmp.lastTool?.name;

      instance.activity = tmp.activity;
      instance.lastMessage = tmp.lastMessage;
      instance.lastTool = tmp.lastTool;
      instance.waitingApproval = tmp.waitingApproval;
      instance.approvalDetail = tmp.approvalDetail;
      instance.gitBranch = tmp.gitBranch;
      instance.model = tmp.model;

      if (changed) {
        broadcast({ type: "pty_status", id: instance.id, activity: tmp.activity,
          lastMessage: tmp.lastMessage, lastTool: tmp.lastTool,
          waitingApproval: tmp.waitingApproval, approvalDetail: tmp.approvalDetail,
          gitBranch: tmp.gitBranch, model: tmp.model });
      }
    } catch {
      // File may not exist yet
    }
  }

  // Poll until file appears, then watch it + periodic re-check
  let recheck = null;
  const poll = setInterval(() => {
    if (instance.status === "exited") {
      clearInterval(poll);
      if (watcher) watcher.close();
      if (recheck) clearInterval(recheck);
      return;
    }
    if (fs.existsSync(jsonlPath)) {
      clearInterval(poll);
      parseAndBroadcast();
      try {
        watcher = fs.watch(jsonlPath, () => parseAndBroadcast());
      } catch {}
      // Re-check every 5s to catch stale states (e.g. waiting for approval)
      recheck = setInterval(() => {
        if (instance.status === "exited") { clearInterval(recheck); return; }
        parseAndBroadcast(true);
      }, 5000);
    }
  }, 1000);
}

function killInteractive(id) {
  const inst = interactive.get(id);
  if (!inst) return;
  try { inst.pty.kill(); } catch {}
  inst.status = "exited";
}

function removeInteractive(id) {
  killInteractive(id);
  interactive.delete(id);
  broadcast({ type: "pty_removed", id });
}

// ── WebSocket ────────────────────────────────────────────────

const wsClients = new Set();

function broadcast(msg) {
  const payload = JSON.stringify(msg);
  for (const client of wsClients) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  switch (msg.type) {
    case "list": {
      const list = [];
      for (const [id, s] of sessions) {
        if (interactiveSessionIds.has(id)) continue;
        list.push(serializeSession(s));
      }
      ws.send(JSON.stringify({ type: "sessions", list }));
      break;
    }
    case "dismiss": {
      dismissSession(msg.id);
      break;
    }
    case "restore": {
      restoreSession(msg.id);
      break;
    }
    case "get_transcript": {
      const session = sessions.get(msg.id);
      if (!session) break;
      try {
        const content = fs.readFileSync(session.filePath, "utf-8");
        const lines = content.trim().split("\n");
        const messages = [];

        for (const line of lines) {
          try {
            const entry = JSON.parse(line);
            if (!entry.message) continue;

            const role = entry.message.role;
            if (role === "user" && entry.message.content) {
              // User message
              const text = typeof entry.message.content === "string"
                ? entry.message.content
                : entry.message.content
                    .filter((b) => b.type === "text")
                    .map((b) => b.text)
                    .join("\n");
              if (text.trim()) {
                messages.push({ role: "user", text: text.slice(0, 2000) });
              }
            } else if (role === "assistant" && entry.message.content) {
              const blocks = entry.message.content;
              if (!Array.isArray(blocks)) continue;

              const textParts = [];
              const tools = [];

              for (const block of blocks) {
                if (block.type === "text" && block.text) {
                  textParts.push(block.text);
                }
                if (block.type === "tool_use") {
                  tools.push(richToolSummary(block.name, block.input));
                }
              }

              if (textParts.length > 0 || tools.length > 0) {
                messages.push({
                  role: "assistant",
                  text: textParts.join("\n").slice(0, 2000),
                  tools,
                });
              }
            }
          } catch {
            // skip
          }
        }

        ws.send(JSON.stringify({ type: "transcript", id: msg.id, messages }));
      } catch (err) {
        ws.send(JSON.stringify({ type: "transcript", id: msg.id, messages: [] }));
      }
      break;
    }
    case "refresh": {
      scanForSessions();
      break;
    }

    // ── Interactive PTY commands ──
    case "pty_resume": {
      try {
        const inst = createInteractiveResume(msg.sessionId, msg.cols, msg.rows);
        if (inst) {
          ws.send(JSON.stringify({
            type: "pty_created",
            id: inst.id,
            cwd: inst.cwd,
            folderName: inst.folderName,
          }));
        } else {
          ws.send(JSON.stringify({ type: "error", message: "Session not found" }));
        }
      } catch (err) {
        console.error("PTY resume error:", err.message);
        ws.send(JSON.stringify({ type: "error", message: err.message }));
      }
      break;
    }
    case "pty_create": {
      try {
        const inst = createInteractive(msg.cwd, msg.cols, msg.rows);
        ws.send(JSON.stringify({
          type: "pty_created",
          id: inst.id,
          cwd: inst.cwd,
          folderName: inst.folderName,
        }));
      } catch (err) {
        console.error("PTY spawn error:", err.message);
        ws.send(JSON.stringify({ type: "error", message: err.message }));
      }
      break;
    }
    case "pty_input": {
      const inst = interactive.get(msg.id);
      if (inst && inst.status !== "exited") {
        inst.pty.write(msg.data);
        if (inst.waitingApproval) {
          inst.waitingApproval = false;
          inst.outputBuffer = "";
          broadcast({ type: "pty_approval", id: msg.id, waiting: false });
        }
      }
      break;
    }
    case "pty_resize": {
      const inst = interactive.get(msg.id);
      if (inst && inst.status !== "exited") {
        try { inst.pty.resize(msg.cols, msg.rows); } catch {}
      }
      break;
    }
    case "pty_kill": {
      removeInteractive(msg.id);
      break;
    }
    case "pty_replay": {
      const inst = interactive.get(msg.id);
      if (inst?.scrollback) {
        ws.send(JSON.stringify({ type: "pty_output", id: msg.id, data: inst.scrollback }));
      }
      break;
    }
    case "pty_list": {
      const list = [];
      for (const [id, inst] of interactive) {
        list.push({
          id, cwd: inst.cwd, folderName: inst.folderName,
          status: inst.status, waitingApproval: inst.waitingApproval,
          activity: inst.activity, lastMessage: inst.lastMessage,
          lastTool: inst.lastTool, gitBranch: inst.gitBranch,
          model: inst.model, approvalDetail: inst.approvalDetail,
        });
      }
      ws.send(JSON.stringify({ type: "pty_sessions", list }));
      break;
    }
  }
}

// ── HTTP Server ──────────────────────────────────────────────

const MIME_TYPES = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const server = http.createServer((req, res) => {
  let filePath = path.join(
    PUBLIC_DIR,
    req.url === "/" ? "index.html" : req.url
  );
  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || "application/octet-stream";

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
});

// ── Start ────────────────────────────────────────────────────

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  wsClients.add(ws);
  ws.on("message", (raw) => handleMessage(ws, raw.toString()));
  ws.on("close", () => wsClients.delete(ws));
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  Claude Dashboard running at ${url}\n`);

  // Initial scan
  scanForSessions();

  // Re-scan every 10 seconds for new sessions
  pollInterval = setInterval(scanForSessions, 10000);

  // Auto-open browser
  const openCmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "start"
        : "xdg-open";
  exec(`${openCmd} ${url}`);
});
