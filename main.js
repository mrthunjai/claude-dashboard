const { app, BrowserWindow, ipcMain, Notification, dialog, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const pty = require("node-pty");
const { execSync, spawn } = require("child_process");
const crypto = require("crypto");

app.setName("Claude Dashboard");

let win;
const CLAUDE_HOME = path.join(process.env.HOME, ".claude", "projects");
const TITLE_GEN_CWD = "/tmp/claude-dashboard-titles";

// ── Title generation ─────────────────────────────────────────
let titleCache = {};  // in-memory cache: sessionId → title
let titleQueue = [];
let titleGenerating = false;

try { fs.mkdirSync(TITLE_GEN_CWD, { recursive: true }); } catch {}

function generateTitle(sessionId, filePath, force = false) {
  return new Promise((resolve, reject) => {
    if (!force && titleCache[sessionId]) return resolve(titleCache[sessionId]);
    if (!filePath || !fs.existsSync(filePath)) return reject(new Error("No file"));

    // Extract last 5 user messages for context
    const userMessages = [];
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split("\n");
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (entry.message?.role === "user" && entry.message?.content) {
            const text = typeof entry.message.content === "string"
              ? entry.message.content
              : Array.isArray(entry.message.content)
                ? entry.message.content.filter(b => b.type === "text").map(b => b.text).join(" ")
                : "";
            const clean = text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
            if (clean.length > 10
              && !clean.startsWith("[Request interrupted")
              && !clean.startsWith("/")
              && !clean.startsWith("Caveat:")
              && !clean.includes("DO NOT respond to these messages")) {
              userMessages.push(clean.slice(0, 200));
            }
          }
        } catch {}
      }
    } catch {}

    const lastMessages = userMessages.slice(-5);
    if (lastMessages.length === 0) return reject(new Error("No user messages found"));

    const context = lastMessages.map((m, i) => `${i + 1}. ${m}`).join("\n");
    const prompt = `Generate a short title (5-10 words) summarizing this coding session. Return ONLY the title, nothing else. No quotes, no punctuation at the end.\n\nUser messages:\n${context}`;

    const proc = spawn(CLAUDE_PATH, ["--model", "haiku", "-p", prompt], {
      env: CLEAN_ENV,
      cwd: TITLE_GEN_CWD,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
    });

    let stdout = "", stderr = "";
    proc.stdout.on("data", (d) => { stdout += d; });
    proc.stderr.on("data", (d) => { stderr += d; });
    proc.on("close", (code) => {
      const raw = stdout.trim();
      if (!raw) return reject(new Error(stderr.trim() || `Exit code ${code}`));
      const title = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/^["']|["']$/g, "").trim().slice(0, 80);
      if (!title) return reject(new Error("Empty title"));
      titleCache[sessionId] = title;
      // Write custom-title entry to the JSONL so Claude Code picks it up too
      try {
        const entry = JSON.stringify({ type: "custom-title", customTitle: title, sessionId });
        fs.appendFileSync(filePath, "\n" + entry);
      } catch {}
      resolve(title);
    });
    proc.on("error", (err) => reject(err));
  });
}

function enqueueTitleGeneration(sessionId, filePath, force = false) {
  if (!force && titleCache[sessionId]) return;
  if (titleQueue.some(q => q.sessionId === sessionId)) return;
  titleQueue.push({ sessionId, filePath, force });
  processNextTitle();
}

function processNextTitle() {
  if (titleGenerating || titleQueue.length === 0) return;
  titleGenerating = true;
  const { sessionId, filePath, force } = titleQueue.shift();

  if (!force && titleCache[sessionId]) {
    titleGenerating = false;
    processNextTitle();
    return;
  }

  generateTitle(sessionId, filePath, force)
    .then((title) => {
      // Broadcast to renderer — check if it's a monitored or interactive session
      const inst = [...interactive.values()].find(i => i.sessionUuid === sessionId);
      if (inst) {
        inst.title = title;
        broadcast({ type: "pty_title", id: inst.id, title });
      } else {
        const session = sessions.get(sessionId);
        if (session) session.title = title;
        broadcast({ type: "session_title", sessionId, title });
      }
    })
    .catch(() => {})
    .finally(() => {
      titleGenerating = false;
      setTimeout(processNextTitle, 1000);
    });
}

// ── Broadcast to renderer ────────────────────────────────────
function broadcast(msg) {
  if (win && !win.isDestroyed()) {
    win.webContents.send("msg", msg);
  }
}

function sendPtyData(id, data) {
  if (win && !win.isDestroyed()) {
    win.webContents.send("pty-data", id, data);
  }
}

// ── Notification Sound ────────────────────────────────────────
const SOUND_CONFIG_PATH = path.join(process.env.HOME, ".claude", "dashboard-sound.json");
let notifSoundPath = "";
try {
  const cfg = JSON.parse(fs.readFileSync(SOUND_CONFIG_PATH, "utf-8"));
  notifSoundPath = cfg.path || "";
  if (notifSoundPath && !fs.existsSync(notifSoundPath)) notifSoundPath = "";
} catch {}

function saveSoundConfig() {
  try { fs.writeFileSync(SOUND_CONFIG_PATH, JSON.stringify({ path: notifSoundPath })); } catch {}
}

function playNotifSound() {
  if (!notifSoundPath) return;
  try { spawn("afplay", [notifSoundPath], { stdio: "ignore", detached: true }).unref(); } catch {}
}

function showApprovalNotification(folderName, navigateTarget, title, provider) {
  if (!win || win.isDestroyed()) return;

  // Play sound regardless of focus state
  playNotifSound();

  // Only show system notification when app is NOT focused
  if (win.isFocused()) return;

  if (!Notification.isSupported()) return;
  const label = title ? `${folderName} — ${title}` : (folderName || "Session");
  const n = new Notification({
    title: "Claude Dashboard",
    body: `✻ ${label}\n${provider === "codex" ? "Codex" : "Claude"} is waiting for your input`,
    silent: true,
  });
  n.on("click", () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    setTimeout(() => {
      win.webContents.send("navigate", navigateTarget);
    }, 100);
  });
  n.show();
}

// ── Session Monitor ──────────────────────────────────────────

const sessions = new Map();
const dismissedIds = new Set();
let sessionMaxAgeDays = 1;
let showHeadless = false;

function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/[\x00-\x09\x0b\x0c\x0e-\x1f]/g, "");
}

function getActivityFromTool(toolName) {
  switch (toolName) {
    case "Read": case "Glob": case "Grep": return "reading";
    case "Edit": case "Write": case "NotebookEdit": return "writing";
    case "Bash": return "running";
    case "Agent": return "delegating";
    case "WebSearch": case "WebFetch": return "browsing";
    default: return "working";
  }
}

