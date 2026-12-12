/* 场景 5：修复项目文章引用打开（1:1 对齐真实 StructureTreeSheet 与 ActionSheet 样式） */
window.MockSceneProject = (function () {
  var ic = window.MockIcons;

  function esc(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function render(state) {
    var proj = window.MockData.project;
    if (state.projView === "article-open") {
      var art = window.MockData.articles[0];
      return {
        surfaceTop: true,
        showDock: false,
        html:
          '<div class="m-paper-page">' +
          '<header class="m-page-header paper-bg">' +
          '<button type="button" class="m-back-btn" data-act="proj-back">' +
          ic("back", 19) +
          "</button>" +
          '<div class="m-header-title">文章详情</div>' +
          '<button type="button" class="m-back-btn" data-act="toast-reading-op" data-label="已打开文章菜单">' +
          ic("ellipsis", 18) +
          "</button>" +
          "</header>" +
          '<div class="m-reading-body">' +
          '<div style="height:104px;border-radius:14px;margin-bottom:14px;background:' +
          art.cover +
          '"></div>' +
          '<div class="m-reading-meta"><span class="m-kind-badge tone-5">文章</span><span>来自项目「' +
          esc(proj.title) +
          "」引用</span></div>" +
          '<h2 class="m-reading-title">' +
          esc(art.title) +
          "</h2>" +
          '<p class="m-reading-p">' +
          esc(art.excerpt) +
          "</p>" +
          '<p class="m-reading-p">项目详情点击 refType === "article" 节点、结构树抽屉或 ⋯ 菜单「打开文章」，现在统一进入 articleEditor。</p>' +
          "</div>" +
          "</div>",
      };
    }

    if (state.projView === "article-missing") {
      return {
        surfaceTop: false,
        showDock: false,
        html:
          '<header class="m-page-header">' +
          '<button type="button" class="m-back-btn" data-act="proj-back">' +
          ic("back", 19) +
          "</button>" +
          '<div class="m-header-title">文章不可用</div>' +
          '<span style="width:36px"></span>' +
          "</header>" +
          '<div class="m-scroll" style="padding-top:36px">' +
          '<div class="m-empty">' +
          '<span style="color:var(--tau-warn)">' +
          ic("alert", 34) +
          "</span>" +
          '<h3 style="margin:10px 0 4px;font-size:15.5px;color:var(--tau-ink-1)">引用的原文章不存在或已删除</h3>' +
          "<p>不再停留在无限加载骨架屏，明确提示原因并支持返回项目清理该引用。</p>" +
          '<button type="button" class="m-empty-btn" data-act="proj-back">返回项目目录</button>' +
          "</div>" +
          "</div>",
      };
    }

    var rowsHtml = proj.items
      .map(function (item) {
        var iconName =
          item.type === "white-board" ? "board" : item.refType === "article" ? "newspaper" : "file";
        var tone =
          item.type === "white-board"
            ? "tone-5"
            : item.refType === "article"
              ? "tone-5"
              : item.refType === "card"
                ? "tone-accent"
                : "tone-2";
        var refPill =
          item.refType === "article"
            ? '<span class="m-ref-pill tone-5">文章</span>'
            : item.refType === "card"
              ? '<span class="m-ref-pill tone-accent">卡片</span>'
              : "";
        return (
          '<div class="m-list-row" style="cursor:pointer" data-act="proj-open-item" data-id="' +
          item.id +
          '">' +
          '<span class="m-row-icon ' +
          tone +
          '">' +
          ic(iconName, 16) +
          "</span>" +
          '<div class="m-row-main">' +
          '<div class="m-row-title"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
          esc(item.title) +
          "</span>" +
          refPill +
          "</div>" +
          '<div class="m-row-sub tabular">' +
          (item.words ? item.words.toLocaleString() + " 字 · " : "") +
          esc(item.time) +
          (item.deletedSource ? " · 模拟原文章已删" : "") +
          "</div>" +
          "</div>" +
          '<button type="button" class="m-back-btn" style="width:30px;height:30px;color:var(--tau-ink-3)" data-act="proj-item-menu" data-id="' +
          item.id +
          '" data-stop="1">' +
          ic("ellipsis", 16) +
          "</button>" +
          "</div>"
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
        '<span style="width:20px"></span>' +
        '<button type="button" class="m-back-btn" data-act="toast-reading-op" data-label="已打开项目设置菜单">' +
        ic("ellipsis", 18) +
        "</button>" +
        "</header>" +
        '<div class="m-scroll">' +
        '<div style="padding:4px 2px 6px">' +
        '<div style="display:flex;align-items:center;gap:8px">' +
        '<span class="m-row-icon tone-3">' +
        ic("folder", 18) +
        "</span>" +
        '<span class="m-kind-badge tone-3">项目</span>' +
        "</div>" +
        '<h2 style="margin:10px 0 4px;font-size:21px;font-weight:800">' +
        esc(proj.title) +
        "</h2>" +
        '<p style="margin:0;font-size:13px;color:var(--tau-ink-2);line-height:1.6">' +
        esc(proj.desc) +
        "</p>" +
        '<div class="m-meta-line tabular"><span>' +
        proj.items.length +
        " 个节点</span><span>·</span><span>" +
        proj.words.toLocaleString() +
        " 字</span><span>·</span><span>更新于 " +
        proj.updated +
        "</span></div>" +
        "</div>" +
        '<div class="m-breadcrumb">' +
        '<span style="font-weight:700;color:var(--tau-ink-1);flex:1">' +
        esc(proj.title) +
        "</span>" +
        '<button type="button" class="m-back-btn" style="width:30px;height:30px;background:var(--tau-bg-page)" data-act="proj-open-tree" aria-label="查看结构树">' +
        ic("tree", 15) +
        "</button>" +
        "</div>" +
        '<div class="m-list-group">' +
        rowsHtml +
        "</div>" +
        "</div>",
    };
  }

  /** 真实 StructureTreeSheet + 真实 ActionSheet */
  function renderSheet(sheet) {
    var proj = window.MockData.project;
    if (sheet.type === "proj-tree") {
      return (
        '<div class="m-sheet-backdrop" data-act="close-sheet">' +
        '<div class="m-sheet-panel" data-stop="1">' +
        '<div class="sheet-grab"></div>' +
        '<div class="bs-title">项目完整结构</div>' +
        '<div class="bs-body">' +
        '<p class="tree-hint">' +
        esc(proj.title) +
        " · 共 " +
        proj.items.length +
        " 个节点</p>" +
        proj.items
          .map(function (it) {
            var iconName =
              it.type === "white-board" ? "board" : it.refType === "article" ? "newspaper" : "file";
            var tone =
              it.type === "white-board" || it.refType === "article"
                ? "tone-5"
                : it.refType === "card"
                  ? "tone-accent"
                  : "tone-2";
            return (
              '<button type="button" class="tree-row" data-act="proj-open-item" data-id="' +
              it.id +
              '">' +
              '<span class="tree-chev"></span>' +
              '<span class="tree-icon ' +
              tone +
              '">' +
              ic(iconName, 14) +
              "</span>" +
              '<span class="tree-label">' +
              esc(it.title) +
              "</span>" +
              (it.refType === "article"
                ? '<span class="m-ref-pill tone-5">文章</span>'
                : it.refType === "card"
                  ? '<span class="m-ref-pill tone-accent">卡片</span>'
                  : "") +
              "</button>"
            );
          })
          .join("") +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }

    var item = proj.items.find(function (x) {
      return x.id === sheet.itemId;
    });
    if (!item) return "";
    var openLabel =
      item.refType === "article"
        ? "打开文章"
        : item.refType === "card"
          ? "打开卡片"
          : item.type === "document"
            ? "打开编辑"
            : null;
    var openIcon = item.refType === "article" ? "newspaper" : "file";
    var openTone =
      item.refType === "article"
        ? "as-tone-rose"
        : item.refType === "card"
          ? "as-tone-apricot"
          : "as-tone-lilac";

    return (
      '<div class="m-sheet-backdrop" data-act="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="as-header">' +
      '<div class="as-kind">项目节点</div>' +
      '<div class="as-title">' +
      esc(item.title) +
      "</div>" +
      '<div class="as-subtitle">' +
      (item.refType === "article"
        ? "引用文章 · 更改与文章库同步"
        : item.refType === "card"
          ? "引用卡片"
          : "项目文档") +
      "</div>" +
      "</div>" +
      '<div class="as-list">' +
      (openLabel
        ? '<button type="button" class="as-item" data-act="proj-open-item" data-id="' +
          item.id +
          '">' +
          '<span class="as-tone-chip ' +
          openTone +
          '">' +
          ic(openIcon, 17) +
          "</span>" +
          '<span style="min-width:0;flex:1"><span class="as-item-label">' +
          openLabel +
          "</span>" +
          '<span class="as-item-desc">直达对应阅读与编辑页</span></span>' +
          "</button>"
        : "") +
      '<button type="button" class="as-item" data-act="toast-reading-op" data-label="已打开添加子节点面板">' +
      '<span class="as-tone-chip as-tone-sky">' +
      ic("folderPlus", 17) +
      "</span>" +
      '<span style="min-width:0;flex:1"><span class="as-item-label">添加子文档</span></span>' +
      "</button>" +
      '<div class="as-divider"></div>' +
      '<button type="button" class="as-item" data-act="toast-reading-op" data-label="移除节点前将二次确认">' +
      '<span class="as-tone-chip as-tone-rose">' +
      ic("trash", 17) +
      "</span>" +
      '<span style="min-width:0;flex:1"><span class="as-item-label danger">移出项目</span>' +
      '<span class="as-item-desc">仅移出此项目，保留原文章内容</span></span>' +
      "</button>" +
      "</div>" +
      '<div class="as-cancel-wrap">' +
      '<button type="button" class="as-cancel-btn" data-act="close-sheet">取消</button>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return { render: render, renderSheet: renderSheet };
})();
