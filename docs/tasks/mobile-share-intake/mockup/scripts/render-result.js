(function () {
  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderResultTags(tags) {
    if (!tags || !tags.length) return "";
    return (
      '<div class="tag-row" style="margin-top:10px;">' +
      tags
        .map(function (tag) {
          var tone = window.SHARE_DATA.tagTone(tag);
          return (
            '<span class="tag-pill" style="background:' +
            tone.soft +
            ";color:" +
            tone.color +
            ';">' +
            '<span class="tag-dot" style="background:' +
            tone.color +
            '"></span>' +
            "<span>" +
            esc(tag) +
            "</span></span>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderNoDbState(scene, state) {
    var icons = window.SHARE_ICONS;
    return (
      '<div class="tau-canvas" style="justify-content:center;align-items:center;text-align:center;padding:28px;">' +
      '<div class="tau-card" style="width:100%;padding:22px 18px;">' +
      '<div style="width:46px;height:46px;border-radius:15px;background:var(--tau-accent-soft);color:var(--tau-accent-text);display:grid;place-items:center;margin:0 auto 12px;">' +
      icons.card(22) +
      "</div>" +
      '<div style="font-size:16px;font-weight:800;margin-bottom:6px;">已暂存 1 条外部分享</div>' +
      '<div style="font-size:13px;line-height:1.6;color:var(--tau-ink-2);margin-bottom:16px;">检测到当前尚未创建本地资料库。分享内容已安全保存在本机临时队列中，建库完成后将自动弹出收入面板，不会丢失。</div>' +
      '<button type="button" class="btn-primary" style="width:100%;" data-act="finish-init-db">模拟建库完成并继续收入</button>' +
      "</div>" +
      "</div>"
    );
  }

  function renderSavedView(scene, state) {
    var icons = window.SHARE_ICONS;
    var p = scene.payload;
    var toastText = "已收入卡片";
    var pageTitle = "卡片库";
    var pageSub = "共 129 张卡片";
    var cardHtml = "";

    if (state.savedVia === "ios-queue") {
      return (
        window.SHARE_RENDER_OS.renderSourceApp(scene, state) +
        '<div class="m-toast">' +
        "<span>已存为 Tau 卡片（不打断当前浏览）</span>" +
        '<button type="button" class="m-toast-link" data-act="open-queued-in-tau">回 Tau 查看</button>' +
        "</div>"
      );
    }

    if (state.savedVia === "ai") {
      toastText = "已带入 AI 对话";
      pageTitle = "AI 助手";
      pageSub = "满血版 · 已附带分享上下文";
      cardHtml =
        '<div class="tau-card result-highlight">' +
        '<div class="tau-card-time" style="color:var(--tau-accent-text);font-weight:700;">已自动带入对话输入框</div>' +
        '<div class="tau-card-text">' +
        esc(scene.aiLabel) +
        "：" +
        esc(
          state.text || p.title || state.note || "已附带 " + state.images.length + " 张图片附件"
        ) +
        "</div>" +
        '<div style="margin-top:10px;font-size:12px;color:var(--tau-ink-3);">后续写入卡片或日记仍走「确认卡 + 提意见修改」闭环。</div>' +
        "</div>";
    } else if (state.savedVia === "markdown") {
      toastText = "已导入为文章";
      pageTitle = "文章";
      pageSub = "刚由外部 Markdown 导入";
      cardHtml =
        '<div class="tau-card result-highlight">' +
        '<div class="tau-card-time">刚刚 · 1,420 字</div>' +
        '<div style="font-size:16px;font-weight:800;margin-bottom:6px;">' +
        esc(p.mdFile.title) +
        "</div>" +
        '<div class="tau-card-text">' +
        esc(p.mdFile.paragraphs[0]) +
        "</div>" +
        "</div>";
    } else if (state.dest === "todo") {
      toastText = "已加入待办 · " + state.todoGroup;
      pageTitle = "待办";
      pageSub = state.todoGroup;
      cardHtml =
        '<div class="tau-card result-highlight">' +
        '<div style="display:flex;align-items:flex-start;gap:10px;">' +
        '<span style="color:var(--tau-accent);margin-top:2px;">' +
        icons.todo(18) +
        "</span>" +
        '<div style="flex:1;min-width:0;">' +
        '<div style="font-size:15px;font-weight:700;">' +
        esc(state.todoTitle || p.title || "外部分享任务") +
        "</div>" +
        (p.url
          ? '<div style="margin-top:4px;font-size:12px;color:var(--tau-tag-2);word-break:break-all;">' +
            esc(p.url) +
            "</div>"
          : "") +
        (state.note
          ? '<div style="margin-top:4px;font-size:12.5px;color:var(--tau-ink-2);">' +
            esc(state.note) +
            "</div>"
          : "") +
        '<div style="margin-top:8px;display:flex;gap:6px;">' +
        '<span class="mini-pill active">' +
        esc(state.todoGroup) +
        "</span>" +
        (state.todoDue !== "不设截止"
          ? '<span class="mini-pill">' + esc(state.todoDue) + "</span>"
          : "") +
        "</div></div></div></div>";
    } else if (state.dest === "diary") {
      toastText = "已写入今天日记";
      pageTitle = "日记";
      pageSub = "2026-12-11 · 新增 1 条碎碎念片段";
      cardHtml =
        '<div class="tau-card result-highlight">' +
        '<div class="tau-card-time">今天 23:34 · 新增片段（不覆盖当日既有记录）</div>' +
        renderPayloadPreview(scene, state) +
        renderResultTags(state.selectedTags) +
        "</div>";
    } else if (state.dest === "article") {
      toastText = "已存为文章";
      pageTitle = "文章";
      pageSub = "刚收入 1 篇新文章";
      cardHtml =
        '<div class="tau-card result-highlight">' +
        '<div class="tau-card-time">刚刚</div>' +
        '<div style="font-size:16px;font-weight:800;margin-bottom:6px;">' +
        esc(state.articleTitle || "未命名文章") +
        "</div>" +
        '<div class="tau-card-text">' +
        esc(state.text || state.note) +
        "</div>" +
        renderResultTags(state.selectedTags) +
        "</div>";
    } else {
      toastText = state.savedVia === "ios-ingested" ? "已自动收入 1 条 iOS 后台分享" : "已收入卡片";
      pageTitle = "卡片库";
      pageSub = "共 129 张卡片";
      cardHtml =
        '<div class="tau-card result-highlight">' +
        '<div class="tau-card-time">刚刚 · 来自 ' +
        esc(scene.sourceApp) +
        "</div>" +
        renderPayloadPreview(scene, state) +
        renderResultTags(state.selectedTags) +
        "</div>";
    }

    return (
      '<div class="m-toast">' +
      "<span>" +
      esc(toastText) +
      "</span>" +
      '<button type="button" class="m-toast-link" data-act="go-step" data-step="intake">再试一次</button>' +
      "</div>" +
      '<div class="tau-canvas" style="padding-top:62px;">' +
      '<div class="tau-bg-header">' +
      '<div><div class="tau-bg-title">' +
      esc(pageTitle) +
      '</div><div class="tau-bg-sub">' +
      esc(pageSub) +
      "</div></div>" +
      '<button type="button" class="mini-pill" data-act="go-step" data-step="os">重演分享入口</button>' +
      "</div>" +
      cardHtml +
      '<div class="tau-card" style="opacity:0.72;">' +
      '<div class="tau-card-time">今天 21:10</div>' +
      '<div class="tau-card-text">离线优先不是把网络功能砍掉，而是让每一次记录都不必等待转圈。</div>' +
      "</div>" +
      "</div>"
    );
  }

  function renderPayloadPreview(scene, state) {
    var icons = window.SHARE_ICONS;
    var p = scene.payload;
    if (p.kind === "text") {
      return '<div class="tau-card-text">' + esc(state.text) + "</div>";
    }
    if (p.kind === "url" || (p.kind === "edge" && state.edgeMode === "ios-ext")) {
      return (
        '<div class="surface-group" style="margin-bottom:8px;">' +
        '<div class="url-card-row">' +
        '<div class="url-icon-box">' +
        icons.link(16) +
        '</div><div style="min-width:0;flex:1;"><div class="url-title">' +
        esc(p.title) +
        '</div><div class="url-host">' +
        esc(p.domain) +
        "</div></div></div></div>" +
        (state.note ? '<div class="tau-card-text">' + esc(state.note) + "</div>" : "")
      );
    }
    if (p.kind === "images") {
      return (
        (state.images.length
          ? '<div class="img-grid" style="padding:0 0 8px;">' +
            state.images
              .map(function (img) {
                return (
                  '<div class="img-tile" style="background:' +
                  img.bg +
                  '"><span>' +
                  esc(img.size) +
                  "</span></div>"
                );
              })
              .join("") +
            "</div>"
          : "") + (state.note ? '<div class="tau-card-text">' + esc(state.note) + "</div>" : "")
      );
    }
    var validFiles = state.files.filter(function (f) {
      return !f.oversized;
    });
    return (
      '<div class="surface-group" style="margin-bottom:8px;">' +
      validFiles
        .map(function (f) {
          return (
            '<div class="file-row"><div class="file-icon" style="background:var(--tau-tag-' +
            f.tone +
            "-soft);color:var(--tau-tag-" +
            f.tone +
            ');">' +
            (f.category === "audio" ? icons.audio(16) : icons.file(16)) +
            '</div><div style="min-width:0;flex:1;"><div class="file-name">' +
            esc(f.name) +
            '</div><div class="file-meta">' +
            esc(f.label) +
            " · " +
            esc(f.size) +
            "</div></div></div>"
          );
        })
        .join("") +
      "</div>" +
      (state.note ? '<div class="tau-card-text">' + esc(state.note) + "</div>" : "")
    );
  }

  window.SHARE_RENDER_RESULT = {
    renderSavedView: renderSavedView,
    renderNoDbState: renderNoDbState,
  };
})();