function scanForSessions() {
  if (!fs.existsSync(CLAUDE_HOME)) return;
  try {
    const projectDirs = fs.readdirSync(CLAUDE_HOME).filter((d) => {
      if (d.includes("claude-dashboard-titles")) return false;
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

        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > sessionMaxAgeDays * 24 * 60 * 60 * 1000) continue;

        if (!sessions.has(sessionId) && !interactiveSessionIds.has(sessionId)) {
          const session = createSession(sessionId, filePath, dir, stat);
          if (!session.lastMessage && !session.lastTool && stat.size < 5000) continue;
          if (session.headless && !showHeadless) continue;
          if (dismissedIds.has(sessionId)) {
            session.dismissed = true;
          }
          sessions.set(sessionId, session);
          if (!session.dismissed) watchSession(session);
          broadcast({ type: "session_added", session: serializeSession(session) });
        }
      }
    }

    for (const [id, session] of sessions) {
      if (session.status === "active") {
        const stat = fs.statSync(session.filePath);
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs > 5 * 60 * 1000) {
          session.status = "inactive";
          session.activity = "idle";
          broadcast({ type: "session_updated", session: serializeSession(session) });
        } else if (session.lastTool?.name === "Agent" || session.activity === "delegating") {
          // Check subagent activity while parent is delegating
          const sub = getSubagentActivity(session);
          if (sub) {
            let changed = session.subActivity !== sub.activity
              || session.subTool?.name !== sub.lastTool?.name;
            session.subActivity = sub.activity;
            session.subTool = sub.lastTool;
            if (sub.waitingApproval && !session.waitingApproval) {
              session.waitingApproval = true;
              session.activity = "waiting";
              session.approvalDetail = sub.approvalDetail;
              changed = true;
            }
            if (changed) broadcast({ type: "session_updated", session: serializeSession(session) });
          }
        } else if (ageMs > 10000 && session.activity !== "idle" && session.activity !== "waiting") {
          // Re-evaluate stale state — parseLines will detect waiting (tool_use + stale)
          // or idle (text + stale) based on the actual last JSONL entry
          const prevActivity = session.activity;
          const prevWaiting = session.waitingApproval;
          parseTranscriptTail(session);
          if (session.activity !== prevActivity || session.waitingApproval !== prevWaiting) {
            broadcast({ type: "session_updated", session: serializeSession(session) });
          }
        }
      }
    }
  } catch (err) {
    console.error("Scan error:", err.message);
  }

  // Batch-queue title generation sorted by most recent first
  const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const needsTitles = [...sessions.values()]
    .filter(s => !titleCache[s.id] && !s.title && s.lastUpdate > oneDayAgo)
    .sort((a, b) => b.lastUpdate - a.lastUpdate);
  for (const s of needsTitles) {
    enqueueTitleGeneration(s.id, s.filePath);
  }

  // Also scan Codex sessions
  scanForCodexSessions();
}

function scanForCodexSessions() {
  if (!CODEX_PATH || !fs.existsSync(CODEX_HOME)) return;
  let foundCount = 0;
  try {
    // Walk YYYY/MM/DD directory structure
    const years = fs.readdirSync(CODEX_HOME).filter(d => /^\d{4}$/.test(d));
    for (const year of years) {
      const yearDir = path.join(CODEX_HOME, year);
      const months = fs.readdirSync(yearDir).filter(d => /^\d{2}$/.test(d));
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = fs.readdirSync(monthDir).filter(d => /^\d{2}$/.test(d));
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          const files = fs.readdirSync(dayDir).filter(f => f.endsWith(".jsonl"));
          for (const file of files) {
            const filePath = path.join(dayDir, file);
            const stat = fs.statSync(filePath);
            // Extract UUID from filename: rollout-<timestamp>-<UUID>.jsonl
            const match = file.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/);
            const sessionId = match ? match[1] : file.replace(".jsonl", "");

            const ageMs = Date.now() - stat.mtimeMs;
            if (ageMs > sessionMaxAgeDays * 24 * 60 * 60 * 1000) continue;

            if (!sessions.has(sessionId) && !interactiveSessionIds.has(sessionId)) {
              const session = createCodexSession(sessionId, filePath, stat);
              if (!session) continue;
              if (dismissedIds.has(sessionId)) session.dismissed = true;
              sessions.set(sessionId, session);
              if (!session.dismissed) watchSession(session);
              broadcast({ type: "session_added", session: serializeSession(session) });
            }
          }
        }
      }
    }
  } catch {}
}

function createCodexSession(sessionId, filePath, stat) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(Math.min(stat.size, 50000));
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    const lines = buffer.toString("utf-8").split("\n");

    let cwd = "", gitBranch = "", model = "", firstPrompt = "";
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === "session_meta") {
          cwd = entry.payload?.cwd || "";
          gitBranch = entry.payload?.git?.branch || "";
          model = entry.payload?.model_provider || "openai";
        }
        if (entry.type === "response_item" && (entry.payload?.role === "user" || entry.payload?.role === "developer")) {
          const content = entry.payload?.content || [];
          for (const block of content) {
            if (block.type === "input_text" && block.text && !firstPrompt) {
              const clean = block.text.replace(/<[^>]+>/g, "").trim();
              if (clean.length > 5 && !clean.startsWith("#") && !clean.startsWith("<") && !clean.startsWith("AGENTS") && !clean.startsWith("environment_context")) {
                firstPrompt = clean.slice(0, 200);
              }
            }
          }
        }
        if (cwd && firstPrompt) break;
      } catch {}
    }

    if (!cwd) return null;
    const folderName = cwd.split("/").filter(Boolean).pop() || cwd;

    const session = {
      id: sessionId, filePath, projectKey: `codex-${sessionId.slice(0, 8)}`, cwd, folderName,
      status: "inactive", activity: "idle", lastMessage: "", lastTool: null,
      waitingApproval: false, approvalDetail: "", gitBranch, model,
      lastPrompt: firstPrompt,
      startedAt: stat.birthtimeMs || stat.ctimeMs, lastUpdate: stat.mtimeMs,
      fileSize: stat.size, watcher: null, headless: false,
      provider: "codex",
    };

    // Parse last few lines for activity
    parseCodexTranscript(session);
    if (titleCache[sessionId]) session.title = titleCache[sessionId];
    return session;
  } catch (err) {
    return null;
  }
}

function parseCodexTranscript(session) {
  try {
    const content = fs.readFileSync(session.filePath, "utf-8");
    const lines = content.trim().split("\n").slice(-40);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.type !== "response_item") continue;
        const p = entry.payload;
        if (p.role === "assistant" && p.content) {
          for (const block of p.content) {
            if ((block.type === "text" || block.type === "output_text") && block.text) {
              session.lastMessage = block.text.slice(0, 200);
              session.activity = "thinking";
            }
            if (block.type === "function_call") {
              session.lastTool = { name: block.name || "tool", input: (block.arguments || "").slice(0, 60) };
              const toolMap = { shell: "running", read_file: "reading", write_file: "writing", list_directory: "reading", apply_diff: "writing", create_file: "writing", container_exec: "running" };
              session.activity = toolMap[block.name] || "working";
            }
          }
        }
        if ((p.role === "user" || p.role === "developer") && p.content) {
          for (const block of p.content) {
            if (block.type === "input_text" && block.text) {
              const clean = block.text.replace(/<[^>]+>/g, "").trim();
              if (clean.length > 3 && !clean.startsWith("#") && !clean.startsWith("<") && !clean.startsWith("AGENTS")) {
                session.lastMessage = clean.slice(0, 200);
              }
            }
          }
        }
      } catch {}
    }
    // Check age for status
    const ageMs = Date.now() - session.lastUpdate;
    session.status = ageMs < 5 * 60 * 1000 ? "active" : "inactive";
  } catch {}
}

function getSessionMeta(filePath) {
  const meta = { cwd: null, firstPrompt: null, headless: false };
  try {
    const fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(Math.min(fs.statSync(filePath).size, 12000));
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    const lines = buffer.toString("utf-8").split("\n");
    let firstEntry = true;
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (firstEntry && entry.type === "queue-operation") meta.headless = true;
        firstEntry = false;
        if (!meta.cwd && entry.cwd) meta.cwd = entry.cwd;
        if (!meta.firstPrompt && entry.message?.role === "user" && entry.message?.content) {
          const text = typeof entry.message.content === "string"
            ? entry.message.content
            : Array.isArray(entry.message.content)
              ? entry.message.content.filter(b => b.type === "text").map(b => b.text).join(" ")
              : "";
          const clean = text.replace(/<[^>]+>/g, "").trim();
          if (clean.length > 5 && !clean.startsWith("/")) meta.firstPrompt = clean.slice(0, 200);
        }
        if (meta.cwd && meta.firstPrompt) break;
      } catch {}
    }
  } catch {}
  return meta;
}

