// ── Chat Renderer ────────────────────────────────────────────
// Pure rendering functions for chat messages, tool cards, and markdown.
// Dependencies: window.esc (from index.html), hljs (CDN global)

const TOOL_ICONS = { Bash: "$", Read: "👁", Write: "📄", Edit: "✏", Grep: "🔍", Glob: "🔍", Agent: "🤖", NotebookEdit: "📓" };

function formatMsgTime(ts) {
  if (!ts) return "";
  try {
    const d = new Date(ts);
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === now.toDateString()) return time;
    if (d.toDateString() === new Date(now - 86400000).toDateString()) return `Yesterday ${time}`;
    return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
  } catch { return ""; }
}
const _expandedCards = new Set();
const COLLAPSE_THRESHOLD = 800; // chars — messages longer than this get a "See more" toggle

function wrapCollapsible(html, rawText) {
  if (!rawText || rawText.length < COLLAPSE_THRESHOLD) return html;
  const id = 'cm-' + Math.random().toString(36).slice(2, 8);
  return `<div id="${id}" class="collapsed">${html}</div><span class="chat-see-more" onclick="(function(){var el=document.getElementById('${id}');el.classList.toggle('collapsed');this.textContent=el.classList.contains('collapsed')?'See more ▼':'See less ▲';}).call(this)">See more ▼</span>`;
}

function renderMessages(messages, provider, opts) {
  // opts: { waitingApproval, ptyId } — for interactive sessions with pending approval
  const assistantName = provider === "codex" ? "Codex" : "Claude";
  const { waitingApproval, ptyId } = opts || {};
  let msgIdx = 0;
  const html = messages.map(m => {
    if (m.role === "user") {
      const userTime = formatMsgTime(m.ts);
      return `<div class="chat-msg chat-user">
        <div class="chat-role chat-role-user">
          <div class="chat-avatar chat-avatar-user">Y</div>
          <span>You</span>
          ${userTime ? `<span class="chat-timestamp">${userTime}</span>` : ''}
        </div>
        <div class="chat-text">${wrapCollapsible(formatText(m.text?.trim()), m.text)}</div>
      </div>`;
    } else {
      const mi = msgIdx++;
      const isLastMsg = m === messages[messages.length - 1];
      let toolsHtml = "";
      if (m.tools && m.tools.length > 0) {
        const toolCards = m.tools.map((t, ti) => {
          // Last tool of last message gets approval buttons when waiting
          const isPending = waitingApproval && isLastMsg && ti === m.tools.length - 1 ? ptyId : null;
          return renderToolCard(t, `m${mi}-t${ti}`, isPending);
        }).join("");
        if (m.tools.length > 3) {
          const collapseId = `tc-m${mi}`;
          const isGroupExpanded = _expandedCards.has(collapseId);
          toolsHtml = `<div class="chat-tools-collapsible">
            <div class="chat-tools-toggle" onclick="(function(e){
              var el = document.getElementById('${collapseId}');
              var chev = e.currentTarget.querySelector('.chat-tools-chevron');
              el.classList.toggle('collapsed');
              chev.classList.toggle('collapsed');
              var id = '${collapseId}';
              if (el.classList.contains('collapsed')) { _expandedCards.delete(id); } else { _expandedCards.add(id); }
              e.currentTarget.querySelector('.chat-tools-label').textContent = el.classList.contains('collapsed') ? 'Used ${m.tools.length} tools' : 'Hide ${m.tools.length} tools';
            })(event)">
              <span class="chat-tools-chevron${isGroupExpanded ? '' : ' collapsed'}">&#9660;</span>
              <span class="chat-tools-label">${isGroupExpanded ? 'Hide' : 'Used'} ${m.tools.length} tools</span>
            </div>
            <div class="chat-tools${isGroupExpanded ? '' : ' collapsed'}" id="${collapseId}">${toolCards}</div>
          </div>`;
        } else {
          toolsHtml = `<div class="chat-tools">${toolCards}</div>`;
        }
      }
      const assistantTime = formatMsgTime(m.ts);
      return `<div class="chat-msg chat-assistant">
        <div class="chat-role chat-role-assistant">
          <div class="chat-avatar chat-avatar-assistant">${assistantName[0]}</div>
          <span>${assistantName}</span>
          ${assistantTime ? `<span class="chat-timestamp">${assistantTime}</span>` : ''}
          ${m.text ? '<button class="chat-msg-copy" onclick="copyMessage(this)">Copy</button>' : ''}
        </div>
        ${toolsHtml}
        ${m.text ? `<div class="chat-text" data-raw="${encodeURIComponent(m.text.trim())}">${wrapCollapsible(formatText(m.text?.trim()), m.text)}</div>` : ""}
      </div>`;
    }
  }).join("");
  return `<div class="chat-view-inner">${html}</div>`;
}

