/* 场景 3：全局搜索类型筛选与即时检索（防抖、单行类型条+计数、关键词高亮、零命中切回全部） */
window.MockSceneSearch = (function () {
  var ic = window.MockIcons;

  var TYPES = [
    { key: "all", label: "全部" },
    { key: "card", label: "卡片" },
    { key: "article", label: "文章" },
    { key: "project-item", label: "项目" },
    { key: "diary-daily", label: "日记" },
    { key: "flashcard", label: "闪卡" },
    { key: "todo", label: "待办" },
    { key: "calendar-event", label: "日程" },
  ];

  function esc(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function highlight(text, query) {
    var safe = esc(text);
    var q = (query || "").trim();
    if (!q) return safe;
    var pattern = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return safe.replace(
      new RegExp("(" + pattern + ")", "gi"),
      '<mark class="m-search-mark">$1</mark>'
    );
  }

  function runQuery(query) {
    var q = (query || "").trim().toLowerCase();
    if (!q) return { allHits: [], counts: {} };
    var allHits = window.MockData.searchCorpus.filter(function (item) {
      return (
        item.title.toLowerCase().indexOf(q) !== -1 ||
        item.excerpt.toLowerCase().indexOf(q) !== -1 ||
        item.typeLabel.toLowerCase().indexOf(q) !== -1
      );
    });
    var counts = { all: allHits.length };
    allHits.forEach(function (item) {
      counts[item.type] = (counts[item.type] || 0) + 1;
    });
    return { allHits: allHits, counts: counts };
  }

  function render(state) {
    var q = state.searchQuery;
    var activeType = state.searchType;
    var hasQuery = q.trim().length > 0;
    var res = runQuery(q);
    var visible =
      activeType === "all"
        ? res.allHits
        : res.allHits.filter(function (item) {
            return item.type === activeType;
          });

    var chipsHtml = TYPES.map(function (tp) {
      var active = activeType === tp.key;
      var cnt = hasQuery ? res.counts[tp.key] || 0 : null;
      var dimStyle = hasQuery && cnt === 0 && !active ? ' style="opacity:0.55"' : "";
      return (
        '<button type="button" class="m-chip' +
        (active ? " active" : "") +
        '"' +
        dimStyle +
        ' data-act="search-type" data-type="' +
        tp.key +
        '">' +
        tp.label +
        (cnt !== null ? '<span class="chip-count tabular">' + cnt + "</span>" : "") +
        "</button>"
      );
    }).join("");

    var bodyHtml = "";
    if (!hasQuery) {
      bodyHtml =
        '<div style="margin-top:6px">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;padding:0 2px 8px">' +
        '<span style="font-size:13px;font-weight:800">最近搜索</span>' +
        '<span style="font-size:11.5px;color:var(--tau-ink-3)">输入即搜 · 180ms 防抖</span>' +
        "</div>" +
        '<div class="m-list-group">' +
        window.MockData.searchHistory
          .map(function (h) {
            return (
              '<button type="button" class="m-list-row" data-act="search-history" data-q="' +
              esc(h) +
              '">' +
              '<span style="color:var(--tau-ink-3)">' +
              ic("search", 16) +
              "</span>" +
              '<span class="m-row-main"><span class="m-row-title" style="font-weight:600">' +
              esc(h) +
              "</span></span>" +
              "</button>"
            );
          })
          .join("") +
        "</div>" +
        '<p style="margin:14px 4px 0;font-size:12px;color:var(--tau-ink-3)">' +
        "提示：可直接在上方输入「同步」「闪卡」「阅读」测试即时检索，防抖中间态不写入历史记录。" +
        "</p>" +
        "</div>";
    } else if (visible.length === 0) {
      var activeLabel =
        (
          TYPES.find(function (t) {
            return t.key === activeType;
          }) || {}
        ).label || "";
      bodyHtml =
        '<div class="m-empty" style="margin-top:12px">' +
        ic("search", 28) +
        "<p>" +
        (res.allHits.length > 0
          ? "在「" + esc(activeLabel) + "」中未找到「" + esc(q) + "」"
          : "未找到与「" + esc(q) + "」相关的内容") +
        "</p>" +
        (res.allHits.length > 0
          ? '<button type="button" class="m-empty-btn" data-act="search-type" data-type="all">在全部结果中查看 ' +
            res.allHits.length +
            " 条</button>"
          : "") +
        "</div>";
    } else {
      bodyHtml =
        '<div style="font-size:12px;font-weight:600;color:var(--tau-ink-3);margin:2px 2px 10px" class="tabular">' +
        "找到 " +
        visible.length +
        " 条结果 · FTS5 本地即时匹配" +
        "</div>" +
        visible
          .map(function (item) {
            return (
              '<article class="m-card" style="cursor:pointer" data-act="search-open" data-title="' +
              esc(item.title) +
              '" data-type="' +
              esc(item.typeLabel) +
              '">' +
              '<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">' +
              '<span class="m-kind-badge tone-' +
              item.tone +
              '">' +
              esc(item.typeLabel) +
              "</span>" +
              (item.container
                ? '<span style="font-size:11.5px;color:var(--tau-ink-3)">' +
                  esc(item.container) +
                  "</span>"
                : "") +
              '<span class="m-card-time">' +
              esc(item.time) +
              "</span>" +
              "</div>" +
              '<div style="font-size:14px;font-weight:700;color:var(--tau-ink-1);line-height:1.4">' +
              highlight(item.title, q) +
              "</div>" +
              '<div style="font-size:12.5px;color:var(--tau-ink-2);margin-top:4px;line-height:1.5">' +
              highlight(item.excerpt, q) +
              "</div>" +
              "</article>"
            );
          })
          .join("");
    }

    return {
      surfaceTop: false,
      showDock: false,
      html:
        '<div class="m-search-bar">' +
        '<div class="m-search-input-wrap">' +
        '<span style="color:var(--tau-ink-3);display:grid">' +
        ic("search", 16) +
        "</span>" +
        '<input class="m-search-input" id="mockSearchInput" data-input="search-q" value="' +
        esc(q) +
        '" placeholder="搜索卡片、文章、闪卡、待办…" />' +
        (hasQuery
          ? '<button type="button" style="color:var(--tau-ink-3);display:grid" data-act="search-clear">' +
            ic("close", 15) +
            "</button>"
          : "") +
        "</div>" +
        '<button type="button" style="font-size:13.5px;font-weight:600;color:var(--tau-ink-2)" data-act="search-clear">取消</button>' +
        "</div>" +
        '<div style="padding:0 14px 8px;flex-shrink:0">' +
        '<div class="m-tag-strip">' +
        chipsHtml +
        "</div>" +
        "</div>" +
        '<div class="m-scroll">' +
        bodyHtml +
        "</div>",
    };
  }

  return { render: render };
})();
