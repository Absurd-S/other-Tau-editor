/* 场景 2：卡片置顶与排序（副标题轻排序触发器 / 4 项排序 ActionSheet / 置顶徽标 / 长按与详情置顶） */
window.SceneCards = (function () {
  var ic = window.MockIcons;
  var esc = window.MockData.esc;

  var SORT_OPTIONS = [
    { id: "created", label: "最近创建", desc: "按创建时间从新到旧（默认）" },
    { id: "updated", label: "最近编辑", desc: "按最后修改时间从新到旧" },
    { id: "words", label: "字数最多", desc: "长卡片优先，方便整理深挖" },
    { id: "links", label: "连接最多", desc: "脉络连接密集的核心卡片优先" },
  ];

  function sortLabelOf(sortId) {
    var found = SORT_OPTIONS.find(function (o) {
      return o.id === sortId;
    });
    return found ? found.label : "最近创建";
  }

  function sortedCards(cards, sortId, activeTag) {
    var filtered = cards.filter(function (c) {
      if (!activeTag || activeTag === "all") return true;
      return c.tags.some(function (t) {
        return t === activeTag || t.indexOf(activeTag + "/") === 0;
      });
    });
    return filtered.slice().sort(function (a, b) {
      if (a.isTop !== b.isTop) return a.isTop ? -1 : 1;
      if (sortId === "updated") return b.updatedAt - a.updatedAt;
      if (sortId === "words") return b.words - a.words || b.createdAt - a.createdAt;
      if (sortId === "links") return b.links - a.links || b.createdAt - a.createdAt;
      return b.createdAt - a.createdAt;
    });
  }

  function renderDock(ctx) {
    var isFull = ctx.build === "full";
    return (
      '<div class="m-dock">' +
      '<div class="m-dock-inner">' +
      '<button type="button" class="m-dock-tab" data-action="toast" data-msg="今天 Tab">' +
      ic.home(18) +
      "<span>今天</span></button>" +
      '<button type="button" class="m-dock-tab active">' +
      ic.layers(18) +
      "<span>卡片</span></button>" +
      '<div class="m-dock-center">' +
      '<button type="button" class="m-dock-fab" data-action="toast" data-msg="' +
      (isFull ? "打开 AI 对话" : "iOS 非满血版：新建菜单") +
      '">' +
      (isFull ? ic.sparkle(20) : ic.plus(22)) +
      "</button>" +
      "</div>" +
      '<button type="button" class="m-dock-tab" data-action="toast" data-msg="日记 Tab">' +
      ic.pen(18) +
      "<span>日记</span></button>" +
      '<button type="button" class="m-dock-tab" data-action="toast" data-msg="我的 Tab">' +
      ic.user(18) +
      "<span>我的</span></button>" +
      "</div>" +
      "</div>"
    );
  }

  function renderLibrary(state, ctx) {
    var list = sortedCards(state.cards, state.sort, state.activeTag);
    var isFull = ctx.build === "full";
    var nonDefault = state.sort !== "created";
    var tags = [
      { id: "all", label: "全部", count: state.cards.length },
      { id: "产品", label: "产品", count: 2 },
      { id: "效率", label: "效率", count: 2 },
      { id: "架构", label: "架构", count: 1 },
    ];

    var cardsHtml = list
      .map(function (card) {
        var metric =
          state.sort === "words"
            ? '<span class="card-metric-pill tabular">' + card.words + " 字</span>"
            : state.sort === "links"
              ? '<span class="card-metric-pill tabular">' + card.links + " 个连接</span>"
              : "";
        var timeText = state.sort === "created" ? card.createdLabel : card.timeLabel;

        return (
          '<article class="m-card" data-card-id="' +
          card.id +
          '">' +
          '<div class="m-card-head">' +
          (card.isTop ? '<span class="pin-badge">' + ic.pin(11) + " 置顶</span>" : "") +
          metric +
          '<span class="m-card-time tabular">' +
          esc(timeText) +
          "</span>" +
          "</div>" +
          '<button type="button" style="width:100%;text-align:left;" data-action="open-card" data-id="' +
          card.id +
          '">' +
          '<div class="m-card-body" style="font-weight:700;">' +
          esc(card.title) +
          "</div>" +
          '<p class="m-card-excerpt">' +
          esc(card.excerpt) +
          "</p>" +
          "</button>" +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;">' +
          '<div class="m-card-tags" style="margin-top:0;">' +
          card.tags
            .map(function (tag) {
              return (
                '<span class="m-inline-tag ' +
                window.MockData.toneOf(tag) +
                '">#' +
                esc(tag) +
                "</span>"
              );
            })
            .join("") +
          "</div>" +
          '<button type="button" style="font-size:11px;font-weight:700;color:var(--tau-ink-3);padding:3px 7px;border-radius:8px;background:var(--tau-bg-page);" data-action="longpress-card" data-id="' +
          card.id +
          '">模拟长按</button>' +
          "</div>" +
          "</article>"
        );
      })
      .join("");

    var html =
      '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
      '<div class="m-tab-header">' +
      '<div class="m-tab-title-group">' +
      '<h1 class="m-tab-title">卡片</h1>' +
      '<div class="m-tab-meta-line">' +
      '<span class="tabular">' +
      list.length +
      " 张卡片</span>" +
      '<span style="color:var(--tau-ink-3);">·</span>' +
      '<button type="button" class="sort-trigger ' +
      (nonDefault ? "non-default" : "") +
      '" data-action="open-sort" aria-label="切换排序方式">' +
      "<span>" +
      sortLabelOf(state.sort) +
      "</span>" +
      ic.chevDown(12) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="m-icon-actions">' +
      '<button type="button" class="m-icon-btn" data-action="toast" data-msg="打开全局搜索">' +
      ic.search(18) +
      "</button>" +
      '<button type="button" class="m-icon-btn" data-action="toast" data-msg="' +
      (isFull ? "顶栏新建菜单（长按语音速记）" : "新建卡片") +
      '">' +
      ic.plus(19) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="m-tag-bar">' +
      '<div class="m-tag-strip">' +
      tags
        .map(function (t) {
          var active = state.activeTag === t.id;
          var tone = t.id === "all" ? "" : " has-tone " + window.MockData.toneOf(t.id);
          return (
            '<button type="button" class="m-chip' +
            tone +
            (active ? " active" : "") +
            '" data-action="filter-tag" data-tag="' +
            t.id +
            '">' +
            (t.id !== "all" ? '<span class="m-tag-dot"></span>' : "") +
            "<span>" +
            t.label +
            "</span>" +
            '<span class="chip-count tabular">' +
            t.count +
            "</span>" +
            "</button>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      '<div class="m-scroll">' +
      cardsHtml +
      '<div class="card-longpress-hint">常态卡片不堆按钮 · 长按卡片或进详情 ⋯ 即可置顶</div>' +
      "</div>" +
      renderDock(ctx) +
      "</div>";

    return { html: html, surfaceTop: false };
  }

  function renderCardDetail(state, ctx) {
    var card =
      state.cards.find(function (c) {
        return c.id === state.openCardId;
      }) || state.cards[0];
    var isFull = ctx.build === "full";
    var html =
      '<div class="m-paper-page">' +
      '<div class="m-page-header paper-bg">' +
      '<button type="button" class="m-back-btn" data-action="back-library" aria-label="返回">' +
      ic.back(20) +
      "</button>" +
      '<div class="m-icon-actions">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="已打开编辑历史">' +
      ic.history(18) +
      "</button>" +
      (isFull
        ? '<button type="button" class="m-back-btn" style="color:var(--tau-accent)" data-action="toast" data-msg="就近问 AI">' +
          ic.sparkle(18) +
          "</button>"
        : "") +
      '<button type="button" class="m-back-btn" data-action="open-card-menu" data-id="' +
      card.id +
      '">' +
      ic.more(19) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="m-reading-body">' +
      (card.isTop
        ? '<div style="margin-bottom:10px;"><span class="pin-badge">' +
          ic.pin(11) +
          " 已置顶</span></div>"
        : "") +
      '<h1 class="m-reading-title">' +
      esc(card.title) +
      "</h1>" +
      '<div class="m-reading-meta tabular">' +
      "<span>" +
      esc(card.timeLabel) +
      "</span><span>·</span>" +
      "<span>" +
      card.words +
      " 字</span><span>·</span>" +
      "<span>" +
      card.links +
      " 个连接</span>" +
      "</div>" +
      '<p class="m-reading-p">' +
      esc(card.excerpt) +
      "</p>" +
      '<p class="m-reading-p">在任意排序模式下，置顶卡片都会稳居列表最上方，取消置顶后会平滑回到按当前排序规则计算的位置。</p>' +
      '<div class="m-card-tags">' +
      card.tags
        .map(function (tag) {
          return (
            '<span class="m-inline-tag ' +
            window.MockData.toneOf(tag) +
            '">#' +
            esc(tag) +
            "</span>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      "</div>";

    return { html: html, surfaceTop: true };
  }

  function renderSortSheet(state) {
    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="as-header">' +
      '<div class="as-kind">排序方式</div>' +
      '<div class="as-title">卡片列表排序</div>' +
      '<div class="as-subtitle">置顶卡片在任意排序下始终排在最前 · 按资料库记住</div>' +
      "</div>" +
      '<div class="as-list">' +
      SORT_OPTIONS.map(function (opt) {
        var selected = state.sort === opt.id;
        return (
          '<button type="button" class="as-item" data-action="pick-sort" data-sort="' +
          opt.id +
          '">' +
          '<span class="as-item-main">' +
          '<span class="as-item-label">' +
          opt.label +
          "</span>" +
          '<span class="as-item-desc">' +
          opt.desc +
          "</span>" +
          "</span>" +
          (selected ? '<span class="check-bubble">' + ic.check(13) + "</span>" : "") +
          "</button>"
        );
      }).join("") +
      "</div>" +
      '<div class="as-cancel-wrap"><button type="button" class="as-cancel-btn" data-action="close-sheet">取消</button></div>' +
      "</div>" +
      "</div>"
    );
  }

  function renderCardMenuSheet(state, isLongPress) {
    var card =
      state.cards.find(function (c) {
        return c.id === state.menuCardId;
      }) || state.cards[0];
    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="as-header">' +
      '<div class="as-kind">' +
      (isLongPress ? "快捷操作" : "卡片") +
      "</div>" +
      '<div class="as-title">' +
      esc(card.title) +
      "</div>" +
      "</div>" +
      '<div class="as-list">' +
      '<button type="button" class="as-item" data-action="toggle-pin" data-id="' +
      card.id +
      '">' +
      '<span class="as-tone-chip as-tone-butter">' +
      ic.pin(17) +
      "</span>" +
      '<span class="as-item-main">' +
      '<span class="as-item-label">' +
      (card.isTop ? "取消置顶" : "置顶卡片") +
      "</span>" +
      '<span class="as-item-desc">' +
      (card.isTop ? "恢复按当前排序规则排列" : "固定在卡片库最上方") +
      "</span>" +
      "</span>" +
      (card.isTop ? '<span class="as-item-trailing">已置顶</span>' : "") +
      "</button>" +
      '<button type="button" class="as-item" data-action="toast-close" data-msg="已打开「分享与导出」（见场景 1）">' +
      '<span class="as-tone-chip as-tone-apricot">' +
      ic.share(17) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label">分享与导出</span></span>' +
      '<span class="as-item-trailing">' +
      ic.chevRight(15) +
      "</span>" +
      "</button>" +
      (!isLongPress
        ? '<button type="button" class="as-item" data-action="toast-close" data-msg="已打开卡片连接设置">' +
          '<span class="as-tone-chip as-tone-lilac">' +
          ic.link(17) +
          "</span>" +
          '<span class="as-item-main"><span class="as-item-label">管理连接</span></span>' +
          "</button>"
        : "") +
      '<div class="as-divider"></div>' +
      '<button type="button" class="as-item" data-action="toast-close" data-msg="已触发删除确认">' +
      '<span class="as-tone-chip as-tone-rose">' +
      ic.trash(17) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label danger">删除卡片</span></span>' +
      "</button>" +
      "</div>" +
      '<div class="as-cancel-wrap"><button type="button" class="as-cancel-btn" data-action="close-sheet">取消</button></div>' +
      "</div>" +
      "</div>"
    );
  }

  return {
    createState: function () {
      return {
        cards: window.MockData.initialCards(),
        sort: "created",
        activeTag: "all",
        view: "library", // library | detail
        openCardId: 101,
        sheet: null, // null | sort | longpress | detail-menu
        menuCardId: 101,
      };
    },
    applySubstate: function (state, sub) {
      if (sub === "library") {
        state.view = "library";
        state.sheet = null;
      } else if (sub === "sort-sheet") {
        state.view = "library";
        state.sheet = "sort";
      } else if (sub === "longpress") {
        state.view = "library";
        state.menuCardId = 103;
        state.sheet = "longpress";
      } else if (sub === "detail-pin") {
        state.view = "detail";
        state.openCardId = 101;
        state.menuCardId = 101;
        state.sheet = "detail-menu";
      }
    },
    render: function (state, ctx) {
      var screen =
        state.view === "detail" ? renderCardDetail(state, ctx) : renderLibrary(state, ctx);
      var sheetHtml = "";
      if (state.sheet === "sort") sheetHtml = renderSortSheet(state);
      else if (state.sheet === "longpress") sheetHtml = renderCardMenuSheet(state, true);
      else if (state.sheet === "detail-menu") sheetHtml = renderCardMenuSheet(state, false);
      return { screenHtml: screen.html, sheetHtml: sheetHtml, surfaceTop: screen.surfaceTop };
    },
    onAction: function (action, el, state, ctx) {
      switch (action) {
        case "open-sort":
          state.sheet = "sort";
          ctx.syncSubstate("sort-sheet");
          return true;
        case "pick-sort":
          state.sort = el.dataset.sort;
          state.sheet = null;
          ctx.syncSubstate("library");
          ctx.toast("已切换为「" + sortLabelOf(state.sort) + "」（置顶仍在最前）");
          return true;
        case "filter-tag":
          state.activeTag = el.dataset.tag;
          return true;
        case "open-card":
          state.openCardId = Number(el.dataset.id);
          state.view = "detail";
          state.sheet = null;
          return true;
        case "back-library":
          state.view = "library";
          state.sheet = null;
          ctx.syncSubstate("library");
          return true;
        case "longpress-card":
          state.menuCardId = Number(el.dataset.id);
          state.sheet = "longpress";
          ctx.syncSubstate("longpress");
          return true;
        case "open-card-menu":
          state.menuCardId = Number(el.dataset.id);
          state.sheet = "detail-menu";
          ctx.syncSubstate("detail-pin");
          return true;
        case "toggle-pin": {
          var id = Number(el.dataset.id);
          var card = state.cards.find(function (c) {
            return c.id === id;
          });
          if (card) {
            card.isTop = !card.isTop;
            ctx.toast(card.isTop ? "已置顶该卡片" : "已取消置顶");
          }
          state.sheet = null;
          return true;
        }
        case "close-sheet":
          state.sheet = null;
          return true;
        case "toast-close":
          state.sheet = null;
          ctx.toast(el.dataset.msg || "已完成");
          return true;
        default:
          return false;
      }
    },
  };
})();
