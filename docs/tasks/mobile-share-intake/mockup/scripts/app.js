(function () {
  var DATA = window.SHARE_DATA;

  var state = {
    sceneId: "text",
    step: "intake", // "os" | "ios-ext" | "intake" | "result"
    platform: "android", // "android" | "ios"
    aiEnabled: true,
    mode: "light",
    fileSubMode: "generic", // "generic" | "markdown"
    edgeMode: "ios-ext", // "ios-ext" | "oversized" | "no-db"
    dest: "card",
    text: "",
    note: "",
    todoTitle: "",
    todoGroup: "收件箱",
    todoDue: "今天",
    articleTitle: "",
    selectedTags: [],
    images: [],
    files: [],
    savedVia: "",
  };

  function currentScene() {
    for (var i = 0; i < DATA.SCENES.length; i += 1) {
      if (DATA.SCENES[i].id === state.sceneId) return DATA.SCENES[i];
    }
    return DATA.SCENES[0];
  }

  function hydrateScene(scene, initialStep) {
    var p = scene.payload;
    state.dest = scene.defaultDest;
    state.text = p.text || "";
    state.note = p.note || "";
    state.articleTitle = p.title || "";
    state.todoTitle =
      p.kind === "url"
        ? "稍后阅读：" + p.title
        : p.kind === "text"
          ? p.text.slice(0, 26) + "…"
          : p.title || "处理外部分享";
    state.selectedTags = (p.suggestedTags || []).slice();
    state.images = (p.images || []).slice();
    if (p.kind === "files") {
      state.files = (p.files || []).slice();
    } else if (p.kind === "edge") {
      state.files = (p.oversizedFiles || []).slice();
    } else {
      state.files = [];
    }
    state.savedVia = "";
    if (initialStep) {
      state.step = initialStep;
    } else if (scene.id === "edge" && state.edgeMode === "ios-ext") {
      state.platform = "ios";
      state.step = "ios-ext";
    } else {
      state.step = "intake";
    }
  }

  function renderTabs() {
    var el = document.getElementById("scene-tabs");
    el.innerHTML = DATA.SCENES.map(function (sc) {
      return (
        '<button type="button" class="scene-tab ' +
        (sc.id === state.sceneId ? "active" : "") +
        '" data-scene="' +
        sc.id +
        '">' +
        sc.tab +
        "</button>"
      );
    }).join("");
  }

  function renderFlowSteps() {
    var el = document.getElementById("flow-steps");
    var isIosExt = state.sceneId === "edge" && state.edgeMode === "ios-ext";
    var steps = isIosExt
      ? [
          { id: "os", label: "1. 系统分享(OS)" },
          { id: "ios-ext", label: "2. iOS 扩展卡" },
          { id: "intake", label: "3. Tau 保存弹窗" },
          { id: "result", label: "4. 已保存" },
        ]
      : [
          { id: "os", label: "1. 系统分享(OS)" },
          { id: "intake", label: "2. Tau 保存弹窗" },
          { id: "result", label: "3. 已保存" },
        ];
    el.innerHTML = steps
      .map(function (st) {
        return (
          '<button type="button" class="flow-step ' +
          (state.step === st.id ? "active" : "") +
          '" data-act="go-step" data-step="' +
          st.id +
          '">' +
          st.label +
          "</button>"
        );
      })
      .join("");
  }

  function renderPhone() {
    var scene = currentScene();
    var screen = document.getElementById("phone-screen");
    if (state.step === "os") {
      screen.innerHTML = window.SHARE_RENDER_OS.renderOsShareSheet(scene, state);
    } else if (state.step === "ios-ext") {
      screen.innerHTML = window.SHARE_RENDER_OS.renderIosExtensionCard(scene, state);
    } else if (state.step === "result") {
      screen.innerHTML = window.SHARE_RENDER_RESULT.renderSavedView(scene, state);
    } else {
      screen.innerHTML = window.SHARE_RENDER_INTAKE.renderIntakeSheet(scene, state);
    }
  }

  function renderSpecPanel() {
    var scene = currentScene();
    var el = document.getElementById("spec-panel");
    var subControls = "";

    if (scene.id === "files") {
      subControls =
        '<div class="spec-quick-actions">' +
        '<button type="button" class="spec-btn ' +
        (state.fileSubMode === "generic" ? "active" : "") +
        '" data-act="set-file-mode" data-mode="generic">通用文件（PDF + 音频）</button>' +
        '<button type="button" class="spec-btn ' +
        (state.fileSubMode === "markdown" ? "active" : "") +
        '" data-act="set-file-mode" data-mode="markdown">单篇 .md 分流预览页</button>' +
        "</div>";
    } else if (scene.id === "edge") {
      subControls =
        '<div class="spec-quick-actions">' +
        '<button type="button" class="spec-btn ' +
        (state.edgeMode === "ios-ext" ? "active" : "") +
        '" data-act="set-edge-mode" data-mode="ios-ext">iOS 原位轻扩展卡</button>' +
        '<button type="button" class="spec-btn ' +
        (state.edgeMode === "oversized" ? "active" : "") +
        '" data-act="set-edge-mode" data-mode="oversized">部分文件超限（50 MB）</button>' +
        '<button type="button" class="spec-btn ' +
        (state.edgeMode === "no-db" ? "active" : "") +
        '" data-act="set-edge-mode" data-mode="no-db">冷启动尚未建库暂存</button>' +
        "</div>";
    }

    el.innerHTML =
      '<div class="spec-card">' +
      '<span class="spec-eyebrow">' +
      scene.spec.eyebrow +
      "</span>" +
      "<h2>" +
      scene.spec.title +
      "</h2>" +
      "<p>" +
      scene.spec.summary +
      "</p>" +
      subControls +
      '<ul class="spec-list">' +
      scene.spec.bullets
        .map(function (b) {
          return '<li><span class="spec-dot"></span><span>' + b + "</span></li>";
        })
        .join("") +
      "</ul>" +
      "</div>" +
      '<div class="spec-card">' +
      '<span class="spec-eyebrow">双端机制与非满血边界</span>' +
      '<div class="spec-compare">' +
      '<div class="spec-compare-row">' +
      '<div class="spec-compare-title">Android · ACTION_SEND / ACTION_SEND_MULTIPLE</div>' +
      '<div class="spec-compare-desc">MainActivity 接收文本/单多图/文件流并拷入 cacheDir/incoming-share，Rust 经 JNI 一次性取走，在当前页上方弹「收入 Tau」Sheet。</div>' +
      "</div>" +
      '<div class="spec-compare-row">' +
      '<div class="spec-compare-title">iOS · Share Extension + App Group</div>' +
      '<div class="spec-compare-desc">轻量原生扩展不启动 WebView（&lt;15 MB 内存），支持扩展内「直接存卡片」进 App Group 队列，或点「在 Tau 中整理」经 URL Scheme 拉起主 App Sheet。</div>' +
      "</div>" +
      '<div class="spec-compare-row">' +
      '<div class="spec-compare-title">iOS 非满血版（MOBILE_AI_ENABLED = false）</div>' +
      '<div class="spec-compare-desc">当前状态：<b>' +
      (state.aiEnabled
        ? "满血版（显示 AI 整理/识图入口）"
        : "iOS 非满血（已彻底隐藏所有 AI 入口）") +
      "</b>。卡片 / 日记 / 待办 / 文章与 .md 导入在两版均 100% 可用。</div>" +
      "</div>" +
      "</div>" +
      "</div>";
  }

  function renderAll() {
    document.documentElement.setAttribute("data-mode", state.mode);
    document.getElementById("mode-toggle").textContent =
      state.mode === "light" ? "暖纸浅色" : "深色模式";

    document.querySelectorAll("#platform-switch .seg-btn").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-platform") === state.platform);
    });
    document.querySelectorAll("#ai-switch .seg-btn").forEach(function (btn) {
      btn.classList.toggle("active", (btn.getAttribute("data-ai") === "1") === state.aiEnabled);
    });

    renderTabs();
    renderFlowSteps();
    renderPhone();
    renderSpecPanel();
  }

  document.addEventListener("click", function (e) {
    var tab = e.target.closest("[data-scene]");
    if (tab) {
      state.sceneId = tab.getAttribute("data-scene");
      hydrateScene(currentScene());
      renderAll();
      return;
    }

    var platBtn = e.target.closest("[data-platform]");
    if (platBtn) {
      state.platform = platBtn.getAttribute("data-platform");
      if (state.platform === "ios" && state.step === "os") renderAll();
      else renderAll();
      return;
    }

    var aiBtn = e.target.closest("[data-ai]");
    if (aiBtn) {
      state.aiEnabled = aiBtn.getAttribute("data-ai") === "1";
      renderAll();
      return;
    }

    if (e.target.closest("#mode-toggle")) {
      state.mode = state.mode === "light" ? "dark" : "light";
      renderAll();
      return;
    }

    var actEl = e.target.closest("[data-act]");
    if (!actEl) return;
    var act = actEl.getAttribute("data-act");

    if (act === "go-step") {
      state.step = actEl.getAttribute("data-step");
      renderAll();
    } else if (act === "pick-tau") {
      if (state.platform === "ios" && state.sceneId === "edge" && state.edgeMode === "ios-ext") {
        state.step = "ios-ext";
      } else {
        state.step = "intake";
      }
      renderAll();
    } else if (act === "ios-handoff") {
      state.step = "intake";
      renderAll();
    } else if (act === "ios-quick-save") {
      state.dest = "card";
      state.savedVia = "ios-queue";
      state.step = "result";
      renderAll();
    } else if (act === "open-queued-in-tau") {
      state.dest = "card";
      state.savedVia = "ios-ingested";
      state.step = "result";
      renderAll();
    } else if (act === "set-dest") {
      state.dest = actEl.getAttribute("data-dest");
      renderAll();
    } else if (act === "toggle-tag") {
      var tag = actEl.getAttribute("data-tag");
      var idx = state.selectedTags.indexOf(tag);
      if (idx >= 0) state.selectedTags.splice(idx, 1);
      else state.selectedTags.push(tag);
      renderPhone();
    } else if (act === "set-todo-group") {
      state.todoGroup = actEl.getAttribute("data-value");
      renderPhone();
    } else if (act === "set-todo-due") {
      state.todoDue = actEl.getAttribute("data-value");
      renderPhone();
    } else if (act === "remove-img") {
      var id = actEl.getAttribute("data-id");
      state.images = state.images.filter(function (img) {
        return img.id !== id;
      });
      renderPhone();
    } else if (act === "remove-file") {
      var fid = actEl.getAttribute("data-id");
      state.files = state.files.filter(function (f) {
        return f.id !== fid;
      });
      renderPhone();
    } else if (act === "drop-oversized") {
      state.files = state.files.filter(function (f) {
        return !f.oversized;
      });
      renderPhone();
    } else if (act === "save-intake") {
      state.savedVia = "sheet";
      state.step = "result";
      renderAll();
    } else if (act === "save-md") {
      state.savedVia = "markdown";
      state.step = "result";
      renderAll();
    } else if (act === "handoff-ai") {
      state.savedVia = "ai";
      state.step = "result";
      renderAll();
    } else if (act === "set-file-mode") {
      state.fileSubMode = actEl.getAttribute("data-mode");
      state.step = "intake";
      renderAll();
    } else if (act === "set-edge-mode") {
      state.edgeMode = actEl.getAttribute("data-mode");
      if (state.edgeMode === "ios-ext") {
        state.platform = "ios";
        state.step = "ios-ext";
      } else {
        state.step = "intake";
      }
      renderAll();
    } else if (act === "finish-init-db") {
      state.edgeMode = "oversized";
      state.step = "intake";
      renderAll();
    }
  });

  document.addEventListener("input", function (e) {
    var field = e.target.getAttribute && e.target.getAttribute("data-field");
    if (!field) return;
    if (field === "text") state.text = e.target.value;
    else if (field === "note") state.note = e.target.value;
    else if (field === "todoTitle") state.todoTitle = e.target.value;
    else if (field === "articleTitle") state.articleTitle = e.target.value;
  });

  hydrateScene(currentScene(), "os");
  renderAll();
})();