function decodeProjectPath(encoded) {
  // Fallback: best-effort decode from directory name
  const parts = encoded.replace(/^-/, "").split("-");
  let resolved = "";
  let i = 0;
  while (i < parts.length) {
    let matched = false;
    for (let j = parts.length - 1; j >= i; j--) {
      const segment = parts.slice(i, j + 1).join("-");
      const candidate = resolved + "/" + segment;
      if (fs.existsSync(candidate)) {
        resolved = candidate;
        i = j + 1;
        matched = true;
        break;
      }
    }
    if (!matched) {
      resolved = resolved + "/" + parts.slice(i).join("-");
      break;
    }
  }
  return resolved;
}

function createSession(sessionId, filePath, projectKey, stat) {
  const meta = getSessionMeta(filePath);
  const cwd = meta.cwd || decodeProjectPath(projectKey);
  const folderName = cwd.split("/").filter(Boolean).pop() || cwd;
  const session = {
    id: sessionId, filePath, projectKey, cwd, folderName,
    status: "active", activity: "idle", lastMessage: "", lastTool: null,
    waitingApproval: false, approvalDetail: "", gitBranch: "", model: "",
    lastPrompt: meta.firstPrompt || "",
    startedAt: stat.birthtimeMs || stat.ctimeMs, lastUpdate: stat.mtimeMs,
    fileSize: stat.size, watcher: null, headless: meta.headless,
  };
  parseTranscript(session);
  // Title: load from cache (generation queued in batch after scan)
  if (titleCache[sessionId]) {
    session.title = titleCache[sessionId];
  }
  return session;
}

function watchSession(session) {
  try {
    session.watcher = fs.watch(session.filePath, () => {
      const stat = fs.statSync(session.filePath);
      if (stat.size > session.fileSize) {
        session.fileSize = stat.size;
        session.lastUpdate = stat.mtimeMs;
        if (session.status === "inactive") session.status = "active";
        const prevActivity = session.activity;
        parseTranscriptTail(session);
        broadcast({ type: "session_updated", session: serializeSession(session) });
      }
    });
  } catch {}
}

function parseTranscript(session) {
  try {
    const content = fs.readFileSync(session.filePath, "utf-8");
    const lines = content.trim().split("\n");
    // Find last custom-title in file (could be far from end if set mid-conversation)
    const lastTitleIdx = content.lastIndexOf('"custom-title"');
    if (lastTitleIdx >= 0) {
      const lineStart = content.lastIndexOf("\n", lastTitleIdx) + 1;
      const lineEnd = content.indexOf("\n", lastTitleIdx);
      try {
        const entry = JSON.parse(content.slice(lineStart, lineEnd > 0 ? lineEnd : undefined));
        if (entry.customTitle) {
          session.title = entry.customTitle;
          titleCache[session.id] = entry.customTitle;
        }
      } catch {}
    }
    parseLines(session, lines.slice(-80));
  } catch {}
}

function parseTranscriptTail(session) {
  try {
    const stat = fs.statSync(session.filePath);
    const readSize = Math.min(stat.size, 20000);
    const fd = fs.openSync(session.filePath, "r");
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
    fs.closeSync(fd);
    const content = buffer.toString("utf-8");
    const firstNewline = content.indexOf("\n");
    const trimmed = firstNewline >= 0 ? content.slice(firstNewline + 1) : content;
    parseLines(session, trimmed.trim().split("\n").slice(-30));
  } catch {}
}

function parseLines(session, lines, { notify = true } = {}) {
  let prevWaiting = session.waitingApproval;

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.gitBranch) session.gitBranch = entry.gitBranch;
      if (entry.message?.model) session.model = entry.message.model;
      if (entry.type === "last-prompt" && entry.lastPrompt) session.lastPrompt = entry.lastPrompt.slice(0, 200);
      if (entry.type === "custom-title" && entry.customTitle) {
        session.title = entry.customTitle;
        titleCache[session.id] = entry.customTitle;
      }

      if (entry.message?.role === "assistant" && entry.message?.content) {
        session.waitingApproval = false;
        session.approvalDetail = "";
        for (const block of entry.message.content) {
          if (block.type === "text" && block.text) {
            const sentences = block.text.split(/[.\n]/).map(s => s.trim()).filter(s => s.length > 10);
            if (sentences.length > 0) session.lastMessage = sentences[sentences.length - 1].slice(0, 200);
            session.activity = "thinking";
          }
          if (block.type === "tool_use") {
            session.lastTool = { name: block.name, input: summarizeToolInput(block.name, block.input) };
            session.activity = getActivityFromTool(block.name);
          }
        }
      }

      if (entry.message?.role === "user" || entry.type === "user") {
        session.waitingApproval = false;
        session.activity = "thinking";
      }
      if (entry.type === "tool_result") session.activity = "thinking";
    } catch {}
  }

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
          session.waitingApproval = true;
          session.activity = "waiting";
          session.approvalDetail = `${lastBlock.name}(${summarizeToolInput(lastBlock.name, lastBlock.input)})`;
        } else if (lastBlock?.type === "text" && staleMs > 3000) {
          session.activity = "idle";
        }
      }
    }
    // General fallback: if nothing has changed for 8s, session is idle
    if (staleMs > 8000 && session.activity !== "waiting") session.activity = "idle";
  } catch {}

  if (notify && session.waitingApproval && !prevWaiting) {
    broadcast({ type: "needs_approval", sessionId: session.id, detail: session.approvalDetail, folder: session.folderName });
    showApprovalNotification(session.folderName, { type: "session", id: session.id }, session.title, session.provider);
  }
}

function summarizeToolInput(name, input) {
  if (!input) return "";
  switch (name) {
    case "Bash": return (input.command || "").slice(0, 60);
    case "Read": return (input.file_path || "").split("/").pop();
    case "Edit": case "Write": return (input.file_path || "").split("/").pop();
    case "Glob": return input.pattern || "";
    case "Grep": return input.pattern || "";
    case "Agent": return (input.description || input.prompt || "").slice(0, 60);
    default: return JSON.stringify(input).slice(0, 60);
  }
}

function richToolSummary(name, input) {
  if (!input) return { name, detail: "" };
  switch (name) {
    case "Edit": return { name: "Edit", file: input.file_path || "", detail: input.file_path ? input.file_path.split("/").slice(-2).join("/") : "", old_string: (input.old_string || "").slice(0, 300), new_string: (input.new_string || "").slice(0, 300) };
    case "Write": return { name: "Write", file: input.file_path || "", detail: input.file_path ? input.file_path.split("/").slice(-2).join("/") : "" };
    case "Read": return { name: "Read", file: input.file_path || "", detail: input.file_path ? input.file_path.split("/").slice(-2).join("/") : "" };
    case "Bash": return { name: "Bash", detail: (input.command || "").slice(0, 300) };
    case "Glob": return { name: "Glob", detail: input.pattern || "" };
    case "Grep": return { name: "Grep", detail: `${input.pattern || ""}${input.path ? " in " + input.path.split("/").pop() : ""}` };
    case "Agent": return { name: "Agent", detail: (input.description || input.prompt || "").slice(0, 200) };
    default: return { name, detail: JSON.stringify(input).slice(0, 150) };
  }
}

