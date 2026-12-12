/* ── Tau 闪卡 P2 设计稿交互控制（零原生 <select>） ── */
(function () {
  let state = window.P2_INITIAL();
  const stage = document.getElementById("stage");
  const banner = document.getElementById("sceneBanner");
  const scenesNav = document.getElementById("scenes");
  const toastRoot = document.getElementById("toastRoot");
  const modeBtn = document.getElementById("modeBtn");

  function showToast(msg) {
    const el = document.createElement("div");
    el.className = "toast";
    el.innerHTML = `<span>${msg}</span>`;
    toastRoot.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  function render() {
    const info = window.P2_BANNERS[state.scene];
    banner.innerHTML = `
      <div>${info.text}</div>
      <div class="hint-chips">${info.chips.map(c => `<span class="hint-chip">${c}</span>`).join("")}</div>`;

    scenesNav.querySelectorAll("button").forEach(b => {
      b.classList.toggle("on", b.dataset.scene === state.scene);
    });

    if (state.scene === "capture") stage.innerHTML = window.renderSceneCapture(state);
    else if (state.scene === "jumpback") stage.innerHTML = window.renderSceneJumpback(state);
    else if (state.scene === "cloze") stage.innerHTML = window.renderSceneCloze(state);
    else if (state.scene === "aigen") stage.innerHTML = window.renderSceneAiGen(state);
    else if (state.scene === "aidiag") stage.innerHTML = window.renderSceneAiDiag(state);
    else stage.innerHTML = window.renderSceneMobile(state);
  }

  scenesNav.addEventListener("click", e => {
    const btn = e.target.closest("button[data-scene]");
    if (!btn) return;
    state.scene = btn.dataset.scene;
    render();
  });

  document.getElementById("resetBtn").addEventListener("click", () => {
    const cur = state.scene;
    state = window.P2_INITIAL();
    state.scene = cur;
    render();
    showToast("已重置当前示例状态");
  });

  modeBtn.addEventListener("click", () => {
    const root = document.documentElement;
    const next = root.getAttribute("data-mode") === "dark" ? "light" : "dark";
    root.setAttribute("data-mode", next);
    modeBtn.textContent = next === "dark" ? "浅色" : "深色";
  });

  document.addEventListener("click", e => {
    const trigger = e.target.closest(".tau-select-trigger");
    if (trigger) {
      const box = trigger.closest(".tau-select");
      const opening = !box.classList.contains("open");
      document.querySelectorAll(".tau-select.open").forEach(s => {
        s.classList.remove("open");
        s.querySelector(".tau-select-trigger")?.setAttribute("aria-expanded", "false");
      });
      if (opening) {
        box.classList.add("open");
        trigger.setAttribute("aria-expanded", "true");
      }
      return;
    }

    const opt = e.target.closest(".tau-select-opt");
    if (opt) {
      const box = opt.closest(".tau-select");
      const sid = box.dataset.selectId;
      const val = Number(opt.dataset.selectOpt);
      if (sid === "captureDeck") state.captureDeckId = val;
      if (sid === "aiDeck") state.aiDeckId = val;
      render();
      return;
    }

    document.querySelectorAll(".tau-select.open").forEach(s => s.classList.remove("open"));

    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    const val = el.dataset.val;

    if (act === "toast") return showToast(el.dataset.msg || "已完成");
    if (act === "capture-surface") {
      state.captureSurface = val;
      return render();
    }
    if (act === "capture-type") {
      state.captureType = val;
      return render();
    }
    if (act === "capture-quick-cloze") {
      return showToast("已将当前选区装入右侧制卡浮层（自动携带块/标注锚点）");
    }
    if (act === "capture-quick-ai") {
      state.scene = "aigen";
      render();
      return showToast("已带着当前选区进入 AI 制卡可控面板");
    }
    if (act === "capture-save") {
      state.captureSavedCount += 1;
      render();
      return showToast("已保存闪卡并自动记录原文块级出处，继续阅读不中断");
    }

    if (act === "jump-src") {
      state.jumpSource = val;
      state.jumpedView = false;
      return render();
    }
    if (act === "jump-flip") {
      state.jumpFlipped = true;
      return render();
    }
    if (act === "jump-toggle-drawer") {
      state.jumpDrawerOpen = !state.jumpDrawerOpen;
      return render();
    }
    if (act === "jump-open") {
      state.jumpedView = true;
      return render();
    }
    if (act === "jump-return") {
      state.jumpedView = false;
      render();
      return showToast("已返回复习队列第 6 / 18 张");
    }

    if (act === "lab-tab") {
      state.cardLabTab = val;
      return render();
    }
    if (act === "cloze-mode") {
      state.clozeMode = val;
      return render();
    }
    if (act === "cloze-group") {
      state.activeClozeGroup = Number(val);
      state.clozeFlipped = false;
      return render();
    }
    if (act === "cloze-flip") {
      state.clozeFlipped = !state.clozeFlipped;
      return render();
    }
    if (act === "toggle-bury-siblings") {
      state.burySiblings = !state.burySiblings;
      return render();
    }
    if (act === "rev-dir") {
      state.revDirection = val;
      state.revFlipped = false;
      return render();
    }
    if (act === "rev-flip") {
      state.revFlipped = !state.revFlipped;
      return render();
    }
    if (act === "tts-toggle") {
      state.ttsPlaying = !state.ttsPlaying;
      render();
      if (state.ttsPlaying) showToast(`正在以 ${state.ttsRate} 朗读卡面（快捷键 R 重播）`);
      return;
    }
    if (act === "tts-auto-front") {
      state.ttsAutoFront = !state.ttsAutoFront;
      return render();
    }
    if (act === "tts-auto-back") {
      state.ttsAutoBack = !state.ttsAutoBack;
      return render();
    }
    if (act === "tts-rate") {
      state.ttsRate = val;
      return render();
    }
    if (act === "tts-engine") {
      state.ttsEngine = state.ttsEngine === "plugin" ? "system" : "plugin";
      return render();
    }

    if (act === "ai-gran") {
      state.aiGranularity = val;
      return render();
    }
    if (act === "ai-type-toggle") {
      state.aiTypes = state.aiTypes.includes(val)
        ? state.aiTypes.filter(x => x !== val)
        : [...state.aiTypes, val];
      return render();
    }
    if (act === "ai-dedup-toggle") {
      state.aiDedupOn = !state.aiDedupOn;
      return render();
    }
    if (act === "ai-res") {
      const c = state.aiCandidates.find(x => x.id === el.dataset.id);
      if (c) c.resolution = val;
      return render();
    }
    if (act === "ai-toggle-diff") {
      const c = state.aiCandidates.find(x => x.id === el.dataset.id);
      if (c) c.expanded = !c.expanded;
      return render();
    }
    if (act === "ai-keep-new") {
      state.aiCandidates.forEach(c => {
        c.resolution = c.status === "new" ? "add" : "skip";
      });
      render();
      return showToast("已仅保留全新知识点，自动跳过全部相似与重复卡");
    }

    if (act === "diag-toggle-tools") {
      state.diagToolsExpanded = !state.diagToolsExpanded;
      return render();
    }
    if (act === "diag-drill") {
      return showToast("已启动「虚拟内存高频错题专练」（8 张 · 不改排期）");
    }
    if (act === "diag-ask-split") {
      state.diagManageStatus = "pending";
      return render();
    }
    if (act === "diag-manage-approve") {
      state.diagManageStatus = "applied";
      render();
      return showToast("已拆分为 3 张原子闪卡，并暂停原易忘卡");
    }
    if (act === "diag-manage-reset") {
      state.diagManageStatus = "idle";
      return render();
    }

    if (act === "mob-cloze") {
      state.mobClozeRevealed = !state.mobClozeRevealed;
      return render();
    }
    if (act === "mob-tts") {
      state.mobTtsPlaying = !state.mobTtsPlaying;
      return render();
    }
    if (act === "mob-dedup") {
      state.mobDedupMode = val;
      return render();
    }
  });

  document.addEventListener("keydown", e => {
    if (e.target.matches("input,textarea")) return;
    if (state.scene === "cloze" && e.key.toLowerCase() === "r") {
      state.ttsPlaying = !state.ttsPlaying;
      render();
      if (state.ttsPlaying) showToast(`快捷键 R：正在以 ${state.ttsRate} 朗读卡面`);
    }
  });

  render();
})();
