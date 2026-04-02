const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // Request/response
  list: () => ipcRenderer.invoke("list"),
  pickFolder: () => ipcRenderer.invoke("pick_folder"),
  createWorktree: (opts) => ipcRenderer.invoke("create_worktree", opts),
  listBranches: (cwd) => ipcRenderer.invoke("list_branches", cwd),
  ptyList: () => ipcRenderer.invoke("pty_list"),
  getTranscript: (id) => ipcRenderer.invoke("get_transcript", id),
  searchTranscripts: (query) => ipcRenderer.invoke("search_transcripts", query),
  ptyCreate: (opts) => ipcRenderer.invoke("pty_create", opts),
  ptyResume: (opts) => ipcRenderer.invoke("pty_resume", opts),
  ptyReplay: (id) => ipcRenderer.invoke("pty_replay", id),
  ptyGetTranscript: (id) => ipcRenderer.invoke("pty_get_transcript", id),
  generateTitle: (id) => ipcRenderer.invoke("generate_title", id),

  // Shell
  openExternal: (url) => ipcRenderer.invoke("open_external", url),
  shellCreate: (opts) => ipcRenderer.invoke("shell_create", opts),

  // Notification sound
  getSound: () => ipcRenderer.invoke("get_sound"),
  pickSound: () => ipcRenderer.invoke("pick_sound"),
  clearSound: () => ipcRenderer.invoke("clear_sound"),
  testSound: () => ipcRenderer.invoke("test_sound"),

  // Utilities
  getPathForFile: (file) => webUtils.getPathForFile(file),
  hasCodex: () => ipcRenderer.invoke("has_codex"),

  // Fire-and-forget
  dismiss: (id) => ipcRenderer.send("dismiss", id),
  restore: (id) => ipcRenderer.send("restore", id),
  reload: () => ipcRenderer.send("reload"),
  setMaxAge: (days) => ipcRenderer.send("set_max_age", days),
  setShowHeadless: (val) => ipcRenderer.send("set_show_headless", val),
  ptyToggleYolo: (id) => ipcRenderer.invoke("pty_toggle_yolo", id),
  ptyInput: (id, data) => ipcRenderer.send("pty_input", { id, data }),
  ptyResize: (id, cols, rows) => ipcRenderer.send("pty_resize", { id, cols, rows }),
  ptyKill: (id) => ipcRenderer.send("pty_kill", id),

  // Event listeners
  onMessage: (cb) => {
    ipcRenderer.on("msg", (_, msg) => cb(msg));
  },
  onPtyData: (cb) => {
    ipcRenderer.on("pty-data", (_, id, data) => cb(id, data));
  },
  onNavigate: (cb) => {
    ipcRenderer.on("navigate", (_, target) => cb(target));
  },
});