function getSubagentActivity(session) {
  try {
    const subagentDir = session.filePath.replace(".jsonl", "/subagents");
    if (!fs.existsSync(subagentDir)) return null;

    const files = fs.readdirSync(subagentDir)
      .filter(f => f.endsWith(".jsonl") && f.startsWith("agent-") && !f.includes("compact"))
      .map(f => ({ path: path.join(subagentDir, f), mtime: fs.statSync(path.join(subagentDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length === 0) return null;
    const latest = files[0];
    if (Date.now() - latest.mtime > 120000) return null;

    const stat = fs.statSync(latest.path);
    const readSize = Math.min(stat.size, 10000);
    const fd = fs.openSync(latest.path, "r");
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
    fs.closeSync(fd);

    const lines = buffer.toString("utf-8").trim().split("\n").slice(-15);
    let activity = "working", lastTool = null, waitingApproval = false, approvalDetail = "";

    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.message?.role === "assistant" && Array.isArray(entry.message.content)) {
          for (const block of entry.message.content) {
            if (block.type === "tool_use") {
              lastTool = { name: block.name, input: summarizeToolInput(block.name, block.input) };
              activity = getActivityFromTool(block.name);
            }
            if (block.type === "text") activity = "thinking";
          }
        }
        if (entry.message?.role === "user" || entry.type === "tool_result") activity = "thinking";
      } catch {}
    }

    // Check if subagent itself is stale (waiting for approval)
    try {
      const lastEntry = JSON.parse(lines[lines.length - 1]);
      const staleMs = Date.now() - latest.mtime;
      if (lastEntry.message?.role === "assistant" && Array.isArray(lastEntry.message.content)) {
        const lastBlock = lastEntry.message.content[lastEntry.message.content.length - 1];
        if (lastBlock?.type === "tool_use" && staleMs > 10000) {
          waitingApproval = true;
          activity = "waiting";
          approvalDetail = `${lastBlock.name}(${summarizeToolInput(lastBlock.name, lastBlock.input)})`;
        } else if (lastBlock?.type === "text" && staleMs > 10000) {
          activity = "idle";
        }
      }
    } catch {}

    return { activity, lastTool, waitingApproval, approvalDetail };
  } catch { return null; }
}

function serializeSession(s) {
  return {
    id: s.id, cwd: s.cwd, folderName: s.folderName, status: s.status,
    activity: s.activity, lastMessage: s.lastMessage, lastTool: s.lastTool,
    waitingApproval: s.waitingApproval, approvalDetail: s.approvalDetail,
    gitBranch: s.gitBranch, model: s.model, lastPrompt: s.lastPrompt || "",
    title: s.title || titleCache[s.id] || "",
    startedAt: s.startedAt, lastUpdate: s.lastUpdate, dismissed: s.dismissed || false,
    subActivity: s.subActivity || null, subTool: s.subTool || null,
    headless: s.headless || false,
    provider: s.provider || "claude",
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
  if (interactiveSessionIds.has(id)) return;
  const session = sessions.get(id);
  if (session) {
    session.dismissed = false;
    dismissedIds.delete(id);
    watchSession(session);
    broadcast({ type: "session_updated", session: serializeSession(session) });
  }
}

function reloadSessions() {
  // Close all watchers and clear monitored sessions
  for (const [id, session] of sessions) {
    if (session.watcher) session.watcher.close();
  }
  sessions.clear();
  // Don't clear dismissedIds — dismissed sessions stay dismissed across reloads
  broadcast({ type: "sessions_cleared" });
  scanForSessions();
}

// ── Interactive Sessions (PTY) ────────────────────────────────

const interactive = new Map();
const interactiveSessionIds = new Set();
let ptyCounter = 0;

function findClaude() {
  // Electron apps on macOS don't inherit the full shell PATH,
  // so check common install locations explicitly
  const candidates = [
    path.join(process.env.HOME, ".npm-global/bin/claude"),
    path.join(process.env.HOME, ".nvm/current/bin/claude"),
    "/usr/local/bin/claude",
    "/opt/homebrew/bin/claude",
    path.join(process.env.HOME, ".local/bin/claude"),
  ];
  // Try shell lookup first (works when launched from terminal)
  try {
    const found = execSync("which claude", { encoding: "utf-8" }).trim();
    if (found) return found;
  } catch {}
  // Try login shell to get full PATH
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const found = execSync(`${shell} -l -c "which claude"`, { encoding: "utf-8" }).trim();
    if (found) return found;
  } catch {}
  // Check common locations
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return "claude";
}
const CLAUDE_PATH = findClaude();

function findCodex() {
  const candidates = [
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    path.join(process.env.HOME, ".local/bin/codex"),
  ];
  try {
    const found = execSync("which codex", { encoding: "utf-8" }).trim();
    if (found) return found;
  } catch {}
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const found = execSync(`${shell} -l -c "which codex"`, { encoding: "utf-8" }).trim();
    if (found) return found;
  } catch {}
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}
const CODEX_PATH = findCodex();
const CODEX_HOME = path.join(process.env.HOME, ".codex", "sessions");

function cleanEnv() {
  const env = { ...process.env, TERM: "xterm-256color" };
  // Get full PATH from login shell (Electron apps don't inherit it)
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const fullPath = execSync(`${shell} -l -c "echo \\$PATH"`, { encoding: "utf-8" }).trim();
    if (fullPath) env.PATH = fullPath;
  } catch {}
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAUDE") && key !== "CLAUDE_HOME") delete env[key];
  }
  return env;
}
const CLEAN_ENV = cleanEnv();

// Intercept kitty keyboard protocol queries from Claude Code and respond
// so it enables CSI u mode (needed for Shift+Enter → newline)
function setupKittyKeyboardProxy(ptyProcess) {
  let buf = "";
  return (data) => {
    // Check for kitty keyboard protocol query: \x1b[?u
    if (data.includes("\x1b[?u")) {
      // Respond: flags=1 (disambiguate escape codes)
      ptyProcess.write("\x1b[?1u");
    }
    // Check for push mode: \x1b[>Xu or \x1b[>X;Yu (just let it pass, no response needed)
  };
}

