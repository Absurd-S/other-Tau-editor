/*
 * 场景 4：AI 写卡片 / 日记工具（对齐 ToolTimeline / ApprovalCard / ResultCard / ToolDetailSheet）
 * 查看与纠正闭环：
 * - 查看：ToolRow 查近期记录、审批卡富文本预览 + 全文 Sheet、结果卡直达真实详情页 + ToolDetailSheet（含原始数据）
 * - 写入前纠正：给意见让模型重拟（对话流呈现退回记录 + 用户意见气泡 + AI 新一轮草稿）
 * - 写入后纠正：直达详情编辑、快捷改标签、一键撤销写入
 */
window.MockSceneAi = (function () {
  var ic = window.MockIcons;

  function esc(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** 富文本渲染（不向用户裸露任何 Markdown 符号） */
  function renderRich(md) {
    var lines = String(md || "").split("\n");
    var html = [];
    var inList = false;
    lines.forEach(function (raw) {
      var line = raw.trim();
      if (!line) {
        if (inList) {
          html.push("</ul>");
          inList = false;
        }
        return;
      }
      var fmt = esc(line)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
      if (/^[-*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
        if (!inList) {
          html.push("<ul>");
          inList = true;
        }
        html.push("<li>" + fmt.replace(/^([-*]|\d+\.)\s+/, "") + "</li>");
      } else if (/^#{1,3}\s+/.test(line)) {
        if (inList) {
          html.push("</ul>");
          inList = false;
        }
        html.push("<h4>" + fmt.replace(/^#{1,3}\s+/, "") + "</h4>");
      } else {
        if (inList) {
          html.push("</ul>");
          inList = false;
        }
        html.push("<p>" + fmt + "</p>");
      }
    });
    if (inList) html.push("</ul>");
    return html.join("");
  }

  function plainTextOf(md) {
    return String(md || "")
      .replace(/[#*`]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function renderTagPills(tags, markNewTag) {
    var renderTag = window.MockSceneTags.renderInlineTag;
    if (!tags || !tags.length)
      return '<span style="color:var(--tau-ink-3);font-size:12px">无标签</span>';
    return tags
      .map(function (t) {
        var pill = renderTag(t);
        if (markNewTag && t === "产品思考") {
          return pill + '<span class="m-ref-pill tone-4" style="font-size:10px">新标签</span>';
        }
        return pill;
      })
      .join("");
  }

  function renderIosNoAi() {
    return {
      surfaceTop: false,
      showDock: true,
      activeTab: "home",
      html:
        '<header class="m-tab-header">' +
        '<div><h2 class="m-tab-title">今天</h2><p class="m-tab-sub">iOS 非满血版（MOBILE_AI_ENABLED = false）</p></div>' +
        '<div class="m-icon-actions"><button type="button" class="m-icon-btn" data-act="goto-search">' +
        ic("search", 18) +
        "</button></div>" +
        "</header>" +
        '<div class="m-scroll" style="padding-top:8px">' +
        '<div class="m-card" style="padding:18px 16px">' +
        '<span class="m-kind-badge tone-2" style="margin-bottom:8px">编译期彻底裁剪</span>' +
        '<h3 style="margin:0 0 8px;font-size:15.5px;font-weight:800">无 AI 入口，保留纯本地快捷新建</h3>' +
        '<p style="margin:0 0 12px;font-size:13px;line-height:1.65;color:var(--tau-ink-2)">' +
        "iOS 发行包经 <code>pages.ai.disabled.ts</code> 与 <code>MOBILE_AI_ENABLED</code> 整枝剥离 AI 对话与 <code>noteTools.ts</code>，零打包残留。" +
        "</p>" +
        '<div class="tau-group divided">' +
        '<div class="field-row"><span class="field-k">底栏</span><span class="field-v">中央保持原生 <strong>＋</strong> 菜单与长按语音速记（无 ✦、无后台条）</span></div>' +
        '<div class="field-row"><span class="field-k">本地</span><span class="field-v">卡片/文章标签筛选、即时检索、项目文章引用全部完整可用</span></div>' +
        "</div>" +
        "</div>" +
        '<button type="button" class="approval-btn-pri" style="width:100%" data-act="switch-build-full">切换至完整版体验 AI 写笔记</button>' +
        "</div>",
    };
  }

  function renderCreatedDetail(state) {
    var isDiary = state.aiToolKind === "diary";
    var draft = state.aiDraft;
    return {
      surfaceTop: true,
      showDock: false,
      html:
        '<div class="m-paper-page">' +
        '<header class="m-page-header paper-bg">' +
        '<button type="button" class="m-back-btn" data-act="ai-back-chat">' +
        ic("back", 19) +
        "</button>" +
        '<div class="m-header-title">' +
        (isDiary ? "日记片段" : "卡片详情") +
        "</div>" +
        '<button type="button" class="m-back-btn" data-act="ai-open-tag-sheet" aria-label="编辑标签">' +
        ic("tag", 17) +
        "</button>" +
        "</header>" +
        '<div class="m-reading-body">' +
        '<div class="m-reading-meta">' +
        '<span class="m-kind-badge ' +
        (isDiary ? "tone-1" : "tone-accent") +
        '">' +
        (isDiary ? "日记" : "卡片") +
        "</span>" +
        "<span>" +
        (isDiary ? esc(draft.date) : "刚刚由 AI 创建") +
        "</span>" +
        "</div>" +
        '<div class="md-preview-box" style="padding:0;font-size:15.5px;line-height:1.8">' +
        renderRich(draft.markdown) +
        "</div>" +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:18px;padding-top:14px;border-top:1px dashed var(--tau-line-1)">' +
        renderTagPills(draft.tags, false) +
        '<button type="button" class="tau-chip-outline" data-act="ai-open-tag-sheet">+ 调整标签</button>' +
        "</div>" +
        "</div>" +
        "</div>",
    };
  }

  function renderMain(state) {
    if (state.build === "ios-no-ai") return renderIosNoAi();
    if (state.aiViewingCreated) return renderCreatedDetail(state);

    var isDiary = state.aiToolKind === "diary";
    var draft = state.aiDraft;
    var status = state.aiToolStatus;
    var wordLen = plainTextOf(draft.markdown).replace(/\s+/g, "").length;

    var readRow =
      '<button type="button" class="tl-row" data-act="ai-open-read-detail">' +
      '<span class="tl-row-icon">' +
      ic(isDiary ? "diary" : "search", 15) +
      "</span>" +
      '<span class="tl-row-title">' +
      (isDiary
        ? "查看近期日记<strong>「近 7 天」</strong>"
        : "搜索笔记<strong>「移动端搜索」</strong>") +
      "</span>" +
      '<span class="tl-row-meta tabular">' +
      (isDiary ? "3 条" : "2 篇") +
      "</span>" +
      '<span class="tl-row-chev">' +
      ic("chevronRight", 15) +
      "</span>" +
      "</button>";

    var revisionHistoryHtml = state.aiRevisionLog
      ? '<div class="tl-row" style="opacity:0.7;pointer-events:none">' +
        '<span class="tl-row-icon">' +
        ic("message", 14) +
        "</span>" +
        '<span class="tl-row-title">第 1 轮草稿 · 已退回给 AI 修改</span>' +
        "</div>" +
        '<div class="chat-user-bubble" style="margin-top:6px">' +
        esc(state.aiRevisionLog) +
        "</div>" +
        '<div class="chat-assistant-text">好的，已按你的意见重新整理，请再看看这版：</div>'
      : "";

    var approvalCard =
      '<div class="approval-card">' +
      '<div class="approval-top">' +
      '<span style="color:var(--tau-warn);display:grid;margin-top:1px">' +
      ic("shield", 19) +
      "</span>" +
      '<div style="min-width:0;flex:1">' +
      '<div class="approval-title">' +
      (isDiary ? "记录一条日记" : "新建一张卡片") +
      "</div>" +
      '<div class="approval-sub">' +
      (state.aiRevisionLog
        ? "已按意见重拟，确认后写入资料库"
        : "写入资料库前请确认，不满意可提意见让 AI 修改") +
      "</div>" +
      "</div>" +
      "</div>" +
      '<div class="tau-group divided" style="margin-top:11px">' +
      (isDiary
        ? '<div class="field-row"><span class="field-k">日期</span><span class="field-v">' +
          '<span class="tau-chip-outline">' +
          ic("calendar", 12) +
          esc(draft.date) +
          "</span></span></div>"
        : "") +
      '<div class="field-row"><span class="field-k">标签</span><span class="field-v">' +
      renderTagPills(draft.tags, isDiary) +
      "</span></div>" +
      "<div>" +
      '<div class="md-preview-box clamped">' +
      renderRich(draft.markdown) +
      "</div>" +
      '<div class="md-preview-foot">' +
      '<span class="tabular">共 ' +
      wordLen +
      " 字</span>" +
      '<button type="button" class="md-preview-link" data-act="ai-open-full-preview">' +
      ic("eye", 13) +
      "<span>查看全文</span>" +
      "</button>" +
      "</div>" +
      "</div>" +
      "</div>" +
      '<div class="approval-btns">' +
      '<button type="button" class="approval-btn-sec" data-act="ai-open-feedback-sheet">提意见修改</button>' +
      '<button type="button" class="approval-btn-pri" data-act="ai-decide" data-choice="allow">允许写入</button>' +
      "</div>" +
      '<div class="approval-sub-actions">' +
      '<button type="button" class="approval-text-btn" data-act="ai-decide" data-choice="deny">直接拒绝</button>' +
      '<button type="button" class="approval-text-btn" data-act="ai-decide" data-choice="allow">本次对话不再询问<strong>' +
      (isDiary ? "新建日记" : "新建卡片") +
      "</strong></button>" +
      "</div>" +
      "</div>";

    var reverted = status === "reverted";
    var resultCard =
      '<div class="result-card">' +
      '<div class="result-head">' +
      '<span style="color:' +
      (reverted ? "var(--tau-danger)" : "var(--tau-ok)") +
      ';display:grid">' +
      ic(reverted ? "undo" : "check", 15) +
      "</span>" +
      "<span>" +
      (reverted ? "已撤销写入" : isDiary ? "已写入日记" : "已新建卡片") +
      "</span>" +
      (!reverted
        ? '<button type="button" class="result-view-btn" data-act="ai-open-created">查看' +
          ic("chevronRight", 14) +
          "</button>"
        : '<button type="button" class="result-view-btn" data-act="ai-reapply">重新写入</button>') +
      "</div>" +
      '<div class="result-body" data-act="ai-open-tool-detail">' +
      '<span class="result-accent-bar" style="background:' +
      (reverted ? "var(--tau-line-1)" : isDiary ? "var(--tau-tag-1)" : "var(--tau-accent)") +
      '"></span>' +
      '<div style="min-width:0;flex:1">' +
      '<div class="result-excerpt' +
      (reverted ? " reverted" : "") +
      '">' +
      esc(plainTextOf(draft.markdown).slice(0, 48)) +
      (plainTextOf(draft.markdown).length > 48 ? "…" : "") +
      "</div>" +
      '<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:7px">' +
      (isDiary
        ? '<span class="tau-chip-outline">' + ic("calendar", 11) + esc(draft.date) + "</span>"
        : "") +
      '<span class="tau-chip-outline tabular">' +
      wordLen +
      " 字</span>" +
      (!reverted ? renderTagPills(draft.tags, false) : "") +
      "</div>" +
      "</div>" +
      "</div>" +
      (!reverted
        ? '<div class="result-actions">' +
          '<button type="button" class="result-act-btn" data-act="ai-open-tool-detail">' +
          ic("eye", 13) +
          "详情</button>" +
          '<button type="button" class="result-act-btn" data-act="ai-open-tag-sheet">' +
          ic("tag", 13) +
          "改标签</button>" +
          '<button type="button" class="result-act-btn danger" data-act="ai-revert">' +
          ic("undo", 13) +
          "撤销写入</button>" +
          "</div>"
        : "") +
      "</div>";

    var deniedCard =
      '<div class="result-card" style="opacity:0.86">' +
      '<div class="result-head"><span style="color:var(--tau-ink-3);display:grid">' +
      ic("close", 15) +
      "</span>" +
      "<span>已拒绝写入</span></div>" +
      '<div style="margin-top:6px;font-size:13px;color:var(--tau-ink-2)">未修改本地资料库，你可以直接发消息告诉 AI 下一步怎么做。</div>' +
      "</div>";

    return {
      surfaceTop: false,
      showDock: false,
      html:
        '<header class="m-page-header">' +
        '<button type="button" class="m-back-btn" data-act="noop-back">' +
        ic("back", 19) +
        "</button>" +
        '<div class="m-header-title">AI 对话</div>' +
        '<button type="button" class="m-chip" style="height:28px;padding:0 10px;font-size:11.5px" data-act="ai-toggle-kind">' +
        (isDiary ? "切到卡片" : "切到日记") +
        "</button>" +
        "</header>" +
        '<div class="chat-stream">' +
        '<div class="chat-user-bubble">' +
        (isDiary
          ? "帮我把今晚走查移动端 0.12 方案的心得记一条今天日记，顺便参考下我最近常用的日记标签。"
          : "把刚才讨论的移动端搜索提效三要点整理成一张卡片，帮我打好标签。") +
        "</div>" +
        readRow +
        '<div class="chat-assistant-text">' +
        (state.aiRevisionLog
          ? "我先拟好了第一版草稿："
          : status === "pending"
            ? "我已整理好内容与标签，请确认写入："
            : status === "approved"
              ? "已写入资料库。你可以随时打开查看、改标签或撤销："
              : status === "reverted"
                ? "已帮你撤回这条写入，原资料库保持不变。"
                : "好的，已取消本次写入。") +
        "</div>" +
        revisionHistoryHtml +
        (status === "pending" ? approvalCard : status === "denied" ? deniedCard : resultCard) +
        "</div>" +
        '<div class="chat-composer"><div class="chat-composer-pill">' +
        ic("mic", 17) +
        "<span>继续对话或补充要求…</span>" +
        '<span class="chat-send-dot">' +
        ic("send", 14) +
        "</span>" +
        "</div></div>",
    };
  }

  /** 全部 AI 相关真实 BottomSheet / ToolDetailSheet（零原始 Markdown 暴露、同底色清透纸面） */
  function renderSheet(sheet, state) {
    var isDiary = state.aiToolKind === "diary";
    var draft = state.aiDraft;

    if (sheet.type === "ai-read-detail") {
      var rows = isDiary
        ? [
            {
              title: "2026-12-10 · 晚间复盘",
              meta: "186 字 · 开发复盘 · 效率",
              body: "通勤路上刷完 18 张闪卡，确认把增量同步留在独立分支推进。",
            },
            {
              title: "2026-12-08 · 散步随想",
              meta: "92 字 · 灵感",
              body: "给无标签卡片留周末清零入口，记录当下零心理阻力。",
            },
            {
              title: "2026-12-06 · 周日整理",
              meta: "240 字 · 开发复盘",
              body: "收口待办与日程 P1 体验，验证了夏令时提醒边界。",
            },
          ]
        : [
            {
              title: "移动端 FTS5 检索防抖经验",
              meta: "卡片 · 昨天",
              body: "监听 compositionstart/end 保护中文输入法，防抖 180ms 体感最稳。",
            },
            {
              title: "本地优先应用的搜索体验",
              meta: "文章 · 1,860 字",
              body: "单行类型筛选条 + 实时命中数比跳转二级筛选快得多。",
            },
          ];
      return (
        '<div class="m-sheet-backdrop" data-act="close-sheet">' +
        '<div class="m-sheet-panel" data-stop="1">' +
        '<div class="sheet-grab"></div>' +
        '<div class="bs-body">' +
        '<div class="tds-head">' +
        '<span style="color:var(--tau-ink-2);display:grid">' +
        ic(isDiary ? "diary" : "search", 22) +
        "</span>" +
        '<div style="min-width:0;flex:1">' +
        '<div class="tds-title">' +
        (isDiary ? "查看近期日记" : "搜索笔记") +
        "</div>" +
        '<div class="tds-sub">' +
        (isDiary
          ? "「近 7 天」 · " + rows.length + " 条"
          : "「移动端搜索」 · " + rows.length + " 篇") +
        "</div>" +
        "</div>" +
        '<button type="button" class="tds-close" data-act="close-sheet">' +
        ic("close", 16) +
        "</button>" +
        "</div>" +
        '<div class="tau-group divided" style="margin-bottom:12px">' +
        rows
          .map(function (r) {
            return (
              '<div style="padding:11px 13px">' +
              '<div style="font-size:14px;font-weight:600;color:var(--tau-ink-1)">' +
              esc(r.title) +
              "</div>" +
              '<div style="font-size:12px;color:var(--tau-ink-3);margin-top:2px">' +
              esc(r.meta) +
              "</div>" +
              '<div style="font-size:13px;color:var(--tau-ink-2);margin-top:5px;line-height:1.5">' +
              esc(r.body) +
              "</div>" +
              "</div>"
            );
          })
          .join("") +
        "</div>" +
        '<div class="tau-group">' +
        '<button type="button" class="raw-toggle" data-act="ai-toggle-raw">' +
        ic("code", 15) +
        '<span style="flex:1;text-align:left">原始数据</span>' +
        ic("chevronDown", 15) +
        "</button>" +
        (state.aiRawOpen
          ? '<pre class="raw-pre">' +
            esc(
              JSON.stringify(
                { tool: isDiary ? "query_diary_moments" : "search_knowledge", count: rows.length },
                null,
                2
              )
            ) +
            "</pre>"
          : "") +
        "</div>" +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }

    if (sheet.type === "ai-full-preview") {
      return (
        '<div class="m-sheet-backdrop" data-act="close-sheet">' +
        '<div class="m-sheet-panel" data-stop="1">' +
        '<div class="sheet-grab"></div>' +
        '<div class="bs-title">' +
        (isDiary ? "待写入日记 · 全文预览" : "待新建卡片 · 全文预览") +
        "</div>" +
        '<div class="bs-body">' +
        '<div class="tau-group divided" style="margin-bottom:14px">' +
        (isDiary
          ? '<div class="field-row"><span class="field-k">日期</span><span class="field-v">' +
            esc(draft.date) +
            "</span></div>"
          : "") +
        '<div class="field-row"><span class="field-k">标签</span><span class="field-v">' +
        renderTagPills(draft.tags, isDiary) +
        "</span></div>" +
        '<div class="md-preview-box">' +
        renderRich(draft.markdown) +
        "</div>" +
        "</div>" +
        '<div class="approval-btns" style="margin-top:0">' +
        '<button type="button" class="approval-btn-sec" data-act="ai-open-feedback-sheet">提意见修改</button>' +
        '<button type="button" class="approval-btn-pri" data-act="ai-decide" data-choice="allow">允许写入</button>' +
        "</div>" +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }

    if (sheet.type === "ai-feedback") {
      var quickPills = isDiary
        ? [
            { label: "再精简一点", text: "再精简一半，语气更口语自然一些" },
            { label: "改记到昨天", text: "归属日期改成昨天 2026-12-10" },
            { label: "去掉新标签", text: "去掉「产品思考」，只保留已有标签「开发复盘」" },
          ]
        : [
            { label: "再精简一半", text: "再精简一半，只保留 3 条最核心的结论" },
            { label: "精简标签", text: "只保留「工作/移动端」一个标签" },
            { label: "补一条示例", text: "补充一条中文输入法防抖的具体场景说明" },
          ];
      return (
        '<div class="m-sheet-backdrop" data-act="close-sheet">' +
        '<div class="m-sheet-panel" data-stop="1">' +
        '<div class="sheet-grab"></div>' +
        '<div class="bs-title">告诉 AI 怎么改</div>' +
        '<div class="bs-body">' +
        '<div class="tau-group" style="padding:10px 13px;margin-bottom:12px">' +
        '<div style="font-size:11.5px;color:var(--tau-ink-3);margin-bottom:4px">当前草稿摘要</div>' +
        '<div style="font-size:13px;color:var(--tau-ink-2);line-height:1.45;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
        esc(plainTextOf(draft.markdown)) +
        "</div>" +
        "</div>" +
        '<div style="font-size:12.5px;font-weight:700;color:var(--tau-ink-2);margin-bottom:7px">快捷意见</div>' +
        '<div class="revise-quick" style="margin-bottom:12px">' +
        quickPills
          .map(function (p) {
            return (
              '<button type="button" class="revise-pill" data-act="ai-revise-quick" data-text="' +
              esc(p.text) +
              '">' +
              p.label +
              "</button>"
            );
          })
          .join("") +
        "</div>" +
        '<div style="font-size:12.5px;font-weight:700;color:var(--tau-ink-2);margin-bottom:6px">修改意见</div>' +
        '<textarea class="m-feedback-textarea" rows="3" data-input="ai-revise-text" placeholder="例如：把第二点展开写清楚、去掉多余标签、改记到昨天…">' +
        esc(state.aiReviseText || "") +
        "</textarea>" +
        '<div class="approval-btns" style="margin-top:14px">' +
        '<button type="button" class="approval-btn-sec" data-act="close-sheet">取消</button>' +
        '<button type="button" class="approval-btn-pri" data-act="ai-submit-revise">发给 AI 重拟</button>' +
        "</div>" +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }

    if (sheet.type === "ai-edit-tags") {
      var pool = isDiary
        ? ["开发复盘", "产品思考", "效率", "灵感"]
        : ["工作/移动端", "搜索", "工作/架构", "读书/方法论"];
      return (
        '<div class="m-sheet-backdrop" data-act="close-sheet">' +
        '<div class="m-sheet-panel" data-stop="1">' +
        '<div class="sheet-grab"></div>' +
        '<div class="bs-title">快捷调整标签</div>' +
        '<div class="bs-body">' +
        '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px">' +
        pool
          .map(function (t) {
            var on = draft.tags.indexOf(t) !== -1;
            var tone = window.MockSceneTags.tagToneClass(t);
            return (
              '<button type="button" class="m-chip has-tone ' +
              tone +
              (on ? " active" : "") +
              '" data-act="ai-toggle-draft-tag" data-tag="' +
              esc(t) +
              '">' +
              '<span class="m-tag-dot"></span><span>' +
              esc(t) +
              "</span></button>"
            );
          })
          .join("") +
        "</div>" +
        '<button type="button" class="approval-btn-pri" style="width:100%" data-act="close-sheet">完成</button>' +
        "</div>" +
        "</div>" +
        "</div>"
      );
    }

    return (
      '<div class="m-sheet-backdrop" data-act="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-body">' +
      '<div class="tds-head">' +
      '<span style="color:var(--tau-ok);display:grid">' +
      ic("check", 22) +
      "</span>" +
      '<div style="min-width:0;flex:1">' +
      '<div class="tds-title">' +
      (isDiary ? "新建日记片段" : "新建卡片") +
      "</div>" +
      '<div class="tds-sub">' +
      (isDiary ? esc(draft.date) : "cardId #107") +
      "</div>" +
      "</div>" +
      '<button type="button" class="tds-close" data-act="close-sheet">' +
      ic("close", 16) +
      "</button>" +
      "</div>" +
      '<div class="tau-group divided" style="margin-bottom:12px">' +
      '<div class="field-row"><span class="field-k">标签</span><span class="field-v">' +
      renderTagPills(draft.tags, false) +
      "</span></div>" +
      '<div class="md-preview-box">' +
      renderRich(draft.markdown) +
      "</div>" +
      "</div>" +
      '<div class="tau-group" style="margin-bottom:12px">' +
      '<button type="button" class="raw-toggle" data-act="ai-toggle-raw">' +
      ic("code", 15) +
      '<span style="flex:1;text-align:left">原始数据</span>' +
      ic("chevronDown", 15) +
      "</button>" +
      (state.aiRawOpen
        ? '<pre class="raw-pre">' +
          esc(
            JSON.stringify(
              {
                tool: isDiary ? "create_diary_moment" : "create_card",
                tags: draft.tags,
                result: isDiary
                  ? { segmentId: 812, diaryId: 405, contentId: 912 }
                  : { cardId: 107, contentId: 911 },
              },
              null,
              2
            )
          ) +
          "</pre>"
        : "") +
      "</div>" +
      '<button type="button" class="approval-btn-pri" style="width:100%" data-act="ai-open-created">打开内容详情</button>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return { render: renderMain, renderSheet: renderSheet };
})();
