/* 场景 4：脉络跨实体直达与死链治理（日记/闪卡/日程/AI对话跳转 + 桌面专属原位预览 + iOS 非满血版隔离） */
window.SceneContext = (function () {
  var ic = window.MockIcons;
  var esc = window.MockData.esc;

  function iconOf(kind) {
    switch (kind) {
      case "chat-session":
        return ic.message(15);
      case "pdf-annotation":
        return ic.book(15);
      case "article":
        return ic.newspaper(15);
      case "diary-moment":
        return ic.pen(15);
      case "project-item":
        return ic.folder(15);
      case "flashcard":
        return ic.repeat(15);
      case "web-clip":
        return ic.globe(15);
      case "todo":
        return ic.todo(15);
      case "calendar-event":
        return ic.calendar(15);
      default:
        return ic.layers(15);
    }
  }

  function isOpenable(item, isFull) {
    if (item.missing) return false;
    if (item.kind === "chat-session")
      return isFull && (item.scope === "main-chat" || item.scope === "content-chat");
    return (
      [
        "card",
        "article",
        "project-item",
        "diary-moment",
        "flashcard",
        "todo",
        "calendar-event",
      ].indexOf(item.kind) >= 0
    );
  }

  function hasInlinePreview(item) {
    return !item.missing && Boolean(item.excerpt || item.url);
  }

  function renderMainCard(ctx) {
    var d = window.MockData.CONTEXT_DATA;
    var isFull = ctx.build === "full";
    var html =
      '<div class="m-paper-page">' +
      '<div class="m-page-header paper-bg">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="返回卡片库">' +
      ic.back(20) +
      "</button>" +
      '<div class="m-icon-actions">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="编辑历史">' +
      ic.history(18) +
      "</button>" +
      (isFull
        ? '<button type="button" class="m-back-btn" style="color:var(--tau-accent)" data-action="toast" data-msg="就近问 AI">' +
          ic.sparkle(18) +
          "</button>"
        : "") +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="更多操作">' +
      ic.more(19) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="m-reading-body">' +
      '<h1 class="m-reading-title">' +
      esc(d.selfTitle) +
      "</h1>" +
      '<div class="m-reading-meta tabular">' +
      "<span>今天 09:12</span><span>·</span><span>428 字</span><span>·</span>" +
      '<button type="button" class="m-context-chip" style="background:var(--tau-accent-soft);color:var(--tau-accent-text);" data-action="open-context">' +
      ic.waypoints(13) +
      " 脉络 · 9" +
      "</button>" +
      "</div>" +
      '<p class="m-reading-p">移动端刚补齐了系统分享收入和小组件速记，但如果发给朋友时只能复制纯文本，整个知识闭环在最后一步是断的。</p>' +
      '<p class="m-reading-p">同时，脉络浮层里已经查出了日记片段、衍生闪卡、关联日程和来源对话，让它们都能直接点过去，并把桌面专属材料改成原位只读预览，就不会再有“点完抽屉关了却没反应”的死链感。</p>' +
      "</div>" +
      "</div>";
    return { html: html, surfaceTop: true };
  }

  function renderTargetView(state, ctx) {
    var d = window.MockData.CONTEXT_DATA;
    var v = state.targetView;

    if (v === "diary") {
      var diary = d.links[1];
      return {
        surfaceTop: true,
        html:
          '<div class="m-paper-page">' +
          '<div class="m-page-header paper-bg">' +
          '<button type="button" class="m-back-btn" data-action="back-to-context">' +
          ic.back(20) +
          "</button>" +
          '<span class="m-header-title">日记 · ' +
          esc(diary.date) +
          "</span>" +
          '<span style="width:36px;"></span>' +
          "</div>" +
          '<div class="m-reading-body">' +
          '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">' +
          '<span class="m-inline-tag tone-1">' +
          ic.pen(12) +
          " 日记片段 · " +
          esc(diary.momentTime) +
          "</span>" +
          "</div>" +
          '<p class="m-reading-p">' +
          esc(diary.title) +
          "。</p>" +
          '<p class="m-reading-p">把卡片和文章的导出菜单收口到一个二级抽屉之后，整个界面清爽不少，也不用担心把 ⋯ 菜单越拉越长。</p>' +
          '<div class="m-card-tags"><span class="m-inline-tag tag-tone-1">#开发复盘</span></div>' +
          "</div>" +
          "</div>",
      };
    }

    if (v === "flashcard") {
      var fc = d.derived[0];
      return {
        surfaceTop: false,
        html:
          '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
          '<div class="m-page-header">' +
          '<button type="button" class="m-back-btn" data-action="back-to-context">' +
          ic.back(20) +
          "</button>" +
          '<span class="m-header-title">闪卡详情</span>' +
          '<button type="button" class="m-back-btn" style="color:var(--tau-accent);font-size:13px;font-weight:700;width:auto;padding:0 10px;" data-action="toast" data-msg="已保存闪卡修改">保存</button>' +
          "</div>" +
          '<div class="m-scroll">' +
          '<div style="display:flex;align-items:center;gap:8px;margin:6px 0 12px;">' +
          '<span class="m-inline-tag tone-3">' +
          ic.repeat(12) +
          " 所属卡组：" +
          esc(fc.deckName) +
          "</span>" +
          '<span class="m-inline-tag tone-1">FSRS · 复习中</span>' +
          "</div>" +
          '<div class="fc-preview-card">' +
          '<div class="fc-field-label">题目（问答题）</div>' +
          '<div style="font-family:var(--tau-font-reading);font-size:15px;font-weight:700;line-height:1.6;color:var(--tau-ink-1);">' +
          esc(fc.title) +
          "</div>" +
          "</div>" +
          '<div class="fc-preview-card">' +
          '<div class="fc-field-label">参考答案</div>' +
          '<div style="font-family:var(--tau-font-reading);font-size:14px;line-height:1.68;color:var(--tau-ink-2);">' +
          esc(fc.answer) +
          "</div>" +
          "</div>" +
          '<div style="font-size:12px;color:var(--tau-ink-3);padding:0 4px;">从脉络「衍生」直接定位至 flashcardCardEdit（deckId=' +
          fc.deckId +
          "），返回即回到原卡片。</div>" +
          "</div>" +
          "</div>",
      };
    }

    if (v === "chat" && ctx.build === "full") {
      var chat = d.sources[0];
      return {
        surfaceTop: false,
        html:
          '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
          '<div class="m-page-header">' +
          '<button type="button" class="m-back-btn" data-action="back-to-context">' +
          ic.back(20) +
          "</button>" +
          '<span class="m-header-title">' +
          esc(chat.title) +
          "</span>" +
          '<span style="width:36px;"></span>' +
          "</div>" +
          '<div class="m-scroll">' +
          '<div class="m-card" style="background:var(--tau-accent-soft);margin-left:32px;font-size:13.5px;color:var(--tau-ink-1);">' +
          "我准备对移动端进行补强，从现状看推荐先补已有能力还是迁桌面功能？" +
          "</div>" +
          '<div class="m-card" style="font-size:13.5px;color:var(--tau-ink-1);line-height:1.65;">' +
          "推荐优先补齐高频闭环的「最后一公里」（分享导出、卡片置顶排序、番茄绑定、脉络跨实体直达），再引入适合移动阅读的电子书。" +
          "</div>" +
          '<div style="text-align:center;font-size:11.5px;color:var(--tau-ink-3);margin-top:8px;">从脉络「来源」直达原 AI 对话继续追问（仅完整版）</div>' +
          "</div>" +
          "</div>",
      };
    }

    if (v === "event") {
      var evt = d.usages[1];
      return {
        surfaceTop: false,
        html:
          '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
          '<div class="m-page-header">' +
          '<button type="button" class="m-back-btn" data-action="back-to-context">' +
          ic.back(20) +
          "</button>" +
          '<span class="m-header-title">日程详情</span>' +
          '<span style="width:36px;"></span>' +
          "</div>" +
          '<div class="m-scroll">' +
          '<div class="m-card">' +
          '<div style="font-size:16px;font-weight:800;color:var(--tau-ink-1);margin-bottom:6px;">' +
          esc(evt.title) +
          "</div>" +
          '<div style="font-size:13px;color:var(--tau-ink-2);">' +
          esc(evt.meta) +
          "</div>" +
          '<div style="font-size:12px;color:var(--tau-ink-3);margin-top:10px;">通过 calendar_event_note_link 反查进入脉络「被使用」，一键直达 calendarEventDetail。</div>' +
          "</div>" +
          "</div>" +
          "</div>",
      };
    }

    return renderMainCard(ctx);
  }

  function renderContextRow(item, state, isFull) {
    var openable = isOpenable(item, isFull);
    var previewable = !openable && hasInlinePreview(item);
    var expanded = state.expandedId === item.id;

    var rightEl = "";
    if (openable) {
      rightEl =
        '<span style="color:var(--tau-ink-3);display:grid;place-items:center;">' +
        ic.chevRight(15) +
        "</span>";
    } else if (item.missing) {
      rightEl = '<span class="ctx-readonly-tag">已删除</span>';
    } else if (item.kind === "chat-session" && !isFull) {
      rightEl = '<span class="ctx-readonly-tag">仅来源记录</span>';
    } else if (previewable) {
      rightEl = '<span class="ctx-readonly-tag">' + (expanded ? "收起" : "查看摘录") + "</span>";
    } else {
      rightEl = '<span class="ctx-readonly-tag">桌面端查看</span>';
    }

    var rowTag = openable || previewable ? "button" : "div";
    var actionAttr = openable
      ? ' data-action="ctx-jump" data-kind="' + item.kind + '" data-id="' + item.id + '"'
      : previewable
        ? ' data-action="ctx-preview" data-id="' + item.id + '"'
        : "";

    var html =
      "<" +
      rowTag +
      (rowTag === "button" ? ' type="button"' : "") +
      ' class="ctx-row ' +
      (openable || previewable ? "clickable" : "") +
      '"' +
      actionAttr +
      ">" +
      '<span style="color:var(--tau-ink-3);display:grid;place-items:center;flex-shrink:0;">' +
      iconOf(item.kind) +
      "</span>" +
      '<span class="ctx-kind">' +
      esc(item.kindLabel) +
      "</span>" +
      '<span class="ctx-title ' +
      (item.missing ? "muted" : "") +
      '">' +
      esc(item.title) +
      "</span>" +
      (item.inlineOnly
        ? '<span style="font-size:11px;color:var(--tau-ink-3);flex-shrink:0;">内联</span>'
        : "") +
      rightEl +
      "</" +
      rowTag +
      ">";

    if (previewable && expanded) {
      html +=
        '<div class="ctx-excerpt-drawer">' +
        "<div>" +
        esc(item.excerpt) +
        "</div>" +
        '<div class="ctx-excerpt-meta">' +
        "<span>" +
        esc(item.location || "桌面端材料 · 手机端只读预览") +
        "</span>" +
        (item.url
          ? '<button type="button" style="color:var(--tau-accent);font-weight:700;display:inline-flex;align-items:center;gap:3px;" data-action="toast" data-msg="已调用系统浏览器打开外链">' +
            ic.external(12) +
            "打开链接</button>"
          : "<span>需桌面端定位原文</span>") +
        "</div>" +
        "</div>";
    }

    return html;
  }

  function renderContextSheet(state, ctx) {
    var d = window.MockData.CONTEXT_DATA;
    var isFull = ctx.build === "full";
    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" style="max-height:84%;" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div style="padding:0 18px 10px;border-bottom:1px solid var(--tau-line-2);">' +
      '<div style="display:flex;align-items:center;gap:7px;">' +
      '<span style="color:var(--tau-ink-3);display:grid;place-items:center;">' +
      ic.waypoints(15) +
      "</span>" +
      '<span style="font-size:15px;font-weight:800;color:var(--tau-ink-1);">脉络 · 9</span>' +
      "</div>" +
      '<div style="font-size:12px;color:var(--tau-ink-2);margin-top:3px;">' +
      esc(d.selfTitle) +
      " · " +
      esc(d.selfMeta) +
      "</div>" +
      '<div style="margin-top:9px;padding:9px 11px;border-radius:12px;background:var(--tau-bg-page);font-size:12px;line-height:1.58;color:var(--tau-ink-2);">' +
      esc(d.aiSummary) +
      "</div>" +
      "</div>" +
      '<div class="bs-body" style="padding-top:2px;">' +
      '<div class="ctx-section-head">来源 · ' +
      d.sources.length +
      "</div>" +
      d.sources
        .map(function (item) {
          return renderContextRow(item, state, isFull);
        })
        .join("") +
      '<div class="ctx-section-head">连接 · ' +
      d.links.length +
      "</div>" +
      d.links
        .map(function (item) {
          return renderContextRow(item, state, isFull);
        })
        .join("") +
      '<div class="ctx-section-head">被引用 · ' +
      d.backlinks.length +
      "</div>" +
      d.backlinks
        .map(function (bl) {
          return (
            '<button type="button" class="ctx-row clickable" data-action="ctx-jump" data-kind="project-item" data-id="' +
            bl.id +
            '">' +
            '<span style="color:var(--tau-ink-3);display:grid;place-items:center;">' +
            iconOf("project-item") +
            "</span>" +
            '<span class="ctx-kind">' +
            esc(bl.kindLabel) +
            "</span>" +
            '<span class="ctx-title">' +
            esc(bl.title) +
            "</span>" +
            '<span style="color:var(--tau-ink-3);">' +
            ic.chevRight(15) +
            "</span>" +
            "</button>" +
            '<div class="ctx-backlink-snippet">' +
            esc(bl.before) +
            "<strong>" +
            esc(bl.label) +
            "</strong>" +
            esc(bl.after) +
            "</div>"
          );
        })
        .join("") +
      '<div class="ctx-section-head">衍生 · ' +
      d.derived.length +
      "</div>" +
      d.derived
        .map(function (item) {
          return renderContextRow(item, state, isFull);
        })
        .join("") +
      '<div class="ctx-section-head">被使用 · ' +
      d.usages.length +
      "</div>" +
      d.usages
        .map(function (item) {
          return renderContextRow(item, state, isFull);
        })
        .join("") +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return {
    createState: function () {
      return {
        sheetOpen: true,
        targetView: null, // null | diary | flashcard | chat | event
        expandedId: null,
      };
    },
    applySubstate: function (state, sub, ctx) {
      state.targetView = null;
      state.expandedId = null;
      if (sub === "sheet") {
        state.sheetOpen = true;
      } else if (sub === "jump-diary") {
        state.sheetOpen = false;
        state.targetView = "diary";
      } else if (sub === "jump-flashcard") {
        state.sheetOpen = false;
        state.targetView = "flashcard";
      } else if (sub === "desktop-preview") {
        state.sheetOpen = true;
        state.expandedId = "pdf-ann-55";
      } else if (sub === "jump-chat") {
        if (ctx.build === "full") {
          state.sheetOpen = false;
          state.targetView = "chat";
        } else {
          state.sheetOpen = true;
          ctx.toast("iOS 非满血版已屏蔽 AI 对话跳转，仅保留只读来源记录");
        }
      }
    },
    render: function (state, ctx) {
      if (state.targetView === "chat" && ctx.build !== "full") {
        state.targetView = null;
        state.sheetOpen = true;
      }
      var screen = state.targetView ? renderTargetView(state, ctx) : renderMainCard(ctx);
      var sheetHtml = !state.targetView && state.sheetOpen ? renderContextSheet(state, ctx) : "";
      return { screenHtml: screen.html, sheetHtml: sheetHtml, surfaceTop: screen.surfaceTop };
    },
    onAction: function (action, el, state, ctx) {
      switch (action) {
        case "open-context":
          state.sheetOpen = true;
          ctx.syncSubstate("sheet");
          return true;
        case "close-sheet":
          state.sheetOpen = false;
          return true;
        case "back-to-context":
          state.targetView = null;
          state.sheetOpen = true;
          ctx.syncSubstate("sheet");
          return true;
        case "ctx-preview": {
          var id = el.dataset.id;
          state.expandedId = state.expandedId === id ? null : id;
          if (state.expandedId) ctx.syncSubstate("desktop-preview");
          return true;
        }
        case "ctx-jump": {
          var kind = el.dataset.kind;
          if (kind === "diary-moment") {
            state.sheetOpen = false;
            state.targetView = "diary";
            ctx.syncSubstate("jump-diary");
          } else if (kind === "flashcard") {
            state.sheetOpen = false;
            state.targetView = "flashcard";
            ctx.syncSubstate("jump-flashcard");
          } else if (kind === "chat-session") {
            state.sheetOpen = false;
            state.targetView = "chat";
            ctx.syncSubstate("jump-chat");
          } else if (kind === "calendar-event") {
            state.sheetOpen = false;
            state.targetView = "event";
          } else {
            state.sheetOpen = false;
            ctx.toast(
              "已跳转到对应" +
                (kind === "article" ? "文章" : kind === "todo" ? "待办" : "项目文档") +
                "详情页"
            );
          }
          return true;
        }
        default:
          return false;
      }
    },
  };
})();
