/* 场景 3：卡片库 & 文章库多选批量整理 + 重做的三态暖纸标签选择浮层（手机 + 平板两列） */
(function (global) {
  function esc(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isArticleMode(ctx) {
    return ctx.substate === "articles-select";
  }

  function isSelecting(ctx) {
    if (ctx.substate === "cards-select" || ctx.substate === "batch-tags") return true;
    if (ctx.substate === "articles-select") return !ctx.state.batch.articlesIdle;
    return false;
  }

  function getActiveCollection(ctx) {
    var b = ctx.state.batch;
    if (isArticleMode(ctx)) {
      return {
        kind: "article",
        unit: "篇",
        title: "文章",
        items: b.articles,
        tagFilter: b.articleTagFilter,
        selected: b.articlesSelected,
      };
    }
    return {
      kind: "card",
      unit: "张",
      title: "卡片",
      items: b.cards,
      tagFilter: b.cardTagFilter,
      selected: b.cardsSelected,
    };
  }

  function getFilteredItems(col) {
    if (col.tagFilter === "all") return col.items;
    return col.items.filter(function (it) {
      return it.tags.indexOf(col.tagFilter) >= 0;
    });
  }

  function collectTagCounts(items) {
    var map = {};
    items.forEach(function (it) {
      it.tags.forEach(function (tag) {
        map[tag] = (map[tag] || 0) + 1;
      });
    });
    return Object.keys(map).map(function (name) {
      return { name: name, count: map[name] };
    });
  }

  function renderBatchBar(ctx, col, selectedItems) {
    var icon = global.TauIcons.render;
    var disabled = selectedItems.length === 0;
    var allPinned =
      selectedItems.length > 0 &&
      selectedItems.every(function (it) {
        return it.isTop;
      });
    return (
      '<div class="batch-bar-wrap" aria-label="批量操作栏">' +
      '<div class="batch-bar-inner">' +
      '<button type="button" class="batch-act-btn" data-action="batch-open-tags"' +
      (disabled ? " disabled" : "") +
      ">" +
      icon("tag", 18) +
      "<span>标签</span></button>" +
      '<button type="button" class="batch-act-btn" data-action="batch-toggle-pin"' +
      (disabled ? " disabled" : "") +
      ">" +
      icon(allPinned ? "pinOff" : "pin", 18) +
      "<span>" +
      (allPinned ? "取消置顶" : "置顶") +
      "</span></button>" +
      '<button type="button" class="batch-act-btn" data-action="batch-open-export"' +
      (disabled ? " disabled" : "") +
      ">" +
      icon("fileDown", 18) +
      "<span>导出 MD</span></button>" +
      '<button type="button" class="batch-act-btn danger" data-action="batch-ask-delete"' +
      (disabled ? " disabled" : "") +
      ">" +
      icon("trash", 18) +
      "<span>删除</span></button>" +
      "</div></div>"
    );
  }

  function renderCardList(ctx, col, filtered, selecting) {
    var icon = global.TauIcons.render;
    if (!filtered.length) {
      return '<div class="m-card" style="text-align:center;color:var(--tau-ink-3);padding:26px 16px;">当前筛选下暂无卡片</div>';
    }
    return (
      '<div class="m-card-grid">' +
      filtered
        .map(function (c) {
          var checked = col.selected.indexOf(c.id) >= 0;
          var cls =
            "m-card" + (selecting ? " selectable" : "") + (selecting && checked ? " selected" : "");
          return (
            '<article class="' +
            cls +
            '"' +
            (selecting
              ? ' data-action="batch-toggle-item" data-id="' +
                c.id +
                '" role="checkbox" aria-checked="' +
                checked +
                '"'
              : "") +
            ">" +
            '<div class="m-card-head">' +
            (selecting
              ? '<span class="select-check-circle' +
                (checked ? " checked" : "") +
                '">' +
                (checked ? icon("check", 12) : "") +
                "</span>"
              : "") +
            (c.isTop
              ? '<span class="m-inline-tag tone-accent">' + icon("pin", 11) + "置顶</span>"
              : "") +
            '<span class="m-card-time tabular">' +
            esc(c.timeLabel) +
            "</span>" +
            (!selecting
              ? '<button type="button" class="card-more-btn" data-action="batch-card-menu" data-id="' +
                c.id +
                '" title="更多操作（含多选整理）">' +
                icon("more", 16) +
                "</button>"
              : "") +
            "</div>" +
            '<div class="m-card-body">' +
            esc(c.title) +
            "</div>" +
            '<p class="m-card-excerpt">' +
            esc(c.excerpt) +
            "</p>" +
            (c.tags.length
              ? '<div class="m-card-tags">' +
                c.tags
                  .map(function (t) {
                    return (
                      '<span class="m-inline-tag tag-tone-' +
                      global.TauMockData.getTagTone(t) +
                      '">#' +
                      esc(t) +
                      "</span>"
                    );
                  })
                  .join("") +
                "</div>"
              : "") +
            "</article>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderArticleList(ctx, col, filtered, selecting) {
    var icon = global.TauIcons.render;
    if (!filtered.length) {
      return '<div class="m-card" style="text-align:center;color:var(--tau-ink-3);padding:26px 16px;">当前筛选下暂无文章</div>';
    }
    return (
      '<div class="m-card-grid">' +
      filtered
        .map(function (a) {
          var checked = col.selected.indexOf(a.id) >= 0;
          var cls =
            "m-card" + (selecting ? " selectable" : "") + (selecting && checked ? " selected" : "");
          return (
            '<article class="' +
            cls +
            '"' +
            (selecting
              ? ' data-action="batch-toggle-item" data-id="' +
                a.id +
                '" role="checkbox" aria-checked="' +
                checked +
                '"'
              : "") +
            ">" +
            (a.hasCover
              ? '<div class="article-card-cover"><span class="article-cover-caption">' +
                esc(a.coverCaption) +
                "</span></div>"
              : "") +
            '<div class="m-card-head">' +
            (selecting
              ? '<span class="select-check-circle' +
                (checked ? " checked" : "") +
                '">' +
                (checked ? icon("check", 12) : "") +
                "</span>"
              : "") +
            (a.isTop
              ? '<span class="m-inline-tag tone-accent">' + icon("pin", 11) + "置顶</span>"
              : "") +
            '<span class="m-card-time tabular">' +
            esc(a.timeLabel) +
            "</span>" +
            (!selecting
              ? '<button type="button" class="card-more-btn" data-action="batch-article-menu" data-id="' +
                a.id +
                '" title="更多操作（含多选整理）">' +
                icon("more", 16) +
                "</button>"
              : "") +
            "</div>" +
            '<div class="article-title">' +
            esc(a.title) +
            "</div>" +
            '<p class="m-card-excerpt">' +
            esc(a.excerpt) +
            "</p>" +
            '<div class="article-meta tabular"><span>' +
            a.words +
            " 字</span><span>·</span><span>约 " +
            a.readMins +
            " 分钟</span>" +
            (a.tags.length
              ? "<span>·</span><span>" +
                a.tags
                  .map(function (t) {
                    return "#" + esc(t);
                  })
                  .join(" ") +
                "</span>"
              : "") +
            "</div></article>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderMain(ctx) {
    var icon = global.TauIcons.render;
    var col = getActiveCollection(ctx);
    var selecting = isSelecting(ctx);
    var filtered = getFilteredItems(col);
    var tags = collectTagCounts(col.items);
    var selectedItems = filtered.filter(function (it) {
      return col.selected.indexOf(it.id) >= 0;
    });
    var allSelected = filtered.length > 0 && selectedItems.length === filtered.length;

    var headerHtml = "";
    if (selecting) {
      headerHtml =
        '<header class="select-top-bar">' +
        '<button type="button" class="select-text-btn muted" data-action="batch-exit">完成</button>' +
        '<span class="select-count-pill tabular">已选 ' +
        selectedItems.length +
        " " +
        col.unit +
        "</span>" +
        '<button type="button" class="select-text-btn" data-action="batch-toggle-all">' +
        (allSelected ? "取消全选" : "全选") +
        "</button></header>";
    } else if (isArticleMode(ctx)) {
      headerHtml =
        '<header class="m-page-header">' +
        '<button type="button" class="m-back-btn" data-action="batch-back-me" aria-label="返回我的">' +
        icon("chevronLeft", 20) +
        "</button>" +
        '<div class="m-header-center"><span class="m-header-title">文章库</span></div>' +
        '<button type="button" class="m-back-btn" data-action="toast" data-msg="新建文章">' +
        icon("plus", 19) +
        "</button></header>";
    } else {
      headerHtml =
        '<header class="m-tab-header">' +
        '<div class="m-tab-title-group"><h2 class="m-tab-title">卡片</h2>' +
        '<div class="m-tab-meta-line"><span class="tabular">' +
        col.items.length +
        " 张卡片</span><span>·</span>" +
        '<button type="button" class="sort-trigger-btn" data-action="toast" data-msg="打开卡片排序菜单">' +
        esc(ctx.state.batch.cardSort) +
        icon("chevronDown", 13) +
        "</button></div></div>" +
        '<div class="m-icon-actions">' +
        (ctx.device === "phone"
          ? '<button type="button" class="m-icon-btn" data-action="toast" data-msg="搜索卡片">' +
            icon("search", 18) +
            "</button>"
          : "") +
        '<button type="button" class="m-icon-btn" data-action="toast" data-msg="新建卡片">' +
        icon("plus", 19) +
        "</button></div></header>";
    }

    var tagBarHtml =
      '<div class="m-tag-bar"><div class="m-tag-strip">' +
      '<button type="button" class="m-chip' +
      (col.tagFilter === "all" ? " active" : "") +
      '" data-action="batch-set-tag-filter" data-tag="all">全部 <span class="chip-count tabular">' +
      col.items.length +
      "</span></button>" +
      tags
        .map(function (t) {
          var tone = global.TauMockData.getTagTone(t.name);
          return (
            '<button type="button" class="m-chip has-tone tag-tone-' +
            tone +
            (col.tagFilter === t.name ? " active" : "") +
            '" data-action="batch-set-tag-filter" data-tag="' +
            esc(t.name) +
            '"><span class="m-tag-dot"></span>' +
            esc(t.name) +
            ' <span class="chip-count tabular">' +
            t.count +
            "</span></button>"
          );
        })
        .join("") +
      "</div></div>";

    var bottomBar = "";
    if (selecting) {
      bottomBar = renderBatchBar(ctx, col, selectedItems);
    } else if (ctx.device === "phone" && !isArticleMode(ctx)) {
      bottomBar = ctx.renderPhoneDock("cards");
    }

    return (
      headerHtml +
      tagBarHtml +
      '<div class="m-scroll">' +
      (isArticleMode(ctx)
        ? renderArticleList(ctx, col, filtered, selecting)
        : renderCardList(ctx, col, filtered, selecting)) +
      "</div>" +
      bottomBar
    );
  }

  function openCardActionSheet(ctx, card, isArticle) {
    var icon = global.TauIcons.render;
    var kindName = isArticle ? "文章" : "卡片";
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div><div class="as-header"><div class="as-kind">' +
      kindName +
      '操作</div><div class="as-title">' +
      esc(card.title) +
      '</div><div class="as-subtitle">长按任意' +
      kindName +
      '也可唤起此菜单</div></div><div class="as-list">' +
      '<button type="button" class="as-item" data-action="batch-enter-with" data-id="' +
      card.id +
      '"><span class="as-tone-chip as-tone-apricot">' +
      icon("checkSquare", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">多选整理…</span><span class="as-item-desc">选中此条并进入批量标签、置顶或合并导出</span></div></button>' +
      '<button type="button" class="as-item" data-action="batch-single-pin" data-id="' +
      card.id +
      '"><span class="as-tone-chip as-tone-butter">' +
      icon(card.isTop ? "pinOff" : "pin", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">' +
      (card.isTop ? "取消置顶" : "置顶" + kindName) +
      "</span></div></button>" +
      '<button type="button" class="as-item" data-action="toast" data-msg="打开单篇分享与导出面板"><span class="as-tone-chip as-tone-sky">' +
      icon("externalLink", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">分享与导出</span></div></button>' +
      '<div class="as-divider"></div>' +
      '<button type="button" class="as-item" data-action="toast" data-msg="演示态请进入多选体验批量删除"><span class="as-tone-chip as-tone-rose">' +
      icon("trash", 17) +
      '</span><div class="as-item-main"><span class="as-item-label danger">删除' +
      kindName +
      "</span></div></button>" +
      '</div><div class="as-cancel-wrap"><button type="button" class="as-cancel-btn" data-action="sheet-close">取消</button></div>' +
      "</div></div>";
    ctx.openSheet(html);
  }

  /* =========================================================================
     重做的三态暖纸标签选择浮层（对齐 ContentTagTreeSheet.tsx）
     - 每个标签只出现一次，无重复「添加区/移除区」胶囊堆叠
     - 顶部单一搜索框，无精确匹配时首行自然浮出「＋ 新建并添加」
     - 每行支持三态循环：
       原状为 all    -> 点一次变 remove（将移除） -> 再点回到原状 all
       原状为 partial -> 点一次变 add（全部加上） -> 再点变 remove（全部移除） -> 再点回到原状 partial
       原状为 none   -> 点一次变 add（全部加上） -> 再点回到原状 none
     ========================================================================= */
  var tagDraft = { keyword: "", overrides: {}, created: [] };

  function computeInitialTagState(tag, selectedItems) {
    var count = 0;
    selectedItems.forEach(function (it) {
      if (it.tags.indexOf(tag) >= 0) count += 1;
    });
    if (count === 0) return { state: "none", count: 0 };
    if (count === selectedItems.length) return { state: "all", count: count };
    return { state: "partial", count: count };
  }

  function openBatchTagSheet(ctx, reset, preserveSearchFocus) {
    var icon = global.TauIcons.render;
    var col = getActiveCollection(ctx);
    var selectedItems = col.items.filter(function (it) {
      return col.selected.indexOf(it.id) >= 0;
    });
    if (reset) {
      tagDraft = { keyword: "", overrides: {}, created: [] };
    }

    var allTags = ["产品", "设计", "架构", "效率", "阅读", "回顾"];
    col.items.forEach(function (it) {
      it.tags.forEach(function (t) {
        if (allTags.indexOf(t) < 0) allTags.push(t);
      });
    });
    tagDraft.created.forEach(function (t) {
      if (allTags.indexOf(t) < 0) allTags.unshift(t);
    });

    /* 按「已全部拥有 → 部分拥有 → 未拥有」自然排序，方便一眼定位 */
    var sortedTags = allTags.slice().sort(function (a, b) {
      var rank = { all: 0, partial: 1, none: 2 };
      var ra = rank[computeInitialTagState(a, selectedItems).state];
      var rb = rank[computeInitialTagState(b, selectedItems).state];
      return ra - rb;
    });

    var kw = tagDraft.keyword.trim().replace(/^#/, "");
    var kwLower = kw.toLowerCase();
    var visibleTags = kwLower
      ? sortedTags.filter(function (t) {
          return t.toLowerCase().indexOf(kwLower) >= 0;
        })
      : sortedTags;
    var hasExact =
      kw &&
      allTags.some(function (t) {
        return t.toLowerCase() === kwLower;
      });

    var addCount = 0;
    var remCount = 0;
    Object.keys(tagDraft.overrides).forEach(function (t) {
      if (tagDraft.overrides[t] === "add") addCount += 1;
      else if (tagDraft.overrides[t] === "remove") remCount += 1;
    });

    var rowsHtml = "";
    if (kw && !hasExact) {
      rowsHtml +=
        '<button type="button" class="tag-sheet-row tag-create-row" data-action="batch-tag-create" data-tag="' +
        esc(kw) +
        '">' +
        '<span class="tag-create-icon">' +
        icon("plus", 13) +
        "</span>" +
        '<span class="tag-sheet-name active" style="color:var(--tau-accent-text);">新建并添加「#' +
        esc(kw) +
        "」</span></button>";
    }

    rowsHtml += visibleTags
      .map(function (t) {
        var base = computeInitialTagState(t, selectedItems);
        var ov = tagDraft.overrides[t] || null; // "add" | "remove" | null
        var tone = global.TauMockData.getTagTone(t);

        var checkCls = "none";
        var checkIcon = "";
        var nameCls = "tag-sheet-name";
        var pillHtml = "";

        if (ov === "add") {
          checkCls = "all";
          checkIcon = icon("check", 13);
          nameCls += " active";
          pillHtml = '<span class="tag-sheet-pill add">将添加</span>';
        } else if (ov === "remove") {
          checkCls = "removing";
          checkIcon = icon("x", 12);
          nameCls += " removing";
          pillHtml = '<span class="tag-sheet-pill remove">将移除</span>';
        } else if (base.state === "all") {
          checkCls = "all";
          checkIcon = icon("check", 13);
          nameCls += " active";
        } else if (base.state === "partial") {
          checkCls = "partial";
          checkIcon = icon("minus", 13);
          nameCls += " active";
          pillHtml =
            '<span class="tag-sheet-pill partial tabular">' +
            base.count +
            "/" +
            selectedItems.length +
            " 已有</span>";
        }

        return (
          '<button type="button" class="tag-sheet-row tag-tone-' +
          tone +
          '" data-action="batch-tag-cycle" data-tag="' +
          esc(t) +
          '">' +
          '<span class="tag-sheet-dot"></span>' +
          '<span class="' +
          nameCls +
          '">' +
          esc(t) +
          "</span>" +
          pillHtml +
          '<span class="tag-tri-check ' +
          checkCls +
          '">' +
          checkIcon +
          "</span></button>"
        );
      })
      .join("");

    if (!rowsHtml) {
      rowsHtml =
        '<div style="padding:20px;text-align:center;color:var(--tau-ink-3);font-size:13px;">没有匹配的标签</div>';
    }

    var summaryParts = [];
    if (addCount > 0) summaryParts.push("+" + addCount + " 添加");
    if (remCount > 0) summaryParts.push("-" + remCount + " 移除");
    var ctaLabel =
      summaryParts.length > 0
        ? "应用到 " + selectedItems.length + " " + col.unit + "（" + summaryParts.join(" · ") + "）"
        : "点选标签以添加或移除";

    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">整理标签</div>' +
      '<div class="bs-subtitle">已选 ' +
      selectedItems.length +
      " " +
      col.unit +
      col.title +
      " · 支持全选 / 半选 / 移除三态</div>" +
      '<div class="bs-body">' +
      '<div class="sheet-search-field">' +
      icon("search", 15) +
      '<input type="text" placeholder="搜索或输入新标签名…" value="' +
      esc(tagDraft.keyword) +
      '" data-input="batch-tag-search" aria-label="搜索或新建标签" />' +
      (tagDraft.keyword
        ? '<button type="button" class="sheet-search-clear" data-action="batch-tag-clear-kw" aria-label="清除">' +
          icon("x", 13) +
          "</button>"
        : "") +
      "</div>" +
      '<div class="sheet-group-box"><div class="tag-sheet-list">' +
      rowsHtml +
      "</div></div>" +
      '<button type="button" class="m-btn-primary" data-action="batch-commit-tags"' +
      (addCount === 0 && remCount === 0 ? " disabled" : "") +
      ">" +
      ctaLabel +
      "</button>" +
      "</div></div></div>";

    ctx.openSheet(html);
    if (preserveSearchFocus) {
      var el = document.querySelector('[data-input="batch-tag-search"]');
      if (el) {
        el.focus();
        var len = el.value.length;
        el.setSelectionRange(len, len);
      }
    }
  }

  function openExportSheet(ctx) {
    var icon = global.TauIcons.render;
    var col = getActiveCollection(ctx);
    var selectedItems = col.items.filter(function (it) {
      return col.selected.indexOf(it.id) >= 0;
    });
    var preview = selectedItems
      .map(function (it) {
        return "## " + it.title + "\n\n" + it.excerpt;
      })
      .join("\n\n---\n\n");

    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div><div class="bs-title">合并导出 Markdown（' +
      selectedItems.length +
      " " +
      col.unit +
      '）</div><div class="bs-body"><div class="sheet-section-title">合并预览（按当前列表顺序）</div>' +
      '<pre class="md-preview-box">' +
      esc(preview) +
      '</pre><div style="display:flex;flex-direction:column;gap:9px;">' +
      '<button type="button" class="m-btn-primary" data-action="batch-export-run" data-mode="share">' +
      icon("fileDown", 17) +
      "分享合并后的 .md 文件</button>" +
      '<button type="button" class="m-btn-secondary" data-action="batch-export-run" data-mode="copy">' +
      icon("copy", 16) +
      "复制全部 Markdown 到剪贴板</button></div></div></div></div>";
    ctx.openSheet(html);
  }

  function openDeleteConfirm(ctx) {
    var col = getActiveCollection(ctx);
    var count = col.selected.length;
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div><div class="bs-title">删除所选 ' +
      count +
      " " +
      col.unit +
      col.title +
      '？</div><div class="bs-body"><p style="margin:0 2px 16px;font-size:13.5px;color:var(--tau-ink-2);line-height:1.6;">删除后将从本地资料库移除；若部分条目删除失败，会保留未完成项并提示重试。</p>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;">' +
      '<button type="button" class="m-btn-secondary" data-action="sheet-close">取消</button>' +
      '<button type="button" class="m-btn-danger" data-action="batch-confirm-delete">确认删除</button>' +
      "</div></div></div></div>";
    ctx.openSheet(html);
  }

  function renderSpec(ctx) {
    var isTablet = ctx.device === "tablet";
    var badge = isTablet
      ? '<span class="spec-badge ios">平板 920px · 两列卡片网格 + 居中批量浮岛 + 居中标签浮层</span>'
      : '<span class="spec-badge full">手机 390px · 常态零占位 + 重做三态暖纸标签列表</span>';
    return (
      '<div class="spec-card">' +
      badge +
      "<h3>标签浮层重做与平板适配要点</h3>" +
      '<ul class="spec-list">' +
      "<li><strong>重做的三态标签 Sheet</strong>：完全对齐 <code>ContentTagTreeSheet.tsx</code>——单个搜索框（输入不存在标签时首行浮出「＋ 新建并添加」）+ 单组暖纸圆角列表（每标签仅出现一次，左侧 8px 柔彩色点，右侧全选 <code>✓</code> / 半选 <code>−</code> / 将移除 <code>×</code> 三态切换）。</li>" +
      "<li><strong>平板两列 + 精致浮岛</strong>：按 <code>tablet-layout.md</code> 切为两列卡片/文章网格；底部批量栏收敛为居中 <code>440px</code> 浮岛，浮层自动居中模态化。</li>" +
      "<li><strong>常态零占位与不粘连选中</strong>：默认态无勾选列；多选态未选圆框透明细描边、已选卡片保留独立间距。</li>" +
      "</ul></div>" +
      '<div class="spec-card"><h3>可直接体验的交互</h3><div class="spec-try">' +
      '<span class="spec-try-chip">点「批量标签 Sheet（重做）」体验三态行</span>' +
      '<span class="spec-try-chip">在标签框输入新名字一键创建</span>' +
      '<span class="spec-try-chip">点半选标签「架构 (1/2)」循环三态</span>' +
      '<span class="spec-try-chip">切「平板 920px」看两列网格与居中浮层</span>' +
      "</div></div>"
    );
  }

  global.TauSceneBatch = {
    render: renderMain,
    afterRender: function (ctx) {
      if (ctx.substate === "batch-tags") {
        openBatchTagSheet(ctx, true, false);
      }
    },
    renderSpec: renderSpec,
    handleInput: function (ctx, inputKey, value) {
      if (inputKey === "batch-tag-search") {
        tagDraft.keyword = value;
        openBatchTagSheet(ctx, false, true);
        return true;
      }
      return false;
    },
    handleAction: function (ctx, action, el) {
      var b = ctx.state.batch;
      var col = getActiveCollection(ctx);

      if (action === "batch-card-menu") {
        var cid = Number(el.getAttribute("data-id"));
        var card = b.cards.find(function (c) {
          return c.id === cid;
        });
        if (card) openCardActionSheet(ctx, card, false);
        return true;
      }
      if (action === "batch-article-menu") {
        var aid = Number(el.getAttribute("data-id"));
        var article = b.articles.find(function (a) {
          return a.id === aid;
        });
        if (article) openCardActionSheet(ctx, article, true);
        return true;
      }
      if (action === "batch-back-me") {
        ctx.setScene("public-share", "settings");
        return true;
      }
      if (action === "batch-single-pin") {
        var spid = Number(el.getAttribute("data-id"));
        var list = isArticleMode(ctx) ? b.articles : b.cards;
        var targetCard = list.find(function (c) {
          return c.id === spid;
        });
        if (targetCard) {
          targetCard.isTop = !targetCard.isTop;
          ctx.closeSheet();
          ctx.showToast(targetCard.isTop ? "已置顶" : "已取消置顶");
          ctx.render();
        }
        return true;
      }
      if (action === "batch-enter-with") {
        var initId = Number(el.getAttribute("data-id"));
        if (isArticleMode(ctx)) {
          b.articlesSelected = [initId];
          b.articlesIdle = false;
          ctx.closeSheet();
          ctx.render();
        } else {
          b.cardsSelected = [initId];
          ctx.closeSheet();
          ctx.setSubstate("cards-select");
        }
        return true;
      }
      if (action === "batch-exit") {
        if (isArticleMode(ctx)) {
          b.articlesIdle = true;
          ctx.showToast("已退出文章库多选，恢复常态零占位（点 ⋯ 可再进）");
          ctx.render();
        } else {
          ctx.setSubstate("cards-idle");
        }
        return true;
      }
      if (action === "batch-toggle-item") {
        var tid = Number(el.getAttribute("data-id"));
        var idx = col.selected.indexOf(tid);
        if (idx >= 0) col.selected.splice(idx, 1);
        else col.selected.push(tid);
        ctx.render({ skipAfter: true });
        return true;
      }
      if (action === "batch-toggle-all") {
        var filtered = getFilteredItems(col);
        var allIn =
          filtered.length > 0 &&
          filtered.every(function (it) {
            return col.selected.indexOf(it.id) >= 0;
          });
        col.selected.splice(0, col.selected.length);
        if (!allIn) {
          filtered.forEach(function (it) {
            col.selected.push(it.id);
          });
        }
        ctx.render({ skipAfter: true });
        return true;
      }
      if (action === "batch-set-tag-filter") {
        var nextTag = el.getAttribute("data-tag");
        if (isArticleMode(ctx)) b.articleTagFilter = nextTag;
        else b.cardTagFilter = nextTag;
        if (isSelecting(ctx)) {
          col.selected.splice(0, col.selected.length);
          ctx.showToast("切换筛选已清空当前选择，防误操作隐藏项");
        }
        ctx.render({ skipAfter: true });
        return true;
      }
      if (action === "batch-open-tags") {
        openBatchTagSheet(ctx, true, false);
        return true;
      }
      if (action === "batch-tag-clear-kw") {
        tagDraft.keyword = "";
        openBatchTagSheet(ctx, false, true);
        return true;
      }
      if (action === "batch-tag-create") {
        var newName = el.getAttribute("data-tag");
        if (newName && tagDraft.created.indexOf(newName) < 0) {
          tagDraft.created.unshift(newName);
        }
        tagDraft.overrides[newName] = "add";
        tagDraft.keyword = "";
        openBatchTagSheet(ctx, false, false);
        return true;
      }
      if (action === "batch-tag-cycle") {
        var tag = el.getAttribute("data-tag");
        var selectedItems = col.items.filter(function (it) {
          return col.selected.indexOf(it.id) >= 0;
        });
        var baseState = computeInitialTagState(tag, selectedItems).state;
        var curOv = tagDraft.overrides[tag] || null;

        if (baseState === "all") {
          if (curOv === "remove") delete tagDraft.overrides[tag];
          else tagDraft.overrides[tag] = "remove";
        } else if (baseState === "partial") {
          if (curOv === null) tagDraft.overrides[tag] = "add";
          else if (curOv === "add") tagDraft.overrides[tag] = "remove";
          else delete tagDraft.overrides[tag];
        } else {
          if (curOv === "add") delete tagDraft.overrides[tag];
          else tagDraft.overrides[tag] = "add";
        }
        openBatchTagSheet(ctx, false, false);
        return true;
      }
      if (action === "batch-commit-tags") {
        var targets = col.items.filter(function (it) {
          return col.selected.indexOf(it.id) >= 0;
        });
        var adds = [];
        var rems = [];
        Object.keys(tagDraft.overrides).forEach(function (t) {
          if (tagDraft.overrides[t] === "add") adds.push(t);
          else if (tagDraft.overrides[t] === "remove") rems.push(t);
        });
        targets.forEach(function (it) {
          var next = it.tags.filter(function (t) {
            return rems.indexOf(t) < 0;
          });
          adds.forEach(function (t) {
            if (next.indexOf(t) < 0) next.push(t);
          });
          it.tags = next;
        });
        ctx.closeSheet();
        ctx.showToast("已更新 " + targets.length + " " + col.unit + col.title + "的标签");
        if (ctx.substate === "batch-tags") {
          ctx.setSubstate("cards-select");
        } else {
          ctx.render();
        }
        return true;
      }
      if (action === "batch-toggle-pin") {
        var pTargets = col.items.filter(function (it) {
          return col.selected.indexOf(it.id) >= 0;
        });
        var nextPinned = !pTargets.every(function (it) {
          return it.isTop;
        });
        pTargets.forEach(function (it) {
          it.isTop = nextPinned;
        });
        ctx.showToast(
          (nextPinned ? "已批量置顶 " : "已批量取消置顶 ") +
            pTargets.length +
            " " +
            col.unit +
            col.title
        );
        ctx.render({ skipAfter: true });
        return true;
      }
      if (action === "batch-open-export") {
        openExportSheet(ctx);
        return true;
      }
      if (action === "batch-export-run") {
        var mode = el.getAttribute("data-mode");
        var count = col.selected.length;
        ctx.closeSheet();
        ctx.showToast(
          mode === "copy"
            ? "已复制 " + count + " " + col.unit + "合并后的 Markdown"
            : "已生成合并 .md 文件并唤起系统分享面板"
        );
        return true;
      }
      if (action === "batch-ask-delete") {
        openDeleteConfirm(ctx);
        return true;
      }
      if (action === "batch-confirm-delete") {
        var delCount = col.selected.length;
        if (isArticleMode(ctx)) {
          b.articles = b.articles.filter(function (a) {
            return b.articlesSelected.indexOf(a.id) < 0;
          });
          b.articlesSelected = [];
        } else {
          b.cards = b.cards.filter(function (c) {
            return b.cardsSelected.indexOf(c.id) < 0;
          });
          b.cardsSelected = [];
        }
        ctx.closeSheet();
        ctx.showToast("已删除 " + delCount + " " + col.unit + col.title);
        ctx.render({ skipAfter: true });
        return true;
      }
      return false;
    },
  };
})(window);
