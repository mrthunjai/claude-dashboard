// ── Notification Sound Component ──────────────────────────────
// Manages the sound popover in the topbar: pick, test, clear sounds.

(function () {
  const btn = document.getElementById("sound-btn");
  const popover = document.getElementById("sound-popover");
  const fileLabel = document.getElementById("sound-file-label");
  const testBtn = document.getElementById("sound-test");
  const pickBtn = document.getElementById("sound-pick");
  const clearBtn = document.getElementById("sound-clear");
  if (!btn || !popover) return;

  let currentPath = "";
  let open = false;

  function updateUI() {
    if (currentPath) {
      const name = currentPath.split("/").pop();
      fileLabel.textContent = name;
      fileLabel.title = currentPath;
      clearBtn.style.display = "";
      testBtn.style.display = "";
    } else {
      fileLabel.textContent = "No sound set";
      fileLabel.title = "";
      clearBtn.style.display = "none";
      testBtn.style.display = "none";
    }
  }

  function toggle() {
    open = !open;
    popover.style.display = open ? "flex" : "none";
    if (open) btn.classList.add("active");
    else btn.classList.remove("active");
  }

  function close() {
    if (!open) return;
    open = false;
    popover.style.display = "none";
    btn.classList.remove("active");
  }

  // Load initial state
  window.api.getSound().then((p) => {
    currentPath = p || "";
    updateUI();
  });

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    toggle();
  });

  // Close on click outside
  document.addEventListener("mousedown", (e) => {
    if (open && !popover.contains(e.target) && !btn.contains(e.target)) {
      close();
    }
  });

  pickBtn.addEventListener("click", async () => {
    const p = await window.api.pickSound();
    if (p) {
      currentPath = p;
      updateUI();
    }
  });

  clearBtn.addEventListener("click", async () => {
    await window.api.clearSound();
    currentPath = "";
    updateUI();
  });

  testBtn.addEventListener("click", () => {
    window.api.testSound();
  });
})();
