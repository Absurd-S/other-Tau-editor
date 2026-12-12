/* 场景 1：首页「顺便看看」轻回顾 & 整屏沉浸暖纸漫步（无底栏、轻点显隐顶栏、真手势翻页） */
(function (global) {
  function esc(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderWhyText(step, item) {
    if (step && step.via && step.via.type === "neighbor") {
      return step.via.label;
    }
    if (item.onThisDay) {
      return "去年今天 · 恰好一年前写下";
    }
    return item.staleDays + " 天未见 · 写于 " + item.createdAt;
  }

  function pickNextWalkItem(walk, excludeKey) {
    var candidates = Object.keys(walk.items)
      .map(function (k) {
        return walk.items[k];
      })
      .filter(function (it) {
        return !it.muted && it.key !== excludeKey && walk.prefs.kinds.indexOf(it.kind) >= 0;
      });
    if (!candidates.length) {
      candidates = Object.keys(walk.items)
        .map(function (k) {
          return walk.items[k];
        })
        .filter(function (it) {
          return !it.muted;
        });
    }
    if (!candidates.length) return null;
    if (walk.prefs.bias === "on-this-day") {
      var otd = candidates.filter(function (it) {
        return it.onThisDay;
      });
      if (otd.length) return otd[0];
    }
    var idx = (walk.trail.length + 1) % candidates.length;
    return candidates[idx];
  }

  function peekNextWalkItem(walk) {
    var cur = walk.trail[walk.trailIndex];
    if (walk.trailIndex + 1 < walk.trail.length) {
      return walk.items[walk.trail[walk.trailIndex + 1].key];
    }
    return pickNextWalkItem(walk, cur ? cur.key : "");
  }

  function renderHomeSubstate(ctx) {
    var icon = global.TauIcons.render;
    var walk = ctx.state.walk;
    var deckKeys = walk.dailyDeckKeys.filter(function (k) {
      return walk.items[k] && !walk.items[k].muted;
    });
    var total = deckKeys.length;
    var cursor = Math.min(walk.dailyCursor, total);
    var done = total > 0 && cursor >= total;
    var curItem = !done ? walk.items[deckKeys[cursor]] : null;

    var walkBlockHtml = "";
    if (done) {
      walkBlockHtml =
        '<div class="walk-home-done">' +
        '<span class="walk-why-inline-icon">' +
        icon("footprints", 17) +
        "</span>" +
        '<span class="walk-home-done-text">今日 ' +
        total +
        " 条已重温</span>" +
        '<div class="walk-home-done-actions">' +
        '<button type="button" class="m-btn-ghost-sm" style="height:28px;padding:0 10px;font-size:11.5px;" data-action="walk-reroll">再来一叠</button>' +
        '<button type="button" class="walk-home-next-btn" data-action="walk-open-free">漫步 ' +
        icon("chevronRight", 13) +
        "</button></div></div>";
    } else if (curItem) {
      var kindMeta = global.TauMockData.KIND_META[curItem.kind];
      var shortWhy = curItem.onThisDay ? "去年今天" : curItem.staleDays + " 天未见";
      walkBlockHtml =
        '<section class="walk-home-card" aria-label="顺便看看">' +
        '<div class="walk-home-head">' +
        '<span class="walk-home-kicker">' +
        icon("footprints", 14) +
        "顺便看看</span>" +
        '<span class="walk-home-sep">·</span>' +
        '<span class="walk-home-why">' +
        esc(shortWhy) +
        "</span>" +
        '<span class="walk-home-progress tabular">今日 ' +
        (cursor + 1) +
        "/" +
        total +
        "</span></div>" +
        '<button type="button" class="walk-home-body-btn" data-action="walk-open-from-home" data-key="' +
        esc(curItem.key) +
        '">' +
        '<div class="walk-home-title">' +
        esc(curItem.title) +
        "</div>" +
        '<p class="walk-home-firstline">' +
        esc(curItem.firstLine) +
        "</p></button>" +
        '<div class="walk-home-foot">' +
        '<span class="walk-home-kind ' +
        kindMeta.tone +
        '">' +
        icon(kindMeta.icon, 12) +
        kindMeta.label +
        (curItem.isLong ? " · 约 " + curItem.readMins + " 分钟" : "") +
        "</span>" +
        '<button type="button" class="walk-home-next-btn" data-action="walk-home-next">' +
        (cursor === total - 1 ? "完成本叠" : "换一张") +
        icon("arrowRight", 13) +
        "</button></div></section>";
    }

    var body =
      '<div class="m-scroll"><div class="t-center-col">' +
      '<div class="home-section-head"><span class="home-section-title">接下来</span><span class="home-section-note">2 项待处理</span></div>' +
      '<div class="m-group-card">' +
      '<div class="agenda-row"><span class="agenda-icon tone-4">' +
      icon("brain", 17) +
      '</span><div class="agenda-main"><div class="agenda-title">今日待复习闪卡</div><div class="agenda-sub">12 张到期 · 约 4 分钟</div></div>' +
      icon("chevronRight", 16) +
      "</div>" +
      '<div class="agenda-row"><span class="agenda-icon tone-accent">' +
      icon("checkCircle", 17) +
      '</span><div class="agenda-main"><div class="agenda-title">评审移动端设计稿细节</div><div class="agenda-sub">今天 15:00 · 待办</div></div>' +
      icon("chevronRight", 16) +
      "</div></div>" +
      walkBlockHtml +
      '<div class="home-section-head"><span class="home-section-title">最近动态</span><span class="home-section-note">全部 48 条</span></div>' +
      '<div class="m-group-card">' +
      '<div class="feed-row"><span class="feed-dot-chip tone-2">卡片</span><span class="feed-title">把「输出」做成和「输入」一样顺手</span><span class="feed-time">昨天</span></div>' +
      '<div class="feed-row"><span class="feed-dot-chip tone-accent">文章</span><span class="feed-title">为什么离线优先的知识库值得多写一层同步协议</span><span class="feed-time">2 天前</span></div>' +
      '<div class="feed-row"><span class="feed-dot-chip tone-1">日记</span><span class="feed-title">整理本周灵感与未完成事项</span><span class="feed-time">3 天前</span></div>' +
      "</div></div></div>";

    return (
      '<header class="m-tab-header"><div class="t-center-col" style="display:flex;align-items:center;justify-content:space-between;width:100%;">' +
      '<div class="m-tab-title-group"><h2 class="m-tab-title">今天</h2><p class="m-tab-sub">12月12日 周六 · 晴</p></div>' +
      (ctx.device === "phone"
        ? '<div class="m-icon-actions"><button type="button" class="m-icon-btn" data-action="toast" data-msg="打开全局搜索">' +
          icon("search", 18) +
          "</button></div>"
        : "") +
      "</div></header>" +
      body +
      (ctx.device === "phone" ? ctx.renderPhoneDock("today") : "")
    );
  }

  function renderPaperContent(ctx, step, item, isVertical) {
    var icon = global.TauIcons.render;
    var kindMeta = global.TauMockData.KIND_META[item.kind];
    var whyText = renderWhyText(step, item);
    var walk = ctx.state.walk;
    var neighbors = (item.neighbors || []).filter(function (n) {
      return walk.items[n.key] && !walk.items[n.key].muted;
    });

    var bodyParagraphs = isVertical ? item.paragraphs.slice(0, 3) : item.paragraphs;

    var openLinkLabel = item.isLong
      ? "继续精读全文（" + item.words + " 字 · 约 " + item.readMins + " 分钟）"
      : "打开原文编辑";

    var forksHtml = neighbors.length
      ? '<section class="walk-end-forks" aria-label="相关岔路">' +
        '<div class="walk-end-forks-title">' +
        icon("gitBranch", 12) +
        "顺着岔路继续走</div>" +
        neighbors
          .slice(0, isVertical ? 2 : 3)
          .map(function (nb) {
            var badgeTone = nb.reasonType === "link" ? "tone-accent" : "tone-2";
            return (
              '<button type="button" class="walk-end-fork-row" data-action="walk-follow-neighbor" data-key="' +
              esc(nb.key) +
              '" data-reason="' +
              esc(nb.reasonText) +
              '">' +
              '<span class="walk-fork-tag ' +
              badgeTone +
              '">' +
              (nb.reasonType === "link" ? "双链" : "同标") +
              "</span>" +
              '<div class="walk-end-fork-main"><div class="walk-end-fork-title">' +
              esc(nb.title) +
              '</div><div class="walk-end-fork-sub">' +
              esc(nb.reasonText) +
              "</div></div>" +
              icon("chevronRight", 15) +
              "</button>"
            );
          })
          .join("") +
        "</section>"
      : "";

    return (
      '<div class="walk-paper-scroll' +
      (isVertical ? " vertical-fixed" : "") +
      '">' +
      '<div class="walk-paper-measure">' +
      '<div class="walk-eyebrow">' +
      '<span class="walk-eyebrow-kind">' +
      icon(kindMeta.icon, 13) +
      kindMeta.label +
      "</span>" +
      "<span>·</span>" +
      '<span class="tabular">' +
      esc(item.createdAt) +
      "</span>" +
      (item.isLong ? '<span>·</span><span class="tabular">' + item.words + " 字</span>" : "") +
      (item.pinned
        ? '<span>·</span><span style="color:var(--tau-accent-text);font-weight:600;">已置顶</span>'
        : "") +
      "</div>" +
      '<div class="walk-why-inline">' +
      '<span class="walk-why-inline-icon">' +
      icon(step && step.via && step.via.type === "neighbor" ? "gitBranch" : "footprints", 13) +
      "</span><span>" +
      esc(whyText) +
      "</span></div>" +
      '<h3 class="walk-paper-title">' +
      esc(item.title) +
      "</h3>" +
      '<div class="walk-paper-prose' +
      (isVertical && item.isLong ? " clamped" : "") +
      '">' +
      (item.pdfQuote
        ? '<blockquote class="walk-pdf-quote">' + esc(item.pdfQuote) + "</blockquote>"
        : "") +
      bodyParagraphs
        .map(function (p) {
          return "<p>" + esc(p) + "</p>";
        })
        .join("") +
      "</div>" +
      '<div class="walk-end-meta">' +
      '<button type="button" class="walk-open-inline" data-action="walk-open-original">' +
      esc(openLinkLabel) +
      icon("chevronRight", 14) +
      "</button>" +
      (item.tags.length
        ? '<div class="walk-end-tags">' +
          item.tags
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
      "</div>" +
      forksHtml +
      "</div></div>"
    );
  }

  function renderWalkScreen(ctx) {
    var icon = global.TauIcons.render;
    var walk = ctx.state.walk;
    var isVertical = ctx.substate === "walk-v";
    var curStep = walk.trail[walk.trailIndex] || walk.trail[0];
    var curItem = walk.items[curStep.key];
    var prevStep = walk.trailIndex > 0 ? walk.trail[walk.trailIndex - 1] : null;
    var prevItem = prevStep ? walk.items[prevStep.key] : null;
    var nextItem = peekNextWalkItem(walk);
    var prefFiltered = walk.prefs.kinds.length < 5 || walk.prefs.bias !== "stale";

    var prevCls = isVertical ? "v-prev" : "h-prev";
    var nextCls = isVertical ? "v-next" : "h-next";

    var sheetsHtml =
      (prevItem
        ? '<article class="walk-paper-sheet ' +
          prevCls +
          '" data-role="prev">' +
          renderPaperContent(ctx, prevStep, prevItem, isVertical) +
          "</article>"
        : "") +
      '<article class="walk-paper-sheet" data-role="active">' +
      renderPaperContent(ctx, curStep, curItem, isVertical) +
      "</article>" +
      (nextItem
        ? '<article class="walk-paper-sheet ' +
          nextCls +
          '" data-role="next">' +
          renderPaperContent(ctx, { via: { type: "pick" } }, nextItem, isVertical) +
          "</article>"
        : "");

    return (
      '<div class="walk-immersive' +
      (walk.chromeHidden ? " chrome-hidden" : "") +
      '">' +
      '<header class="walk-quiet-bar">' +
      (ctx.device === "phone"
        ? '<button type="button" class="walk-quiet-icon" data-action="walk-back-home" aria-label="返回首页">' +
          icon("chevronLeft", 20) +
          "</button>"
        : '<span style="width:34px;"></span>') +
      '<button type="button" class="walk-quiet-step tabular" data-action="walk-open-trail" title="查看本次足迹">' +
      "漫步 · 第 " +
      (walk.trailIndex + 1) +
      " 页" +
      icon("chevronDown", 12) +
      "</button>" +
      '<div class="walk-quiet-actions">' +
      '<button type="button" class="walk-quiet-icon' +
      (prefFiltered ? " active" : "") +
      '" data-action="walk-open-prefs" title="漫步偏好">' +
      icon("sliders", 16) +
      "</button>" +
      '<button type="button" class="walk-quiet-icon" data-action="walk-more" title="更多操作（打开原文 / 置顶 / 不再漫步）">' +
      icon("more", 17) +
      "</button>" +
      "</div></header>" +
      '<div class="walk-deck-viewport' +
      (isVertical ? " vertical" : "") +
      '" id="walkViewport" data-axis="' +
      (isVertical ? "y" : "x") +
      '">' +
      sheetsHtml +
      (walk.trailIndex > 0
        ? '<button type="button" class="walk-edge-nav prev" data-action="walk-prev" title="上一页（也可右滑或按 ←）">' +
          icon("chevronLeft", 22) +
          "</button>"
        : "") +
      '<button type="button" class="walk-edge-nav next" data-action="walk-next" title="下一页（也可左滑或按 →）">' +
      icon("chevronRight", 22) +
      "</button>" +
      "</div></div>"
    );
  }

  function bindSwipeGestures(ctx) {
    var vp = document.getElementById("walkViewport");
    if (!vp) return;
    var axis = vp.getAttribute("data-axis");
    var activeCard = vp.querySelector('[data-role="active"]');
    var prevCard = vp.querySelector('[data-role="prev"]');
    var nextCard = vp.querySelector('[data-role="next"]');
    if (!activeCard) return;

    var startX = 0;
    var startY = 0;
    var tracking = false;
    var locked = null;
    var delta = 0;
    var moved = false;

    function resetTransforms() {
      [activeCard, prevCard, nextCard].forEach(function (el) {
        if (!el) return;
        el.classList.remove("no-anim");
        el.style.transform = "";
        el.style.opacity = "";
      });
    }

    vp.addEventListener("pointerdown", function (e) {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (e.target.closest("button, a, input")) return;
      startX = e.clientX;
      startY = e.clientY;
      tracking = true;
      locked = null;
      delta = 0;
      moved = false;
    });

    vp.addEventListener("pointermove", function (e) {
      if (!tracking) return;
      var dx = e.clientX - startX;
      var dy = e.clientY - startY;
      if (Math.hypot(dx, dy) > 6) moved = true;

      if (!locked) {
        if (Math.hypot(dx, dy) < 8) return;
        if (axis === "x") {
          locked = Math.abs(dx) > Math.abs(dy) * 1.1 ? "swipe" : "scroll";
        } else {
          locked = Math.abs(dy) > Math.abs(dx) ? "swipe" : "scroll";
        }
        if (locked === "swipe") {
          vp.classList.add("dragging");
          [activeCard, prevCard, nextCard].forEach(function (el) {
            if (el) el.classList.add("no-anim");
          });
        }
      }

      if (locked !== "swipe") return;
      e.preventDefault();

      var walk = ctx.state.walk;
      if (axis === "x") {
        var raw = dx;
        if (raw > 0 && walk.trailIndex <= 0) raw = dx * 0.24;
        delta = raw;
        activeCard.style.transform = "translateX(" + raw + "px)";
        if (raw < 0 && nextCard) {
          nextCard.style.transform = "translateX(calc(100% + 10px + " + raw + "px))";
        } else if (raw > 0 && prevCard) {
          prevCard.style.transform = "translateX(calc(-100% - 10px + " + raw + "px))";
        }
      } else {
        var rawY = dy;
        if (rawY > 0 && walk.trailIndex <= 0) rawY = dy * 0.24;
        delta = rawY;
        activeCard.style.transform = "translateY(" + rawY + "px)";
        if (rawY < 0 && nextCard) {
          nextCard.style.transform = "translateY(calc(100% + 10px + " + rawY + "px))";
        } else if (rawY > 0 && prevCard) {
          prevCard.style.transform = "translateY(calc(-100% - 10px + " + rawY + "px))";
        }
      }
    });

    function finishDrag(e) {
      if (!tracking) return;
      tracking = false;
      vp.classList.remove("dragging");

      /* 轻点空白纸面：切换纯阅读无干扰模式（隐藏/唤回极淡顶栏） */
      if (!moved && e.type === "pointerup" && !e.target.closest("button, a, input")) {
        ctx.state.walk.chromeHidden = !ctx.state.walk.chromeHidden;
        var root = vp.closest(".walk-immersive");
        if (root) root.classList.toggle("chrome-hidden", ctx.state.walk.chromeHidden);
        return;
      }

      if (locked !== "swipe") return;
      locked = null;

      var threshold = 64;
      var walk = ctx.state.walk;
      if (delta < -threshold) {
        goNext(ctx);
      } else if (delta > threshold) {
        if (walk.trailIndex > 0) {
          goPrev(ctx);
        } else {
          resetTransforms();
          ctx.showToast("已是起点，向左滑翻到下一页");
        }
      } else {
        resetTransforms();
      }
    }

    vp.addEventListener("pointerup", finishDrag);
    vp.addEventListener("pointercancel", finishDrag);
    vp.addEventListener("pointerleave", finishDrag);
  }

  function goPrev(ctx) {
    var walk = ctx.state.walk;
    if (walk.trailIndex > 0) {
      walk.trailIndex -= 1;
      ctx.render();
    }
  }

  function goNext(ctx) {
    var walk = ctx.state.walk;
    if (walk.trailIndex + 1 < walk.trail.length) {
      walk.trailIndex += 1;
      ctx.render();
      return;
    }
    var curKey = walk.trail[walk.trailIndex].key;
    var picked = pickNextWalkItem(walk, curKey);
    if (!picked) {
      ctx.showToast("当前内容池已全部隐藏");
      return;
    }
    walk.trail.push({ key: picked.key, via: { type: "pick" } });
    walk.trailIndex = walk.trail.length - 1;
    ctx.render();
  }

  function openPrefsSheet(ctx) {
    var icon = global.TauIcons.render;
    var prefs = ctx.state.walk.prefs;
    var kinds = ["card", "article", "diary-moment", "project-item", "pdf-annotation"];
    var biases = [
      { id: "stale", label: "久未见优先", desc: "优先捞起长时间未打开的沉淀内容" },
      { id: "on-this-day", label: "那年今日", desc: "优先匹配往年同月同日写下的片段" },
      { id: "random", label: "完全随机", desc: "等概率在已选内容池中抽样" },
    ];
    var allSelected = prefs.kinds.length === kinds.length;

    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">漫步偏好</div>' +
      '<div class="bs-body">' +
      '<div class="pref-section-head">' +
      '<span class="sheet-section-title" style="margin:0;">内容池</span>' +
      (allSelected
        ? '<span class="pref-section-note tabular">已选全部 5 类</span>'
        : '<button type="button" class="pref-select-all-btn" data-action="walk-select-all-kinds">全选</button>') +
      "</div>" +
      '<div class="sheet-group-box">' +
      kinds
        .map(function (kindId) {
          var meta = global.TauMockData.KIND_META[kindId];
          var active = prefs.kinds.indexOf(kindId) >= 0;
          return (
            '<button type="button" class="pref-kind-row" data-action="walk-toggle-kind" data-kind="' +
            kindId +
            '" role="checkbox" aria-checked="' +
            active +
            '">' +
            '<span class="pref-kind-icon ' +
            meta.tone +
            '">' +
            icon(meta.icon, 15) +
            "</span>" +
            '<span class="pref-kind-label' +
            (active ? " active" : "") +
            '">' +
            meta.label +
            "</span>" +
            '<span class="tag-tri-check ' +
            (active ? "all" : "none") +
            '">' +
            (active ? icon("check", 13) : "") +
            "</span></button>"
          );
        })
        .join("") +
      "</div>" +
      '<div class="pref-section-head"><span class="sheet-section-title" style="margin:0;">抽样倾向</span></div>' +
      '<div class="sheet-group-box">' +
      biases
        .map(function (b) {
          var active = prefs.bias === b.id;
          return (
            '<button type="button" class="pref-bias-row" data-action="walk-set-bias" data-bias="' +
            b.id +
            '" role="radio" aria-checked="' +
            active +
            '">' +
            '<div class="as-item-main"><span class="as-item-label">' +
            b.label +
            '</span><span class="as-item-desc">' +
            b.desc +
            "</span></div>" +
            '<span class="tag-tri-check ' +
            (active ? "all" : "none") +
            '">' +
            (active ? icon("check", 13) : "") +
            "</span></button>"
          );
        })
        .join("") +
      "</div>" +
      '<button type="button" class="m-btn-primary" data-action="walk-apply-prefs">应用并翻到下一页</button>' +
      "</div></div></div>";

    ctx.openSheet(html);
  }

  function openTrailSheet(ctx) {
    var icon = global.TauIcons.render;
    var walk = ctx.state.walk;
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">本次漫步足迹（' +
      walk.trail.length +
      " 页）</div>" +
      '<div class="bs-body"><div class="sheet-group-box">' +
      walk.trail
        .map(function (step, idx) {
          var it = walk.items[step.key];
          var meta = global.TauMockData.KIND_META[it.kind];
          var isCur = idx === walk.trailIndex;
          return (
            '<button type="button" class="pref-bias-row" data-action="walk-jump-trail" data-idx="' +
            idx +
            '">' +
            '<span class="walk-fork-tag ' +
            meta.tone +
            '">#' +
            (idx + 1) +
            "</span>" +
            '<div class="as-item-main">' +
            '<span class="as-item-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
            esc(it.title) +
            '</span><span class="as-item-desc">' +
            esc(renderWhyText(step, it)) +
            "</span></div>" +
            (isCur ? '<span class="check-bubble">' + icon("check", 13) + "</span>" : "") +
            "</button>"
          );
        })
        .join("") +
      "</div></div></div></div>";
    ctx.openSheet(html);
  }

  function openMoreSheet(ctx) {
    var icon = global.TauIcons.render;
    var walk = ctx.state.walk;
    var cur = walk.items[walk.trail[walk.trailIndex].key];
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="as-header"><div class="as-kind">漫步操作</div><div class="as-title">' +
      esc(cur.title) +
      '</div><div class="as-subtitle">记录写入 walk_visits 并与桌面端同步</div></div>' +
      '<div class="as-list">' +
      '<button type="button" class="as-item" data-action="walk-open-original"><span class="as-tone-chip as-tone-sky">' +
      icon("externalLink", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">打开原文编辑</span><span class="as-item-desc">进入完整编辑与双向链接视图</span></div></button>' +
      '<button type="button" class="as-item" data-action="walk-toggle-pin"><span class="as-tone-chip as-tone-apricot">' +
      icon(cur.pinned ? "pinOff" : "pin", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">' +
      (cur.pinned ? "取消置顶" : "置顶此条内容") +
      "</span></div></button>" +
      '<button type="button" class="as-item" data-action="walk-copy-text"><span class="as-tone-chip as-tone-sage">' +
      icon("copy", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">复制正文文本</span></div></button>' +
      '<div class="as-divider"></div>' +
      '<button type="button" class="as-item" data-action="walk-mute-current"><span class="as-tone-chip as-tone-rose">' +
      icon("eyeOff", 17) +
      '</span><div class="as-item-main"><span class="as-item-label danger">不再漫步此条</span><span class="as-item-desc">仅从漫步与今日牌堆隐藏，不删原内容</span></div></button>' +
      '</div><div class="as-cancel-wrap"><button type="button" class="as-cancel-btn" data-action="sheet-close">取消</button></div>' +
      "</div></div>";
    ctx.openSheet(html);
  }

  function renderSpec(ctx) {
    var isTablet = ctx.device === "tablet";
    var badge = isTablet
      ? '<span class="spec-badge ios">平板 920px · 整张暖纸书页 + 纸缘极淡翻页</span>'
      : '<span class="spec-badge full">手机 390px · 满屏暖纸沉浸阅读 · 零底栏</span>';
    return (
      '<div class="spec-card">' +
      badge +
      "<h3>沉浸阅读设计要点</h3>" +
      '<ul class="spec-list">' +
      "<li><strong>整屏一张纸（零底栏、零边框）</strong>：状态栏与正文融为同一张暖纸，取消所有底部按钮条、外框留槽和灰色提示盒，把 95% 视口还给文字本身。</li>" +
      "<li><strong>轻点纸面进入纯粹阅读</strong>：顶栏仅留极淡透明图标（无胶囊边框）；轻点正文空白处可一键隐去顶栏，再轻点唤回。</li>" +
      "<li><strong>自然文末衔接</strong>：「继续精读全文」与「岔路」顺着正文自然落于文末，阅读中途绝不遮挡视线；长文在左右滑模式下可自由上下滚读，随时横滑翻页。</li>" +
      "<li><strong>平板遵循单纸规范</strong>：不开第二侧栏、不做左卡右栏，<code>620px</code> 书页列居中排版，两侧宽留白仅置极淡翻页箭头。</li>" +
      "</ul></div>" +
      '<div class="spec-card"><h3>可直接体验的交互</h3><div class="spec-try">' +
      '<span class="spec-try-chip">轻点正文隐藏 / 唤回顶栏</span>' +
      '<span class="spec-try-chip">按住纸面左右拖拽整页翻动</span>' +
      '<span class="spec-try-chip">向下滚读长文至文末「岔路」</span>' +
      '<span class="spec-try-chip">切换平板看整张书页居中留白</span>' +
      "</div></div>"
    );
  }

  global.TauSceneWalk = {
    render: function (ctx) {
      if (ctx.substate === "home") {
        return renderHomeSubstate(ctx);
      }
      return renderWalkScreen(ctx);
    },
    afterRender: function (ctx) {
      if (ctx.substate === "walk-h" || ctx.substate === "walk-v") {
        bindSwipeGestures(ctx);
      }
      if (ctx.substate === "prefs") {
        openPrefsSheet(ctx);
      }
    },
    handleKey: function (ctx, key) {
      if (ctx.substate === "walk-h") {
        if (key === "ArrowRight") {
          goNext(ctx);
          return true;
        }
        if (key === "ArrowLeft") {
          goPrev(ctx);
          return true;
        }
      }
      if (ctx.substate === "walk-v") {
        if (key === "ArrowDown") {
          goNext(ctx);
          return true;
        }
        if (key === "ArrowUp") {
          goPrev(ctx);
          return true;
        }
      }
      return false;
    },
    renderSpec: renderSpec,
    handleAction: function (ctx, action, el) {
      var walk = ctx.state.walk;
      if (action === "walk-home-next") {
        walk.dailyCursor += 1;
        ctx.render();
        return true;
      }
      if (action === "walk-reroll") {
        walk.dailyCursor = 0;
        ctx.showToast("已重新抽取今日 5 条旧内容");
        ctx.render();
        return true;
      }
      if (action === "walk-open-from-home") {
        var key = el.getAttribute("data-key");
        walk.trail = [{ key: key, via: { type: "start" } }];
        walk.trailIndex = 0;
        walk.chromeHidden = false;
        ctx.setSubstate("walk-h");
        return true;
      }
      if (action === "walk-open-free") {
        walk.chromeHidden = false;
        ctx.setSubstate("walk-h");
        return true;
      }
      if (action === "walk-back-home") {
        walk.chromeHidden = false;
        ctx.setSubstate("home");
        return true;
      }
      if (action === "walk-open-prefs") {
        openPrefsSheet(ctx);
        return true;
      }
      if (action === "walk-open-trail") {
        openTrailSheet(ctx);
        return true;
      }
      if (action === "walk-jump-trail") {
        walk.trailIndex = Number(el.getAttribute("data-idx")) || 0;
        ctx.closeSheet();
        ctx.render();
        return true;
      }
      if (action === "walk-prev") {
        goPrev(ctx);
        return true;
      }
      if (action === "walk-next") {
        goNext(ctx);
        return true;
      }
      if (action === "walk-follow-neighbor") {
        var nKey = el.getAttribute("data-key");
        var reason = el.getAttribute("data-reason");
        var prevTitle = walk.items[walk.trail[walk.trailIndex].key].title;
        walk.trail = walk.trail.slice(0, walk.trailIndex + 1);
        walk.trail.push({
          key: nKey,
          via: {
            type: "neighbor",
            label: "沿着「" + prevTitle.slice(0, 12) + "…」的" + reason.split(" · ")[0] + "走过来",
          },
        });
        walk.trailIndex = walk.trail.length - 1;
        ctx.closeSheet();
        ctx.render();
        return true;
      }
      if (action === "walk-open-original") {
        var item = walk.items[walk.trail[walk.trailIndex].key];
        var meta = global.TauMockData.KIND_META[item.kind];
        ctx.closeSheet();
        ctx.showToast("已打开" + meta.label + "原文：「" + item.title.slice(0, 12) + "…」");
        return true;
      }
      if (action === "walk-more") {
        openMoreSheet(ctx);
        return true;
      }
      if (action === "walk-toggle-pin") {
        var cur = walk.items[walk.trail[walk.trailIndex].key];
        cur.pinned = !cur.pinned;
        ctx.closeSheet();
        ctx.showToast(cur.pinned ? "已置顶此条内容" : "已取消置顶");
        ctx.render();
        return true;
      }
      if (action === "walk-copy-text") {
        ctx.closeSheet();
        ctx.showToast("已复制标题与正文到剪贴板");
        return true;
      }
      if (action === "walk-mute-current") {
        var curIt = walk.items[walk.trail[walk.trailIndex].key];
        curIt.muted = true;
        ctx.closeSheet();
        var nextIt = pickNextWalkItem(walk, curIt.key);
        if (nextIt) {
          walk.trail = walk.trail.slice(0, walk.trailIndex + 1);
          walk.trail.push({ key: nextIt.key, via: { type: "pick" } });
          walk.trailIndex = walk.trail.length - 1;
        }
        ctx.showToast("已不再漫步此条（写入 walk_visits.muted）");
        ctx.render();
        return true;
      }
      if (action === "walk-select-all-kinds") {
        walk.prefs.kinds = ["card", "article", "diary-moment", "project-item", "pdf-annotation"];
        openPrefsSheet(ctx);
        return true;
      }
      if (action === "walk-toggle-kind") {
        var k = el.getAttribute("data-kind");
        var idx = walk.prefs.kinds.indexOf(k);
        if (idx >= 0) {
          if (walk.prefs.kinds.length <= 1) {
            ctx.showToast("至少保留 1 类内容池");
            return true;
          }
          walk.prefs.kinds.splice(idx, 1);
        } else {
          walk.prefs.kinds.push(k);
        }
        openPrefsSheet(ctx);
        return true;
      }
      if (action === "walk-set-bias") {
        walk.prefs.bias = el.getAttribute("data-bias");
        openPrefsSheet(ctx);
        return true;
      }
      if (action === "walk-apply-prefs") {
        ctx.closeSheet();
        var curK = walk.trail[walk.trailIndex].key;
        var nextPick = pickNextWalkItem(walk, curK);
        if (nextPick) {
          walk.trail = walk.trail.slice(0, walk.trailIndex + 1);
          walk.trail.push({ key: nextPick.key, via: { type: "pick" } });
          walk.trailIndex = walk.trail.length - 1;
        }
        ctx.showToast("已更新漫步偏好并翻到下一页");
        if (ctx.substate === "prefs") {
          ctx.setSubstate("walk-h");
        } else {
          ctx.render();
        }
        return true;
      }
      return false;
    },
  };
})(window);
