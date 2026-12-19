/* 渲染器：平板左导航条、手机「我的」入口、音视频库（浏览卡片 / 列表行 / 宽档左栏 / 批量整理） */
window.MediaMockLibrary = (function () {
  const { icon } = window.MediaMockIcons;
  const { fmtMs, statusLabel, countItemNotes } = window.MediaMockData;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function filterItems(state) {
    const q = state.filter.query.trim().toLowerCase();
    return state.items
      .filter(item => {
        if (state.filter.status === "all") {
          if (item.watchStatus === "archived") return false;
        } else if (item.watchStatus !== state.filter.status) {
          return false;
        }
        if (state.filter.kind !== "all" && item.kind !== state.filter.kind) return false;
        if (state.filter.tag) {
          const ok = item.tags.some(
            t => t === state.filter.tag || t.startsWith(state.filter.tag + "/")
          );
          if (!ok) return false;
        }
        if (q) {
          const hay = [item.title, item.author, item.venue, item.sourceLabel, item.tags.join(" ")]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.lastOpenTime || 0) - (a.lastOpenTime || 0));
  }

  function countStatuses(items) {
    const c = { all: 0, unwatched: 0, watching: 0, done: 0, archived: 0 };
    for (const it of items) {
      c[it.watchStatus] += 1;
      if (it.watchStatus !== "archived") c.all += 1;
    }
    return c;
  }

  function renderRail(state) {
    const inMe = state.phonePage === "me";
    return `
      <aside class="app-rail" aria-label="主导航">
        <button class="rail-new" data-act="open-overlay" data-overlay="add" title="添加音视频或录音">
          ${icon("plus", 22)}
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦音视频模块">
          <span class="rail-pill">${icon("home", 20)}</span>
          <span>今天</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦音视频模块">
          <span class="rail-pill">${icon("layers", 20)}</span>
          <span>卡片</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="当前设计稿聚焦音视频模块">
          <span class="rail-pill">${icon("notebook", 20)}</span>
          <span>日记</span>
        </button>
        <button class="rail-item ${inMe ? "on" : ""}" data-act="go-me">
          <span class="rail-pill">${icon("user", 20)}</span>
          <span>我的</span>
        </button>
        <div class="rail-div"></div>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：待办">
          <span class="rail-pill">${icon("todo", 19)}</span>
          <span>待办</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：文章">
          <span class="rail-pill">${icon("article", 19)}</span>
          <span>文章</span>
        </button>
        <button class="rail-item ${!inMe ? "on" : ""}" data-act="go-library">
          <span class="rail-pill">${icon("film-media", 19)}</span>
          <span>音视频</span>
        </button>
        <button class="rail-item" data-act="toast" data-msg="已固定自选入口：闪卡">
          <span class="rail-pill">${icon("cards", 19)}</span>
          <span>闪卡</span>
        </button>
        <div class="rail-sp"></div>
        <button class="rail-item" data-act="focus-search" title="搜索">
          <span class="rail-pill">${icon("search", 20)}</span>
        </button>
      </aside>
    `;
  }

  function renderDock() {
    return `
      <nav class="app-dock" aria-label="底部导航">
        <button class="dock-tab" data-act="toast" data-msg="演示入口在「我的」功能宫格">${icon("home", 20)}<span>今天</span></button>
        <button class="dock-tab" data-act="toast" data-msg="演示入口在「我的」功能宫格">${icon("layers", 20)}<span>卡片</span></button>
        <button class="dock-mid" data-act="open-overlay" data-overlay="add" title="快捷添加">${icon("plus", 22)}</button>
        <button class="dock-tab" data-act="toast" data-msg="演示入口在「我的」功能宫格">${icon("notebook", 20)}<span>日记</span></button>
        <button class="dock-tab on">${icon("user", 20)}<span>我的</span></button>
      </nav>
    `;
  }

  function renderMeHub(state, isTablet) {
    const tiles = [
      {
        key: "todo",
        label: "待办",
        ic: "todo",
        tone: "var(--tau-tag-4)",
        soft: "var(--tau-tag-4-soft)",
      },
      {
        key: "article",
        label: "文章",
        ic: "article",
        tone: "var(--tau-accent)",
        soft: "var(--tau-accent-soft)",
      },
      {
        key: "project",
        label: "项目",
        ic: "folder",
        tone: "var(--tau-tag-3)",
        soft: "var(--tau-tag-3-soft)",
      },
      {
        key: "media",
        label: "音视频",
        ic: "film-media",
        tone: "var(--tau-info)",
        soft: "var(--tau-info-soft)",
        hot: true,
      },
      {
        key: "flashcard",
        label: "闪卡",
        ic: "cards",
        tone: "var(--tau-tag-3)",
        soft: "var(--tau-tag-3-soft)",
      },
      {
        key: "pomodoro",
        label: "番茄",
        ic: "timer",
        tone: "var(--tau-tag-5)",
        soft: "var(--tau-tag-5-soft)",
      },
      {
        key: "bili",
        label: "Bilibili",
        ic: "video",
        tone: "var(--tau-tag-2)",
        soft: "var(--tau-tag-2-soft)",
      },
      {
        key: "podcast",
        label: "小宇宙",
        ic: "audio",
        tone: "var(--tau-tag-1)",
        soft: "var(--tau-tag-1-soft)",
      },
    ];
    const activeCount = state.items.filter(i => i.watchStatus !== "archived").length;
    return `
      <div class="shell-main col">
        <div class="page-nav">
          <div class="page-nav-title">我的</div>
          <button class="icon-btn" data-act="open-overlay" data-overlay="add" title="快速添加音视频">${icon("plus", 20)}</button>
        </div>
        <div class="scroll-y" style="flex:1;min-height:0">
          <div class="me-grid-wrap" style="${isTablet ? "max-width:720px;margin:0 auto" : ""}">
            <div class="me-card">
              <div class="me-card-head">
                <span>功能</span>
              </div>
              <div class="feat-grid">
                ${tiles
                  .map(
                    t => `
                  <button class="feat-tile-btn ${t.hot ? "highlight" : ""}" data-act="${
                    t.hot ? "go-library" : "toast"
                  }" data-msg="${t.hot ? "" : `点击「音视频」查看本次设计稿（共 ${activeCount} 条）`}">
                    <span class="feat-tile-icon" style="background:${t.soft};color:${t.tone}">
                      ${icon(t.ic, 24)}
                    </span>
                    <span>${t.label}</span>
                  </button>`
                  )
                  .join("")}
              </div>
            </div>
          </div>
        </div>
        ${isTablet ? "" : renderDock()}
      </div>
    `;
  }

  function renderWaveMini(peaks, ratio) {
    const arr = (peaks || []).slice(0, 36);
    const playedIdx = Math.floor(arr.length * ratio);
    return `
      <div class="wave-bars">
        ${arr
          .map(
            (v, idx) =>
              `<span class="${idx <= playedIdx && ratio > 0 ? "played" : ""}" style="height:${Math.round(
                v * 100
              )}%"></span>`
          )
          .join("")}
      </div>
    `;
  }

  function renderContinueStrip(items) {
    const cont = items
      .filter(i => i.watchStatus === "watching" && !i.sourceMissing)
      .sort((a, b) => (b.lastOpenTime || 0) - (a.lastOpenTime || 0))
      .slice(0, 3);
    if (!cont.length) return "";
    return `
      <div>
        <div class="sec-label">
          <span>继续观看 / 收听</span>
          <span style="font-weight:500;color:var(--tau-ink-3)">${cont.length} 条进行中</span>
        </div>
        <div class="continue-row scroll-x">
          ${cont
            .map(item => {
              const ratio = item.durationMs
                ? Math.min(1, item.lastPositionMs / item.durationMs)
                : 0;
              const thumb =
                item.kind === "video"
                  ? `<div class="cont-thumb" style="background:${item.coverGrad}">${icon("play", 16)}</div>`
                  : `<div class="cont-thumb" style="background:var(--tau-accent-soft);color:var(--tau-accent-text)">${icon(
                      item.sourceKind === "recording" ? "mic" : "audio",
                      18
                    )}</div>`;
              return `
                <button class="cont-card" data-act="open-item" data-key="${item.key}">
                  ${thumb}
                  <div class="cont-meta">
                    <div class="cont-title">${esc(item.title)}</div>
                    <div class="cont-sub">
                      <span>${esc(item.sourceLabel)}</span>
                      <span class="dot-sep">·</span>
                      <span>${fmtMs(item.lastPositionMs)} / ${fmtMs(item.durationMs)}</span>
                    </div>
                    <div class="mini-prog"><i style="width:${Math.round(ratio * 100)}%"></i></div>
                  </div>
                </button>`;
            })
            .join("")}
        </div>
      </div>
    `;
  }

  function renderBrowseCard(item, state) {
    const ratio = item.durationMs ? Math.min(1, item.lastPositionMs / item.durationMs) : 0;
    const isSelected = state.batch.selected.includes(item.key);
    const chk = state.batch.active
      ? `<span class="chk-circle card-chk-pos ${isSelected ? "on" : ""}">${
          isSelected ? icon("check", 13) : ""
        }</span>`
      : "";

    const visual =
      item.kind === "video"
        ? `
          <div class="card-cover" style="background:${item.coverGrad}">
            <div class="card-cover-pattern"></div>
            <span class="cover-badge-tl">
              ${icon("video", 12)}
              ${esc(item.sourceLabel)}
              ${item.transcriptState === "ready" ? (item.transcriptOrigin === "desktop-asr" ? " · 已有转写" : " · 字幕") : ""}
            </span>
            ${chk}
            <div class="cover-play-ring">${icon("play", 18)}</div>
            <span class="cover-badge-br">${fmtMs(item.durationMs)}</span>
            ${ratio > 0 ? `<div class="cover-prog"><i style="width:${Math.round(ratio * 100)}%"></i></div>` : ""}
          </div>`
        : `
          <div class="card-audio-wave" style="position:relative">
            ${chk}
            <div class="audio-wave-top" style="${state.batch.active ? "padding-right:30px" : ""}">
              <span style="display:inline-flex;align-items:center;gap:5px;font-weight:600;color:var(--tau-ink-1)">
                ${icon(item.sourceKind === "recording" ? "mic" : "audio", 14)}
                ${esc(item.sourceLabel)}
              </span>
              <span style="font-family:var(--mono)">${fmtMs(item.durationMs)}</span>
            </div>
            ${renderWaveMini(item.peaks, ratio)}
          </div>`;

    return `
      <div class="media-card ${isSelected ? "selected" : ""}" role="button" tabindex="0"
           data-act="${state.batch.active ? "toggle-select" : "open-item"}" data-key="${item.key}">
        ${visual}
        <div class="card-body">
          <div class="card-title-row">
            <div class="card-title">${esc(item.title)}</div>
          </div>
          <div class="card-sub">
            <span class="status-pill ${item.watchStatus}">${statusLabel(item.watchStatus, item.kind)}</span>
            ${item.sourceMissing ? `<span class="status-pill warn">未缓存</span>` : ""}
            <span>${esc(item.author)}</span>
            <span class="dot-sep">·</span>
            <span>${countItemNotes(item)} 篇笔记</span>
          </div>
        </div>
      </div>
    `;
  }

  function renderListRow(item, state, isWideMaster) {
    const ratio = item.durationMs ? Math.min(1, item.lastPositionMs / item.durationMs) : 0;
    const isSelected = state.batch.selected.includes(item.key);
    const isActive = isWideMaster && !state.recording.active && state.activeKey === item.key;

    const thumb =
      item.kind === "video"
        ? `
          <div class="row-thumb" style="background:${item.coverGrad};color:#fff8ef">
            ${icon("play", 15)}
            ${ratio > 0 ? `<div class="cover-prog"><i style="width:${Math.round(ratio * 100)}%"></i></div>` : ""}
          </div>`
        : `
          <div class="row-thumb audio-box">
            <div class="wave-bars" style="height:24px;width:100%">
              ${(item.peaks || [])
                .slice(0, 12)
                .map(
                  (v, idx) =>
                    `<span class="${idx <= Math.floor(12 * ratio) && ratio > 0 ? "played" : ""}" style="height:${Math.round(
                      v * 100
                    )}%"></span>`
                )
                .join("")}
            </div>
          </div>`;

    const tagsHtml =
      item.tags.length && !isWideMaster
        ? `<div class="row-tags">
            ${item.tags
              .slice(0, 2)
              .map(t => `<span class="tiny-tag">#${esc(t)}</span>`)
              .join("")}
            ${item.tags.length > 2 ? `<span class="tiny-tag">+${item.tags.length - 2}</span>` : ""}
          </div>`
        : "";

    return `
      <button class="media-row ${isSelected ? "selected" : ""} ${isActive ? "active" : ""}"
              data-act="${state.batch.active ? "toggle-select" : "open-item"}" data-key="${item.key}">
        ${
          state.batch.active
            ? `<span class="chk-circle ${isSelected ? "on" : ""}">${isSelected ? icon("check", 13) : ""}</span>`
            : ""
        }
        ${thumb}
        <div class="row-info">
          <div class="row-title">${esc(item.title)}</div>
          <div class="row-meta">
            <span class="status-pill ${item.watchStatus}">${statusLabel(item.watchStatus, item.kind)}</span>
            ${item.sourceMissing ? `<span class="status-pill warn">未缓存</span>` : ""}
            <span>${esc(item.sourceLabel)}</span>
            <span class="dot-sep">·</span>
            <span style="font-family:var(--mono)">${fmtMs(item.durationMs)}</span>
            <span class="dot-sep">·</span>
            <span>${countItemNotes(item)} 笔记</span>
          </div>
          ${tagsHtml}
        </div>
      </button>
    `;
  }

  function renderLibraryPane(state, opts = {}) {
    const { isWideMaster = false, isPhone = false } = opts;
    const filtered = filterItems(state);
    const counts = countStatuses(state.items);
    const showContinue =
      !isWideMaster &&
      !state.batch.active &&
      state.filter.status === "all" &&
      state.filter.kind === "all" &&
      !state.filter.tag &&
      !state.filter.query.trim();

    const headerHtml = `
      <div class="page-nav ${isWideMaster ? "" : "in-paper"}">
        ${
          isPhone
            ? `<button class="icon-btn" data-act="go-me" title="返回我的">${icon("chevron-left", 22)}</button>`
            : ""
        }
        <div class="page-nav-title">
          <span>音视频</span>
          <span class="page-nav-count">${filtered.length}</span>
        </div>
        ${
          !state.batch.active
            ? `
          <button class="icon-btn" data-act="toggle-batch" title="批量整理">${icon("check-sq", 19)}</button>
          ${
            !isWideMaster
              ? `<button class="icon-btn" data-act="toggle-view" title="切换浏览/列表视图">${icon(
                  state.viewMode === "grid" ? "list" : "grid",
                  19
                )}</button>`
              : ""
          }
          <button class="icon-btn accent" data-act="open-overlay" data-overlay="add" title="添加音视频或录音">${icon(
            "plus",
            20
          )}</button>`
            : `<button class="text-btn" data-act="toggle-batch">完成</button>`
        }
      </div>
    `;

    const toolbarOrBatch = state.batch.active
      ? `
        <div class="batch-bar">
          <div class="batch-bar-top">
            <span class="batch-title">已选 ${state.batch.selected.length} 项</span>
            <button class="text-btn" style="height:28px" data-act="select-all">
              ${state.batch.selected.length === filtered.length ? "取消全选" : "全选当前"}
            </button>
          </div>
          <div class="batch-actions">
            <button class="batch-act-btn" data-act="batch-status" data-status="done">${icon("check", 14)}标为已看/听</button>
            <button class="batch-act-btn" data-act="batch-status" data-status="archived">${icon("archive", 14)}归档</button>
            <button class="batch-act-btn" data-act="open-overlay" data-overlay="batch-tag">${icon("tag", 14)}加标签</button>
            <button class="batch-act-btn danger" data-act="open-overlay" data-overlay="delete-confirm">${icon("trash", 14)}删除</button>
          </div>
        </div>`
      : `
        <div class="lib-toolbar">
          <div class="lib-search-row">
            <div class="search-box">
              ${icon("search", 16)}
              <input id="lib-search-input-${opts.kind}" type="text" placeholder="搜索标题、讲者、来源或标签…" value="${esc(
                state.filter.query
              )}" data-input="search" />
              ${
                state.filter.query
                  ? `<button data-act="clear-search" style="color:var(--tau-ink-3)">${icon("x", 15)}</button>`
                  : ""
              }
            </div>
            ${
              !isWideMaster
                ? `<div class="seg-pills" role="tablist" aria-label="媒体类型">
                    <button class="seg-pill ${state.filter.kind === "all" ? "on" : ""}" data-act="set-kind" data-kind="all">全部</button>
                    <button class="seg-pill ${state.filter.kind === "video" ? "on" : ""}" data-act="set-kind" data-kind="video">视频</button>
                    <button class="seg-pill ${state.filter.kind === "audio" ? "on" : ""}" data-act="set-kind" data-kind="audio">音频</button>
                  </div>`
                : ""
            }
          </div>
          <div class="filter-strip scroll-x">
            <button class="chip ${state.filter.tag ? "on" : ""}" data-act="open-overlay" data-overlay="tags">
              ${icon("tag", 13)}
              <span>${state.filter.tag ? esc(state.filter.tag) : "标签"}</span>
              ${icon("chevron-down", 12)}
            </button>
            ${
              isWideMaster
                ? `<button class="chip ${state.filter.kind === "video" ? "on" : ""}" data-act="set-kind" data-kind="${
                    state.filter.kind === "video" ? "all" : "video"
                  }">视频</button>
                  <button class="chip ${state.filter.kind === "audio" ? "on" : ""}" data-act="set-kind" data-kind="${
                    state.filter.kind === "audio" ? "all" : "audio"
                  }">音频</button>`
                : ""
            }
            ${[
              ["all", "全部", counts.all],
              ["watching", "在看/听", counts.watching],
              ["unwatched", "未看/听", counts.unwatched],
              ["done", "已完成", counts.done],
              ["archived", "归档", counts.archived],
            ]
              .map(
                ([k, label, cnt]) => `
              <button class="chip ${state.filter.status === k ? "on" : ""}" data-act="set-status" data-status="${k}">
                <span>${label}</span>
                <span class="cnt">${cnt}</span>
              </button>`
              )
              .join("")}
          </div>
        </div>
      `;

    let contentHtml = "";
    if (!filtered.length) {
      contentHtml = `
        <div class="empty-box">
          ${icon("film-media", 34)}
          <h4>没有匹配的音视频</h4>
          <p>可以清除筛选条件，或点击右上角「+」导入本地音视频、粘贴 Bilibili / YouTube / 小宇宙链接，或直接开始实时录音。</p>
          <button class="secondary-btn" data-act="reset-filters">清除筛选</button>
        </div>
      `;
    } else if (isWideMaster || state.viewMode === "list") {
      contentHtml = `
        <div class="media-list">
          ${filtered.map(item => renderListRow(item, state, isWideMaster)).join("")}
        </div>
      `;
    } else {
      contentHtml = `
        <div class="media-grid">
          ${filtered.map(item => renderBrowseCard(item, state)).join("")}
        </div>
      `;
    }

    const inner = `
      ${headerHtml}
      ${toolbarOrBatch}
      <div class="lib-scroll scroll-y">
        ${showContinue ? renderContinueStrip(state.items) : ""}
        ${contentHtml}
      </div>
    `;

    if (isWideMaster) {
      return `<section class="wide-list-col" aria-label="音视频列表">${inner}</section>`;
    }
    return `<section class="paper-plane" aria-label="音视频库">${inner}</section>`;
  }

  return {
    filterItems,
    renderRail,
    renderMeHub,
    renderLibraryPane,
  };
})();
