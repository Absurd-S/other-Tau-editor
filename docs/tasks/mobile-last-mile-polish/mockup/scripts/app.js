/* 主控制器：场景切换、版本/主题切换、Toast 与右侧设计说明面板 */
(function () {
  var SCENES = [
    {
      id: "share-export",
      label: "1. 内容分享与导出",
      handler: window.SceneShare,
      brief:
        "卡片 / 文章 / 项目文档 ⋯ 菜单收口「分享与导出 ›」：本地离线即用（Markdown / .md 系统分享 / 4 样式长图导出）+ 单篇公开链接（share.taunote.app 快照与 6 位配对码）。",
      substates: [
        { id: "menu", label: "详情 ⋯ 菜单" },
        { id: "export-sheet", label: "分享导出 Sheet" },
        { id: "long-image", label: "长图预览与调节" },
        { id: "public-live", label: "已公开快照管理" },
        { id: "public-pair", label: "未配对 · 6 位配对码" },
      ],
      specs: {
        common: [
          "入口克制：把复制 Markdown、分享 .md、导出长图与公开链接统一收口进二级「分享与导出」BottomSheet，不拉长原有 ⋯ 菜单。",
          "长图预览全屏页对齐桌面 ContentExportModal：4 套内置纸面主题、边距三档、标题/日期/落款开关实时预览，底部仅 1 枚主实心按钮（系统分享）。",
          "单篇公开链接沿用 10 MB 空间额度、手动更新快照与 6 位设备配对码契约（可拆为第二阶段实现）。",
        ],
        tryIt: [
          "点击「分享与导出」",
          "在长图页切换 4 套纸面主题与边距",
          "点击「发布当前快照」→ 更新/取消分享",
          "点击「预览未配对态」模拟配对",
        ],
        ios: "iOS 非满血版（MOBILE_AI_ENABLED=false）：本地导出与公开分享 100% 完整可用；仅文章顶栏右上角 ✦（就近问 AI）静默隐藏。",
      },
    },
    {
      id: "cards-pin-sort",
      label: "2. 卡片置顶与排序",
      handler: window.SceneCards,
      brief:
        "补齐卡片置顶与桌面同口径 4 项排序（最近创建 / 最近编辑 / 字数最多 / 连接最多）；置顶卡片在任意排序下始终排在最前。",
      substates: [
        { id: "library", label: "卡片库（置顶 + 排序）" },
        { id: "sort-sheet", label: "排序 ActionSheet" },
        { id: "longpress", label: "列表长按快捷菜单" },
        { id: "detail-pin", label: "详情页 ⋯ 置顶" },
      ],
      specs: {
        common: [
          "排序入口直接收进标题下方元信息行（如「5 张卡片 · 最近创建 ▾」），与右侧「搜索 / 新建」按钮保持两层清爽结构，不额外增行也不挤占标签条；非默认排序切为柔和强调色。",
          "卡片列表保持常态零占位（不在每张卡堆操作按钮）；置顶卡仅在时间行左侧挂一颗轻柔置顶微标，支持长按卡片或详情 ⋯ 切换置顶。",
          "零 SQL Schema 变更：直接复用 SQLite 既有的 cards.is_top 字段与排序索引。",
        ],
        tryIt: [
          "点击「最近创建 ▾」切换字数/连接排序",
          "点击任意卡片上的「模拟长按」置顶/取消置顶",
          "点开卡片详情在 ⋯ 中切换置顶",
        ],
        ios: "iOS 非满血版体验 100% 一致；底栏中央主按钮自动切换回 ＋（完整版为 ✦）。",
      },
    },
    {
      id: "pomodoro-bind",
      label: "3. 番茄钟绑定待办/日程",
      handler: window.ScenePomodoro,
      brief:
        "打通待办详情、日程详情、番茄主页与沉浸页的双向绑定；专注记录写入 bound_todo_id / bound_event_id，同步到桌面自动汇入日历专注条。",
      substates: [
        { id: "todo-start", label: "待办详情 · 开始专注" },
        { id: "event-rebind", label: "日程详情 · 改绑当前专注" },
        { id: "pomo-bind", label: "番茄页 · 专注于…抽屉" },
        { id: "focus-bound", label: "沉浸页 · 绑定胶囊" },
        { id: "focus-done", label: "完成态 · 顺手勾待办" },
      ],
      specs: {
        common: [
          "域外入口三态对齐桌面 FocusStartButton：无活动会话弹预设菜单（不替用户盲选）、进行中绑定别项显示「关联当前专注」、已绑本项显示实时计时胶囊直达沉浸页。",
          "番茄主页预设上方新增「专注于…」选择条，打开 BindTargetSheet 支持搜索今日日程与未完成待办。",
          "沉浸页环下方展示可点按绑定胶囊随时切换；绑定待办自然完成时，庆祝页提供轻动作「顺手标记该待办完成」（不自动勾选防误操作）。",
        ],
        tryIt: [
          "在待办页点「开始专注」选预设启动",
          "在日程页点「关联当前专注」改绑",
          "在沉浸页点底部胶囊切换绑定或「模拟倒计时完成」",
        ],
        ios: "iOS 非满血版体验 100% 一致，纯本地计时与 SQLite 绑定，无 AI 依赖。",
      },
    },
    {
      id: "context-links",
      label: "4. 脉络跨实体直达与死链修复",
      handler: window.SceneContext,
      brief:
        "补齐脉络浮层跳转日记片段、闪卡、关联日程与 AI 对话（仅完整版）；修复桌面专属/已删条目误显右箭头、点击关抽屉却无响应的死链。",
      substates: [
        { id: "sheet", label: "脉络浮层全景" },
        { id: "jump-diary", label: "直达日记片段" },
        { id: "jump-flashcard", label: "直达衍生闪卡" },
        { id: "desktop-preview", label: "PDF 标注原位预览" },
        { id: "jump-chat", label: "直达来源 AI 对话" },
      ],
      specs: {
        common: [
          "直接复用 entity_context.rs 已有查询，补通 diary-moment → contentDetail、flashcard → flashcardCardEdit、calendar-event → calendarEventDetail 与 chat-session → aiChat。",
          "统一 canOpenContextNode 判定：桌面专属材料（PDF 标注、剪藏、Notebook 等）和已删条目不再显示伪右箭头，避免点击后抽屉关闭却毫无反馈。",
          "带摘录文本或外链的桌面专属材料点击后在当前脉络抽屉内原位展开轻摘录预览，支持一键打开外链。",
        ],
        tryIt: [
          "点击「日记 / 闪卡 / 日程 / 对话」体验真实跳转",
          "点击「PDF 标注」或「剪藏」原位展开摘录",
          "切换顶部「iOS 非满血版」观察对话来源行自动降级只读",
        ],
        ios: "切到「iOS 非满血版」可见：来源中的「对话（chat-session）」自动去掉右箭头、显示「仅来源记录」且不可跳转，编译期零引入 aiChat；日记、闪卡、待办、日程跳转均 100% 可用。",
      },
    },
  ];

  var root = document.documentElement;
  var sceneNavEl = document.getElementById("sceneNav");
  var substateNavEl = document.getElementById("substateNav");
  var briefEl = document.getElementById("sceneBrief");
  var screenEl = document.getElementById("phoneScreen");
  var sheetHostEl = document.getElementById("phoneSheetHost");
  var statusbarEl = document.getElementById("phoneStatusbar");
  var toastHostEl = document.getElementById("phoneToastHost");
  var specPanelEl = document.getElementById("specPanel");
  var themeToggleEl = document.getElementById("themeToggle");
  var themeLabelEl = document.getElementById("themeLabel");
  var resetBtnEl = document.getElementById("resetBtn");

  var appState = {
    sceneId: SCENES[0].id,
    substateId: SCENES[0].substates[0].id,
    build: "full",
    mode: "light",
    sceneStates: {},
  };

  SCENES.forEach(function (sc) {
    appState.sceneStates[sc.id] = sc.handler.createState();
  });

  function currentScene() {
    return (
      SCENES.find(function (s) {
        return s.id === appState.sceneId;
      }) || SCENES[0]
    );
  }

  var toastTimer = null;
  function showToast(text) {
    toastHostEl.innerHTML = '<div class="m-toast">' + window.MockData.esc(text) + "</div>";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastHostEl.innerHTML = "";
    }, 2400);
  }

  function makeCtx() {
    return {
      build: appState.build,
      mode: appState.mode,
      toast: showToast,
      syncSubstate: function (subId) {
        appState.substateId = subId;
      },
    };
  }

  function renderNav() {
    sceneNavEl.innerHTML = SCENES.map(function (sc) {
      return (
        '<button type="button" class="wb-pill ' +
        (sc.id === appState.sceneId ? "active" : "") +
        '" data-wb-scene="' +
        sc.id +
        '">' +
        sc.label +
        "</button>"
      );
    }).join("");

    var sc = currentScene();
    substateNavEl.innerHTML = sc.substates
      .map(function (sub) {
        return (
          '<button type="button" class="wb-pill ' +
          (sub.id === appState.substateId ? "active" : "") +
          '" data-wb-sub="' +
          sub.id +
          '">' +
          sub.label +
          "</button>"
        );
      })
      .join("");

    briefEl.innerHTML =
      "<div><strong>" +
      sc.label +
      "</strong>：" +
      sc.brief +
      "</div>" +
      '<div style="font-size:11.5px;color:var(--tau-ink-3);">屏幕内控件均可直接点按交互</div>';
  }

  function renderSpecs() {
    var sc = currentScene();
    var isFull = appState.build === "full";
    specPanelEl.innerHTML =
      '<div class="spec-card">' +
      "<h3>交互与设计要点</h3>" +
      '<ul class="spec-list">' +
      sc.specs.common
        .map(function (line) {
          return "<li>" + line + "</li>";
        })
        .join("") +
      "</ul>" +
      "</div>" +
      '<div class="spec-card">' +
      "<h3>可交互验证路径</h3>" +
      '<div class="spec-try">' +
      sc.specs.tryIt
        .map(function (tip) {
          return '<span class="spec-try-chip">' + tip + "</span>";
        })
        .join("") +
      "</div>" +
      "</div>" +
      '<div class="spec-card">' +
      '<span class="spec-badge ' +
      (isFull ? "full" : "ios") +
      '">' +
      (isFull ? "当前预览：完整版（含 AI）" : "当前预览：iOS 非满血版（无 AI）") +
      "</span>" +
      "<h3>版本隔离与兼容边界</h3>" +
      '<p style="margin:0;font-size:12.5px;color:var(--tau-ink-2);line-height:1.6;">' +
      sc.specs.ios +
      "</p>" +
      "</div>";
  }

  function render() {
    var sc = currentScene();
    var st = appState.sceneStates[sc.id];
    var out = sc.handler.render(st, makeCtx());

    statusbarEl.classList.toggle("surface-top", Boolean(out.surfaceTop));
    screenEl.innerHTML = out.screenHtml;
    sheetHostEl.innerHTML = out.sheetHtml || "";
    sheetHostEl.classList.toggle("open", Boolean(out.sheetHtml));

    renderNav();
    renderSpecs();
  }

  function switchScene(sceneId) {
    appState.sceneId = sceneId;
    var sc = currentScene();
    appState.substateId = sc.substates[0].id;
    sc.handler.applySubstate(appState.sceneStates[sc.id], appState.substateId, makeCtx());
    render();
  }

  function switchSubstate(subId) {
    var sc = currentScene();
    appState.substateId = subId;
    sc.handler.applySubstate(appState.sceneStates[sc.id], subId, makeCtx());
    render();
  }

  /* 工作台顶部控制事件 */
  document.addEventListener("click", function (ev) {
    var wbScene = ev.target.closest("[data-wb-scene]");
    if (wbScene) {
      switchScene(wbScene.dataset.wbScene);
      return;
    }
    var wbSub = ev.target.closest("[data-wb-sub]");
    if (wbSub) {
      switchSubstate(wbSub.dataset.wbSub);
      return;
    }
    var buildBtn = ev.target.closest("[data-build]");
    if (buildBtn && buildBtn.classList.contains("seg-btn")) {
      appState.build = buildBtn.dataset.build;
      root.setAttribute("data-build", appState.build);
      document.querySelectorAll(".seg-btn[data-build]").forEach(function (b) {
        var active = b.dataset.build === appState.build;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      render();
      return;
    }

    /* 手机内部事件委托 */
    var inPhone = ev.target.closest("#phoneFrame");
    if (!inPhone) return;
    var actionEl = ev.target.closest("[data-action]");
    if (!actionEl) return;
    if (actionEl.classList.contains("m-sheet-backdrop") && ev.target.closest("[data-stop]")) return;

    var action = actionEl.dataset.action;
    if (action === "toast") {
      showToast(actionEl.dataset.msg || "已触发");
      return;
    }
    if (action === "noop-back") {
      showToast("返回上一页（路由退栈）");
      return;
    }

    var sc = currentScene();
    var handled = sc.handler.onAction(action, actionEl, appState.sceneStates[sc.id], makeCtx());
    if (handled) render();
  });

  document.addEventListener("input", function (ev) {
    var inputEl = ev.target.closest("[data-input]");
    if (!inputEl) return;
    var sc = currentScene();
    if (typeof sc.handler.onInput === "function") {
      var start = inputEl.selectionStart;
      var handled = sc.handler.onInput(
        inputEl.dataset.input,
        inputEl.value,
        appState.sceneStates[sc.id]
      );
      if (handled) {
        render();
        var nextInput = document.querySelector('[data-input="' + inputEl.dataset.input + '"]');
        if (nextInput) {
          nextInput.focus();
          if (typeof start === "number") nextInput.setSelectionRange(start, start);
        }
      }
    }
  });

  themeToggleEl.addEventListener("click", function () {
    appState.mode = appState.mode === "light" ? "dark" : "light";
    root.setAttribute("data-mode", appState.mode);
    themeLabelEl.textContent = appState.mode === "light" ? "深色主题" : "浅色主题";
  });

  resetBtnEl.addEventListener("click", function () {
    var sc = currentScene();
    appState.sceneStates[sc.id] = sc.handler.createState();
    appState.substateId = sc.substates[0].id;
    sc.handler.applySubstate(appState.sceneStates[sc.id], appState.substateId, makeCtx());
    render();
    showToast("已重置当前场景状态");
  });

  /* 首次渲染 */
  switchScene(SCENES[0].id);
})();
