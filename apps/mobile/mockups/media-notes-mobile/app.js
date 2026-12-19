/* 交互控制器：多视口（手机 / 平板竖屏 / 平板横屏 / 手机+平板并排对比）共享状态机
 * - 笔记统一为连续富文本编辑器（支持插入行内时间戳、视频截帧、小节标题与转录摘录块）
 * - 录音采用单段直录（音频合并留给播客插件，不绑定录音）
 * - 添加流程由插件 Picker 驱动（演示 Bilibili md / 小宇宙 md / OpenList lg 宿主容器适配）
 */
(function () {
  const { createInitialItems, fmtMs, makePeaks, statusLabel } = window.MediaMockData;
  const { renderRail, renderMeHub, renderLibraryPane, filterItems } = window.MediaMockLibrary;
  const { renderDetailPane } = window.MediaMockDetail;
  const { renderOverlay } = window.MediaMockOverlays;

  const SPEEDS = [1, 1.25, 1.5, 2];

  function createState() {
    return {
      viewport: "compare",
      scene: "video",
      phonePage: "detail",
      keyboardOpen: false,
      viewMode: "grid",
      detailTab: "notes",
      activeKey: "video:101",
      playingKey: null,
      playbackRate: 1.25,
      showVideoCC: true,
      skipSilence: false,
      overlay: null,
      addSubView: "menu",
      filter: { kind: "all", status: "all", tag: "", query: "" },
      batch: { active: false, selected: [] },
      recording: {
        active: false,
        title: "实时录音笔记 · 20:15",
        elapsedMs: 86000,
        livePeaks: makePeaks(73, 44),
        nodes: [
          { type: "h2", text: "现场讨论记录" },
          {
            type: "p",
            ts: 32000,
            text: "边录音边用统一的富文本编辑器写纪要，随时插入当前时间点锚标。",
          },
        ],
      },
      toast: null,
      items: createInitialItems(),
    };
  }

  let state = createState();
  let toastTimer = null;
  let playTimer = null;
  let muxTimer = null;
  let recTimer = null;

  function clearTimers() {
    clearInterval(playTimer);
    clearInterval(muxTimer);
    clearInterval(recTimer);
    playTimer = null;
    muxTimer = null;
    recTimer = null;
  }

  function showToast(text, extra = {}) {
    clearTimeout(toastTimer);
    state.toast = { text, ...extra };
    render();
    toastTimer = setTimeout(() => {
      state.toast = null;
      render();
    }, 3600);
  }

  function getItem(key) {
    return state.items.find(i => i.key === key);
  }

  function getActiveNoteTab(item) {
    if (!item.noteTabs || !item.noteTabs.length) {
      item.noteTabs = [{ id: "tab-" + Date.now(), title: "默认笔记", nodes: [] }];
      item.activeNoteTabId = item.noteTabs[0].id;
    }
    return item.noteTabs.find(t => t.id === item.activeNoteTabId) || item.noteTabs[0];
  }

  function applyProgress(item, nextMs) {
    const total = item.durationMs || 0;
    const clamped = Math.max(0, Math.min(total, nextMs));
    item.lastPositionMs = clamped;
    item.lastOpenTime = Date.now();

    if (item.watchStatus === "unwatched" && clamped > 0) {
      item.watchStatus = "watching";
    }
    const nearEnd =
      clamped > 0 &&
      total > 0 &&
      (clamped / total >= 0.92 || (total > 30000 && total - clamped <= 30000));
    if (item.watchStatus === "watching" && nearEnd) {
      item.prevWatchStatus = "watching";
      item.watchStatus = "done";
      showToast(`已自动标记为「${statusLabel("done", item.kind)}」`, {
        undoKey: item.key,
        undoStatus: "watching",
      });
    }
  }

  function syncPlayLoop() {
    clearInterval(playTimer);
    playTimer = null;
    if (!state.playingKey) return;
    playTimer = setInterval(() => {
      const item = getItem(state.playingKey);
      if (!item || item.sourceMissing) {
        state.playingKey = null;
        clearInterval(playTimer);
        render();
        return;
      }
      const next = item.lastPositionMs + Math.round(1000 * state.playbackRate);
      if (next >= item.durationMs) {
        applyProgress(item, item.durationMs);
        state.playingKey = null;
        clearInterval(playTimer);
      } else {
        applyProgress(item, next);
      }
      render();
    }, 1000);
  }

  function syncRecLoop() {
    clearInterval(recTimer);
    recTimer = null;
    if (!state.recording.active) return;
    recTimer = setInterval(() => {
      state.recording.elapsedMs += 1000;
      const nextPeak = Number((0.18 + Math.random() * 0.78).toFixed(2));
      state.recording.livePeaks = state.recording.livePeaks.slice(1).concat(nextPeak);
      render();
    }, 1000);
  }

  function startMuxDemo(item) {
    clearInterval(muxTimer);
    item.cacheState = "downloading";
    item.cacheProgress = Math.max(item.cacheProgress || 18, 18);
    render();
    muxTimer = setInterval(() => {
      if (item.cacheState === "downloading") {
        item.cacheProgress = Math.min(80, item.cacheProgress + 18);
        if (item.cacheProgress >= 80) {
          item.cacheState = "muxing";
          item.cacheProgress = 88;
        }
      } else if (item.cacheState === "muxing") {
        item.cacheProgress = Math.min(100, item.cacheProgress + 12);
        if (item.cacheProgress >= 100) {
          item.cacheState = "ready";
          clearInterval(muxTimer);
          muxTimer = null;
          showToast("视频已就绪");
        }
      }
      render();
    }, 380);
  }

  function applyScene(sceneId) {
    state.scene = sceneId;
    state.overlay = null;
    state.addSubView = "menu";
    state.batch.active = false;
    state.batch.selected = [];
    state.recording.active = false;
    state.playingKey = null;
    state.keyboardOpen = false;
    clearTimers();

    if (sceneId === "entry") {
      state.phonePage = "me";
    } else if (sceneId === "library") {
      state.phonePage = "library";
      state.viewMode = "grid";
      state.filter = { kind: "all", status: "all", tag: "", query: "" };
    } else if (sceneId === "video") {
      state.phonePage = "detail";
      state.activeKey = "video:101";
      state.detailTab = "notes";
    } else if (sceneId === "keyboard") {
      state.phonePage = "detail";
      state.activeKey = "video:101";
      state.detailTab = "notes";
      state.keyboardOpen = true;
    } else if (sceneId === "audio") {
      state.phonePage = "detail";
      state.activeKey = "audio:201";
      state.detailTab = "transcript";
    } else if (sceneId === "recording") {
      state.phonePage = "detail";
      state.recording.active = true;
      syncRecLoop();
    } else if (sceneId === "batch") {
      state.phonePage = "library";
      state.viewMode = "list";
      state.batch.active = true;
      state.batch.selected = ["video:101", "audio:201"];
    } else if (sceneId === "captions-edge") {
      state.phonePage = "detail";
      state.activeKey = "video:103";
      state.detailTab = "transcript";
      const target = getItem("video:103");
      if (target && target.cacheState !== "ready") startMuxDemo(target);
    } else if (sceneId === "synced-unpulled") {
      state.phonePage = "detail";
      state.activeKey = "audio:203";
      state.detailTab = "notes";
    } else if (sceneId === "add-picker") {
      state.phonePage = "library";
      state.overlay = "add";
      state.addSubView = "menu";
    }
    render();
  }

  function renderStatusBar(isPhone) {
    return `
      <div class="sys-status">
        <span>20:15</span>
        ${isPhone ? '<span class="sys-notch"></span>' : ""}
        <span class="sys-icons"><span>5G</span><span>88%</span></span>
      </div>
    `;
  }

  function renderToastHtml() {
    if (!state.toast) return "";
    return `
      <div class="toast-slot">
        <div class="toast-bar">
          <span>${state.toast.text}</span>
          ${
            state.toast.undoKey
              ? `<button class="toast-undo" data-act="undo-complete" data-key="${state.toast.undoKey}" data-status="${state.toast.undoStatus}">撤回</button>`
              : ""
          }
        </div>
      </div>
    `;
  }

  function renderDeviceFrame(kind) {
    let bodyHtml = "";
    let capNo = "";
    let capText = "";

    if (kind === "phone") {
      capNo = "紧凑 < 600";
      capText = "手机 375×812 · 统一 Slate 富文本编辑器 + 插件 Picker Sheet";
      if (state.phonePage === "me") {
        bodyHtml = renderMeHub(state, false);
      } else if (state.phonePage === "detail" || state.recording.active) {
        bodyHtml = `<div class="shell-main col">${renderDetailPane(state, { showBack: true })}</div>`;
      } else {
        bodyHtml = `<div class="shell-main col">${renderLibraryPane(state, { kind, isPhone: true })}</div>`;
      }
    } else if (kind === "tablet-port") {
      capNo = "中等 600–839";
      capText = "iPad 竖屏 820×1180 · 左导航条 + 两列网格 / 整页详情";
      let main = "";
      if (state.phonePage === "me") {
        main = renderMeHub(state, true);
      } else if (state.phonePage === "detail" || state.recording.active) {
        main = `<div class="shell-main col">${renderDetailPane(state, { showBack: true })}</div>`;
      } else {
        main = `<div class="shell-main col">${renderLibraryPane(state, { kind, isPhone: false })}</div>`;
      }
      bodyHtml = `${renderRail(state)}${main}`;
    } else {
      capNo = "宽 >= 840";
      capText =
        state.phonePage === "detail" || state.recording.active
          ? "iPad 横屏 1180×820 · 整页剧场双栏（左 46% 看+转录 / 右 54% 整高编辑器）"
          : "iPad 横屏 1180×820 · 左导航条 + 全宽 3 列音视频库";
      let main = "";
      if (state.phonePage === "me") {
        main = renderMeHub(state, true);
      } else if (state.phonePage === "detail" || state.recording.active) {
        main = `<div class="shell-main col">${renderDetailPane(state, {
          showBack: true,
          isWideTwoCol: true,
        })}</div>`;
      } else {
        main = `<div class="shell-main col">${renderLibraryPane(state, { kind, isPhone: false })}</div>`;
      }
      bodyHtml = `${renderRail(state)}${main}`;
    }

    const kbHtml =
      state.keyboardOpen && (state.phonePage === "detail" || state.recording.active)
        ? `
          <div class="mock-keyboard" aria-label="模拟系统软键盘">
            <div class="kb-row">
              ${"QWERTYUIOP"
                .split("")
                .map(k => `<span class="kb-key">${k}</span>`)
                .join("")}
            </div>
            <div class="kb-row">
              ${"ASDFGHJKL"
                .split("")
                .map(k => `<span class="kb-key">${k}</span>`)
                .join("")}
            </div>
            <div class="kb-row">
              <span class="kb-key wide">⇧</span>
              ${"ZXCVBNM"
                .split("")
                .map(k => `<span class="kb-key">${k}</span>`)
                .join("")}
              <span class="kb-key wide">⌫</span>
            </div>
            <div class="kb-row">
              <span class="kb-key wide">123</span>
              <span class="kb-key space">空格</span>
              <button class="kb-key done" data-act="toggle-keyboard">收起</button>
            </div>
          </div>`
        : "";

    return `
      <div class="device-wrap">
        <div class="dev-box ${kind}">
          <div class="device ${kind}" data-device="${kind}">
            ${renderStatusBar(kind === "phone")}
            <div class="app-body">${bodyHtml}</div>
            ${kbHtml}
            ${renderOverlay(state)}
            ${renderToastHtml()}
            <div class="home-bar"></div>
          </div>
        </div>
        <div class="device-cap">
          <span class="tag-no">${capNo}</span>
          <span>${capText}</span>
        </div>
      </div>
    `;
  }

  const SCENE_HINTS = {
    entry: "「音视频」在手机位于「我的」功能宫格，在平板自动露出在左侧常驻导航条自选段。",
    library: "浏览卡片干净不挂标签；列表视图高密度整理；桌面端已转写条目同步后自动带完整标识。",
    video:
      "平板横屏直接进入整页剧场双栏（左 46% 看+转录 / 右 54% 整高编辑器），告别左列表挤压；单篇笔记不占多余 Tab 行。",
    keyboard:
      "模拟软键盘弹起：手机与平板竖屏自动把大视频折叠成 54px 迷你播放条，释放 320px+ 书写空间；平板横屏右栏编辑器自带整高，左栏视频保持完整可见。",
    audio:
      "桌面同步播客：真实峰值波形轨道 + 桌面端同步的说话人转写与章节，点摘录直接作为引用块插进富文本编辑器。",
    recording: "手机单段直录（M4A），录音过程中直接在下方富文本编辑器里写纪要并插入时间点。",
    "captions-edge":
      "手机新建的 B站视频（桌面未转录）：转录栏空态直接提供「获取 Bilibili 字幕」与「导入字幕文件」，无置灰转录按钮。",
    "synced-unpulled":
      "桌面同步条目（原音频文件尚未拉取）：下方富文本笔记与同步转写稿均立即可读可编辑，不阻塞使用。",
    batch: "批量选择常态零占位；进入后筛选区原位替换为批量操作条，不遮挡列表。",
    "add-picker":
      "添加入口按已启用插件动态列出：点击 Bilibili (md)、小宇宙 (md) 或 OpenList 网盘 (lg)，直接体验宿主容器复用插件原生 Picker 的效果。",
  };

  function render() {
    const stage = document.getElementById("frames-row");
    const banner = document.getElementById("stage-banner-text");
    if (banner) banner.innerHTML = `<strong>当前焦点：</strong>${SCENE_HINTS[state.scene] || ""}`;

    if (state.viewport === "compare") {
      stage.innerHTML = renderDeviceFrame("phone") + renderDeviceFrame("tablet-land");
    } else {
      stage.innerHTML = renderDeviceFrame(state.viewport);
    }

    document.querySelectorAll(".vp-btn").forEach(btn => {
      btn.classList.toggle("on", btn.dataset.vp === state.viewport);
    });
    document.querySelectorAll(".scene-pill").forEach(btn => {
      btn.classList.toggle("on", btn.dataset.scene === state.scene);
    });
  }

  function handleAction(el, evt) {
    const act = el.dataset.act;
    if (!act) return;

    if (act === "toast") {
      showToast(el.dataset.msg || "演示交互");
    } else if (act === "go-me") {
      state.phonePage = "me";
      state.recording.active = false;
      clearTimers();
      render();
    } else if (act === "go-library") {
      state.phonePage = "library";
      state.recording.active = false;
      state.playingKey = null;
      clearTimers();
      render();
    } else if (act === "open-item") {
      state.activeKey = el.dataset.key;
      state.phonePage = "detail";
      state.recording.active = false;
      state.playingKey = null;
      clearTimers();
      const target = getItem(state.activeKey);
      if (target && (target.cacheState === "downloading" || target.cacheState === "muxing")) {
        startMuxDemo(target);
      }
      render();
    } else if (act === "toggle-view") {
      state.viewMode = state.viewMode === "grid" ? "list" : "grid";
      render();
    } else if (act === "set-kind") {
      state.filter.kind = el.dataset.kind;
      render();
    } else if (act === "set-status") {
      state.filter.status = el.dataset.status;
      render();
    } else if (act === "clear-search") {
      state.filter.query = "";
      render();
    } else if (act === "reset-filters") {
      state.filter = { kind: "all", status: "all", tag: "", query: "" };
      render();
    } else if (act === "toggle-batch") {
      state.batch.active = !state.batch.active;
      state.batch.selected = [];
      render();
    } else if (act === "toggle-select") {
      const k = el.dataset.key;
      const idx = state.batch.selected.indexOf(k);
      if (idx >= 0) state.batch.selected.splice(idx, 1);
      else state.batch.selected.push(k);
      render();
    } else if (act === "select-all") {
      const all = filterItems(state).map(i => i.key);
      state.batch.selected = state.batch.selected.length === all.length ? [] : all;
      render();
    } else if (act === "batch-status") {
      if (!state.batch.selected.length) return showToast("请先选择条目");
      const st = el.dataset.status;
      for (const k of state.batch.selected) {
        const it = getItem(k);
        if (it) it.watchStatus = st;
      }
      const n = state.batch.selected.length;
      state.batch.active = false;
      state.batch.selected = [];
      showToast(`已批量更新 ${n} 条状态`);
    } else if (act === "open-overlay") {
      state.overlay = el.dataset.overlay;
      if (state.overlay === "add") state.addSubView = "menu";
      render();
    } else if (act === "close-overlay") {
      state.overlay = null;
      render();
    } else if (act === "set-add-sub") {
      state.addSubView = el.dataset.sub;
      render();
    } else if (act === "pick-tag") {
      state.filter.tag = el.dataset.tag || "";
      state.overlay = null;
      render();
    } else if (act === "set-detail-tab") {
      state.detailTab = el.dataset.dtab;
      render();
    } else if (act === "select-note-tab") {
      const item = getItem(el.dataset.key);
      if (item) {
        item.activeNoteTabId = el.dataset.tabid;
        render();
      }
    } else if (act === "add-note-tab") {
      const item = getItem(el.dataset.key);
      if (item) {
        const idx = (item.noteTabs || []).length + 1;
        const id = "tab-" + Date.now();
        item.noteTabs.push({ id, title: `笔记 ${idx}`, nodes: [] });
        item.activeNoteTabId = id;
        showToast(`已新建「笔记 ${idx}」富文本文档`);
      }
    } else if (act === "toggle-keyboard") {
      state.keyboardOpen = !state.keyboardOpen;
      render();
    } else if (act === "toggle-play") {
      const item = getItem(el.dataset.key);
      if (!item || item.sourceMissing) return;
      if (state.playingKey === item.key) {
        state.playingKey = null;
      } else {
        state.playingKey = item.key;
        if (item.watchStatus === "unwatched") item.watchStatus = "watching";
      }
      syncPlayLoop();
      render();
    } else if (act === "seek-bar") {
      const item = getItem(el.dataset.key);
      if (!item || !item.durationMs) return;
      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
      applyProgress(item, Math.round(item.durationMs * ratio));
      render();
    } else if (act === "seek-delta") {
      const item = getItem(el.dataset.key);
      if (!item) return;
      applyProgress(item, item.lastPositionMs + Number(el.dataset.delta || 0));
      render();
    } else if (act === "seek-to") {
      if (state.recording.active) return;
      const item = getItem(el.dataset.key);
      if (!item) return;
      applyProgress(item, Number(el.dataset.ts || 0));
      showToast(`已跳转至 ${fmtMs(item.lastPositionMs)}`);
    } else if (act === "jump-95") {
      const item = getItem(el.dataset.key);
      if (!item) return;
      if (item.watchStatus === "done") item.watchStatus = "watching";
      applyProgress(item, Math.round(item.durationMs * 0.95));
      render();
    } else if (act === "undo-complete") {
      const item = getItem(el.dataset.key);
      if (item) {
        item.watchStatus = el.dataset.status || "watching";
        state.toast = null;
        showToast("已撤回自动完播");
      }
    } else if (act === "cycle-speed") {
      const idx = SPEEDS.indexOf(state.playbackRate);
      state.playbackRate = SPEEDS[(idx + 1) % SPEEDS.length];
      render();
    } else if (act === "toggle-cc") {
      state.showVideoCC = !state.showVideoCC;
      render();
    } else if (act === "toggle-silence") {
      state.skipSilence = !state.skipSilence;
      showToast(state.skipSilence ? "已开启跳过静音" : "已关闭跳过静音");
    } else if (act === "start-mux") {
      const item = getItem(el.dataset.key);
      if (item) startMuxDemo(item);
    } else if (act === "fetch-captions") {
      const item = getItem(el.dataset.key);
      if (!item) return;
      item.transcriptState = "loading";
      render();
      setTimeout(() => {
        item.transcriptState = "ready";
        item.transcriptOrigin = "plugin-caption";
        showToast(`已获取 ${item.sourceLabel} 字幕并写入转录栏`);
      }, 650);
    } else if (act === "quote-caption") {
      evt.stopPropagation();
      const item = getItem(el.dataset.key);
      if (!item) return;
      const seg = (item.transcriptSegments || []).find(
        s => String(s.id) === String(el.dataset.segid)
      );
      if (seg) seg.quoted = true;
      const tab = getActiveNoteTab(item);
      tab.nodes.push({
        type: "quote",
        ts: Number(el.dataset.ts || 0),
        text: el.dataset.text || "",
      });
      state.detailTab = "notes";
      showToast(`已作为引用块插入「${tab.title}」`);
    } else if (act === "quick-stamp") {
      const item = getItem(el.dataset.key);
      if (!item) return;
      const tab = getActiveNoteTab(item);
      tab.nodes.push({
        type: "p",
        ts: item.lastPositionMs,
        text: "此处记录该时间点的关键要点（可直接点击正文继续编辑）…",
      });
      showToast(`已在正文插入时间点 ${fmtMs(item.lastPositionMs)}`);
    } else if (act === "insert-shot") {
      const item = getItem(el.dataset.key);
      if (!item) return;
      const tab = getActiveNoteTab(item);
      tab.nodes.push({
        type: "shot",
        ts: item.lastPositionMs,
        label: `视频截帧 · ${fmtMs(item.lastPositionMs)}`,
        grad: item.coverGrad,
      });
      showToast(`已截取 ${fmtMs(item.lastPositionMs)} 画面并插入正文`);
    } else if (act === "insert-heading") {
      if (state.recording.active) {
        state.recording.nodes.push({ type: "h2", text: "新小节标题" });
        render();
        return;
      }
      const item = getItem(el.dataset.key);
      if (!item) return;
      getActiveNoteTab(item).nodes.push({ type: "h2", text: "新小节标题" });
      render();
    } else if (act === "set-item-status") {
      const item = getItem(el.dataset.key);
      if (item) {
        item.watchStatus = el.dataset.status;
        state.overlay = null;
        showToast(`状态已改为「${statusLabel(item.watchStatus, item.kind)}」`);
      }
    } else if (act === "pull-missing") {
      const item = getItem(el.dataset.key);
      if (!item) return;
      item.sourceMissing = false;
      item.venue = "本地音频 · M4A · 已同步到本机";
      showToast("已拉取原音频文件，可立即回听");
    } else if (act === "start-recording") {
      state.overlay = null;
      state.phonePage = "detail";
      state.recording = {
        active: true,
        title: "实时录音笔记 · 20:18",
        elapsedMs: 0,
        livePeaks: makePeaks(Math.floor(Math.random() * 100), 44),
        nodes: [],
      };
      syncRecLoop();
      render();
    } else if (act === "rec-stamp") {
      state.recording.nodes.push({
        type: "p",
        ts: state.recording.elapsedMs,
        text: "录音时间点记录（可继续在编辑器内补充正文）…",
      });
      showToast(`已在正文插入时间点 ${fmtMs(state.recording.elapsedMs)}`);
    } else if (act === "rec-finish") {
      clearTimers();
      const newKey = "audio:" + Date.now();
      const dur = Math.max(15000, state.recording.elapsedMs);
      state.items.unshift({
        key: newKey,
        id: Date.now(),
        kind: "audio",
        title: state.recording.title,
        author: "本机录音",
        venue: "本机录音 · M4A",
        memo: "",
        tags: ["录音"],
        watchStatus: "watching",
        prevWatchStatus: "watching",
        durationMs: dur,
        lastPositionMs: 0,
        lastOpenTime: Date.now(),
        sourceKind: "recording",
        sourceLabel: "录音",
        syncedFromDesktop: false,
        peaks: state.recording.livePeaks.slice(),
        sourceMissing: false,
        linkedProjects: [],
        canFetchCaptions: false,
        transcriptState: "none",
        transcriptOrigin: "none",
        chapters: [],
        speakers: {},
        transcriptSegments: [],
        activeNoteTabId: "tab-rec-1",
        noteTabs: [{ id: "tab-rec-1", title: "录音笔记", nodes: state.recording.nodes.slice() }],
      });
      state.recording.active = false;
      state.activeKey = newKey;
      state.phonePage = "detail";
      showToast("录音已保存为 M4A 并入库");
    } else if (act === "rec-cancel") {
      clearTimers();
      state.recording.active = false;
      state.phonePage = "library";
      showToast("已放弃本次录音");
    } else if (act === "import-local-demo") {
      const key = "audio:" + Date.now();
      state.items.unshift({
        key,
        id: Date.now(),
        kind: "audio",
        title: "本机导入：英语播客精听素材 Ep.12.m4a",
        author: "本机文件",
        venue: "本地导入 · M4A",
        memo: "",
        tags: ["学习/英语"],
        watchStatus: "unwatched",
        prevWatchStatus: "unwatched",
        durationMs: 920000,
        lastPositionMs: 0,
        lastOpenTime: Date.now(),
        sourceKind: "local",
        sourceLabel: "M4A",
        syncedFromDesktop: false,
        peaks: makePeaks(61, 48),
        sourceMissing: false,
        linkedProjects: [],
        canFetchCaptions: false,
        transcriptState: "none",
        transcriptOrigin: "none",
        chapters: [],
        speakers: {},
        transcriptSegments: [],
        activeNoteTabId: "tab-loc-1",
        noteTabs: [{ id: "tab-loc-1", title: "默认笔记", nodes: [] }],
      });
      state.overlay = null;
      state.activeKey = key;
      state.phonePage = "detail";
      showToast("已导入 1 个本机音频文件");
    } else if (act === "add-openlist-demo") {
      const key = "video:" + Date.now();
      state.items.unshift({
        key,
        id: Date.now(),
        kind: "video",
        title: "Lec06_Raft_Consensus_Part1.mp4",
        author: "OpenList · NAS-Home",
        venue: "OpenList · /技术课程/MIT 6.824",
        memo: "",
        tags: ["技术/分布式"],
        watchStatus: "unwatched",
        prevWatchStatus: "unwatched",
        durationMs: 3120000,
        lastPositionMs: 0,
        lastOpenTime: Date.now(),
        sourceKind: "plugin",
        sourceLabel: "OpenList",
        syncedFromDesktop: false,
        coverGrad: "linear-gradient(135deg, #5a607a 0%, #8a7aa6 60%, #b08ea2 100%)",
        quality: "原画直链",
        qualities: ["原画直链"],
        splitStream: false,
        cacheState: "ready",
        cacheProgress: 100,
        cacheSizeLabel: "流式直播",
        sourceMissing: false,
        linkedProjects: [],
        canFetchCaptions: true,
        transcriptState: "ready",
        transcriptOrigin: "plugin-caption",
        chapters: [],
        speakers: {},
        transcriptSegments: [
          {
            id: 0,
            ts: 22000,
            text: "Today we examine Raft leader election and log replication safety properties.",
          },
          {
            id: 1,
            ts: 65000,
            text: "A leader never overwrites or deletes entries in its own log; it only appends new entries.",
          },
        ],
        activeNoteTabId: "tab-ol-1",
        noteTabs: [{ id: "tab-ol-1", title: "默认笔记", nodes: [] }],
      });
      state.overlay = null;
      state.activeKey = key;
      state.phonePage = "detail";
      showToast("已通过 OpenList Picker 添加并载入同目录 .srt 字幕");
    } else if (act === "apply-batch-tag") {
      const tag = el.dataset.tag;
      for (const k of state.batch.selected) {
        const it = getItem(k);
        if (it && !it.tags.includes(tag)) it.tags.push(tag);
      }
      state.overlay = null;
      state.batch.active = false;
      state.batch.selected = [];
      showToast(`已批量添加标签 #${tag}`);
    } else if (act === "confirm-delete") {
      const keys =
        state.batch.active && state.batch.selected.length
          ? state.batch.selected
          : [state.activeKey];
      state.items = state.items.filter(i => !keys.includes(i.key));
      state.overlay = null;
      state.batch.active = false;
      state.batch.selected = [];
      state.activeKey = state.items[0] ? state.items[0].key : null;
      if (state.phonePage === "detail") state.phonePage = "library";
      showToast(`已彻底删除 ${keys.length} 条音视频`);
    } else if (act === "focus-search") {
      const input = el.closest("[data-device]")?.querySelector('[data-input="search"]');
      if (input) input.focus();
    }
  }

  document.addEventListener("click", evt => {
    const vpBtn = evt.target.closest(".vp-btn");
    if (vpBtn) {
      state.viewport = vpBtn.dataset.vp;
      render();
      return;
    }
    const sceneBtn = evt.target.closest(".scene-pill");
    if (sceneBtn) {
      applyScene(sceneBtn.dataset.scene);
      return;
    }
    const actEl = evt.target.closest("[data-act]");
    if (actEl) {
      handleAction(actEl, evt);
    }
  });

  document.addEventListener("input", evt => {
    if (evt.target.dataset.input === "search") {
      state.filter.query = evt.target.value;
      const pos = evt.target.selectionStart;
      render();
      const next = document.getElementById(evt.target.id);
      if (next) {
        next.focus();
        next.setSelectionRange(pos, pos);
      }
    }
  });

  document.addEventListener("submit", evt => {
    const form = evt.target.closest("[data-form]");
    if (!form) return;
    evt.preventDefault();
    const kind = form.dataset.form;

    if (kind === "save-info") {
      const item = getItem(form.dataset.key);
      if (item) {
        item.title = form.querySelector('[name="title"]').value.trim() || item.title;
        item.author = form.querySelector('[name="author"]').value.trim();
        item.memo = form.querySelector('[name="memo"]').value.trim();
        item.tags = form
          .querySelector('[name="tags"]')
          .value.split(/[,，]/)
          .map(s => s.trim())
          .filter(Boolean);
      }
      state.overlay = null;
      showToast("已保存音视频信息");
    } else if (kind === "add-bilibili") {
      const key = "video:" + Date.now();
      state.items.unshift({
        key,
        id: Date.now(),
        kind: "video",
        title: "P1 · MP4 与 fMP4 Box 结构剖析",
        author: "Bilibili · 合集导入",
        venue: "Bilibili · BV1mT421k7zM",
        memo: "",
        tags: ["技术/音视频"],
        watchStatus: "unwatched",
        prevWatchStatus: "unwatched",
        durationMs: 1720000,
        lastPositionMs: 0,
        lastOpenTime: Date.now(),
        sourceKind: "plugin",
        sourceLabel: "Bilibili",
        syncedFromDesktop: false,
        coverGrad: "linear-gradient(135deg, #5c7d99 0%, #61795f 60%, #a38c4d 100%)",
        quality: "1080P",
        qualities: ["1080P 高清", "720P 流畅"],
        splitStream: true,
        cacheState: "downloading",
        cacheProgress: 20,
        cacheSizeLabel: "136 MB",
        sourceMissing: false,
        linkedProjects: [],
        canFetchCaptions: true,
        transcriptState: "ready",
        transcriptOrigin: "plugin-caption",
        chapters: [],
        speakers: {},
        transcriptSegments: [
          {
            id: 0,
            ts: 15000,
            text: "fMP4 将元数据拆为 moov 与多个 moof+mdat 片段，是 DASH 与 Bilibili 分离流的基础。",
          },
          {
            id: 1,
            ts: 68000,
            text: "无损合并只需读取两路样本描述与时间偏移，写入同一份 MP4 容器。",
          },
        ],
        activeNoteTabId: "tab-new-1",
        noteTabs: [{ id: "tab-new-1", title: "默认笔记", nodes: [] }],
      });
      state.overlay = null;
      state.activeKey = key;
      state.phonePage = "detail";
      startMuxDemo(getItem(key));
      showToast("已添加视频，正在自动缓存");
    } else if (kind === "add-xiaoyuzhou") {
      const key = "audio:" + Date.now();
      state.items.unshift({
        key,
        id: Date.now(),
        kind: "audio",
        title: "Vol.91 · 本地优先应用的多端架构实践",
        author: "产品沉思录",
        venue: "小宇宙 · Vol.91",
        memo: "",
        tags: ["播客"],
        watchStatus: "unwatched",
        prevWatchStatus: "unwatched",
        durationMs: 2778000,
        lastPositionMs: 0,
        lastOpenTime: Date.now(),
        sourceKind: "plugin",
        sourceLabel: "小宇宙",
        syncedFromDesktop: false,
        peaks: makePeaks(31, 48),
        sourceMissing: false,
        linkedProjects: [],
        canFetchCaptions: false,
        transcriptState: "none",
        transcriptOrigin: "none",
        chapters: [],
        speakers: {},
        transcriptSegments: [],
        activeNoteTabId: "tab-xyz-1",
        noteTabs: [{ id: "tab-xyz-1", title: "默认笔记", nodes: [] }],
      });
      state.overlay = null;
      state.activeKey = key;
      state.phonePage = "detail";
      showToast("已通过小宇宙 Picker 添加播客单集");
    }
  });

  const themeSel = document.getElementById("theme-family");
  const modeBtn = document.getElementById("theme-mode");
  const resetBtn = document.getElementById("btn-reset");

  if (themeSel) {
    themeSel.addEventListener("change", () => {
      document.documentElement.setAttribute("data-theme", themeSel.value);
    });
  }
  if (modeBtn) {
    modeBtn.addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-mode") || "light";
      const next = cur === "light" ? "dark" : "light";
      document.documentElement.setAttribute("data-mode", next);
      modeBtn.textContent = next === "light" ? "浅色" : "深色";
    });
  }
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      clearTimers();
      state = createState();
      showToast("已重置演示数据");
    });
  }

  render();
})();