function createInteractiveResume(sessionId, cols = 120, rows = 24, yolo = false) {
  const session = sessions.get(sessionId);
  if (!session) return null;
  const cwd = session.cwd;
  const id = `pty-${++ptyCounter}`;
  interactiveSessionIds.add(sessionId);

  const args = ["--resume", sessionId];
  if (yolo) args.push("--dangerously-skip-permissions");
  const ptyProcess = pty.spawn(CLAUDE_PATH, args, {
    name: "xterm-256color", cols, rows,
    cwd: fs.existsSync(cwd) ? cwd : process.env.HOME,
    env: CLEAN_ENV,
  });

  const instance = {
    id, pty: ptyProcess, cwd, folderName: session.folderName,
    sessionUuid: sessionId, status: "running", scrollback: "", outputBuffer: "",
    waitingApproval: false, activity: "idle", lastMessage: "", lastTool: null,
    gitBranch: session.gitBranch || "", model: session.model || "",
    approvalDetail: "", resumedFrom: sessionId, yolo,
  };

  const kittyProxy = setupKittyKeyboardProxy(ptyProcess);
  let approvalTimer = null;
  ptyProcess.onData((data) => {
    kittyProxy(data);
    instance.scrollback = (instance.scrollback + data).slice(-100000);
    instance.outputBuffer = (instance.outputBuffer + data).slice(-5000);
    sendPtyData(id, data);
    if (!approvalTimer) {
      approvalTimer = setTimeout(() => { approvalTimer = null; checkPtyApproval(instance); }, 200);
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (approvalTimer) clearTimeout(approvalTimer);
    if (instance.pty !== ptyProcess) return; // swapped by yolo toggle
    instance.status = "exited";
    if (interactive.has(id)) {
      interactiveSessionIds.delete(sessionId);
      broadcast({ type: "pty_exited", id, code: exitCode });
    }
  });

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

function createInteractive(cwd, cols = 120, rows = 24, yolo = false) {
  const id = `pty-${++ptyCounter}`;
  const sessionUuid = crypto.randomUUID();
  const folderName = cwd.split("/").filter(Boolean).pop() || cwd;
  interactiveSessionIds.add(sessionUuid);

  const args = ["--session-id", sessionUuid];
  if (yolo) args.push("--dangerously-skip-permissions");
  const ptyProcess = pty.spawn(CLAUDE_PATH, args, {
    name: "xterm-256color", cols, rows,
    cwd: cwd || process.env.HOME, env: CLEAN_ENV,
  });

  const instance = {
    id, pty: ptyProcess, cwd, folderName, sessionUuid,
    status: "running", scrollback: "", outputBuffer: "",
    waitingApproval: false, activity: "idle", lastMessage: "", lastTool: null,
    gitBranch: "", model: "", approvalDetail: "", yolo,
  };

  const kittyProxy = setupKittyKeyboardProxy(ptyProcess);
  let approvalTimer = null;
  ptyProcess.onData((data) => {
    kittyProxy(data);
    instance.scrollback = (instance.scrollback + data).slice(-100000);
    instance.outputBuffer = (instance.outputBuffer + data).slice(-5000);
    sendPtyData(id, data);
    if (!approvalTimer) {
      approvalTimer = setTimeout(() => { approvalTimer = null; checkPtyApproval(instance); }, 200);
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (approvalTimer) clearTimeout(approvalTimer);
    if (instance.pty !== ptyProcess) return; // swapped by yolo toggle
    instance.status = "exited";
    if (interactive.has(id)) {
      interactiveSessionIds.delete(sessionUuid);
      broadcast({ type: "pty_exited", id, code: exitCode });
    }
  });

  interactive.set(id, instance);
  watchInteractiveJsonl(instance);
  return instance;
}

function createCodexInteractive(cwd, cols = 120, rows = 24, yolo = false) {
  if (!CODEX_PATH) return null;
  const id = `pty-${++ptyCounter}`;
  const folderName = cwd.split("/").filter(Boolean).pop() || cwd;

  const args = [];
  if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
  const ptyProcess = pty.spawn(CODEX_PATH, args, {
    name: "xterm-256color", cols, rows,
    cwd: cwd || process.env.HOME, env: CLEAN_ENV,
  });

  const instance = {
    id, pty: ptyProcess, cwd, folderName, sessionUuid: null,
    status: "running", scrollback: "", outputBuffer: "",
    waitingApproval: false, activity: "idle", lastMessage: "", lastTool: null,
    gitBranch: "", model: "openai", approvalDetail: "", yolo,
    provider: "codex",
  };

  const kittyProxy = setupKittyKeyboardProxy(ptyProcess);
  let approvalTimer = null;
  ptyProcess.onData((data) => {
    kittyProxy(data);
    instance.scrollback = (instance.scrollback + data).slice(-100000);
    instance.outputBuffer = (instance.outputBuffer + data).slice(-5000);
    sendPtyData(id, data);
    if (!approvalTimer) {
      approvalTimer = setTimeout(() => { approvalTimer = null; checkPtyApproval(instance); }, 200);
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (approvalTimer) clearTimeout(approvalTimer);
    if (instance.pty !== ptyProcess) return;
    instance.status = "exited";
    if (interactive.has(id)) {
      broadcast({ type: "pty_exited", id, code: exitCode });
    }
  });

  interactive.set(id, instance);
  return instance;
}

function createCodexInteractiveResume(sessionId, cwd, cols = 120, rows = 24, yolo = false) {
  if (!CODEX_PATH) return null;
  const id = `pty-${++ptyCounter}`;
  const folderName = cwd.split("/").filter(Boolean).pop() || cwd;
  interactiveSessionIds.add(sessionId);

  const args = ["resume", sessionId];
  if (yolo) args.push("--dangerously-bypass-approvals-and-sandbox");
  const ptyProcess = pty.spawn(CODEX_PATH, args, {
    name: "xterm-256color", cols, rows,
    cwd: fs.existsSync(cwd) ? cwd : process.env.HOME, env: CLEAN_ENV,
  });

  const instance = {
    id, pty: ptyProcess, cwd, folderName,
    sessionUuid: sessionId, status: "running", scrollback: "", outputBuffer: "",
    waitingApproval: false, activity: "idle", lastMessage: "", lastTool: null,
    gitBranch: "", model: "openai", approvalDetail: "", resumedFrom: sessionId, yolo,
    provider: "codex",
  };

  const kittyProxy = setupKittyKeyboardProxy(ptyProcess);
  let approvalTimer = null;
  ptyProcess.onData((data) => {
    kittyProxy(data);
    instance.scrollback = (instance.scrollback + data).slice(-100000);
    instance.outputBuffer = (instance.outputBuffer + data).slice(-5000);
    sendPtyData(id, data);
    if (!approvalTimer) {
      approvalTimer = setTimeout(() => { approvalTimer = null; checkPtyApproval(instance); }, 200);
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (approvalTimer) clearTimeout(approvalTimer);
    if (instance.pty !== ptyProcess) return;
    instance.status = "exited";
    if (interactive.has(id)) {
      interactiveSessionIds.delete(sessionId);
      broadcast({ type: "pty_exited", id, code: exitCode });
    }
  });

  if (sessions.has(sessionId)) {
    const s = sessions.get(sessionId);
    if (s.watcher) s.watcher.close();
    sessions.delete(sessionId);
    dismissedIds.delete(sessionId);
    broadcast({ type: "session_removed", id: sessionId });
  }

  interactive.set(id, instance);
  return instance;
}

function checkPtyApproval(instance) {
  const out = stripAnsi(instance.outputBuffer);
  // Claude Code's TUI uses cursor positioning; after stripping ANSI,
  // words can be concatenated without spaces (e.g. "Doyouwanttoproceed?")
  const outNoSpaces = out.replace(/\s+/g, "").toLowerCase();
  const isApproval = /doyouwanttoproceed|doyouwanttomakethisedit|thiscommandrequiresapproval/.test(outNoSpaces);
  if (isApproval && !instance.waitingApproval) {
    instance.waitingApproval = true;
    instance.activity = "waiting";
    broadcast({ type: "pty_status", id: instance.id, activity: "waiting",
      lastMessage: instance.lastMessage, lastTool: instance.lastTool,
      waitingApproval: true, approvalDetail: instance.approvalDetail || (instance.lastTool ? `${instance.lastTool.name}(${instance.lastTool.input || ""})` : ""),
      gitBranch: instance.gitBranch, model: instance.model });
    showApprovalNotification(instance.folderName, { type: "pty", id: instance.id }, instance.title || titleCache[instance.sessionUuid]?.title, instance.provider);
  } else if (!isApproval && instance.waitingApproval) {
    instance.waitingApproval = false;
    instance.activity = "thinking";
    instance.outputBuffer = "";
    broadcast({ type: "pty_status", id: instance.id, activity: "thinking",
      lastMessage: instance.lastMessage, lastTool: instance.lastTool,
      waitingApproval: false, approvalDetail: "",
      gitBranch: instance.gitBranch, model: instance.model });
  }

  // Idle detection: if output buffer ends with prompt-like pattern, Claude is waiting for input
  if (!isApproval && !instance.waitingApproval && instance.activity !== "idle") {
    // Claude Code shows ❯ or > prompt when idle. After stripping, look for prompt at end.
    const trimmed = out.trim();
    const lastLine = trimmed.split("\n").pop()?.trim() || "";
    // Claude Code's idle prompt: just "❯" or ">" at end, or empty with no recent tool activity
    const looksIdle = /^[❯>›]\s*$/.test(lastLine) || /[❯>›]\s*$/.test(lastLine);
    if (looksIdle) {
      instance.activity = "idle";
      broadcast({ type: "pty_status", id: instance.id, activity: "idle",
        lastMessage: instance.lastMessage, lastTool: instance.lastTool,
        waitingApproval: false, approvalDetail: "",
        gitBranch: instance.gitBranch, model: instance.model });
    }
  }
}

function watchInteractiveJsonl(instance) {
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

      const tmp = {
        activity: "idle", lastMessage: instance.lastMessage, lastTool: instance.lastTool,
        waitingApproval: false, approvalDetail: "", gitBranch: instance.gitBranch,
        model: instance.model, filePath: jsonlPath, fileSize: stat.size,
      };
      parseLines(tmp, lines, { notify: false });

      if (!tmp.waitingApproval && instance.outputBuffer) {
        const out = stripAnsi(instance.outputBuffer);
        const outNoSpaces = out.replace(/\s+/g, "").toLowerCase();
        if (/doyouwanttoproceed|doyouwanttomakethisedit|thiscommandrequiresapproval/.test(outNoSpaces)) {
          tmp.waitingApproval = true;
          tmp.activity = "waiting";
          if (!tmp.approvalDetail && instance.lastTool) {
            tmp.approvalDetail = `${instance.lastTool.name}(${instance.lastTool.input || ""})`;
          }
        }
      }

      // Check subagent activity when delegating
      let subActivity = null, subTool = null;
      if (tmp.activity === "delegating" || tmp.lastTool?.name === "Agent") {
        const sub = getSubagentActivity({ filePath: jsonlPath });
        if (sub) {
          subActivity = sub.activity;
          subTool = sub.lastTool;
          if (sub.waitingApproval && !tmp.waitingApproval) {
            tmp.waitingApproval = true;
            tmp.activity = "waiting";
            tmp.approvalDetail = sub.approvalDetail;
          }
        }
      }

      const changed = instance.activity !== tmp.activity
        || instance.waitingApproval !== tmp.waitingApproval
        || instance.lastMessage !== tmp.lastMessage
        || instance.lastTool?.name !== tmp.lastTool?.name
        || instance.subActivity !== subActivity
        || instance.subTool?.name !== subTool?.name;

      const becameWaiting = tmp.waitingApproval && !instance.waitingApproval;

      const prevActivity = instance.activity;
      Object.assign(instance, {
        activity: tmp.activity, lastMessage: tmp.lastMessage, lastTool: tmp.lastTool,
        waitingApproval: tmp.waitingApproval, approvalDetail: tmp.approvalDetail,
        gitBranch: tmp.gitBranch, model: tmp.model,
        subActivity, subTool,
      });

      // Title generation: first time + idle debounce
      if (!instance.titleRequested && !titleCache[instance.sessionUuid]) {
        const meta = getSessionMeta(jsonlPath);
        if (meta.firstPrompt && meta.firstPrompt.length >= 10) {
          instance.titleRequested = true;
          enqueueTitleGeneration(instance.sessionUuid, jsonlPath);
        }
      }
      // Notification for interactive approval is handled by checkPtyApproval — not duplicated here

      if (changed) {
        broadcast({ type: "pty_status", id: instance.id, activity: tmp.activity,
          lastMessage: tmp.lastMessage, lastTool: tmp.lastTool,
          waitingApproval: tmp.waitingApproval, approvalDetail: tmp.approvalDetail,
          gitBranch: tmp.gitBranch, model: tmp.model,
          subActivity, subTool });
      }
    } catch {}
  }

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
      try { watcher = fs.watch(jsonlPath, () => parseAndBroadcast()); } catch {}
      recheck = setInterval(() => {
        if (instance.status === "exited") { clearInterval(recheck); return; }
        parseAndBroadcast(true);
      }, 3000);
    }
  }, 1000);
}