function renderToolCard(t, cardId, pending) {
  const esc = window.esc;
  if (t.name === "Agent" && t.subtools && t.subtools.length > 0) {
    const id = 'sa-' + Math.random().toString(36).slice(2, 8);
    const subtoolsHtml = t.subtools.map(renderToolCard).join("");
    return `<div class="chat-subagent">
      <div class="chat-subagent-header" onclick="(function(e){
        var tools = document.getElementById('${id}');
        var chev = e.currentTarget.querySelector('.chat-subagent-chevron');
        tools.classList.toggle('collapsed');
        chev.classList.toggle('collapsed');
      })(event)">
        <span class="chat-subagent-chevron">&#9660;</span>
        <span>🤖 Agent</span>
        <span class="chat-subagent-count">${esc(t.detail)}</span>
        <span class="chat-subagent-count">(${t.subtools.length} tool calls)</span>
      </div>
      <div class="chat-subagent-tools" id="${id}">${subtoolsHtml}</div>
    </div>`;
  }

  const icon = TOOL_ICONS[t.name] || "⚙";
  let preview = t.detail ? esc(t.detail).slice(0, 80) : "";
  // Style file paths as chips
  if (preview && (t.name === "Read" || t.name === "Write" || t.name === "Edit" || t.name === "Glob" || t.name === "Grep")) {
    preview = `<span class="chat-file-chip">${preview}</span>`;
  }
  let bodyHtml = "";

  if (t.name === "Edit" && t.old_string) {
    const removeLines = esc(t.old_string).split("\n").map(l => `<div class="diff-line diff-remove"><span class="diff-prefix">-</span>${l}</div>`).join("");
    const addLines = esc(t.new_string).split("\n").map(l => `<div class="diff-line diff-add"><span class="diff-prefix">+</span>${l}</div>`).join("");
    bodyHtml = `<div class="chat-tool-diff">${removeLines}${addLines}</div>`;
  } else if (t.name === "Bash" && t.detail) {
    bodyHtml = `<code class="chat-tool-cmd">${esc(t.detail)}</code>`;
  } else if (t.detail) {
    bodyHtml = `<div style="padding:6px 10px;color:var(--text-muted);white-space:pre-wrap;word-break:break-all;">${esc(t.detail)}</div>`;
  }

  if (t.result) {
    bodyHtml += `<div class="chat-tool-result${t.isError ? ' chat-tool-error' : ''}">${esc(t.result)}</div>`;
  }

  const status = pending
    ? `<span class="chat-tool-approve" onclick="event.stopPropagation();approvePty('${pending}')" title="Allow">✓</span><span class="chat-tool-deny" onclick="event.stopPropagation();denyPty('${pending}')" title="Deny">✗</span>`
    : '';

  if (!bodyHtml) {
    return `<div class="chat-tool-card" data-tool="${esc(t.name)}">
      <div class="chat-tool-card-header" style="cursor:default;">
        <span class="chat-tool-icon">${icon}</span>
        <span class="chat-tool-name">${esc(t.name)}</span>
        <span class="chat-tool-preview">${preview}</span>
        ${status}
      </div>
    </div>`;
  }

  const isExpanded = cardId && _expandedCards.has(cardId);
  return `<div class="chat-tool-card${isExpanded ? ' expanded' : ''}" data-tool="${esc(t.name)}" data-card-id="${cardId || ''}">
    <div class="chat-tool-card-header" onclick="toggleToolCard(this)">
      <span class="chat-tool-icon">${icon}</span>
      <span class="chat-tool-name">${esc(t.name)}</span>
      <span class="chat-tool-preview">${preview}</span>
      ${status}
      <span class="chat-tool-chevron">▼</span>
    </div>
    <div class="chat-tool-card-body">${bodyHtml}</div>
  </div>`;
}

function toggleToolCard(header) {
  const card = header.parentElement;
  card.classList.toggle("expanded");
  const id = card.dataset.cardId;
  if (id) {
    if (card.classList.contains("expanded")) _expandedCards.add(id);
    else _expandedCards.delete(id);
  }
}

