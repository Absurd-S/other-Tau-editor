/* 主控制器：场景切换、完整版 / iOS 非满血版切换、主题切换、抽屉与 Toast */
(function () {
  var ic = window.MockIcons;

  function makeAiDraft(kind) {
    if (kind === "diary") {
      return {
        date: "今天 · 2026-12-11",
        tags: ["开发复盘", "产品思考"],
        markdown:
          "今晚走查了移动端 0.12 核心补强方案，整体思路更清晰了：\n\n" +
          "- **标签筛选**按一级根标签派生主题 5 色柔彩，与日记页视觉统一\n" +
          "- **搜索页**补齐 180ms 即时防抖与单行类型计数，找资料顺手很多\n" +
          "- **AI 写笔记**补上写入前调整、退回重拟与写入后撤销，用起来才敢放心点允许",
      };
    }
    return {
      date: "今天 · 2026-12-11",
      tags: ["工作/移动端", "搜索"],
      markdown:
        "### 移动端搜索提效三要点\n\n" +
        "- **180ms 防抖保护 IME**：监听 `compositionstart/end`，中文组字期间不发无效查询\n" +
        "- **历史去噪**：仅按回车或点击搜索结果时记录历史，避免残词污染\n" +
        "- **单行类型计数**：直接复用后端 `types` 过滤并聚合命中数，零命中一键切回全部",
    };
  }

  var SCENES = [
    {
      id: "cards-tags",
      label: "1. 卡片标签筛选",
      brief:
        "卡片库内容区顶部增加柔彩层级标签筛选条与真实 BottomSheet 层级抽屉；选父标签自动匹配子标签。",
      substates: [
        { id: "default", label: "全部卡片" },
        { id: "parent", label: "选父标签 #工作" },
        { id: "child", label: "选子标签 #工作/架构" },
        { id: "untagged", label: "无标签" },
        { id: "sheet", label: "展开标签抽屉" },
      ],
      specs: {
        common: [
          "标签按一级根名确定性派生 @tau/themes 的 5 组柔彩 token（--tau-tag-1..5），筛选条、抽屉与卡片内颜色完全联动。",
          "标签抽屉采用真实 BottomSheet（30px 顶圆角、42×5px 抓手、居中标题、胶囊搜索框、同底色描边分组 + CheckBubble）。",
          "底栏与顶栏自动随版本变化：完整版底栏中央为 ✦，iOS 无 AI 版回归 ＋。",
        ],
        ios: "iOS 非满血版（MOBILE_AI_ENABLED=false）：标签筛选 100% 本地 SQLite 聚合可用；底栏中央保持 ＋ 新建菜单，顶栏右侧 ＋ 直接新建卡片。",
      },
    },
    {
      id: "articles-tags",
      label: "2. 文章标签筛选",
      brief: "文章列表与卡片库共用同一套柔彩层级标签筛选与抽屉；筛选态下保留置顶标识与命中篇数。",
      substates: [
        { id: "default", label: "全部文章" },
        { id: "filtered", label: "筛选 #工作/移动端" },
        { id: "untagged", label: "无标签" },
        { id: "sheet", label: "展开标签抽屉" },
      ],
      specs: {
        common: [
          "与卡片库复用 ContentTagFilterBar 与 ContentTagTreeSheet，交互与视觉完全统一。",
          "顶栏副标题实时反映筛选结果数量（如 #工作/移动端 · 2 篇）。",
          "文章编辑页增删标签返回后，列表标签计数自动刷新。",
        ],
        ios: "iOS 非满血版体验与完整版完全一致，无 AI 依赖。",
      },
    },
    {
      id: "search-filter",
      label: "3. 搜索类型筛选与即时检索",
      brief:
        "输入 180ms 防抖即时出结果（保护中文 IME 组字）、单行类型筛选条实时展示命中数，关键词暖纸高亮。",
      substates: [
        { id: "history", label: "空输入 / 历史" },
        { id: "instant", label: "即时检索「同步」" },
        { id: "typed", label: "限定类型「闪卡」" },
        { id: "empty-type", label: "该类型零命中" },
      ],
      specs: {
        common: [
          "复用后端 query_unified_search 的 types 过滤，并补充 typeCounts 实时计数。",
          "防抖中间态不写入搜索历史；仅按回车或点击搜索结果时记录历史。",
          "单类型零命中且总命中 > 0 时，空态直接提供「在全部结果中查看 N 条」。",
        ],
        ios: "iOS 非满血版同样走本地 FTS5 / LIKE 即时搜索；AI 专属插件实体已在运行时裁剪。",
      },
    },
    {
      id: "ai-note-tools",
      label: "4. AI 写卡片 / 日记工具",
      brief:
        "对齐真实 ToolTimeline / ApprovalCard / ResultCard / ToolDetailSheet；写入前支持查看全文与提意见让 AI 重拟，写入后支持直达详情、改标签与一键撤销。",
      substates: [
        { id: "card-pending", label: "卡片 · 审批预览" },
        { id: "card-preview", label: "查看全文 Sheet" },
        { id: "card-feedback", label: "提意见让 AI 修改" },
        { id: "card-revised", label: "AI 重拟第 2 轮" },
        { id: "card-done", label: "卡片 · 结果与撤销" },
        { id: "diary-pending", label: "日记 · 审批预览" },
        { id: "read-detail", label: "查询工具详情" },
      ],
      specs: {
        common: [
          "查看能力：时间线行点开真实 ToolDetailSheet（含折叠原始数据）；审批卡展示富文本渲染与「查看全文」；结果卡点「查看 ›」直达真实暖纸卡片/日记详情页。",
          "写入前纠正（让 AI 修改）：点「提意见修改」打开意见抽屉（快捷短语 + 同底色输入框），退回当前写入并将意见发给模型，由 AI 重拟新一轮草稿再确认，不暴露原始 Markdown。",
          "写入后纠正：结果卡提供「详情」「改标签」与一键「撤销写入」（删除刚写条目并切回划掉态，支持重新写入）。",
          "视觉规范：对齐 parts.tsx 与 preferences.md，输入框与预览块同纸面 surface 底色 + 1px var(--tau-line-1) 细描边，无凹槽深底。",
        ],
        ios: "切到「iOS 非满血版」可验证隔离边界：整套 aiChat 页面与工具由 pages.ai.disabled.ts 在编译期排除，底栏回归 ＋，零打包残留。",
      },
    },
    {
      id: "project-article-ref",
      label: "5. 修复项目文章引用打开",
      brief:
        "补齐项目详情对 refType === 'article' 的跳转与徽章，ActionSheet 与 StructureTreeSheet 1:1 还原真实移动端规范。",
      substates: [
        { id: "list", label: "项目节点列表" },
        { id: "article-open", label: "已打开引用文章" },
        { id: "tree", label: "StructureTreeSheet" },
        { id: "menu", label: "ActionSheet 菜单" },
        { id: "article-missing", label: "原文章已删兜底" },
      ],
      specs: {
        common: [
          "修复 ProjectDetailPage.openItem 漏掉 refType === 'article' 导致弹出「暂不支持」的缺陷。",
          "ActionSheet 对齐真实 ActionSheet.tsx：眉题「项目节点」+ 19px 粗标题 + 34px 柔彩圆底图标 + 发丝线分组 + 吸底「取消」。",
          "ArticleEditorScreen 补齐 isError 错误态，引用的原文章已删时给出明确提示与返回入口。",
        ],
        ios: "iOS 非满血版与完整版行为完全一致。",
      },
    },
  ];

  var state = {
    build: "full",
    mode: "light",
    scene: "ai-note-tools",
    substate: "card-pending",
    cardFilter: { mode: "all", tag: "" },
    articleFilter: { mode: "all", tag: "" },
    tagSheetQuery: "",
    searchQuery: "",
    searchType: "all",
    aiToolKind: "card",
    aiToolStatus: "pending",
    aiDraft: makeAiDraft("card"),
    aiRevisionLog: "",
    aiReviseText: "",
    aiViewingCreated: false,
    aiRawOpen: false,
    projView: "list",
    sheet: null,
  };

  function showToast(text, actionLabel, onAction) {
    var host = document.getElementById("phoneToastHost");
    if (!host) return;
    host.innerHTML = "";
    var el = document.createElement("div");
    el.className = "m-toast";
    el.innerHTML =
      "<span>" +
      text +
      "</span>" +
      (actionLabel ? '<button type="button" class="m-toast-act">' + actionLabel + "</button>" : "");
    if (actionLabel && onAction) {
      el.querySelector(".m-toast-act").addEventListener("click", function () {
        host.innerHTML = "";
        onAction();
      });
    }
    host.appendChild(el);
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(function () {
      host.innerHTML = "";
    }, 2800);
  }

  function applySubstate(sceneId, subId) {
    state.scene = sceneId;
    state.substate = subId;
    state.sheet = null;
    state.tagSheetQuery = "";
    state.aiViewingCreated = false;
    state.aiRawOpen = false;

    if (sceneId === "cards-tags") {
      if (subId === "default") state.cardFilter = { mode: "all", tag: "" };
      else if (subId === "parent") state.cardFilter = { mode: "tag", tag: "工作" };
      else if (subId === "child") state.cardFilter = { mode: "tag", tag: "工作/架构" };
      else if (subId === "untagged") state.cardFilter = { mode: "untagged", tag: "" };
      else if (subId === "sheet") state.sheet = { type: "tag", domain: "cards" };
    } else if (sceneId === "articles-tags") {
      if (subId === "default") state.articleFilter = { mode: "all", tag: "" };
      else if (subId === "filtered") state.articleFilter = { mode: "tag", tag: "工作/移动端" };
      else if (subId === "untagged") state.articleFilter = { mode: "untagged", tag: "" };
      else if (subId === "sheet") state.sheet = { type: "tag", domain: "articles" };
    } else if (sceneId === "search-filter") {
      if (subId === "history") {
        state.searchQuery = "";
        state.searchType = "all";
      } else if (subId === "instant") {
        state.searchQuery = "同步";
        state.searchType = "all";
      } else if (subId === "typed") {
        state.searchQuery = "同步";
        state.searchType = "flashcard";
      } else if (subId === "empty-type") {
        state.searchQuery = "同步";
        state.searchType = "calendar-event";
      }
    } else if (sceneId === "ai-note-tools") {
      state.aiRevisionLog = "";
      state.aiReviseText = "";
      if (subId === "card-pending") {
        state.aiToolKind = "card";
        state.aiDraft = makeAiDraft("card");
        state.aiToolStatus = "pending";
      } else if (subId === "card-preview") {
        state.aiToolKind = "card";
        state.aiDraft = makeAiDraft("card");
        state.aiToolStatus = "pending";
        state.sheet = { type: "ai-full-preview" };
      } else if (subId === "card-feedback") {
        state.aiToolKind = "card";
        state.aiDraft = makeAiDraft("card");
        state.aiToolStatus = "pending";
        state.sheet = { type: "ai-feedback" };
      } else if (subId === "card-revised") {
        state.aiToolKind = "card";
        state.aiToolStatus = "pending";
        state.aiRevisionLog = "再精简一半，只保留 3 条最核心的结论";
        state.aiDraft = {
          date: "今天 · 2026-12-11",
          tags: ["工作/移动端", "搜索"],
          markdown:
            "### 移动端搜索提效\n\n- **180ms 防抖**：保护中文组字不误查\n- **历史去噪**：回车或点击结果才记历史\n- **单行类型计数**：零命中一键切回全部",
        };
      } else if (subId === "card-done") {
        state.aiToolKind = "card";
        state.aiDraft = makeAiDraft("card");
        state.aiToolStatus = "approved";
      } else if (subId === "diary-pending") {
        state.aiToolKind = "diary";
        state.aiDraft = makeAiDraft("diary");
        state.aiToolStatus = "pending";
      } else if (subId === "read-detail") {
        state.aiToolKind = "diary";
        state.aiDraft = makeAiDraft("diary");
        state.aiToolStatus = "pending";
        state.sheet = { type: "ai-read-detail" };
      }
    } else if (sceneId === "project-article-ref") {
      state.projView = subId === "article-open" || subId === "article-missing" ? subId : "list";
      if (subId === "tree") state.sheet = { type: "proj-tree" };
      else if (subId === "menu") state.sheet = { type: "proj-menu", itemId: 2 };
    }
    render();
  }

  function renderDock(activeTab) {
    var isFull = state.build === "full";
    var tabs = [
      { key: "home", label: "今天", icon: "house" },
      { key: "cardsLibrary", label: "卡片", icon: "layers" },
      { key: "diaryHome", label: "日记", icon: "diary" },
      { key: "settings", label: "我的", icon: "user" },
    ];
    function tabBtn(t) {
      return (
        '<button type="button" class="m-dock-tab' +
        (activeTab === t.key ? " active" : "") +
        '">' +
        ic(t.icon, 19) +
        "<span>" +
        t.label +
        "</span></button>"
      );
    }
    return (
      '<nav class="m-dock" aria-label="主导航"><div class="m-dock-inner">' +
      tabBtn(tabs[0]) +
      tabBtn(tabs[1]) +
      '<div class="m-dock-center"><button type="button" class="m-dock-fab" data-act="' +
      (isFull ? "dock-ai" : "dock-create") +
      '" aria-label="' +
      (isFull ? "新建 AI 对话" : "快速新建") +
      '">' +
      ic(isFull ? "sparkles" : "plus", 22) +
      "</button></div>" +
      tabBtn(tabs[2]) +
      tabBtn(tabs[3]) +
      "</div></nav>"
    );
  }

  function renderCurrentScene() {
    if (state.scene === "cards-tags") return window.MockSceneTags.renderCards(state);
    if (state.scene === "articles-tags") return window.MockSceneTags.renderArticles(state);
    if (state.scene === "search-filter") return window.MockSceneSearch.render(state);
    if (state.scene === "ai-note-tools") return window.MockSceneAi.render(state);
    return window.MockSceneProject.render(state);
  }

  function renderSheet() {
    var host = document.getElementById("phoneSheetHost");
    if (!state.sheet) {
      host.className = "phone-sheet-host";
      host.innerHTML = "";
      return;
    }
    host.className = "phone-sheet-host open";
    if (state.sheet.type === "tag")
      host.innerHTML = window.MockSceneTags.renderTagSheet(state.sheet.domain, state);
    else if (state.sheet.type.indexOf("ai-") === 0)
      host.innerHTML = window.MockSceneAi.renderSheet(state.sheet, state);
    else host.innerHTML = window.MockSceneProject.renderSheet(state.sheet);
  }

  function renderSpecPanel(sceneObj) {
    var isIos = state.build === "ios-no-ai";
    var panel = document.getElementById("specPanel");
    panel.innerHTML =
      '<div class="spec-card">' +
      '<span class="spec-badge ' +
      (isIos ? "ios" : "full") +
      '">' +
      (isIos ? "当前预览：iOS 非满血版（无 AI）" : "当前预览：完整版（含 AI）") +
      "</span>" +
      "<h3>核心交互与视觉核对</h3>" +
      '<ul class="spec-list">' +
      sceneObj.specs.common
        .map(function (s) {
          return "<li>" + s + "</li>";
        })
        .join("") +
      "</ul>" +
      "</div>" +
      '<div class="spec-card">' +
      "<h3>iOS 非满血版（MOBILE_AI_ENABLED=false）边界</h3>" +
      '<p style="margin:0;color:var(--tau-ink-2);font-size:12.5px;line-height:1.65">' +
      sceneObj.specs.ios +
      "</p>" +
      "</div>" +
      '<div class="spec-card">' +
      "<h3>主题令牌来源</h3>" +
      '<p style="margin:0;color:var(--tau-ink-2);font-size:12.5px;line-height:1.65">' +
      "直接引入仓内 <code>packages/themes/src/tokens.css</code>（含独立服务同值兜底），所有底色、墨色、线框与 5 组柔彩标签均来自真实 <code>--tau-*</code> 变量。" +
      "</p>" +
      "</div>";
  }

  function render() {
    document.documentElement.setAttribute("data-mode", state.mode);
    document.documentElement.setAttribute("data-build", state.build);
    document.getElementById("themeLabel").textContent =
      state.mode === "light" ? "深色主题" : "浅色主题";

    document.querySelectorAll(".seg-btn[data-build]").forEach(function (btn) {
      var on = btn.getAttribute("data-build") === state.build;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });

    var sceneObj =
      SCENES.find(function (s) {
        return s.id === state.scene;
      }) || SCENES[0];
    document.getElementById("sceneNav").innerHTML = SCENES.map(function (s) {
      return (
        '<button type="button" class="wb-pill' +
        (s.id === state.scene ? " active" : "") +
        '" data-scene="' +
        s.id +
        '">' +
        s.label +
        "</button>"
      );
    }).join("");

    document.getElementById("substateNav").innerHTML = sceneObj.substates
      .map(function (sub) {
        return (
          '<button type="button" class="wb-pill' +
          (sub.id === state.substate ? " active" : "") +
          '" data-sub="' +
          sub.id +
          '">' +
          sub.label +
          "</button>"
        );
      })
      .join("");

    document.getElementById("sceneBrief").innerHTML =
      "<div><strong>" + sceneObj.label + "：</strong>" + sceneObj.brief + "</div>";

    var view = renderCurrentScene();
    var sb = document.querySelector(".phone-statusbar");
    if (sb) sb.classList.toggle("surface-top", !!view.surfaceTop);

    var screen = document.getElementById("phoneScreen");
    screen.innerHTML = view.html + (view.showDock ? renderDock(view.activeTab) : "");
    renderSheet();
    renderSpecPanel(sceneObj);
  }

  function handleAction(target) {
    var act = target.getAttribute("data-act");
    var domain = target.getAttribute("data-domain");
    if (act === "close-sheet") {
      state.sheet = null;
      render();
      return;
    }
    if (act === "tag-all" || act === "tag-clear" || act === "sheet-tag-all") {
      if (domain === "cards") state.cardFilter = { mode: "all", tag: "" };
      else state.articleFilter = { mode: "all", tag: "" };
      state.sheet = null;
      render();
      return;
    }
    if (act === "tag-pick" || act === "sheet-tag-pick") {
      var tag = target.getAttribute("data-tag");
      var f = domain === "cards" ? state.cardFilter : state.articleFilter;
      var next =
        f.mode === "tag" && f.tag === tag ? { mode: "all", tag: "" } : { mode: "tag", tag: tag };
      if (domain === "cards") state.cardFilter = next;
      else state.articleFilter = next;
      state.sheet = null;
      render();
      return;
    }
    if (act === "sheet-tag-untagged") {
      if (domain === "cards") state.cardFilter = { mode: "untagged", tag: "" };
      else state.articleFilter = { mode: "untagged", tag: "" };
      state.sheet = null;
      render();
      return;
    }
    if (act === "tag-sheet") {
      state.sheet = { type: "tag", domain: domain };
      render();
      return;
    }
    if (act === "goto-search") {
      applySubstate("search-filter", "instant");
      return;
    }
    if (act === "search-type") {
      state.searchType = target.getAttribute("data-type");
      render();
      return;
    }
    if (act === "search-history") {
      state.searchQuery = target.getAttribute("data-q");
      render();
      return;
    }
    if (act === "search-clear") {
      state.searchQuery = "";
      state.searchType = "all";
      render();
      return;
    }
    if (act === "search-open") {
      showToast(
        "已打开" +
          target.getAttribute("data-type") +
          "「" +
          target.getAttribute("data-title") +
          "」（并记入历史）"
      );
      return;
    }

    /* AI 工具查看与纠正动作 */
    if (act === "ai-open-read-detail") {
      state.aiRawOpen = false;
      state.sheet = { type: "ai-read-detail" };
      render();
      return;
    }
    if (act === "ai-open-full-preview") {
      state.sheet = { type: "ai-full-preview" };
      render();
      return;
    }
    if (act === "ai-open-feedback-sheet") {
      state.sheet = { type: "ai-feedback" };
      render();
      return;
    }
    if (act === "ai-open-tool-detail") {
      state.aiRawOpen = false;
      state.sheet = { type: "ai-tool-detail" };
      render();
      return;
    }
    if (act === "ai-open-tag-sheet") {
      state.sheet = { type: "ai-edit-tags" };
      render();
      return;
    }
    if (act === "ai-toggle-raw") {
      state.aiRawOpen = !state.aiRawOpen;
      renderSheet();
      return;
    }
    if (act === "ai-revise-quick") {
      state.aiReviseText = target.getAttribute("data-text");
      renderSheet();
      return;
    }
    if (act === "ai-submit-revise") {
      var fb = (state.aiReviseText || "").trim() || "再精简一半，只保留 3 条最核心的结论";
      if (fb.indexOf("昨天") !== -1) state.aiDraft.date = "昨天 · 2026-12-10";
      if (fb.indexOf("标签") !== -1) state.aiDraft.tags = [state.aiDraft.tags[0] || "工作/移动端"];
      if (fb.indexOf("精简") !== -1 || fb.indexOf("口语") !== -1) {
        state.aiDraft.markdown =
          state.aiToolKind === "diary"
            ? "今晚收口移动端 0.12 方案：柔彩层级标签、防抖分类搜索，还有 AI 写笔记的查看与提意见修改闭环，整体轻快多了。"
            : "### 移动端搜索提效\n\n- **180ms 防抖**：保护中文组字不误查\n- **历史去噪**：回车或点击结果才记历史\n- **单行类型计数**：零命中一键切回全部";
      } else if (fb.indexOf("示例") !== -1) {
        state.aiDraft.markdown +=
          "\n- **输入法示例**：输入「同步」的拼音 `tongbu` 期间保持静默，选词上屏后再触发单次 FTS5 查询";
      }
      state.aiRevisionLog = fb;
      state.aiReviseText = "";
      state.sheet = null;
      render();
      showToast("AI 已按你的意见重拟草稿");
      return;
    }
    if (act === "ai-toggle-draft-tag") {
      var tg = target.getAttribute("data-tag");
      var list = state.aiDraft.tags.slice();
      var idx = list.indexOf(tg);
      if (idx === -1) list.push(tg);
      else list.splice(idx, 1);
      state.aiDraft.tags = list;
      render();
      return;
    }
    if (act === "ai-decide") {
      state.sheet = null;
      state.aiToolStatus = target.getAttribute("data-choice") === "allow" ? "approved" : "denied";
      render();
      return;
    }
    if (act === "ai-revert") {
      state.aiToolStatus = "reverted";
      render();
      showToast("已撤销写入，原资料库不受影响");
      return;
    }
    if (act === "ai-reapply") {
      state.aiToolStatus = "approved";
      render();
      showToast("已重新写入资料库");
      return;
    }
    if (act === "ai-open-created") {
      state.sheet = null;
      state.aiViewingCreated = true;
      render();
      return;
    }
    if (act === "ai-back-chat") {
      state.aiViewingCreated = false;
      render();
      return;
    }
    if (act === "ai-toggle-kind") {
      state.aiToolKind = state.aiToolKind === "card" ? "diary" : "card";
      state.aiDraft = makeAiDraft(state.aiToolKind);
      state.aiToolStatus = "pending";
      state.aiRevisionLog = "";
      state.aiReviseText = "";
      render();
      return;
    }

    if (act === "switch-build-full") {
      state.build = "full";
      render();
      return;
    }
    if (act === "dock-ai") {
      applySubstate("ai-note-tools", "card-pending");
      return;
    }
    if (act === "dock-create") {
      showToast("iOS 无 AI 版：已展开原生 ＋ 新建菜单（长按语音速记）");
      return;
    }
    if (act === "proj-open-tree") {
      state.sheet = { type: "proj-tree" };
      render();
      return;
    }
    if (act === "proj-item-menu") {
      state.sheet = { type: "proj-menu", itemId: Number(target.getAttribute("data-id")) };
      render();
      return;
    }
    if (act === "proj-back") {
      state.projView = "list";
      render();
      return;
    }
    if (act === "proj-open-item") {
      var id = Number(target.getAttribute("data-id"));
      var item = window.MockData.project.items.find(function (x) {
        return x.id === id;
      });
      state.sheet = null;
      if (!item) return;
      if (item.refType === "article") {
        state.projView = item.deletedSource ? "article-missing" : "article-open";
        render();
        return;
      }
      if (item.refType === "card") {
        render();
        showToast("已路由到卡片详情 contentDetail");
        return;
      }
      if (item.type === "document") {
        render();
        showToast("已打开项目文档编辑器 projectDocEditor");
        return;
      }
      render();
      showToast("手机端暂不支持打开白板");
      return;
    }
    if (act === "toast-create-card")
      showToast(
        state.build === "ios-no-ai" ? "打开快速新建卡片" : "展开全局新建菜单（长按语音速记）"
      );
    else if (act === "toast-reading-op")
      showToast(target.getAttribute("data-label") || "已触发操作");
  }

  document.addEventListener("click", function (e) {
    var buildBtn = e.target.closest(".seg-btn[data-build]");
    if (buildBtn) {
      state.build = buildBtn.getAttribute("data-build");
      render();
      return;
    }
    var sceneBtn = e.target.closest("[data-scene]");
    if (sceneBtn) {
      var sc = SCENES.find(function (x) {
        return x.id === sceneBtn.getAttribute("data-scene");
      });
      if (sc) applySubstate(sc.id, sc.substates[0].id);
      return;
    }
    var subBtn = e.target.closest("[data-sub]");
    if (subBtn) {
      applySubstate(state.scene, subBtn.getAttribute("data-sub"));
      return;
    }

    var actEl = e.target.closest("[data-act]");
    if (actEl) {
      if (actEl.classList.contains("m-sheet-backdrop") && e.target.closest("[data-stop]")) return;
      handleAction(actEl);
    }
  });

  document.addEventListener("input", function (e) {
    var kind = e.target.getAttribute("data-input");
    if (!kind) return;
    if (kind === "search-q") {
      var pos = e.target.selectionStart;
      state.searchQuery = e.target.value;
      render();
      var inp = document.getElementById("mockSearchInput");
      if (inp) {
        inp.focus();
        inp.setSelectionRange(pos, pos);
      }
    } else if (kind === "tag-sheet-q") {
      var p2 = e.target.selectionStart;
      state.tagSheetQuery = e.target.value;
      renderSheet();
      var inp2 = document.querySelector('[data-input="tag-sheet-q"]');
      if (inp2) {
        inp2.focus();
        inp2.setSelectionRange(p2, p2);
      }
    } else if (kind === "ai-revise-text") {
      state.aiReviseText = e.target.value;
    }
  });

  document.getElementById("themeToggle").addEventListener("click", function () {
    state.mode = state.mode === "light" ? "dark" : "light";
    render();
  });
  document.getElementById("resetBtn").addEventListener("click", function () {
    var sc = SCENES.find(function (x) {
      return x.id === state.scene;
    });
    applySubstate(state.scene, sc ? sc.substates[0].id : "default");
    showToast("已重置当前场景状态");
  });

  applySubstate("ai-note-tools", "card-pending");
})();