function removeInteractive(id) {
  const inst = interactive.get(id);
  if (!inst) { broadcast({ type: "pty_removed", id }); return; }
  inst.status = "exited";
  interactive.delete(id);
  broadcast({ type: "pty_removed", id });
  try { inst.pty.kill(); } catch {}
  setTimeout(() => { try { inst.pty.kill("SIGKILL"); } catch {} }, 500);
  // Remove from interactiveSessionIds so scanner can pick it up as monitored again
  if (inst.sessionUuid) {
    interactiveSessionIds.delete(inst.sessionUuid);
  }
}

function getSubagentTools(subagentFilePath) {
  try {
    const content = fs.readFileSync(subagentFilePath, "utf-8");
    const lines = content.trim().split("\n");
    const tools = [];
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.message?.role === "assistant" && Array.isArray(entry.message.content)) {
          for (const block of entry.message.content) {
            if (block.type === "tool_use") {
              tools.push(richToolSummary(block.name, block.input));
            }
          }
        }
      } catch {}
    }
    return tools;
  } catch { return []; }
}

function getTranscriptFromFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.trim().split("\n");
    const messages = [];

    const subagentDir = filePath.replace(".jsonl", "") + "/subagents";
    let subagentFiles = [];
    try {
      if (fs.existsSync(subagentDir)) {
        subagentFiles = fs.readdirSync(subagentDir)
          .filter(f => f.endsWith(".jsonl") && f.startsWith("agent-") && !f.includes("compact"))
          .sort()
          .map(f => path.join(subagentDir, f));
      }
    } catch {}
    let subagentIndex = 0;

    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (!entry.message) continue;
        const role = entry.message.role;
        if (role === "user" && entry.message.content) {
          const text = typeof entry.message.content === "string"
            ? entry.message.content
            : entry.message.content.filter(b => b.type === "text").map(b => b.text).join("\n");
          if (text.trim()) messages.push({ role: "user", text: text.slice(0, 2000), ts: entry.timestamp });
        } else if (role === "assistant" && Array.isArray(entry.message.content)) {
          const textParts = [], tools = [];
          for (const block of entry.message.content) {
            if (block.type === "text" && block.text) textParts.push(block.text);
            if (block.type === "tool_use") {
              const toolInfo = richToolSummary(block.name, block.input);
              toolInfo._id = block.id; // track for tool_result matching
              if (block.name === "Agent" && subagentIndex < subagentFiles.length) {
                toolInfo.subtools = getSubagentTools(subagentFiles[subagentIndex]);
                subagentIndex++;
              }
              tools.push(toolInfo);
            }
          }
          if (textParts.length > 0 || tools.length > 0) {
            const text = textParts.join("\n").slice(0, 2000);
            const prev = messages[messages.length - 1];
            if (!text && tools.length > 0 && prev && prev.role === "assistant" && !prev.text && prev.tools?.length > 0) {
              prev.tools.push(...tools);
            } else {
              messages.push({ role: "assistant", text, tools, ts: entry.timestamp });
            }
          }
        }
        // Capture tool results and attach to the matching tool
        if (entry.type === "tool_result" || (role === "user" && entry.message?.content)) {
          const content = entry.message?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === "tool_result" && block.tool_use_id) {
                // Find the tool in the last assistant message
                const lastAssistant = [...messages].reverse().find(m => m.role === "assistant" && m.tools?.length);
                if (lastAssistant) {
                  const tool = lastAssistant.tools.find(t => t._id === block.tool_use_id);
                  if (tool) {
                    const resultText = typeof block.content === "string" ? block.content
                      : Array.isArray(block.content) ? block.content.filter(b => b.type === "text").map(b => b.text).join("\n") : "";
                    tool.result = resultText.slice(0, 500);
                    tool.isError = block.is_error || false;
                  }
                }
              }
            }
          }
        }
      } catch {}
    }
    return messages;
  } catch { return []; }
}

function getCodexTranscriptFromFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.trim().split("\n");
    const messages = [];

    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.type !== "response_item") continue;
        const p = entry.payload;
        if (!p || !p.content) continue;

        if (p.role === "user") {
          for (const block of p.content) {
            if (block.type === "input_text" && block.text) {
              const text = block.text.trim();
              // Skip system/environment context blocks
              if (text.startsWith("<") || text.startsWith("#") || text.startsWith("AGENTS")) continue;
              if (text.length > 0) messages.push({ role: "user", text: text.slice(0, 2000), ts: entry.timestamp });
            }
          }
        } else if (p.role === "assistant") {
          const textParts = [], tools = [];
          for (const block of p.content) {
            if ((block.type === "output_text" || block.type === "text") && block.text) {
              textParts.push(block.text);
            }
            if (block.type === "function_call") {
              const name = block.name || "tool";
              const input = block.arguments || "";
              tools.push({ name, detail: input.slice(0, 200) });
            }
          }
          if (textParts.length > 0 || tools.length > 0) {
            const text = textParts.join("\n").slice(0, 2000);
            messages.push({ role: "assistant", text, tools, ts: entry.timestamp });
          }
        }
      } catch {}
    }
    return messages;
  } catch { return []; }
}

function getTranscript(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return [];
  if (session.provider === "codex") return getCodexTranscriptFromFile(session.filePath);
  return getTranscriptFromFile(session.filePath);
}

function searchSessionFile(filePath, provider, lowerQuery) {
  try {
    const stat = fs.statSync(filePath);
    const maxBytes = 200000;
    let content;
    if (stat.size <= maxBytes) {
      content = fs.readFileSync(filePath, "utf-8");
    } else {
      const fd = fs.openSync(filePath, "r");
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
      fs.closeSync(fd);
      content = buf.toString("utf-8");
    }

    const lines = content.split("\n");
    const texts = [];
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (provider === "codex") {
          if (entry.type === "response_item" && entry.payload?.content) {
            for (const block of entry.payload.content) {
              if ((block.type === "input_text" || block.type === "output_text" || block.type === "text") && block.text) {
                texts.push(block.text);
              }
            }
          }
        } else {
          if (entry.message?.content) {
            if (typeof entry.message.content === "string") {
              texts.push(entry.message.content);
            } else if (Array.isArray(entry.message.content)) {
              for (const block of entry.message.content) {
                if (block.type === "text" && block.text) texts.push(block.text);
              }
            }
          }
        }
      } catch {}
    }

    const fullText = texts.join("\n");
    const lowerText = fullText.toLowerCase();
    let count = 0, idx = 0;
    let firstIdx = -1;
    while ((idx = lowerText.indexOf(lowerQuery, idx)) !== -1) {
      if (firstIdx === -1) firstIdx = idx;
      count++;
      idx += lowerQuery.length;
    }

    if (count === 0) return null;
    const start = Math.max(0, firstIdx - 40);
    const end = Math.min(fullText.length, firstIdx + lowerQuery.length + 80);
    const snippet = fullText.slice(start, end).replace(/\n/g, " ");
    return { snippet, count };
  } catch { return null; }
}

// ── IPC Handlers ─────────────────────────────────────────────

