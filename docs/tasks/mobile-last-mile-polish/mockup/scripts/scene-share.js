/* 场景 1：内容输出与分享（⋯ 菜单收口 / 分享导出 Sheet / 长图预览调节 / 单篇公开链接） */
window.SceneShare = (function () {
  var ic = window.MockIcons;
  var esc = window.MockData.esc;

  function renderArticleDetail(state, ctx) {
    var art = window.MockData.SHARE_ARTICLE;
    var isFull = ctx.build === "full";
    var pubTag =
      state.publicShare.status === "live"
        ? '<span class="pub-pill live">' +
          ic.globe(12) +
          " 已公开 · v" +
          state.publicShare.version +
          "</span>"
        : "";

    var html =
      '<div class="m-paper-page">' +
      '<div class="m-page-header paper-bg">' +
      '<button type="button" class="m-back-btn" data-action="noop-back" aria-label="返回">' +
      ic.back(20) +
      "</button>" +
      '<div class="m-icon-actions">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="已打开编辑历史" aria-label="编辑历史">' +
      ic.history(18) +
      "</button>" +
      (isFull
        ? '<button type="button" class="m-back-btn" style="color:var(--tau-accent)" data-action="toast" data-msg="就近问 AI：针对本篇文章提问" aria-label="问 AI">' +
          ic.sparkle(18) +
          "</button>"
        : "") +
      '<button type="button" class="m-back-btn" data-action="open-detail-menu" aria-label="更多操作">' +
      ic.more(19) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="m-reading-body">' +
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">' +
      '<span class="m-inline-tag tone-5">' +
      ic.newspaper(12) +
      " 文章</span>" +
      pubTag +
      "</div>" +
      '<h1 class="m-reading-title">' +
      esc(art.title) +
      "</h1>" +
      '<div class="m-reading-meta tabular">' +
      "<span>" +
      art.date +
      "</span><span>·</span>" +
      "<span>" +
      art.words +
      " 字</span><span>·</span>" +
      '<button type="button" class="m-context-chip" data-action="toast" data-msg="可切换到场景 4 体验完整脉络直达">' +
      ic.waypoints(13) +
      " 脉络 · 6</button>" +
      "</div>" +
      '<p class="m-reading-p">' +
      esc(art.bodyParagraphs[0]) +
      "</p>" +
      '<blockquote class="m-reading-quote">' +
      esc(art.quote) +
      "</blockquote>" +
      '<p class="m-reading-p">' +
      esc(art.bodyParagraphs[1]) +
      "</p>" +
      '<ul class="m-reading-list">' +
      art.bullets
        .map(function (b) {
          return "<li>" + esc(b) + "</li>";
        })
        .join("") +
      "</ul>" +
      '<div class="m-card-tags">' +
      art.tags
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

  function renderLongImageScreen(state) {
    var art = window.MockData.SHARE_ARTICLE;
    var cfg = state.imageConfig;
    var themes = [
      { id: "paper", label: "暖纸", dot: "#f3eee2" },
      { id: "clean", label: "纯白", dot: "#ffffff" },
      { id: "matcha", label: "护眼", dot: "#e9efe6" },
      { id: "night", label: "夜墨", dot: "#221d16" },
    ];
    var pads = [
      { id: "sm", label: "紧凑" },
      { id: "md", label: "适中" },
      { id: "lg", label: "留白" },
    ];

    var html =
      '<div class="m-paper-page" style="background:var(--tau-bg-page)">' +
      '<div class="m-page-header">' +
      '<button type="button" class="m-back-btn" data-action="close-long-image" aria-label="返回">' +
      ic.back(20) +
      "</button>" +
      '<span class="m-header-title">导出长图</span>' +
      '<span style="width:36px;"></span>' +
      "</div>" +
      '<div class="img-export-stage">' +
      '<div class="img-export-frame export-theme-' +
      cfg.theme +
      " pad-" +
      cfg.padding +
      '">' +
      '<div class="img-export-card">' +
      '<div class="img-export-rule"></div>' +
      (cfg.showTitle ? '<h2 class="img-export-title">' + esc(art.title) + "</h2>" : "") +
      '<div class="img-export-body">' +
      "<p>" +
      esc(art.bodyParagraphs[0]) +
      "</p>" +
      '<div class="img-export-quote">' +
      esc(art.quote) +
      "</div>" +
      "<p>" +
      esc(art.bodyParagraphs[1]) +
      "</p>" +
      "</div>" +
      (cfg.showDate || cfg.showSignature
        ? '<div class="img-export-foot tabular">' +
          "<span>" +
          (cfg.showDate ? art.date + " · " + art.words + " 字" : "") +
          "</span>" +
          "<span>" +
          (cfg.showSignature ? "记于 Tau" : "") +
          "</span>" +
          "</div>"
        : "") +
      "</div>" +
      "</div>" +
      "</div>" +
      '<div class="img-export-controls">' +
      '<div class="ctrl-row">' +
      '<span class="ctrl-label">纸面</span>' +
      '<div class="theme-swatches">' +
      themes
        .map(function (t) {
          return (
            '<button type="button" class="swatch-btn ' +
            (cfg.theme === t.id ? "active" : "") +
            '" data-action="img-theme" data-val="' +
            t.id +
            '">' +
            '<span class="swatch-dot" style="background:' +
            t.dot +
            '"></span>' +
            t.label +
            "</button>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      '<div class="ctrl-row">' +
      '<span class="ctrl-label">边距</span>' +
      '<div class="toggle-pills">' +
      pads
        .map(function (p) {
          return (
            '<button type="button" class="mini-toggle ' +
            (cfg.padding === p.id ? "active" : "") +
            '" data-action="img-pad" data-val="' +
            p.id +
            '">' +
            p.label +
            "</button>"
          );
        })
        .join("") +
      "</div>" +
      "</div>" +
      '<div class="ctrl-row" style="margin-bottom:0">' +
      '<span class="ctrl-label">显示</span>' +
      '<div class="toggle-pills">' +
      '<button type="button" class="mini-toggle ' +
      (cfg.showTitle ? "active" : "") +
      '" data-action="img-toggle" data-key="showTitle">标题</button>' +
      '<button type="button" class="mini-toggle ' +
      (cfg.showDate ? "active" : "") +
      '" data-action="img-toggle" data-key="showDate">日期字数</button>' +
      '<button type="button" class="mini-toggle ' +
      (cfg.showSignature ? "active" : "") +
      '" data-action="img-toggle" data-key="showSignature">Tau 落款</button>' +
      "</div>" +
      "</div>" +
      '<div class="export-footer-btns">' +
      '<button type="button" class="m-btn-secondary" data-action="save-long-image">' +
      ic.download(16) +
      "存相册</button>" +
      '<button type="button" class="m-btn-primary" data-action="share-long-image">' +
      ic.share(16) +
      "系统分享</button>" +
      "</div>" +
      "</div>" +
      "</div>";

    return { html: html, surfaceTop: false };
  }

  function renderDetailActionSheet(state) {
    var art = window.MockData.SHARE_ARTICLE;
    var pubSub = state.publicShare.status === "live" ? "已公开 v" + state.publicShare.version : "";
    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="as-header">' +
      '<div class="as-kind">文章</div>' +
      '<div class="as-title">' +
      esc(art.title) +
      "</div>" +
      "</div>" +
      '<div class="as-list">' +
      '<button type="button" class="as-item" data-action="open-export-sheet">' +
      '<span class="as-tone-chip as-tone-apricot">' +
      ic.share(17) +
      "</span>" +
      '<span class="as-item-main">' +
      '<span class="as-item-label">分享与导出</span>' +
      '<span class="as-item-desc">Markdown、长图、单篇公开链接</span>' +
      "</span>" +
      '<span class="as-item-trailing">' +
      (pubSub ? "<span>" + pubSub + "</span>" : "") +
      ic.chevRight(15) +
      "</span>" +
      "</button>" +
      '<button type="button" class="as-item" data-action="toast-close" data-msg="已进入块多选模式">' +
      '<span class="as-tone-chip as-tone-sky">' +
      ic.boxSelect(17) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label">选择块</span></span>' +
      "</button>" +
      '<button type="button" class="as-item" data-action="toast-close" data-msg="已打开整理结构大纲">' +
      '<span class="as-tone-chip as-tone-sage">' +
      ic.listTree(17) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label">整理结构</span></span>' +
      "</button>" +
      '<button type="button" class="as-item" data-action="toast-close" data-msg="已从本篇创建闪卡">' +
      '<span class="as-tone-chip as-tone-lilac">' +
      ic.layers(17) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label">制作闪卡</span></span>' +
      "</button>" +
      '<div class="as-divider"></div>' +
      '<button type="button" class="as-item" data-action="toast-close" data-msg="删除操作将弹出确认框">' +
      '<span class="as-tone-chip as-tone-rose">' +
      ic.trash(17) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label danger">删除文章</span></span>' +
      "</button>" +
      "</div>" +
      '<div class="as-cancel-wrap">' +
      '<button type="button" class="as-cancel-btn" data-action="close-sheet">取消</button>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  function renderExportSheet(state) {
    var art = window.MockData.SHARE_ARTICLE;
    var pub = state.publicShare;
    var pct = Math.min(100, Math.round((pub.usedMB / art.quotaTotalBytes) * 100));

    var pubBlock = "";
    if (pub.status === "unpaired") {
      pubBlock =
        '<div class="pub-status-card">' +
        '<div class="pub-status-head">' +
        '<strong style="font-size:13.5px;color:var(--tau-ink-1)">单篇公开链接</strong>' +
        '<span class="pub-pill pair">' +
        ic.shield(12) +
        " 待配对本机</span>" +
        "</div>" +
        '<p style="margin:7px 0 0;font-size:12px;color:var(--tau-ink-2);line-height:1.55">' +
        "当前资料库已在电脑端启用公开分享。在电脑端「公开分享 › 设备授权」输入下方 6 位配对码即可同步管理权限（10 分钟有效）：" +
        "</p>" +
        '<div class="pair-code-box tabular">' +
        "482916"
          .split("")
          .map(function (d) {
            return '<span class="pair-digit">' + d + "</span>";
          })
          .join("") +
        "</div>" +
        '<button type="button" class="m-btn-primary" style="height:40px;font-size:13.5px" data-action="pair-complete">模拟电脑端确认授权</button>' +
        "</div>";
    } else if (pub.status === "live") {
      pubBlock =
        '<div class="pub-status-card">' +
        '<div class="pub-status-head">' +
        '<strong style="font-size:13.5px;color:var(--tau-ink-1)">单篇公开链接</strong>' +
        '<span class="pub-pill live">' +
        ic.globe(12) +
        " 已公开 · v" +
        pub.version +
        "</span>" +
        "</div>" +
        '<div class="pub-url-box">' +
        ic.link(13) +
        '<span class="pub-url-text">share.taunote.app/k8m2x9</span>' +
        "</div>" +
        '<p style="margin:7px 0 0;font-size:11.5px;color:var(--tau-ink-3)">快照独立于原文，修改笔记后需手动「更新快照」。</p>' +
        '<div class="pub-actions-row">' +
        '<button type="button" class="pub-mini-btn" data-action="pub-copy">' +
        ic.copy(13) +
        "复制链接</button>" +
        '<button type="button" class="pub-mini-btn" data-action="pub-update">' +
        ic.refresh(13) +
        "更新快照</button>" +
        '<button type="button" class="pub-mini-btn danger" data-action="pub-revoke">' +
        ic.x(13) +
        "取消分享</button>" +
        "</div>" +
        '<div class="quota-bar-wrap tabular">' +
        '<div class="quota-bar-head"><span>资料库分享额度</span><span>' +
        pub.usedMB.toFixed(1) +
        " / " +
        art.quotaTotalBytes.toFixed(0) +
        " MB</span></div>" +
        '<div class="quota-track"><div class="quota-fill" style="width:' +
        pct +
        '%"></div></div>' +
        "</div>" +
        "</div>";
    } else {
      pubBlock =
        '<div class="pub-status-card">' +
        '<div class="pub-status-head">' +
        '<strong style="font-size:13.5px;color:var(--tau-ink-1)">发布到公开链接</strong>' +
        '<span class="pub-pill draft">未公开</span>' +
        "</div>" +
        '<p style="margin:6px 0 0;font-size:12px;color:var(--tau-ink-2);line-height:1.55">' +
        "将当前快照发布至 share.taunote.app，保留正文排版与图片；后续改写原文不会自动改变公开页。" +
        "</p>" +
        '<div class="quota-bar-wrap tabular">' +
        '<div class="quota-bar-head">' +
        "<span>预计新增 ~" +
        art.estimatedDeltaKB +
        " KB（含 " +
        art.hostedImagesCount +
        " 张图）</span>" +
        "<span>已用 " +
        pub.usedMB.toFixed(1) +
        " / 10 MB</span>" +
        "</div>" +
        '<div class="quota-track"><div class="quota-fill" style="width:' +
        pct +
        '%"></div></div>' +
        "</div>" +
        '<div style="display:flex;gap:8px;margin-top:11px;">' +
        '<button type="button" class="m-btn-primary" style="height:40px;font-size:13.5px" data-action="pub-publish">' +
        ic.globe(15) +
        "发布当前快照</button>" +
        "</div>" +
        "</div>";
    }

    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">分享与导出</div>' +
      '<div class="bs-body">' +
      '<div class="sheet-section-title">本地输出（离线即用）</div>' +
      '<div class="export-quick-grid">' +
      '<button type="button" class="export-tile" data-action="copy-md">' +
      '<span class="as-tone-chip as-tone-apricot">' +
      ic.copy(16) +
      "</span>" +
      '<span class="export-tile-text"><span class="export-tile-title">复制 Markdown</span><span class="export-tile-sub">保留结构与引用</span></span>' +
      "</button>" +
      '<button type="button" class="export-tile" data-action="share-md">' +
      '<span class="as-tone-chip as-tone-sky">' +
      ic.fileDown(16) +
      "</span>" +
      '<span class="export-tile-text"><span class="export-tile-title">分享 .md 文件</span><span class="export-tile-sub">微信 / 隔空投送</span></span>' +
      "</button>" +
      '<button type="button" class="export-tile" data-action="open-long-image">' +
      '<span class="as-tone-chip as-tone-sage">' +
      ic.image(16) +
      "</span>" +
      '<span class="export-tile-text"><span class="export-tile-title">导出长图</span><span class="export-tile-sub">4 套纸面样式</span></span>' +
      "</button>" +
      '<button type="button" class="export-tile" data-action="copy-plain">' +
      '<span class="as-tone-chip as-tone-butter">' +
      ic.fileText(16) +
      "</span>" +
      '<span class="export-tile-text"><span class="export-tile-title">复制纯文本</span><span class="export-tile-sub">快捷粘贴聊天</span></span>' +
      "</button>" +
      "</div>" +
      '<div class="sheet-section-title" style="display:flex;justify-content:space-between;align-items:center;">' +
      "<span>公开网页快照（share.taunote.app）</span>" +
      '<button type="button" style="color:var(--tau-accent);font-size:11.5px;font-weight:700;" data-action="toggle-pair-demo">' +
      (pub.status === "unpaired" ? "切回已授权" : "预览未配对态") +
      "</button>" +
      "</div>" +
      pubBlock +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return {
    createState: function () {
      return {
        view: "detail", // detail | long-image
        sheet: "menu", // null | menu | export
        imageConfig: {
          theme: "paper",
          padding: "md",
          showTitle: true,
          showDate: true,
          showSignature: true,
        },
        publicShare: { status: "draft", version: 1, usedMB: 2.8 }, // draft | live | unpaired
      };
    },
    applySubstate: function (state, sub) {
      if (sub === "menu") {
        state.view = "detail";
        state.sheet = "menu";
      } else if (sub === "export-sheet") {
        state.view = "detail";
        state.sheet = "export";
        if (state.publicShare.status === "unpaired") state.publicShare.status = "draft";
      } else if (sub === "long-image") {
        state.view = "long-image";
        state.sheet = null;
      } else if (sub === "public-live") {
        state.view = "detail";
        state.sheet = "export";
        state.publicShare = { status: "live", version: 2, usedMB: 3.0 };
      } else if (sub === "public-pair") {
        state.view = "detail";
        state.sheet = "export";
        state.publicShare = { status: "unpaired", version: 1, usedMB: 2.8 };
      }
    },
    render: function (state, ctx) {
      var screen =
        state.view === "long-image"
          ? renderLongImageScreen(state)
          : renderArticleDetail(state, ctx);
      var sheetHtml = "";
      if (state.view === "detail") {
        if (state.sheet === "menu") sheetHtml = renderDetailActionSheet(state);
        else if (state.sheet === "export") sheetHtml = renderExportSheet(state);
      }
      return { screenHtml: screen.html, sheetHtml: sheetHtml, surfaceTop: screen.surfaceTop };
    },
    onAction: function (action, el, state, ctx) {
      switch (action) {
        case "open-detail-menu":
          state.sheet = "menu";
          return true;
        case "open-export-sheet":
          state.sheet = "export";
          ctx.syncSubstate("export-sheet");
          return true;
        case "close-sheet":
          state.sheet = null;
          return true;
        case "open-long-image":
          state.sheet = null;
          state.view = "long-image";
          ctx.syncSubstate("long-image");
          return true;
        case "close-long-image":
          state.view = "detail";
          state.sheet = "export";
          ctx.syncSubstate("export-sheet");
          return true;
        case "copy-md":
          state.sheet = null;
          ctx.toast("已复制 Markdown（618 字，含格式）");
          return true;
        case "share-md":
          state.sheet = null;
          ctx.toast("已拉起系统分享：移动端高频闭环设计备忘.md");
          return true;
        case "copy-plain":
          state.sheet = null;
          ctx.toast("已复制纯文本");
          return true;
        case "img-theme":
          state.imageConfig.theme = el.dataset.val;
          return true;
        case "img-pad":
          state.imageConfig.padding = el.dataset.val;
          return true;
        case "img-toggle":
          state.imageConfig[el.dataset.key] = !state.imageConfig[el.dataset.key];
          return true;
        case "save-long-image":
          ctx.toast("已保存长图至系统相册（PNG · 2x）");
          return true;
        case "share-long-image":
          ctx.toast("已调起系统分享发送长图");
          return true;
        case "pub-publish":
          state.publicShare = { status: "live", version: 1, usedMB: 3.0 };
          ctx.syncSubstate("public-live");
          ctx.toast("已发布公开链接并复制到剪贴板");
          return true;
        case "pub-copy":
          ctx.toast("已复制 share.taunote.app/k8m2x9");
          return true;
        case "pub-update":
          state.publicShare.version += 1;
          ctx.toast("已更新公开快照至 v" + state.publicShare.version);
          return true;
        case "pub-revoke":
          state.publicShare = { status: "draft", version: 1, usedMB: 2.8 };
          ctx.syncSubstate("export-sheet");
          ctx.toast("已取消公开分享，链接立即失效");
          return true;
        case "toggle-pair-demo":
          state.publicShare.status = state.publicShare.status === "unpaired" ? "draft" : "unpaired";
          ctx.syncSubstate(
            state.publicShare.status === "unpaired" ? "public-pair" : "export-sheet"
          );
          return true;
        case "pair-complete":
          state.publicShare.status = "draft";
          ctx.syncSubstate("export-sheet");
          ctx.toast("配对成功，本机已获得分享管理权限");
          return true;
        case "toast-close":
          state.sheet = null;
          ctx.toast(el.dataset.msg || "已触发操作");
          return true;
        default:
          return false;
      }
    },
  };
})();
