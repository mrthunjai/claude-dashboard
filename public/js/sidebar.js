// ── Sidebar: collapsible sections + folder grouping ──────────────

const collapsedSections = new Set(JSON.parse(localStorage.getItem("collapsedSections") || "[]"));
const collapsedFolders = new Set(JSON.parse(localStorage.getItem("collapsedFolders") || "[]"));

function saveCollapsedSections() {
  localStorage.setItem("collapsedSections", JSON.stringify([...collapsedSections]));
}
function saveCollapsedFolders() {
  localStorage.setItem("collapsedFolders", JSON.stringify([...collapsedFolders]));
}

function toggleSection(name) {
  if (collapsedSections.has(name)) collapsedSections.delete(name);
  else collapsedSections.add(name);
  saveCollapsedSections();
  render();
}

function toggleFolder(key) {
  if (collapsedFolders.has(key)) collapsedFolders.delete(key);
  else collapsedFolders.add(key);
  saveCollapsedFolders();
  render();
}

// Group an array of sessions by folderName.
// Returns [{folder, sessions}] sorted by most recent session in each group.
function groupByFolder(sessions) {
  const map = new Map();
  for (const s of sessions) {
    const folder = s.folderName || "Unknown";
    if (!map.has(folder)) map.set(folder, []);
    map.get(folder).push(s);
  }
  // Sort groups by most recent session
  return [...map.entries()]
    .map(([folder, sessions]) => ({
      folder,
      sessions,
      latest: Math.max(...sessions.map(s => s.lastUpdate || 0))
    }))
    .sort((a, b) => b.latest - a.latest);
}

// Render a folder group header
function renderFolderHeader(sectionName, folder, count, collapsed) {
  const key = `${sectionName}:${folder}`;
  const chevronCls = collapsed ? "folder-chevron collapsed" : "folder-chevron";
  return `<div class="folder-label" onclick="toggleFolder('${key}')">
    <span class="${chevronCls}">&#9660;</span>
    <span class="folder-name">${window.esc(folder)}</span>
    <span class="folder-count">${count}</span>
  </div>`;
}

// Render a section with folder sub-groups.
// cardRenderer: function(session) → HTML string
function renderGroupedSection(sectionName, label, sessions, cardRenderer) {
  if (!sessions.length) return "";
  const sectionCollapsed = collapsedSections.has(sectionName);
  const chevronCls = sectionCollapsed ? "section-chevron collapsed" : "section-chevron";

  const groups = groupByFolder(sessions);
  let cardsHtml = "";

  for (const group of groups) {
    if (groups.length === 1 && group.sessions.length <= 1) {
      // Single session in single folder — no sub-grouping needed
      cardsHtml += group.sessions.map(cardRenderer).join("");
    } else {
      const folderKey = `${sectionName}:${group.folder}`;
      const folderCollapsed = collapsedFolders.has(folderKey);
      cardsHtml += renderFolderHeader(sectionName, group.folder, group.sessions.length, folderCollapsed);
      cardsHtml += `<div class="folder-cards${folderCollapsed ? " collapsed" : ""}">`;
      cardsHtml += group.sessions.map(cardRenderer).join("");
      cardsHtml += `</div>`;
    }
  }

  return `<div class="section-label" onclick="toggleSection('${sectionName}')">
    <span class="${chevronCls}">&#9660;</span>
    ${label}
    <span style="font-weight:400;color:var(--text-muted);font-size:9px;">${sessions.length}</span>
  </div>
  <div class="section-cards${sectionCollapsed ? " collapsed" : ""}">${cardsHtml}</div>`;
}

// Legacy flat section renderer (for dismissed which doesn't need grouping)
function renderSection(name, label, cards, count) {
  if (!cards.length) return "";
  const collapsed = collapsedSections.has(name);
  const chevronCls = collapsed ? "section-chevron collapsed" : "section-chevron";
  return `<div class="section-label" onclick="toggleSection('${name}')">
    <span class="${chevronCls}">&#9660;</span>
    ${label}
    <span style="font-weight:400;color:var(--text-muted);font-size:9px;">${count !== undefined ? count : cards.length}</span>
  </div>
  <div class="section-cards${collapsed ? " collapsed" : ""}">${cards.join("")}</div>`;
}
