/* 场景 1 & 2：卡片库标签筛选 + 文章库标签筛选（含层级标签抽屉与 iOS 顶栏/底栏适配） */
window.MockSceneTags = (function () {
  var ic = window.MockIcons;

  function esc(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** 按一级根标签名确定性映射到主题 5 色（同层级子标签共用色系） */
  function tagToneClass(tag) {
    var root = String(tag || "").split("/")[0];
    var hash = 2166136261;
    for (var i = 0; i < root.length; i += 1) {
      hash ^= root.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    var slot = ((hash >>> 0) % 5) + 1;
    return "tag-tone-" + slot;
  }

  function renderInlineTag(tag, extraStyle) {
    var tone = tagToneClass(tag);
    return (
      '<span class="m-inline-tag ' +
      tone +
      '"' +
      (extraStyle ? ' style="' + extraStyle + '"' : "") +
      ">" +
      '<span class="m-tag-dot" aria-hidden="true"></span>' +
      "<span>" +
      esc(tag) +
      "</span>" +
      "</span>"
    );
  }

  /** 构建层级标签树（与桌面 buildTagTree 口径一致：父级自动汇总子级条目数） */
  function buildTagStats(items) {
    var exact = {};
    var tree = {};
    var untagged = 0;
    items.forEach(function (item) {
      if (!item.tags || item.tags.length === 0) {
        untagged += 1;
        return;
      }
      var seenPrefixes = {};
      item.tags.forEach(function (tag) {
        exact[tag] = (exact[tag] || 0) + 1;
        var parts = tag.split("/");
        var acc = "";
        parts.forEach(function (seg) {
          acc = acc ? acc + "/" + seg : seg;
          if (!seenPrefixes[acc]) {
            seenPrefixes[acc] = true;
            tree[acc] = (tree[acc] || 0) + 1;
          }
        });
      });
    });

    var topTags = Object.keys(tree)
      .filter(function (k) {
        return k.indexOf("/") === -1;
      })
      .sort(function (a, b) {
        return tree[b] - tree[a] || a.localeCompare(b);
      })
      .map(function (name) {
        return { name: name, count: tree[name] };
      });

    var allTags = Object.keys(tree)
      .sort(function (a, b) {
        return a.localeCompare(b);
      })
      .map(function (name) {
        return { name: name, depth: name.split("/").length - 1, count: tree[name] };
      });

    return { topTags: topTags, allTags: allTags, untagged: untagged };
  }

  function matchTagFilter(item, filter) {
    if (!filter || filter.mode === "all") return true;
    if (filter.mode === "untagged") return !item.tags || item.tags.length === 0;
    var target = filter.tag;
    return (item.tags || []).some(function (t) {
      return t === target || t.indexOf(target + "/") === 0;
    });
  }

  function renderTagBar(stats, filter, domain) {
    var chips = [];
    var isAll = filter.mode === "all";
    chips.push(
      '<button type="button" class="m-chip' +
        (isAll ? " active" : "") +
        '" data-act="tag-all" data-domain="' +
        domain +
        '">全部</button>'
    );

    if (filter.mode === "tag" && filter.tag.indexOf("/") !== -1) {
      var childTone = tagToneClass(filter.tag);
      chips.push(
        '<button type="button" class="m-chip has-tone active ' +
          childTone +
          '" data-act="tag-clear" data-domain="' +
          domain +
          '">' +
          '<span class="m-tag-dot" aria-hidden="true"></span>' +
          "<span>" +
          esc(filter.tag) +
          "</span>" +
          '<span class="m-chip-clear">×</span></button>'
      );
    } else if (filter.mode === "untagged") {
      chips.push(
        '<button type="button" class="m-chip active" data-act="tag-clear" data-domain="' +
          domain +
          '">' +
          '<span class="m-tag-dot muted" aria-hidden="true"></span><span>无标签</span>' +
          '<span class="m-chip-clear">×</span></button>'
      );
    }

    stats.topTags.forEach(function (t) {
      var active = filter.mode === "tag" && filter.tag === t.name;
      var tone = tagToneClass(t.name);
      chips.push(
        '<button type="button" class="m-chip has-tone ' +
          tone +
          (active ? " active" : "") +
          '" data-act="tag-pick" data-domain="' +
          domain +
          '" data-tag="' +
          esc(t.name) +
          '">' +
          '<span class="m-tag-dot" aria-hidden="true"></span>' +
          "<span>" +
          esc(t.name) +
          "</span>" +
          '<span class="chip-count tabular">' +
          t.count +
          "</span></button>"
      );
    });

    return (
      '<div class="m-tag-bar">' +
      '<div class="m-tag-strip">' +
      chips.join("") +
      "</div>" +
      '<button type="button" class="m-tag-more-btn" data-act="tag-sheet" data-domain="' +
      domain +
      '">' +
      ic("sliders", 14) +
      "<span>标签</span>" +
      "</button>" +
      "</div>"
    );
  }

  function renderCards(state) {
    var isIos = state.build === "ios-no-ai";
    var filter = state.cardFilter;
    var stats = buildTagStats(window.MockData.cards);
    var list = window.MockData.cards.filter(function (c) {
      return matchTagFilter(c, filter);
    });
    var subText =
      filter.mode === "all"
        ? "共 " + window.MockData.cards.length + " 张卡片"
        : filter.mode === "untagged"
          ? "无标签 · " + list.length + " 张"
          : "#" + filter.tag + " · " + list.length + " 张";

    var bodyHtml =
      list.length === 0
        ? '<div class="m-empty">' +
          ic("tag", 28) +
          "<p>当前标签下暂无卡片</p>" +
          '<button type="button" class="m-empty-btn" data-act="tag-all" data-domain="cards">查看全部卡片</button></div>'
        : list
            .map(function (c) {
              var tagsHtml = c.tags.length
                ? '<div class="m-card-tags">' +
                  c.tags
                    .map(function (t) {
                      return renderInlineTag(t);
                    })
                    .join("") +
                  "</div>"
                : "";
              return (
                '<article class="m-card">' +
                '<div class="m-card-head"><span class="m-card-time tabular">' +
                esc(c.time) +
                "</span></div>" +
                '<div class="m-card-body">' +
                esc(c.body) +
                "</div>" +
                tagsHtml +
                "</article>"
              );
            })
            .join("");

    return {
      surfaceTop: false,
      showDock: true,
      activeTab: "cardsLibrary",
      html:
        '<header class="m-tab-header">' +
        '<div><h2 class="m-tab-title">卡片库</h2><p class="m-tab-sub tabular">' +
        esc(subText) +
        "</p></div>" +
        '<div class="m-icon-actions">' +
        '<button type="button" class="m-icon-btn" data-act="goto-search" aria-label="搜索">' +
        ic("search", 18) +
        "</button>" +
        '<button type="button" class="m-icon-btn" data-act="toast-create-card" aria-label="' +
        (isIos ? "新建卡片" : "全局新建") +
        '">' +
        ic("plus", 19) +
        "</button>" +
        "</div>" +
        "</header>" +
        '<div class="m-scroll">' +
        renderTagBar(stats, filter, "cards") +
        bodyHtml +
        "</div>",
    };
  }

  function renderArticles(state) {
    var filter = state.articleFilter;
    var stats = buildTagStats(window.MockData.articles);
    var list = window.MockData.articles.filter(function (a) {
      return matchTagFilter(a, filter);
    });
    var subText =
      filter.mode === "all"
        ? list.length + " 篇文章"
        : filter.mode === "untagged"
          ? "无标签 · " + list.length + " 篇"
          : "#" + filter.tag + " · " + list.length + " 篇";

    var bodyHtml =
      list.length === 0
        ? '<div class="m-empty">' +
          ic("newspaper", 28) +
          "<p>当前标签下暂无文章</p>" +
          '<button type="button" class="m-empty-btn" data-act="tag-all" data-domain="articles">查看全部文章</button></div>'
        : list
            .map(function (a, idx) {
              if (idx === 0 && a.pinned) {
                return (
                  '<article class="m-card">' +
                  '<div class="m-article-cover" style="background:' +
                  a.cover +
                  '">' +
                  '<span class="m-pin-pill">' +
                  ic("star", 11) +
                  "置顶</span>" +
                  "</div>" +
                  '<h3 class="m-article-title">' +
                  esc(a.title) +
                  "</h3>" +
                  '<p class="m-article-excerpt">' +
                  esc(a.excerpt) +
                  "</p>" +
                  '<div class="m-meta-line tabular"><span>' +
                  esc(a.date) +
                  "</span><span>·</span><span>" +
                  a.words.toLocaleString() +
                  " 字</span><span>·</span><span>" +
                  a.readMin +
                  " 分钟</span>" +
                  (a.tags[0] ? renderInlineTag(a.tags[0], "margin-left:auto") : "") +
                  "</div>" +
                  "</article>"
                );
              }
              return (
                '<article class="m-card">' +
                '<div class="m-article-row">' +
                '<div style="flex:1;min-width:0">' +
                '<h3 class="m-article-title">' +
                esc(a.title) +
                "</h3>" +
                '<p class="m-article-excerpt">' +
                esc(a.excerpt) +
                "</p>" +
                '<div class="m-meta-line tabular"><span>' +
                esc(a.date) +
                "</span><span>·</span><span>" +
                a.words.toLocaleString() +
                " 字</span>" +
                (a.tags[0] ? renderInlineTag(a.tags[0], "margin-left:auto") : "") +
                "</div>" +
                "</div>" +
                '<div class="m-article-thumb" style="background:' +
                a.cover +
                '"></div>' +
                "</div>" +
                "</article>"
              );
            })
            .join("");

    return {
      surfaceTop: false,
      showDock: false,
      html:
        '<header class="m-page-header">' +
        '<button type="button" class="m-back-btn" data-act="noop-back">' +
        ic("back", 19) +
        "</button>" +
        '<div style="text-align:center;min-width:0">' +
        '<div class="m-header-title">文章</div>' +
        '<div style="font-size:11px;color:var(--tau-ink-3)" class="tabular">' +
        esc(subText) +
        "</div>" +
        "</div>" +
        '<button type="button" class="m-back-btn" data-act="goto-search">' +
        ic("search", 17) +
        "</button>" +
        "</header>" +
        '<div class="m-scroll">' +
        renderTagBar(stats, filter, "articles") +
        bodyHtml +
        "</div>",
    };
  }

  function renderTagSheet(domain, state) {
    var items = domain === "cards" ? window.MockData.cards : window.MockData.articles;
    var filter = domain === "cards" ? state.cardFilter : state.articleFilter;
    var stats = buildTagStats(items);
    var q = (state.tagSheetQuery || "").trim().toLowerCase();
    var rows = stats.allTags.filter(function (t) {
      return !q || t.name.toLowerCase().indexOf(q) !== -1;
    });
    var checkHtml = '<span class="check-bubble">' + ic("checkMark", 12) + "</span>";

    return (
      '<div class="m-sheet-backdrop" data-act="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">' +
      (domain === "cards" ? "筛选卡片标签" : "筛选文章标签") +
      "</div>" +
      '<div class="bs-body">' +
      '<div class="sheet-search-field">' +
      ic("search", 16) +
      '<input data-input="tag-sheet-q" value="' +
      esc(state.tagSheetQuery || "") +
      '" placeholder="查找标签…" />' +
      "</div>" +
      '<div class="tau-group divided">' +
      '<button type="button" class="m-list-row" style="border:0" data-act="sheet-tag-all" data-domain="' +
      domain +
      '">' +
      '<span class="m-row-main"><span class="m-row-title" style="font-size:14px">全部内容</span></span>' +
      '<span class="tabular" style="font-size:12px;color:var(--tau-ink-3);margin-right:4px">' +
      items.length +
      "</span>" +
      (filter.mode === "all" ? checkHtml : "") +
      "</button>" +
      '<button type="button" class="m-list-row" style="border:0" data-act="sheet-tag-untagged" data-domain="' +
      domain +
      '">' +
      '<span class="m-tag-dot muted" aria-hidden="true"></span>' +
      '<span class="m-row-main"><span class="m-row-title" style="font-size:14px">无标签</span></span>' +
      '<span class="tabular" style="font-size:12px;color:var(--tau-ink-3);margin-right:4px">' +
      stats.untagged +
      "</span>" +
      (filter.mode === "untagged" ? checkHtml : "") +
      "</button>" +
      rows
        .map(function (t) {
          var active = filter.mode === "tag" && filter.tag === t.name;
          var tone = tagToneClass(t.name);
          var indent = t.depth * 18;
          return (
            '<button type="button" class="m-list-row ' +
            tone +
            '" style="border:0;padding-left:' +
            (14 + indent) +
            "px;" +
            (active ? "background:var(--tag-soft)" : "") +
            '" data-act="sheet-tag-pick" data-domain="' +
            domain +
            '" data-tag="' +
            esc(t.name) +
            '">' +
            '<span class="m-tag-dot" aria-hidden="true"></span>' +
            '<span class="m-row-main"><span class="m-row-title" style="font-size:14px;color:' +
            (active ? "var(--tag-c)" : "var(--tau-ink-1)") +
            '">' +
            esc(t.name) +
            "</span>" +
            (t.depth === 0 ? '<div class="m-row-sub">选父标签自动包含子标签</div>' : "") +
            "</span>" +
            '<span class="tabular" style="font-size:12px;font-weight:600;margin-right:4px;color:' +
            (active ? "var(--tag-c)" : "var(--tau-ink-3)") +
            '">' +
            t.count +
            "</span>" +
            (active ? checkHtml : "") +
            "</button>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return {
    renderCards: renderCards,
    renderArticles: renderArticles,
    renderTagSheet: renderTagSheet,
    tagToneClass: tagToneClass,
    renderInlineTag: renderInlineTag,
  };
})();