function setupIPC() {
  // Request/response handlers
  ipcMain.handle("pick_folder", async () => {
    const result = await dialog.showOpenDialog(win, {
      properties: ["openDirectory"],
      title: "Choose project folder",
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle("list_branches", async (_, cwd) => {
    try {
      const branches = execSync("git branch --no-color", { cwd, encoding: "utf-8" })
        .split("\n").map(b => b.replace(/^\*?\s+/, "").trim()).filter(Boolean);
      const current = execSync("git branch --show-current", { cwd, encoding: "utf-8" }).trim();
      return { branches, current };
    } catch { return { branches: [], current: "" }; }
  });

  ipcMain.handle("create_worktree", async (_, { repoPath, branchName }) => {
    try {
      const worktreePath = path.join(path.dirname(repoPath), path.basename(repoPath) + "-" + branchName);
      // Check if branch exists
      try {
        execSync(`git show-ref --verify refs/heads/${branchName}`, { cwd: repoPath, encoding: "utf-8" });
        // Branch exists, create worktree from it
        execSync(`git worktree add "${worktreePath}" ${branchName}`, { cwd: repoPath, encoding: "utf-8" });
      } catch {
        // Branch doesn't exist, create new branch
        execSync(`git worktree add -b ${branchName} "${worktreePath}"`, { cwd: repoPath, encoding: "utf-8" });
      }
      return { path: worktreePath };
    } catch (err) {
      throw new Error(err.message || "Failed to create worktree");
    }
  });

  ipcMain.handle("open_external", async (_, url) => {
    if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"))) {
      await shell.openExternal(url);
    }
  });

  // Notification sound
  ipcMain.handle("get_sound", () => notifSoundPath);
  ipcMain.handle("pick_sound", async () => {
    const result = await dialog.showOpenDialog(win, {
      properties: ["openFile"],
      title: "Choose notification sound",
      filters: [{ name: "Audio", extensions: ["mp3", "wav", "ogg", "m4a", "aiff"] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    notifSoundPath = result.filePaths[0];
    saveSoundConfig();
    return notifSoundPath;
  });
  ipcMain.handle("clear_sound", () => {
    notifSoundPath = "";
    saveSoundConfig();
    return "";
  });
  ipcMain.handle("test_sound", () => {
    playNotifSound();
    return true;
  });

  ipcMain.handle("shell_create", (_, { cwd, cols, rows }) => {
    if (typeof cwd !== "string" || !fs.existsSync(cwd)) return null;
    const id = `shell-${++ptyCounter}`;
    const shellPath = process.env.SHELL || "/bin/zsh";
    const ptyProcess = pty.spawn(shellPath, ["-l"], {
      name: "xterm-256color", cols: cols || 120, rows: rows || 24,
      cwd, env: { ...process.env, TERM: "xterm-256color" },
    });

    const instance = { id, pty: ptyProcess, cwd, status: "running", isShell: true, scrollback: "" };
    ptyProcess.onData((data) => {
      instance.scrollback = (instance.scrollback + data).slice(-50000);
      sendPtyData(id, data);
    });
    ptyProcess.onExit(() => {
      instance.status = "exited";
      interactive.delete(id);
    });
    interactive.set(id, instance);
    return { id };
  });

  ipcMain.handle("list", () => {
    const list = [];
    for (const [id, s] of sessions) {
      if (interactiveSessionIds.has(id)) continue;
      list.push(serializeSession(s));
    }
    return list;
  });

  ipcMain.handle("pty_list", () => {
    const list = [];
    for (const [id, inst] of interactive) {
      list.push({
        id, cwd: inst.cwd, folderName: inst.folderName,
        status: inst.status, waitingApproval: inst.waitingApproval,
        activity: inst.activity, lastMessage: inst.lastMessage,
        lastTool: inst.lastTool, gitBranch: inst.gitBranch,
        model: inst.model, approvalDetail: inst.approvalDetail,
        title: inst.title || titleCache[inst.sessionUuid]?.title || "",
        provider: inst.provider || "claude",
      });
    }
    return list;
  });

  ipcMain.handle("get_transcript", (_, id) => getTranscript(id));

  ipcMain.handle("generate_title", async (_, id) => {
    // Monitored session by UUID
    const session = sessions.get(id);
    if (session) {
      if (titleCache[id]) return titleCache[id];
      try { return await generateTitle(id, session.filePath); } catch (e) { console.error("[title-gen] IPC fail:", e.message); return null; }
    }
    // Interactive session by PTY id (e.g. "pty-1") or sessionUuid
    const inst = interactive.get(id) || [...interactive.values()].find(i => i.sessionUuid === id);
    if (inst) {
      const uuid = inst.sessionUuid;
      if (titleCache[uuid]) return titleCache[uuid];
      const encodedCwd = inst.cwd.replace(/\//g, "-");
      const jsonlPath = path.join(CLAUDE_HOME, encodedCwd, uuid + ".jsonl");
      try { return await generateTitle(uuid, jsonlPath); } catch (e) { console.error("[title-gen] IPC fail:", e.message); return null; }
    }
    console.error("[title-gen] No session found for id:", id);
    return null;
  });

  ipcMain.handle("pty_get_transcript", (_, ptyId) => {
    const inst = interactive.get(ptyId);
    if (!inst) return [];
    if (inst.provider === "codex") {
      // Codex sessions: find JSONL in ~/.codex/sessions/
      if (inst.jsonlPath && fs.existsSync(inst.jsonlPath)) {
        return getCodexTranscriptFromFile(inst.jsonlPath);
      }
      return [];
    }
    const encodedCwd = inst.cwd.replace(/\//g, "-");
    const jsonlPath = path.join(CLAUDE_HOME, encodedCwd, inst.sessionUuid + ".jsonl");
    if (!fs.existsSync(jsonlPath)) return [];
    return getTranscriptFromFile(jsonlPath);
  });

  ipcMain.handle("pty_create", (_, { cwd, cols, rows, yolo, provider }) => {
    const inst = provider === "codex"
      ? createCodexInteractive(cwd, cols, rows, yolo)
      : createInteractive(cwd, cols, rows, yolo);
    if (!inst) throw new Error("Failed to create session");
    return { id: inst.id, cwd: inst.cwd, folderName: inst.folderName, yolo: !!yolo, provider: inst.provider || "claude" };
  });

  ipcMain.handle("pty_resume", (_, { sessionId, cols, rows, yolo, provider, cwd }) => {
    const inst = provider === "codex"
      ? createCodexInteractiveResume(sessionId, cwd || process.env.HOME, cols, rows, yolo)
      : createInteractiveResume(sessionId, cols, rows, yolo);
    if (!inst) throw new Error("Session not found");
    return { id: inst.id, cwd: inst.cwd, folderName: inst.folderName, yolo: !!yolo, provider: inst.provider || "claude" };
  });

  ipcMain.handle("has_codex", () => !!CODEX_PATH);

  ipcMain.handle("pty_toggle_yolo", (_, ptyId) => {
    const inst = interactive.get(ptyId);
    if (!inst || !inst.sessionUuid) return null;
    const newYolo = !inst.yolo;
    const sessionId = inst.sessionUuid;
    const cols = inst.pty.cols || 120;
    const rows = inst.pty.rows || 24;

    // Bump generation so old onExit/onData handlers become no-ops
    inst._gen = (inst._gen || 0) + 1;
    const gen = inst._gen;
    const oldPty = inst.pty;

    // Spawn new pty with toggled yolo flag
    const isCodex = inst.provider === "codex";
    const binary = isCodex ? CODEX_PATH : CLAUDE_PATH;
    const args = isCodex ? ["resume", sessionId] : ["--resume", sessionId];
    if (newYolo) args.push(isCodex ? "--dangerously-bypass-approvals-and-sandbox" : "--dangerously-skip-permissions");
    const ptyProcess = pty.spawn(binary, args, {
      name: "xterm-256color", cols, rows,
      cwd: fs.existsSync(inst.cwd) ? inst.cwd : process.env.HOME,
      env: CLEAN_ENV,
    });

    // Update instance in-place — same id, new pty process
    inst.pty = ptyProcess;
    inst.yolo = newYolo;
    inst.status = "running";
    inst.scrollback = "";
    inst.outputBuffer = "";
    inst.waitingApproval = false;
    inst.activity = "idle";

    // Kill old pty after swapping (old onExit will see stale gen)
    try { oldPty.kill(); } catch {}
    setTimeout(() => { try { oldPty.kill("SIGKILL"); } catch {} }, 500);

    const kittyProxy = setupKittyKeyboardProxy(ptyProcess);
    let approvalTimer = null;
    ptyProcess.onData((data) => {
      if (inst._gen !== gen) return; // stale handler
      kittyProxy(data);
      inst.scrollback = (inst.scrollback + data).slice(-100000);
      inst.outputBuffer = (inst.outputBuffer + data).slice(-5000);
      sendPtyData(ptyId, data);
      if (!approvalTimer) {
        approvalTimer = setTimeout(() => { approvalTimer = null; checkPtyApproval(inst); }, 200);
      }
    });
    ptyProcess.onExit(({ exitCode }) => {
      if (approvalTimer) clearTimeout(approvalTimer);
      if (inst._gen !== gen) return; // stale handler from a previous toggle
      inst.status = "exited";
      if (interactive.has(ptyId)) {
        interactiveSessionIds.delete(sessionId);
        broadcast({ type: "pty_exited", id: ptyId, code: exitCode });
      }
    });
    watchInteractiveJsonl(inst);
    return { yolo: newYolo };
  });

  ipcMain.handle("pty_replay", (_, id) => {
    const inst = interactive.get(id);
    return inst?.scrollback || "";
  });

  // Fire-and-forget handlers
  ipcMain.on("dismiss", (_, id) => dismissSession(id));
  ipcMain.on("restore", (_, id) => restoreSession(id));
  ipcMain.handle("search_transcripts", async (_, query) => {
    if (!query || query.length < 2) return [];
    const lowerQuery = query.toLowerCase();
    const results = [];

    // Search monitored sessions
    for (const [id, s] of sessions) {
      if (interactiveSessionIds.has(id)) continue;
      const match = searchSessionFile(s.filePath, s.provider || "claude", lowerQuery);
      if (match) {
        results.push({ sessionId: id, folderName: s.folderName, title: s.title || titleCache[id] || "",
          snippet: match.snippet, matchCount: match.count, provider: s.provider || "claude" });
      }
    }

    // Search interactive sessions
    for (const [ptyId, inst] of interactive) {
      let jsonlPath;
      if (inst.provider === "codex") {
        jsonlPath = inst.jsonlPath;
      } else if (inst.sessionUuid) {
        const encodedCwd = inst.cwd.replace(/\//g, "-");
        jsonlPath = path.join(CLAUDE_HOME, encodedCwd, inst.sessionUuid + ".jsonl");
      }
      if (!jsonlPath || !fs.existsSync(jsonlPath)) continue;
      const match = searchSessionFile(jsonlPath, inst.provider || "claude", lowerQuery);
      if (match) {
        results.push({ sessionId: ptyId, folderName: inst.folderName, title: inst.title || titleCache[inst.sessionUuid] || "",
          snippet: match.snippet, matchCount: match.count, provider: inst.provider || "claude", isPty: true });
      }
    }

    return results.sort((a, b) => b.matchCount - a.matchCount);
  });

  ipcMain.on("reload", () => reloadSessions());
  ipcMain.on("set_show_headless", (_, val) => {
    showHeadless = val;
    reloadSessions();
  });
  ipcMain.on("set_max_age", (_, days) => {
    sessionMaxAgeDays = days;
    reloadSessions();
  });

  ipcMain.on("pty_input", (_, { id, data }) => {
    const inst = interactive.get(id);
    if (inst && inst.status !== "exited") {
      inst.pty.write(data);
      if (inst.waitingApproval) {
        inst.waitingApproval = false;
        inst.outputBuffer = "";
        broadcast({ type: "pty_approval", id, waiting: false });
      }
    }
  });

  ipcMain.on("pty_resize", (_, { id, cols, rows }) => {
    const inst = interactive.get(id);
    if (inst && inst.status !== "exited") {
      try { inst.pty.resize(cols, rows); } catch {}
    }
  });

  ipcMain.on("pty_kill", (_, id) => removeInteractive(id));
}

// ── App Lifecycle ────────────────────────────────────────────

app.whenReady().then(() => {
  setupIPC();

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 500,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 14 },
    backgroundColor: "#09090b",
    icon: path.join(__dirname, "icon.icns"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  win.loadFile("public/index.html");

  // Open external links in system browser instead of Electron popups
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // Start scanning
  scanForSessions();
  setInterval(scanForSessions, 10000);
});

app.on("window-all-closed", () => {
  // Kill all PTY processes
  for (const [, inst] of interactive) {
    try { inst.pty.kill(); } catch {}
  }
  app.quit();
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});
