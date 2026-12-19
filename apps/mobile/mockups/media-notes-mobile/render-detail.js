/* 渲染器：视频详情、音频详情与单段实时录音
 * - 笔记区采用与桌面端/移动端一致的连续富文本编辑器（Slate contents.id），不再是一条条卡片；
 * - 底部提供移动端编辑器配件条（插入时间点 / 视频截帧 / 转录摘录 / 基础排版）；
 * - 仅「笔记 / 转录」两栏，状态与标签收在顶栏轻胶囊（MediaDetailMetaPill）。
 */
window.MediaMockDetail = (function () {
  const { icon } = window.MediaMockIcons;
  const { fmtMs, statusLabel, countItemNotes, collectNoteMarkers } = window.MediaMockData;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function findActiveSegment(item) {
    const segs = item.transcriptSegments || [];
    if (item.transcriptState !== "ready" || !segs.length) return null;
    let active = segs[0];
    for (const s of segs) {
      if (s.ts <= item.lastPositionMs) active = s;
    }
    return active;
  }

  function activeNoteTabOf(item) {
    const tabs = item.noteTabs || [];
    return (
      tabs.find(t => t.id === item.activeNoteTabId) ||
      tabs[0] || { id: "default", title: "默认笔记", nodes: [] }
    );
  }

  function renderMetaPill(item) {
    const tagHint = item.tags.length ? ` · ${item.tags.length} 标签` : "";
    return `
      <button class="meta-pill-btn" data-act="open-overlay" data-overlay="meta-menu" title="状态、标签与条目信息">
        <span class="st-dot ${item.watchStatus}"></span>
        <span>${statusLabel(item.watchStatus, item.kind)}${tagHint}</span>
        ${icon("chevron-down", 13)}
      </button>
    `;
  }

  function renderVideoMedia(item, state) {
    if (item.cacheState === "downloading" || item.cacheState === "muxing") {
      const stageText = item.cacheState === "downloading" ? "正在缓存视频…" : "即将就绪…";
      return `
        <div class="video-stage" style="background:${item.coverGrad}">
          <div class="card-cover-pattern"></div>
          <div class="video-stage-inner" style="width:100%;max-width:260px">
            <div style="font-size:14px;font-weight:700">${stageText} ${item.cacheProgress}%</div>
            <div class="mux-bar" style="width:100%;background:rgba(255,248,239,0.28)">
              <i style="width:${item.cacheProgress}%;background:#fff8ef"></i>
            </div>
          </div>
        </div>
      `;
    }

    const ratio = item.durationMs ? Math.min(1, item.lastPositionMs / item.durationMs) : 0;
    const pct = (ratio * 100).toFixed(2);
    const activeSeg = state.showVideoCC ? findActiveSegment(item) : null;
    const isPlaying = state.playingKey === item.key;

    const chapterCuts = (item.chapters || [])
      .filter(c => c.start > 0 && item.durationMs)
      .map(
        c =>
          `<span class="timeline-chapter-cut" style="left:${((c.start / item.durationMs) * 100).toFixed(1)}%"></span>`
      )
      .join("");

    const noteAnchors = collectNoteMarkers(item)
      .map(ts => {
        const left = item.durationMs ? Math.min(99, Math.max(1, (ts / item.durationMs) * 100)) : 0;
        return `<span class="timeline-anchor" style="left:${left.toFixed(1)}%" title="笔记 ${fmtMs(ts)}"></span>`;
      })
      .join("");

    return `
      <div class="video-stage" style="background:${item.coverGrad}">
        <div class="card-cover-pattern"></div>
        <div class="video-stage-inner">
          <span class="cover-badge-tl" style="position:static">
            ${icon("video", 12)} ${esc(item.sourceLabel)} · ${esc(item.quality)}
          </span>
          <div style="font-size:15px;font-weight:700;max-width:300px;text-shadow:0 1px 8px rgba(0,0,0,0.35)">
            ${esc(item.title)}
          </div>
        </div>
        ${
          activeSeg
            ? `<div class="video-stage-sub"><div class="video-cc-line">${esc(activeSeg.text)}</div></div>`
            : ""
        }
      </div>

      <div class="paper-controls">
        <div class="timeline-wrap" data-act="seek-bar" data-key="${item.key}" title="点击进度条跳转">
          <div class="timeline-track">
            <div class="timeline-fill" style="width:${pct}%"></div>
            ${chapterCuts}
            ${noteAnchors}
            <div class="timeline-dot" style="left:${pct}%"></div>
          </div>
        </div>
        <div class="ctrl-row">
          <button class="ctrl-play" data-act="toggle-play" data-key="${item.key}" title="${isPlaying ? "暂停" : "播放"}">
            ${icon(isPlaying ? "pause" : "play", 16)}
          </button>
          <button class="icon-btn" style="width:32px;height:32px" data-act="seek-delta" data-key="${item.key}" data-delta="-15000" title="后退 15 秒">
            ${icon("skip-back", 16)}
          </button>
          <button class="icon-btn" style="width:32px;height:32px" data-act="seek-delta" data-key="${item.key}" data-delta="15000" title="前进 15 秒">
            ${icon("skip-fwd", 16)}
          </button>
          <span class="ctrl-time">${fmtMs(item.lastPositionMs)} / ${fmtMs(item.durationMs)}</span>
          <span class="ctrl-sp"></span>
          <button class="ctrl-chip" data-act="cycle-speed">${state.playbackRate}x</button>
          ${
            item.transcriptState === "ready"
              ? `<button class="ctrl-chip ${state.showVideoCC ? "on" : ""}" data-act="toggle-cc">${icon("captions", 13)}字幕</button>`
              : ""
          }
          <button class="ctrl-chip" data-act="jump-95" data-key="${item.key}" title="测试 ≥92% 自动完播与 Toast 撤回">95%</button>
        </div>
      </div>
    `;
  }

  function renderAudioMedia(item, state) {
    if (item.sourceMissing) {
      return `
        <div class="audio-stage">
          <div class="mux-banner" style="margin:0;border-color:color-mix(in srgb, var(--tau-warn) 40%, transparent)">
            <div class="mux-top">
              <span class="mux-title" style="color:var(--tau-warn)">${icon("cloud", 15)}原音频文件待按需拉取</span>
              <button class="ctrl-chip on" data-act="pull-missing" data-key="${item.key}">
                ${icon("download", 13)}拉取原音频
              </button>
            </div>
            <div class="mux-sub">
              桌面端的完整转写稿、说话人、章节与富文本笔记均已同步到位，可直接阅读与继续编辑；需要回听时点击拉取音频。
            </div>
          </div>
        </div>`;
    }

    const ratio = item.durationMs ? Math.min(1, item.lastPositionMs / item.durationMs) : 0;
    const isPlaying = state.playingKey === item.key;
    const peaks = item.peaks || [];
    const playedIdx = Math.floor(peaks.length * ratio);
    const pins = collectNoteMarkers(item)
      .map(ts => {
        const left = item.durationMs ? Math.min(98, Math.max(2, (ts / item.durationMs) * 100)) : 0;
        return `<span class="wave-note-pin" style="left:${left.toFixed(1)}%"></span>`;
      })
      .join("");

    return `
      <div class="audio-stage">
        <div class="audio-head-meta">
          <span style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--tau-ink-2)">
            ${icon(item.sourceKind === "recording" ? "mic" : "audio", 15)}
            ${esc(item.venue || item.sourceLabel)}
          </span>
          <span class="ctrl-time">${fmtMs(item.lastPositionMs)} / ${fmtMs(item.durationMs)}</span>
        </div>
        <div class="audio-wave-track" data-act="seek-bar" data-key="${item.key}" title="点击波形任意位置跳转">
          ${peaks
            .map(
              (v, i) =>
                `<span class="wbar ${i <= playedIdx && ratio > 0 ? "played" : ""}" style="height:${Math.round(
                  v * 100
                )}%"></span>`
            )
            .join("")}
          <div class="wave-cursor" style="left:${(ratio * 100).toFixed(2)}%"></div>
          ${pins}
        </div>
        <div class="ctrl-row">
          <button class="ctrl-play" data-act="toggle-play" data-key="${item.key}">
            ${icon(isPlaying ? "pause" : "play", 16)}
          </button>
          <button class="ctrl-chip" data-act="seek-delta" data-key="${item.key}" data-delta="-15000">-15s</button>
          <button class="ctrl-chip" data-act="seek-delta" data-key="${item.key}" data-delta="15000">+15s</button>
          <button class="ctrl-chip" data-act="cycle-speed">${state.playbackRate}x</button>
          <button class="ctrl-chip ${state.skipSilence ? "on" : ""}" data-act="toggle-silence">跳过静音</button>
          <span class="ctrl-sp"></span>
          <button class="ctrl-chip" data-act="jump-95" data-key="${item.key}" title="测试自动听完">95%</button>
        </div>
      </div>
    `;
  }

  function renderRecordingStage(state) {
    const rec = state.recording;
    return `
      <div class="audio-stage">
        <div class="rec-banner">
          <span class="rec-dot"></span>
          <div class="rec-info">
            <div class="rec-time">${fmtMs(rec.elapsedMs)}</div>
            <div class="rec-segs">正在录音</div>
          </div>
          <button class="rec-btn primary" data-act="rec-finish">
            ${icon("check", 15)}停止并保存
          </button>
        </div>
        <div class="audio-wave-track" style="cursor:default">
          ${rec.livePeaks
            .map(v => `<span class="wbar rec-live" style="height:${Math.round(v * 100)}%"></span>`)
            .join("")}
        </div>
      </div>
    `;
  }

  function renderEditorNode(node, itemKey) {
    if (node.type === "h2") {
      return `<h2 class="editor-h2" contenteditable="true" spellcheck="false">${esc(node.text)}</h2>`;
    }
    if (node.type === "quote") {
      return `
        <blockquote class="editor-quote">
          ${
            typeof node.ts === "number"
              ? `<button type="button" class="inline-ts" data-act="seek-to" data-key="${itemKey}" data-ts="${node.ts}">${icon(
                  "play",
                  10
                )}${fmtMs(node.ts)}</button>`
              : ""
          }
          <span>${esc(node.text)}</span>
        </blockquote>`;
    }
    if (node.type === "shot") {
      return `
        <figure class="editor-shot" style="background:${node.grad}" data-act="seek-to" data-key="${itemKey}" data-ts="${node.ts}">
          <span class="inline-ts" style="align-self:flex-start;background:rgba(24,19,14,0.72);color:#fff8ef">${icon(
            "play",
            10
          )}${fmtMs(node.ts)}</span>
          <figcaption class="editor-shot-cap">${esc(node.label)}</figcaption>
        </figure>`;
    }
    return `
      <p class="editor-p" contenteditable="true" spellcheck="false">${
        typeof node.ts === "number"
          ? `<button type="button" class="inline-ts" contenteditable="false" data-act="seek-to" data-key="${itemKey}" data-ts="${node.ts}">${icon(
              "play",
              10
            )}${fmtMs(node.ts)}</button>`
          : ""
      }${esc(node.text)}</p>`;
  }

  function renderMiniPlayerBar(item, state) {
    const isPlaying = state.playingKey === item.key;
    const thumb =
      item.kind === "video"
        ? `<div class="mini-player-thumb" style="background:${item.coverGrad}">${icon(isPlaying ? "pause" : "play", 15)}</div>`
        : `<div class="mini-player-thumb" style="background:var(--tau-accent-soft);color:var(--tau-accent-text)">${icon(
            item.sourceKind === "recording" ? "mic" : "audio",
            17
          )}</div>`;
    return `
      <div class="mini-player-bar" aria-label="迷你播放条">
        <button data-act="toggle-play" data-key="${item.key}" title="${isPlaying ? "暂停" : "播放"}">${thumb}</button>
        <div class="mini-player-info">
          <div class="mini-player-title">${esc(item.title)}</div>
          <div class="mini-player-time">${fmtMs(item.lastPositionMs)} / ${fmtMs(item.durationMs)} · ${state.playbackRate}x</div>
        </div>
        <button class="icon-btn" style="width:32px;height:32px" data-act="seek-delta" data-key="${item.key}" data-delta="-10000" title="后退 10 秒">
          ${icon("skip-back", 16)}
        </button>
        <button class="ctrl-chip" data-act="toggle-keyboard" title="收起键盘并展开画面">展开</button>
      </div>
    `;
  }

  function renderNotesPane(item, state, opts = {}) {
    const { hideTabBarForSingle = true, isWideTwoCol = false } = opts;
    const isRec = state.recording.active;
    const curTab = isRec ? null : activeNoteTabOf(item);
    const nodes = isRec ? state.recording.nodes : curTab.nodes;
    const curTs = isRec ? state.recording.elapsedMs : item.lastPositionMs;
    const itemKey = item ? item.key : "";
    const tabs = isRec ? [] : item.noteTabs || [];
    const showTabsRow = !isRec && (tabs.length > 1 || isWideTwoCol);

    const noteTabsBar = showTabsRow
      ? `
        <div class="note-tabs-row scroll-x">
          ${tabs
            .map(
              tab => `
            <button class="note-tab-pill ${tab.id === curTab.id ? "on" : ""}" data-act="select-note-tab" data-key="${
              item.key
            }" data-tabid="${tab.id}">
              ${esc(tab.title)}
            </button>`
            )
            .join("")}
          <button class="note-tab-pill" data-act="add-note-tab" data-key="${item.key}" title="新建一篇笔记">
            + 新笔记
          </button>
        </div>`
      : "";

    return `
      ${noteTabsBar}
      <div class="editor-surface scroll-y" aria-label="富文本笔记编辑器">
        ${
          nodes.length
            ? nodes.map(n => renderEditorNode(n, itemKey)).join("")
            : `<p class="editor-placeholder" contenteditable="true" spellcheck="false">开始写点什么…</p>`
        }
        <p class="editor-placeholder" style="min-height:48px" contenteditable="true" spellcheck="false" data-editor-tail="1"></p>
      </div>
      <div class="editor-accessory-bar scroll-x" aria-label="编辑器配件工具栏">
        <button class="acc-pill" data-act="${isRec ? "rec-stamp" : "quick-stamp"}" data-key="${itemKey}" title="在正文光标处插入当前时间点">
          ${icon("clock", 14)}时间点 ${fmtMs(curTs)}
        </button>
        ${
          !isRec && item && item.kind === "video"
            ? `<button class="acc-pill neutral" data-act="insert-shot" data-key="${itemKey}" title="截取当前视频画面插入正文">
                ${icon("video", 14)}截帧
              </button>`
            : ""
        }
        ${
          !isRec && item && item.transcriptState === "ready" && !isWideTwoCol
            ? `<button class="acc-pill neutral" data-act="set-detail-tab" data-dtab="transcript">
                ${icon("quote", 13)}摘录转录
              </button>`
            : ""
        }
        <button class="acc-fmt" data-act="insert-heading" data-key="${itemKey}" title="插入小节标题">H2</button>
        <button class="acc-fmt" data-act="toast" data-msg="加粗">B</button>
        <button class="acc-fmt" data-act="toast" data-msg="双链 [[">[[</button>
        <span style="flex:1"></span>
        <button class="ctrl-chip ${state.keyboardOpen ? "on" : ""}" data-act="toggle-keyboard" title="切换模拟软键盘">
          ${state.keyboardOpen ? "收起键盘" : "键盘"}
        </button>
      </div>
    `;
  }

  function renderTranscriptPane(item) {
    if (item.transcriptState === "unfetched" && item.canFetchCaptions) {
      return `
        <div class="work-scroll scroll-y">
          <div class="empty-box">
            ${icon("captions", 34)}
            <h4>可获取 ${esc(item.sourceLabel)} 字幕</h4>
            <p>可拉取平台字幕用于同步浏览与摘录，或导入本地字幕文件。</p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
              <button class="primary-btn" data-act="fetch-captions" data-key="${item.key}">
                ${icon("download", 16)}获取 ${esc(item.sourceLabel)} 字幕
              </button>
              <button class="secondary-btn" data-act="toast" data-msg="支持从系统文件选择器导入 .srt / .vtt 字幕文件">
                导入字幕文件
              </button>
            </div>
          </div>
        </div>`;
    }
    if (item.transcriptState === "loading") {
      return `
        <div class="work-scroll scroll-y">
          <div class="empty-box">
            ${icon("captions", 32)}
            <h4>正在获取 ${esc(item.sourceLabel)} 字幕…</h4>
          </div>
        </div>`;
    }
    if (item.transcriptState === "none" || !item.transcriptSegments.length) {
      return `
        <div class="work-scroll scroll-y">
          <div class="empty-box">
            ${icon("captions", 32)}
            <h4>暂无转录文本</h4>
            <p>可在桌面端转录后自动同步到此处，或导入外部字幕文件。</p>
            <button class="secondary-btn" data-act="toast" data-msg="支持从本机导入 .srt / .vtt 字幕文件">
              导入字幕文件 (.srt / .vtt)
            </button>
          </div>
        </div>`;
    }

    const activeSeg = findActiveSegment(item);
    const chapters = item.chapters || [];
    const speakers = item.speakers || {};
    let nextChapIdx = 0;
    let lastSpeaker = null;
    const rowsHtml = [];

    for (const seg of item.transcriptSegments) {
      while (nextChapIdx < chapters.length && chapters[nextChapIdx].start <= seg.ts) {
        const ch = chapters[nextChapIdx];
        rowsHtml.push(`
          <div class="chapter-head" data-act="seek-to" data-key="${item.key}" data-ts="${ch.start}">
            <span>${esc(ch.title)}</span>
            <span style="font-family:var(--mono);font-weight:500">${fmtMs(ch.start)}</span>
          </div>`);
        lastSpeaker = null;
        nextChapIdx += 1;
      }

      if (seg.speaker && seg.speaker !== lastSpeaker && speakers[seg.speaker]) {
        const sp = speakers[seg.speaker];
        rowsHtml.push(`<span class="speaker-turn ${sp.tone || "tag-2"}">${esc(sp.name)}</span>`);
        lastSpeaker = seg.speaker;
      }

      const isAct = activeSeg && activeSeg.id === seg.id;
      rowsHtml.push(`
        <div class="sub-row ${isAct ? "active" : ""} ${seg.quoted ? "quoted" : ""}" data-act="seek-to" data-key="${
          item.key
        }" data-ts="${seg.ts}">
          <span class="sub-ts">${fmtMs(seg.ts)}</span>
          <span class="sub-txt">${esc(seg.text)}</span>
          <button class="sub-quote-btn" data-act="quote-caption" data-key="${item.key}" data-segid="${seg.id}" data-ts="${
            seg.ts
          }" data-text="${esc(seg.text)}">${seg.quoted ? "再摘" : "摘录"}</button>
        </div>`);
    }

    return `
      <div class="work-scroll scroll-y">
        ${rowsHtml.join("")}
      </div>
    `;
  }

  function renderDetailPane(state, opts = {}) {
    const { showBack = true, isWideTwoCol = false } = opts;
    const isRec = state.recording.active;
    const item = isRec ? null : state.items.find(i => i.key === state.activeKey) || state.items[0];

    if (!isRec && !item) {
      return `
        <section class="paper-plane">
          <div class="empty-box" style="margin:auto">
            ${icon("film-media", 36)}
            <h4>选择一条音视频开始学习</h4>
          </div>
        </section>`;
    }

    const title = isRec ? state.recording.title : item.title;
    const mediaHtml = isRec
      ? renderRecordingStage(state)
      : item.kind === "video"
        ? renderVideoMedia(item, state)
        : renderAudioMedia(item, state);

    // 宽档平板横屏：默认整页剧场双栏（左 46% 看+转录 / 右 54% 整高富文本编辑器），不再被左侧列表挤压！
    if (isWideTwoCol) {
      return `
        <section class="paper-plane" aria-label="剧场双栏详情">
          <div class="page-nav in-paper">
            <button class="icon-btn" data-act="go-library" title="返回音视频库">${icon("chevron-left", 22)}</button>
            <div class="page-nav-title sub">${esc(title)}</div>
            ${
              !isRec
                ? renderMetaPill(item)
                : `<button class="text-btn" style="color:var(--tau-danger)" data-act="rec-cancel">放弃</button>`
            }
          </div>
          <div class="detail-body two-col">
            <div class="detail-media-col">
              ${mediaHtml}
              ${
                !isRec
                  ? `<div style="flex:1;min-height:180px;display:flex;flex-direction:column">
                      ${renderTranscriptPane(item)}
                    </div>`
                  : ""
              }
            </div>
            <div class="detail-work-col">
              ${renderNotesPane(item, state, { isWideTwoCol: true })}
            </div>
          </div>
        </section>`;
    }

    // 手机与平板竖屏：弹出软键盘且在「笔记」栏时，自动把大视频/波形折叠为 54px 迷你播放条，释放 320px+ 书写区
    const activeTab = isRec ? "notes" : state.detailTab === "transcript" ? "transcript" : "notes";
    const collapseForKeyboard = !isRec && state.keyboardOpen && activeTab === "notes";
    const noteTabCount = isRec ? 1 : countItemNotes(item);
    const transBadge =
      !isRec && item.transcriptState === "ready"
        ? `(${item.transcriptSegments.length})`
        : !isRec && item.transcriptState === "unfetched" && item.canFetchCaptions
          ? "· 可拉字幕"
          : "";

    return `
      <section class="paper-plane" aria-label="音视频详情">
        <div class="page-nav in-paper">
          ${showBack ? `<button class="icon-btn" data-act="go-library" title="返回音视频库">${icon("chevron-left", 22)}</button>` : ""}
          <div class="page-nav-title sub">${esc(title)}</div>
          ${
            !isRec
              ? renderMetaPill(item)
              : `<button class="text-btn" style="color:var(--tau-danger)" data-act="rec-cancel">放弃</button>`
          }
        </div>
        <div class="detail-body">
          ${
            collapseForKeyboard
              ? renderMiniPlayerBar(item, state)
              : `<div class="detail-media-col">${mediaHtml}</div>`
          }
          <div class="detail-work-col">
            ${
              !collapseForKeyboard
                ? `<div class="work-tabs">
                    <button class="work-tab ${activeTab === "notes" ? "on" : ""}" data-act="set-detail-tab" data-dtab="notes">
                      笔记 ${noteTabCount > 1 ? `(${noteTabCount} 篇)` : ""}
                    </button>
                    ${
                      !isRec
                        ? `<button class="work-tab ${activeTab === "transcript" ? "on" : ""}" data-act="set-detail-tab" data-dtab="transcript">
                            转录 ${transBadge}
                          </button>`
                        : ""
                    }
                    <span style="flex:1"></span>
                    ${
                      !isRec && activeTab === "notes" && noteTabCount <= 1
                        ? `<button class="note-tab-pill" data-act="add-note-tab" data-key="${item.key}" title="新建一篇笔记">+ 新笔记</button>`
                        : ""
                    }
                  </div>`
                : ""
            }
            ${activeTab === "transcript" && !isRec ? renderTranscriptPane(item) : renderNotesPane(item, state)}
          </div>
        </div>
      </section>
    `;
  }

  return { renderDetailPane };
})();
