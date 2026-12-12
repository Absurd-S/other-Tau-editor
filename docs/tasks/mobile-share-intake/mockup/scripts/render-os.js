(function () {
  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderSourceApp(scene, state) {
    var icons = window.SHARE_ICONS;
    var p = scene.payload;
    var body = "";

    if (p.kind === "text") {
      body =
        '<div class="source-bubble">' +
        esc(p.text) +
        "</div>" +
        '<div style="font-size:12px;color:var(--tau-ink-3);padding:0 4px;">已选中 96 字 · 点击系统「分享」</div>';
    } else if (p.kind === "url" || (p.kind === "edge" && state.edgeMode === "ios-ext")) {
      body =
        '<div class="source-url-card">' +
        '<div class="source-url-domain">' +
        esc(p.domain) +
        "</div>" +
        '<div class="source-url-title">' +
        esc(p.title) +
        "</div>" +
        (p.excerpt ? '<div class="source-url-excerpt">' + esc(p.excerpt) + "</div>" : "") +
        "</div>";
    } else if (p.kind === "images") {
      body =
        '<div class="source-gallery">' +
        p.images
          .map(function (img, idx) {
            return (
              '<div class="source-photo" style="background:' +
              img.bg +
              '">' +
              '<span class="source-photo-check">' +
              (idx + 1) +
              "</span>" +
              "<span>" +
              esc(img.name.replace(/\.\w+$/, "")) +
              "</span></div>"
            );
          })
          .join("") +
        "</div>" +
        '<div style="font-size:12px;color:var(--tau-ink-3);">已勾选 3 张照片 · 点击系统「分享」</div>';
    } else if (p.kind === "files") {
      if (state.fileSubMode === "markdown") {
        body =
          '<div class="surface-group"><div class="file-row">' +
          '<div class="file-icon" style="background:var(--tau-tag-2-soft);color:var(--tau-tag-2);">' +
          icons.article(18) +
          '</div><div style="min-width:0;flex:1;">' +
          '<div class="file-name">' +
          esc(p.mdFile.title) +
          ".md</div>" +
          '<div class="file-meta">Markdown 文档 · 4.2 KB · 用其他应用打开</div>' +
          "</div></div></div>";
      } else {
        body =
          '<div class="surface-group">' +
          p.files
            .map(function (f) {
              var iconHtml = f.category === "audio" ? icons.audio(17) : icons.file(17);
              return (
                '<div class="file-row"><div class="file-icon" style="background:var(--tau-tag-' +
                f.tone +
                "-soft);color:var(--tau-tag-" +
                f.tone +
                ');">' +
                iconHtml +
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
          "</div>";
      }
    } else {
      body =
        '<div class="surface-group">' +
        p.oversizedFiles
          .map(function (f) {
            return (
              '<div class="file-row"><div class="file-icon" style="background:var(--tau-tag-' +
              f.tone +
              "-soft);color:var(--tau-tag-" +
              f.tone +
              ');">' +
              (f.category === "image" ? icons.image(17) : icons.file(17)) +
              '</div><div style="min-width:0;flex:1;"><div class="file-name">' +
              esc(f.name) +
              '</div><div class="file-meta">' +
              esc(f.size) +
              "</div></div></div>"
            );
          })
          .join("") +
        "</div>";
    }

    return (
      '<div class="source-app">' +
      '<div class="source-app-bar">' +
      '<span class="source-app-name">' +
      esc(scene.sourceApp) +
      "</span>" +
      '<span class="source-app-meta">' +
      esc(scene.sourceMeta) +
      "</span>" +
      "</div>" +
      '<div class="source-app-body">' +
      body +
      "</div>" +
      "</div>"
    );
  }

  function renderOsShareSheet(scene, state) {
    var icons = window.SHARE_ICONS;
    var isIos = state.platform === "ios";
    var previewTitle =
      scene.id === "files" && state.fileSubMode === "markdown"
        ? scene.payload.mdFile.title + ".md"
        : scene.previewTitle;
    var previewSub =
      scene.id === "files" && state.fileSubMode === "markdown"
        ? "单篇 Markdown · 将直达暖纸预览页"
        : scene.previewSub;
    var thumbIcon =
      scene.id === "url"
        ? icons.link(20)
        : scene.id === "images"
          ? icons.image(20)
          : scene.id === "files"
            ? icons.file(20)
            : icons.card(20);

    if (isIos) {
      return (
        renderSourceApp(scene, state) +
        '<div class="os-backdrop">' +
        '<div class="os-owner-pill">iOS 系统原生分享面板（示意）</div>' +
        '<div class="ios-share-sheet">' +
        '<div class="ios-handle"></div>' +
        '<div class="ios-header-row">' +
        '<div class="ios-thumb">' +
        thumbIcon +
        "</div>" +
        '<div style="min-width:0;flex:1;">' +
        '<div class="ios-head-title">' +
        esc(previewTitle) +
        "</div>" +
        '<div class="ios-head-sub">' +
        esc(previewSub) +
        "</div>" +
        "</div>" +
        '<span class="ios-close-btn" aria-hidden="true">' +
        icons.x(14) +
        "</span>" +
        "</div>" +
        '<div class="ios-apps-row">' +
        '<button type="button" class="ios-app-btn" data-act="noop-other">' +
        '<span class="ios-squircle airdrop">' +
        icons.airdrop(26) +
        '</span><span class="ios-app-label">隔空投送</span></button>' +
        '<button type="button" class="ios-app-btn is-tau" data-act="pick-tau">' +
        '<span class="ios-squircle">' +
        icons.tauLogo(28) +
        '</span><span class="ios-app-label">Tau</span></button>' +
        '<button type="button" class="ios-app-btn" data-act="noop-other">' +
        '<span class="ios-squircle messages">' +
        icons.message(25) +
        '</span><span class="ios-app-label">信息</span></button>' +
        '<button type="button" class="ios-app-btn" data-act="noop-other">' +
        '<span class="ios-squircle notes">' +
        icons.notes(25) +
        '</span><span class="ios-app-label">备忘录</span></button>' +
        "</div>" +
        '<div class="ios-action-group">' +
        '<div class="ios-action-row"><span>拷贝</span>' +
        icons.copy(16) +
        "</div>" +
        '<div class="ios-action-row"><span>添加到阅读列表</span>' +
        icons.bookmark(16) +
        "</div>" +
        "</div>" +
        '<div class="os-tap-cue">点选上方「Tau」触发外部收集</div>' +
        "</div>" +
        "</div>"
      );
    }

    return (
      renderSourceApp(scene, state) +
      '<div class="os-backdrop">' +
      '<div class="os-owner-pill">Android 系统原生分享面板（示意）</div>' +
      '<div class="and-share-sheet">' +
      '<div class="and-handle"></div>' +
      '<div class="and-title-row"><span class="and-sheet-title">分享内容</span></div>' +
      '<div class="and-preview-card">' +
      '<div class="and-preview-icon">' +
      thumbIcon +
      "</div>" +
      '<div style="min-width:0;flex:1;">' +
      '<div class="ios-head-title">' +
      esc(previewTitle) +
      "</div>" +
      '<div class="ios-head-sub">' +
      esc(previewSub) +
      "</div>" +
      "</div>" +
      "</div>" +
      '<div class="and-chip-row">' +
      '<span class="and-chip">' +
      icons.copy(13) +
      " 复制</span>" +
      '<span class="and-chip">' +
      icons.send(13) +
      " 附近分享</span>" +
      "</div>" +
      '<div class="and-apps-grid">' +
      '<button type="button" class="and-app-btn is-tau" data-act="pick-tau">' +
      '<span class="and-circle">' +
      icons.tauLogo(26) +
      '</span><span class="and-app-label">Tau</span></button>' +
      '<button type="button" class="and-app-btn" data-act="noop-other">' +
      '<span class="and-circle wechat">' +
      icons.message(22) +
      '</span><span class="and-app-label">微信</span></button>' +
      '<button type="button" class="and-app-btn" data-act="noop-other">' +
      '<span class="and-circle mail">' +
      icons.mail(22) +
      '</span><span class="and-app-label">邮件</span></button>' +
      '<button type="button" class="and-app-btn" data-act="noop-other">' +
      '<span class="and-circle files">' +
      icons.file(22) +
      '</span><span class="and-app-label">文件</span></button>' +
      "</div>" +
      '<div class="os-tap-cue">点选上方「Tau」拉起 Tau 收集面板</div>' +
      "</div>" +
      "</div>"
    );
  }

  function renderIosExtensionCard(scene, state) {
    var icons = window.SHARE_ICONS;
    var p = scene.payload;
    var title = p.title || scene.previewTitle;
    var domain = p.domain || "safari";
    return (
      renderSourceApp(scene, state) +
      '<div class="ios-ext-backdrop">' +
      '<div class="ios-ext-card">' +
      '<div class="ios-ext-header">' +
      '<button type="button" class="ios-ext-btn-cancel" data-act="go-step" data-step="os">取消</button>' +
      '<span class="ios-ext-title">保存到 Tau</span>' +
      '<button type="button" class="ios-ext-btn-save" data-act="ios-quick-save">存为卡片</button>' +
      "</div>" +
      '<div class="ios-ext-body">' +
      '<div class="surface-group">' +
      '<div class="url-card-row">' +
      '<div class="url-icon-box">' +
      icons.link(16) +
      "</div>" +
      '<div style="min-width:0;flex:1;">' +
      '<div class="url-title">' +
      esc(title) +
      "</div>" +
      '<div class="url-host">' +
      esc(domain) +
      "</div>" +
      "</div>" +
      "</div>" +
      "</div>" +
      '<textarea class="ios-ext-note" data-field="note" placeholder="补充一句批注（可选），保存后不离开当前应用…">' +
      esc(state.note) +
      "</textarea>" +
      "</div>" +
      '<div class="ios-ext-footer">' +
      '<span class="ios-ext-mem">iOS 原生轻扩展 · 不切换 App</span>' +
      '<button type="button" class="ios-ext-handoff" data-act="ios-handoff">更多选项（跳 Tau） ' +
      icons.chevronRight(14) +
      "</button>" +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  window.SHARE_RENDER_OS = {
    renderSourceApp: renderSourceApp,
    renderOsShareSheet: renderOsShareSheet,
    renderIosExtensionCard: renderIosExtensionCard,
  };
})();