function formatText(s) {
  if (!s) return "";
  const esc = window.esc;

  // 1. Extract fenced code blocks with syntax highlighting
  const codeBlocks = [];
  let text = s.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    let highlighted;
    if (typeof hljs !== "undefined") {
      try {
        highlighted = lang
          ? hljs.highlight(code.trim(), { language: lang, ignoreIllegals: true }).value
          : hljs.highlightAuto(code.trim()).value;
      } catch { highlighted = esc(code.trim()); }
    } else {
      highlighted = esc(code.trim());
    }
    const header = `<div class="chat-code-header"><span class="chat-code-lang">${lang ? esc(lang) : "code"}</span><button class="chat-code-copy" onclick="copyCodeBlock(this)">Copy</button></div>`;
    codeBlocks.push(`<div class="chat-code-wrap">${header}<div class="chat-code">${highlighted}</div></div>`);
    return `\x00CB${idx}\x00`;
  });

  // 2. Extract inline code
  const inlineCode = [];
  text = text.replace(/`([^`]+)`/g, (_, code) => {
    const idx = inlineCode.length;
    inlineCode.push(`<code class="chat-inline-code">${esc(code)}</code>`);
    return `\x00IC${idx}\x00`;
  });

  // 3. Escape HTML
  text = esc(text);

  // 4. Headers
  text = text.replace(/^(#{1,3})\s+(.+)$/gm, (_, hashes, content) => {
    const sizes = { 1: "18px", 2: "15px", 3: "13px" };
    return `<div style="font-size:${sizes[hashes.length]};font-weight:600;color:var(--text);margin:12px 0 4px;">${content}</div>`;
  });

  // 5. Horizontal rules
  text = text.replace(/^---+$/gm, '<hr class="chat-divider">');

  // 5b. Blockquotes
  text = text.replace(/^&gt;\s?(.+)$/gm, '<div class="chat-blockquote">$1</div>');

  // 6. Bold
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong style="color:var(--text);font-weight:600;">$1</strong>');

  // 7. Italic
  text = text.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em style="color:var(--text-dim);">$1</em>');

  // 8. Markdown links
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" style="color:var(--blue);text-decoration:none;" target="_blank" rel="noopener">$1</a>');

  // 8b. Plain URLs
  text = text.replace(/(?<!="|">)(https?:\/\/[^\s<)"]+)/g, '<a href="$1" style="color:var(--blue);text-decoration:none;" target="_blank" rel="noopener">$1</a>');

  // 9. Lists
  const lines = text.split("\n");
  const result = [];
  let inUl = false, inOl = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ulMatch = line.match(/^[\-\*]\s+(.+)/);
    const olMatch = line.match(/^\d+\.\s+(.+)/);

    if ((inUl || inOl) && line.trim() === "") {
      const next = lines.slice(i + 1).find(l => l.trim() !== "");
      if (next && (next.match(/^[\-\*]\s+/) || next.match(/^\d+\.\s+/))) continue;
    }

    if (ulMatch) {
      if (inOl) { result.push("</ol>"); inOl = false; }
      if (!inUl) { result.push('<ul style="margin:4px 0;padding-left:20px;list-style:disc;">'); inUl = true; }
      result.push(`<li style="margin:2px 0;">${ulMatch[1]}</li>`);
    } else if (olMatch) {
      if (inUl) { result.push("</ul>"); inUl = false; }
      if (!inOl) { result.push('<ol style="margin:4px 0;padding-left:20px;">'); inOl = true; }
      result.push(`<li style="margin:2px 0;">${olMatch[1]}</li>`);
    } else {
      if (inUl) { result.push("</ul>"); inUl = false; }
      if (inOl) { result.push("</ol>"); inOl = false; }
      result.push(line);
    }
  }
  if (inUl) result.push("</ul>");
  if (inOl) result.push("</ol>");

  text = result.join("\n");

  // 10. Newlines to <br>
  text = text.replace(/\n/g, "<br>");

  // 11. Restore placeholders
  text = text.replace(/\x00CB(\d+)\x00/g, (_, i) => codeBlocks[i]);
  text = text.replace(/\x00IC(\d+)\x00/g, (_, i) => inlineCode[i]);

  return text;
}

function copyCodeBlock(btn) {
  const code = btn.closest(".chat-code-wrap").querySelector(".chat-code").textContent;
  navigator.clipboard.writeText(code);
  btn.textContent = "Copied!";
  btn.classList.add("copied");
  setTimeout(() => { btn.textContent = "Copy"; btn.classList.remove("copied"); }, 1500);
}

function copyMessage(btn) {
  const el = btn.closest(".chat-msg").querySelector(".chat-text");
  const text = el?.dataset.raw ? decodeURIComponent(el.dataset.raw) : (el?.textContent || "");
  navigator.clipboard.writeText(text);
  btn.textContent = "Copied!";
  btn.classList.add("copied");
  setTimeout(() => { btn.textContent = "Copy"; btn.classList.remove("copied"); }, 1500);
}
