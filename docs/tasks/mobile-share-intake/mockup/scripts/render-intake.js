(function () {
  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  var DEST_META = {
    card: { label: "卡片", icon: "card", action: "保存为卡片" },
    diary: { label: "日记", icon: "diary", action: "写入今天日记" },
    todo: { label: "待办", icon: "todo", action: "加入待办" },
    article: { label: "文章", icon: "article", action: "存为文章" },
  };

  function renderTagPills(allTags, selectedTags) {
    return (
      '<div class="tag-row">' +
      allTags
        .map(function (tag) {
          var tone = window.SHARE_DATA.tagTone(tag);
          var active = selectedTags.indexOf(tag) >= 0;
          var style = active
            ? "background:" +
              tone.soft +
              ";color:" +
              tone.color +
              ";box-shadow:inset 0 0 0 1.25px color-mix(in srgb," +
              tone.color +
              " 38%,transparent);"
            : "background:color-mix(in srgb," +
              tone.soft +
              " 42%,var(--tau-bg-surface));color:var(--tau-ink-1);box-shadow:inset 0 0 0 1px color-mix(in srgb," +
              tone.color +
              " 16%,transparent);";
          return (
            '<button type="button" class="tag-pill" data-act="toggle-tag" data-tag="' +
            esc(tag) +
            '" style="' +
            style +
            '">' +
            '<span class="tag-dot" style="background:' +
            tone.color +
            '"></span>' +
            "<span>" +
            esc(tag) +
            "</span>" +
            "</button>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderTauBackdrop() {
    return (
      '<div class="tau-canvas" aria-hidden="true">' +
      '<div class="tau-bg-header">' +
      '<div><div class="tau-bg-title">卡片库</div><div class="tau-bg-sub">共 128 张卡片</div></div>' +
      "</div>" +
      '<div class="tau-card">' +
      '<div class="tau-card-time">今天 21:10</div>' +
      '<div class="tau-card-text">离线优先不是把网络功能砍掉，而是让每一次记录都不必等待转圈。</div>' +
      "</div>" +
      '<div class="tau-card">' +
      '<div class="tau-card-time">昨天 19:42</div>' +
      '<div class="tau-card-text">项目结构下钻时保留父级直达打开按钮，减少一层不必要的退出操作。</div>' +
      "</div>" +
      "</div>"
    );
  }

  function renderMarkdownPreview(scene) {
    var icons = window.SHARE_ICONS;
    var md = scene.payload.mdFile;
    return (
      '<div class="md-preview-page">' +
      '<div class="md-header">' +
      '<button type="button" class="ios-ext-btn-cancel" data-act="go-step" data-step="os" style="display:inline-flex;align-items:center;gap:4px;">' +
      icons.chevronLeft(16) +
      " 返回</button>" +
      '<span style="font-size:14.5px;font-weight:800;">外部 Markdown 预览</span>' +
      '<button type="button" class="ios-ext-btn-save" data-act="save-md">保存</button>' +
      "</div>" +
      '<div class="md-body">' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
      '<span class="md-badge">' +
      icons.article(12) +
      " 外部 Markdown</span>" +
      '<span style="font-size:12px;color:var(--tau-ink-3);">' +
      md.words +
      " 字 · 约 " +
      md.minutes +
      " 分钟</span>" +
      "</div>" +
      '<h1 class="md-h1">' +
      esc(md.title) +
      "</h1>" +
      md.paragraphs
        .map(function (para) {
          return '<p class="md-p">' + esc(para) + "</p>";
        })
        .join("") +
      '<div class="surface-group surface-group-pad" style="margin-top:16px;">' +
      '<div style="font-size:12.5px;font-weight:700;color:var(--tau-ink-1);margin-bottom:4px;">无缝复用既有导入页</div>' +
      '<div style="font-size:12px;color:var(--tau-ink-2);line-height:1.55;">单篇 .md 文件不进入简化弹窗，直接沿用现有的暖纸只读预览与目录跳转；点右上角「保存」可选择存入卡片、文章或指定项目。</div>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  function renderContentBlock(scene, state) {
    var icons = window.SHARE_ICONS;
    var p = scene.payload;

    if (p.kind === "text") {
      return (
        '<textarea class="paper-textarea" rows="4" data-field="text" placeholder="分享的文字内容…">' +
        esc(state.text) +
        "</textarea>"
      );
    }

    if (p.kind === "url" || (p.kind === "edge" && state.edgeMode === "ios-ext")) {
      return (
        '<div class="surface-group">' +
        '<div class="source-badge-row">' +
        '<span class="source-badge">' +
        icons.link(13) +
        " 网页链接</span>" +
        "<span>离线立即可存</span>" +
        "</div>" +
        '<div class="url-card-row">' +
        '<div class="url-icon-box">' +
        icons.link(17) +
        "</div>" +
        '<div style="min-width:0;flex:1;">' +
        '<div class="url-title">' +
        esc(p.title) +
        "</div>" +
        '<div class="url-host">' +
        esc(p.url) +
        "</div>" +
        "</div>" +
        "</div>" +
        "</div>" +
        '<textarea class="paper-textarea" rows="2" data-field="note" placeholder="补充一句想法或阅读批注（可选）…">' +
        esc(state.note) +
        "</textarea>"
      );
    }

    if (p.kind === "images") {
      var imgs = state.images;
      return (
        '<div class="surface-group">' +
        '<div class="source-badge-row">' +
        '<span class="source-badge">' +
        icons.image(13) +
        " 图片（" +
        imgs.length +
        "/9）</span>" +
        "<span>保存时自动压缩入库</span>" +
        "</div>" +
        (imgs.length
          ? '<div class="img-grid">' +
            imgs
              .map(function (img) {
                return (
                  '<div class="img-tile" style="background:' +
                  img.bg +
                  '">' +
                  '<button type="button" class="img-remove" aria-label="移除图片" data-act="remove-img" data-id="' +
                  esc(img.id) +
                  '">' +
                  icons.x(12) +
                  "</button>" +
                  "<span>" +
                  esc(img.size) +
                  "</span>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : '<div class="surface-group-pad" style="text-align:center;font-size:12.5px;color:var(--tau-ink-3);">已移除全部图片 · 请保留文字说明或取消</div>') +
        "</div>" +
        '<textarea class="paper-textarea" rows="2" data-field="note" placeholder="给这组图片补一句说明（可选）…">' +
        esc(state.note) +
        "</textarea>"
      );
    }

    if (p.kind === "files" || (p.kind === "edge" && state.edgeMode === "oversized")) {
      var files = state.files;
      var oversizedCount = files.filter(function (f) {
        return f.oversized;
      }).length;
      return (
        (oversizedCount > 0
          ? '<div class="warn-banner">' +
            icons.alert(15) +
            '<div style="flex:1;">有 ' +
            oversizedCount +
            " 个文件超出 50 MB 上限，已自动标记；可一键跳过超限项，继续保存其余合法文件。</div>" +
            '<button type="button" class="mini-pill active" data-act="drop-oversized" style="flex-shrink:0;">移除超限</button>' +
            "</div>"
          : "") +
        '<div class="surface-group">' +
        '<div class="source-badge-row">' +
        '<span class="source-badge">' +
        icons.file(13) +
        " 附件（" +
        files.length +
        " 个）</span>" +
        "<span>落库为附件块</span>" +
        "</div>" +
        files
          .map(function (f) {
            var iconHtml =
              f.category === "audio"
                ? icons.audio(17)
                : f.category === "image"
                  ? icons.image(17)
                  : icons.file(17);
            return (
              '<div class="file-row ' +
              (f.oversized ? "is-error" : "") +
              '">' +
              '<div class="file-icon" style="background:var(--tau-tag-' +
              f.tone +
              "-soft);color:var(--tau-tag-" +
              f.tone +
              ');">' +
              iconHtml +
              "</div>" +
              '<div style="min-width:0;flex:1;">' +
              '<div class="file-name">' +
              esc(f.name) +
              "</div>" +
              '<div class="file-meta">' +
              esc(f.label) +
              " · " +
              esc(f.size) +
              "</div>" +
              "</div>" +
              '<button type="button" aria-label="移除文件" data-act="remove-file" data-id="' +
              esc(f.id) +
              '" style="color:var(--tau-ink-3);padding:4px;">' +
              icons.x(15) +
              "</button>" +
              "</div>"
            );
          })
          .join("") +
        "</div>" +
        '<textarea class="paper-textarea" rows="2" data-field="note" placeholder="补充文件说明（可选）…">' +
        esc(state.note) +
        "</textarea>"
      );
    }

    return "";
  }

  function renderDestFields(state) {
    if (state.dest === "todo") {
      return (
        '<input class="paper-input" data-field="todoTitle" value="' +
        esc(state.todoTitle) +
        '" placeholder="待办标题…" />' +
        '<div class="surface-group">' +
        '<div class="field-row">' +
        '<span class="field-label">清单</span>' +
        '<div class="field-pills">' +
        window.SHARE_DATA.TODO_GROUPS.map(function (g) {
          return (
            '<button type="button" class="mini-pill ' +
            (state.todoGroup === g ? "active" : "") +
            '" data-act="set-todo-group" data-value="' +
            esc(g) +
            '">' +
            esc(g) +
            "</button>"
          );
        }).join("") +
        "</div></div>" +
        '<div class="field-row">' +
        '<span class="field-label">截止</span>' +
        '<div class="field-pills">' +
        window.SHARE_DATA.DUE_OPTIONS.map(function (d) {
          return (
            '<button type="button" class="mini-pill ' +
            (state.todoDue === d ? "active" : "") +
            '" data-act="set-todo-due" data-value="' +
            esc(d) +
            '">' +
            esc(d) +
            "</button>"
          );
        }).join("") +
        "</div></div></div>"
      );
    }

    if (state.dest === "article") {
      return (
        '<input class="paper-input" data-field="articleTitle" value="' +
        esc(state.articleTitle) +
        '" placeholder="文章标题…" />' +
        '<div><div class="tag-section-label">文章标签</div>' +
        renderTagPills(window.SHARE_DATA.LIBRARY_TAGS, state.selectedTags) +
        "</div>"
      );
    }

    if (state.dest === "diary") {
      return (
        '<div class="surface-group">' +
        '<div class="field-row">' +
        '<span class="field-label">归属日期</span>' +
        '<span class="mini-pill active">今天 · 2026-12-11</span>' +
        "</div></div>" +
        '<div><div class="tag-section-label">日记标签（新片段独立打标）</div>' +
        renderTagPills(window.SHARE_DATA.DIARY_TAGS, state.selectedTags) +
        "</div>"
      );
    }

    return (
      '<div><div class="tag-section-label">卡片标签（可选，点按多选）</div>' +
      renderTagPills(window.SHARE_DATA.LIBRARY_TAGS, state.selectedTags) +
      "</div>"
    );
  }

  function renderIntakeSheet(scene, state) {
    if (scene.id === "files" && state.fileSubMode === "markdown") {
      return renderMarkdownPreview(scene);
    }

    if (scene.id === "edge" && state.edgeMode === "no-db") {
      return window.SHARE_RENDER_RESULT.renderNoDbState(scene, state);
    }

    var icons = window.SHARE_ICONS;
    var destMeta = DEST_META[state.dest] || DEST_META.card;
    var hasValidFiles = state.files.some(function (f) {
      return !f.oversized;
    });
    var canSave = true;
    if (scene.payload.kind === "text") canSave = state.text.trim().length > 0;
    if (scene.payload.kind === "images")
      canSave = state.images.length > 0 || state.note.trim().length > 0;
    if (scene.payload.kind === "files" || (scene.id === "edge" && state.edgeMode === "oversized"))
      canSave = hasValidFiles || state.note.trim().length > 0;

    return (
      renderTauBackdrop() +
      '<div class="m-sheet-backdrop">' +
      '<div class="m-sheet" role="dialog" aria-label="保存到 Tau">' +
      '<div class="sheet-grab"></div>' +
      '<h2 class="sheet-title" style="margin-bottom:4px;">保存到 Tau</h2>' +
      '<div style="text-align:center;font-size:11.5px;color:var(--tau-ink-3);margin-bottom:12px;">外部分享来自 ' +
      esc(scene.sourceApp) +
      " · 仅在系统分享到 Tau 时弹出</div>" +
      '<div class="sheet-scroll">' +
      '<div class="dest-strip">' +
      scene.destinations
        .map(function (d) {
          var meta = DEST_META[d];
          return (
            '<button type="button" class="dest-chip ' +
            (state.dest === d ? "active" : "") +
            '" data-act="set-dest" data-dest="' +
            d +
            '">' +
            icons[meta.icon](14) +
            "<span>" +
            meta.label +
            "</span></button>"
          );
        })
        .join("") +
      "</div>" +
      renderContentBlock(scene, state) +
      renderDestFields(state) +
      "</div>" +
      '<div class="sheet-actions">' +
      (state.aiEnabled && scene.aiLabel
        ? '<button type="button" class="btn-soft" data-act="handoff-ai">' +
          icons.sparkles(15) +
          "<span>" +
          esc(scene.aiLabel) +
          "</span></button>"
        : "") +
      '<div class="action-row">' +
      '<button type="button" class="btn-outline" data-act="go-step" data-step="os">取消</button>' +
      '<button type="button" class="btn-primary" data-act="save-intake" ' +
      (canSave ? "" : "disabled") +
      ">" +
      icons.check(16) +
      "<span>" +
      destMeta.action +
      "</span></button>" +
      "</div>" +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  window.SHARE_RENDER_INTAKE = {
    renderIntakeSheet: renderIntakeSheet,
  };
})();
