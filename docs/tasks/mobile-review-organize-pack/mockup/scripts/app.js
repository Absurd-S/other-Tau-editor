/* 交互原型工作台主控：手机/平板切换、场景切换、平板左导航条 AppRail、主题/版本切换与键盘快捷键 */
(function (global) {
  var HANDLERS = {
    walk: global.TauSceneWalk,
    "public-share": global.TauScenePublicShare,
    batch: global.TauSceneBatch,
  };

  var app = {
    sceneId: "walk",
    substate: "walk-h",
    device: "phone",
    build: "full",
    mode: "light",
    state: global.TauMockData.createInitialState(),
    toastTimer: null,
  };

  var elSceneNav = document.getElementById("sceneNav");
  var elSubstateNav = document.getElementById("substateNav");
  var elBrief = document.getElementById("sceneBrief");
  var elScreen = document.getElementById("phoneScreen");
  var elSheetHost = document.getElementById("phoneSheetHost");
  var elToastHost = document.getElementById("phoneToastHost");
  var elSpec = document.getElementById("specPanel");
  var elThemeLabel = document.getElementById("themeLabel");
  var elSbTime = document.getElementById("sbTime");
  var elSbIcons = document.getElementById("sbIcons");
  var elStatusbar = document.getElementById("phoneStatusbar");

  function currentSceneMeta() {
    return (
      global.TauMockData.SCENES.find(function (s) {
        return s.id === app.sceneId;
      }) || global.TauMockData.SCENES[0]
    );
  }

  function showToast(text) {
    if (app.toastTimer) clearTimeout(app.toastTimer);
    elToastHost.innerHTML =
      '<div class="m-toast">' +
      String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") +
      "</div>";
    app.toastTimer = setTimeout(function () {
      elToastHost.innerHTML = "";
    }, 2400);
  }

  function openSheet(html) {
    elSheetHost.innerHTML = html;
    elSheetHost.classList.add("open");
  }

  function closeSheet() {
    elSheetHost.innerHTML = "";
    elSheetHost.classList.remove("open");
  }

  function renderPhoneDock(activeTab) {
    var icon = global.TauIcons.render;
    var isIos = app.build === "ios-no-ai";
    var fabIcon = isIos ? icon("plus", 22) : icon("sparkles", 21);
    var tabs = [
      { id: "today", label: "今天", ic: "home" },
      { id: "cards", label: "卡片", ic: "stack" },
      { id: "fab" },
      { id: "schedule", label: "日程", ic: "calendar" },
      { id: "me", label: "我的", ic: "user" },
    ];
    return (
      '<nav class="m-dock" aria-label="底部导航"><div class="m-dock-inner">' +
      tabs
        .map(function (t) {
          if (t.id === "fab") {
            return (
              '<div class="m-dock-center"><button type="button" class="m-dock-fab" data-action="dock-fab">' +
              fabIcon +
              "</button></div>"
            );
          }
          return (
            '<button type="button" class="m-dock-tab' +
            (activeTab === t.id ? " active" : "") +
            '" data-action="dock-tab" data-tab="' +
            t.id +
            '">' +
            icon(t.ic, 19) +
            "<span>" +
            t.label +
            "</span></button>"
          );
        })
        .join("") +
      "</div></nav>"
    );
  }

  function resolveRailActive() {
    if (app.sceneId === "walk") {
      return app.substate === "home" ? "today" : "walk";
    }
    if (app.sceneId === "public-share") {
      return app.substate === "settings" ? "me" : "share";
    }
    if (app.sceneId === "batch") {
      return app.substate === "articles-select" ? "articles" : "cards";
    }
    return "today";
  }

  function renderTabletRail() {
    var icon = global.TauIcons.render;
    var isIos = app.build === "ios-no-ai";
    var active = resolveRailActive();
    var hasPending = app.state.publicShare.pendingPairings.length > 0;
    var primaryTabs = [
      { id: "today", label: "今天", ic: "home" },
      { id: "cards", label: "卡片", ic: "stack" },
      { id: "diary", label: "日记", ic: "bookOpen" },
      { id: "me", label: "我的", ic: "user" },
    ];
    var pinnedShortcuts = [
      { id: "walk", label: "漫步", ic: "footprints" },
      { id: "articles", label: "文章", ic: "fileText" },
      { id: "share", label: "分享", ic: "globe", dot: hasPending },
    ];
    return (
      '<nav class="t-rail" aria-label="平板左侧导航条">' +
      '<button type="button" class="t-rail-fab" data-action="dock-fab" title="' +
      (isIos ? "新建闪念卡片" : "新建或唤起 AI") +
      '">' +
      icon(isIos ? "plus" : "sparkles", 21) +
      "</button>" +
      primaryTabs
        .map(function (t) {
          return (
            '<button type="button" class="t-rail-btn' +
            (active === t.id ? " active" : "") +
            '" data-action="rail-nav" data-target="' +
            t.id +
            '">' +
            icon(t.ic, 19) +
            "<span>" +
            t.label +
            "</span></button>"
          );
        })
        .join("") +
      '<div class="t-rail-sep"></div>' +
      pinnedShortcuts
        .map(function (t) {
          return (
            '<button type="button" class="t-rail-btn' +
            (active === t.id ? " active" : "") +
            '" data-action="rail-nav" data-target="' +
            t.id +
            '">' +
            (t.dot ? '<span class="t-rail-dot" aria-hidden="true"></span>' : "") +
            icon(t.ic, 18) +
            "<span>" +
            t.label +
            "</span></button>"
          );
        })
        .join("") +
      '<div class="t-rail-spacer"></div>' +
      '<button type="button" class="t-rail-btn" data-action="toast" data-msg="打开全局搜索">' +
      icon("search", 18) +
      "<span>搜索</span></button></nav>"
    );
  }

  function buildCtx() {
    return {
      sceneId: app.sceneId,
      substate: app.substate,
      device: app.device,
      build: app.build,
      mode: app.mode,
      state: app.state,
      render: render,
      renderPhoneDock: renderPhoneDock,
      openSheet: openSheet,
      closeSheet: closeSheet,
      showToast: showToast,
      setSubstate: function (nextSub) {
        app.substate = nextSub;
        closeSheet();
        render();
      },
      setScene: function (nextScene, nextSub) {
        app.sceneId = nextScene;
        var meta = currentSceneMeta();
        app.substate = nextSub || meta.substates[0].id;
        closeSheet();
        render();
      },
    };
  }

  function renderWorkbenchNav() {
    var scenes = global.TauMockData.SCENES;
    elSceneNav.innerHTML = scenes
      .map(function (s) {
        return (
          '<button type="button" class="wb-pill' +
          (s.id === app.sceneId ? " active" : "") +
          '" data-scene="' +
          s.id +
          '">' +
          s.label +
          "</button>"
        );
      })
      .join("");

    var cur = currentSceneMeta();
    elSubstateNav.innerHTML = cur.substates
      .map(function (st) {
        return (
          '<button type="button" class="wb-pill' +
          (st.id === app.substate ? " active" : "") +
          '" data-substate="' +
          st.id +
          '">' +
          st.label +
          "</button>"
        );
      })
      .join("");

    elBrief.innerHTML = "<span>" + cur.brief + "</span>";
    elSbTime.textContent = app.device === "tablet" ? "09:41  12月12日 周六" : "09:41";
    elSbIcons.textContent = app.device === "tablet" ? "Wi-Fi · 92%" : "5G · 92%";
    var isFullPaperWalk = app.sceneId === "walk" && app.substate !== "home";
    elStatusbar.classList.toggle("surface-top", isFullPaperWalk);
  }

  function render(opts) {
    renderWorkbenchNav();
    var ctx = buildCtx();
    var handler = HANDLERS[app.sceneId];
    var sceneHtml = handler.render(ctx);

    if (app.device === "tablet") {
      elScreen.innerHTML = renderTabletRail() + '<div class="t-main-area">' + sceneHtml + "</div>";
    } else {
      elScreen.innerHTML = sceneHtml;
    }
    elSpec.innerHTML = handler.renderSpec(ctx);

    if (opts && opts.preserveFocus) {
      var inputEl = elScreen.querySelector(opts.preserveFocus);
      if (inputEl) {
        inputEl.focus();
        if (typeof inputEl.selectionStart === "number") {
          var len = inputEl.value.length;
          inputEl.setSelectionRange(len, len);
        }
      }
    }

    if (handler.afterRender && !(opts && opts.skipAfter)) {
      handler.afterRender(ctx);
    }
  }

  elSceneNav.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-scene]");
    if (!btn) return;
    app.sceneId = btn.getAttribute("data-scene");
    app.substate = currentSceneMeta().substates[0].id;
    closeSheet();
    render();
  });

  elSubstateNav.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-substate]");
    if (!btn) return;
    app.substate = btn.getAttribute("data-substate");
    if (app.sceneId === "batch" && app.substate === "articles-select") {
      app.state.batch.articlesIdle = false;
    }
    closeSheet();
    render();
  });

  document.querySelectorAll("[data-device]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      app.device = btn.getAttribute("data-device");
      document.documentElement.setAttribute("data-device", app.device);
      document.querySelectorAll("[data-device]").forEach(function (b) {
        var active = b.getAttribute("data-device") === app.device;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      var isSwipe = app.substate === "walk-h" || app.substate === "walk-v";
      render({ skipAfter: !isSwipe });
    });
  });

  document.querySelectorAll("[data-build]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      app.build = btn.getAttribute("data-build");
      document.documentElement.setAttribute("data-build", app.build);
      document.querySelectorAll("[data-build]").forEach(function (b) {
        var active = b.getAttribute("data-build") === app.build;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      var isSwipe = app.substate === "walk-h" || app.substate === "walk-v";
      render({ skipAfter: !isSwipe });
    });
  });

  document.getElementById("themeToggle").addEventListener("click", function () {
    app.mode = app.mode === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-mode", app.mode);
    elThemeLabel.textContent = app.mode === "light" ? "深色" : "浅色";
  });

  document.getElementById("resetBtn").addEventListener("click", function () {
    app.state = global.TauMockData.createInitialState();
    closeSheet();
    showToast("已重置全部演示状态");
    render();
  });

  function handleDelegatedClick(e) {
    var stop = e.target.closest("[data-stop]");
    var actionEl = e.target.closest("[data-action]");
    if (!actionEl) return;
    var action = actionEl.getAttribute("data-action");
    if (action === "sheet-close") {
      if (stop && actionEl.classList.contains("m-sheet-backdrop")) return;
      closeSheet();
      if (app.sceneId === "walk" && app.substate === "prefs") {
        app.substate = "walk-h";
        render();
      } else if (app.sceneId === "public-share" && app.substate === "devices") {
        app.substate = "manage";
        render();
      } else if (app.sceneId === "batch" && app.substate === "batch-tags") {
        app.substate = "cards-select";
        render({ skipAfter: true });
      }
      return;
    }
    if (action === "toast") {
      showToast(actionEl.getAttribute("data-msg") || "");
      return;
    }
    if (action === "dock-fab") {
      showToast(
        app.build === "ios-no-ai"
          ? "iOS 无 AI 版：直接新建闪念卡片"
          : "完整版：唤起 AI 助手或快捷新建"
      );
      return;
    }
    if (action === "dock-tab") {
      var tab = actionEl.getAttribute("data-tab");
      if (tab === "today") buildCtx().setScene("walk", "home");
      else if (tab === "cards") buildCtx().setScene("batch", "cards-idle");
      else if (tab === "me") buildCtx().setScene("public-share", "settings");
      else showToast("切换至「日程」Tab");
      return;
    }
    if (action === "rail-nav") {
      var target = actionEl.getAttribute("data-target");
      if (target === "today") buildCtx().setScene("walk", "home");
      else if (target === "cards") buildCtx().setScene("batch", "cards-idle");
      else if (target === "walk") buildCtx().setScene("walk", "walk-h");
      else if (target === "articles") {
        app.state.batch.articlesIdle = false;
        buildCtx().setScene("batch", "articles-select");
      } else if (target === "share") buildCtx().setScene("public-share", "manage");
      else if (target === "me") buildCtx().setScene("public-share", "settings");
      else showToast("切换至「日记」");
      return;
    }
    var handler = HANDLERS[app.sceneId];
    if (handler && handler.handleAction) {
      handler.handleAction(buildCtx(), action, actionEl);
    }
  }

  elScreen.addEventListener("click", handleDelegatedClick);
  elSheetHost.addEventListener("click", handleDelegatedClick);

  function handleDelegatedInput(e) {
    var inputEl = e.target.closest("[data-input]");
    if (!inputEl) return;
    var key = inputEl.getAttribute("data-input");
    var handler = HANDLERS[app.sceneId];
    if (handler && handler.handleInput) {
      handler.handleInput(buildCtx(), key, inputEl.value);
    }
  }

  elScreen.addEventListener("input", handleDelegatedInput);
  elSheetHost.addEventListener("input", handleDelegatedInput);

  document.addEventListener("keydown", function (e) {
    if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (elSheetHost.classList.contains("open")) {
      if (e.key === "Escape") {
        closeSheet();
      }
      return;
    }
    var handler = HANDLERS[app.sceneId];
    if (handler && handler.handleKey) {
      if (handler.handleKey(buildCtx(), e.key)) {
        e.preventDefault();
      }
    }
  });

  render();
})(window);
