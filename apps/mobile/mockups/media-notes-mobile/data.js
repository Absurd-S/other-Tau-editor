/* 移动端音视频笔记管理 · 真实感业务数据
 * - 每篇笔记 Tab 对应一份完整的富文本文档（contents.id，与桌面端 Slate 编辑器统一）
 * - 完整包含桌面端同步数据（转写、章节、说话人、多笔记、视频截帧）与插件 Picker 演示数据
 */
window.MediaMockData = (function () {
  function fmtMs(ms) {
    if (!ms || ms < 0) return "00:00";
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function statusLabel(status, kind) {
    const isAudio = kind === "audio";
    if (status === "unwatched") return isAudio ? "未听" : "未看";
    if (status === "watching") return isAudio ? "在听" : "在看";
    if (status === "done") return isAudio ? "已听完" : "已看完";
    return "已归档";
  }

  function makePeaks(seed, len = 46) {
    const out = [];
    let x = seed;
    for (let i = 0; i < len; i++) {
      x = (x * 1664525 + 1013904223) % 4294967296;
      const base = (x % 100) / 100;
      const phrase = Math.sin(i * 0.42 + seed) * 0.35 + 0.55;
      const pause = i % 11 === 5 ? 0.16 : 1;
      const val = Math.max(0.12, Math.min(0.98, (base * 0.55 + phrase * 0.45) * pause));
      out.push(Number(val.toFixed(2)));
    }
    return out;
  }

  function countItemNotes(item) {
    return (item.noteTabs || []).length;
  }

  function collectNoteMarkers(item) {
    const out = [];
    for (const tab of item.noteTabs || []) {
      for (const n of tab.nodes || []) {
        if (typeof n.ts === "number") out.push(n.ts);
      }
    }
    return out;
  }

  function createInitialItems() {
    return [
      {
        key: "video:101",
        id: 101,
        kind: "video",
        title: "Rust 异步运行时底层剖析：Tokio 调度器与 Waker 机制",
        author: "Jon Gjengset · 译制",
        venue: "Bilibili · BV1xK4y1T7pQ",
        memo: "桌面端已完成转写、章节划分与截帧笔记，同步到移动端继续编辑。",
        tags: ["技术/Rust", "系统/异步"],
        watchStatus: "watching",
        prevWatchStatus: "watching",
        durationMs: 2680 * 1000,
        lastPositionMs: 1138 * 1000,
        lastOpenTime: Date.now() - 1000 * 60 * 12,
        sourceKind: "plugin",
        sourceLabel: "Bilibili",
        syncedFromDesktop: true,
        coverGrad: "linear-gradient(135deg, #4b5d67 0%, #7d5a50 55%, #b4846c 100%)",
        quality: "1080P",
        qualities: ["1080P 高清", "720P 流畅", "480P 省流"],
        splitStream: true,
        cacheState: "ready",
        cacheProgress: 100,
        cacheSizeLabel: "184 MB",
        sourceMissing: false,
        linkedProjects: [{ id: 12, title: "移动端架构演进" }],
        canFetchCaptions: true,
        transcriptState: "ready",
        transcriptOrigin: "desktop-asr",
        chapters: [
          { start: 0, title: "01 · Future 与 Poll 状态机" },
          { start: 960000, title: "02 · 工作窃取调度与 Waker" },
          { start: 1820000, title: "03 · 移动端阻塞任务隔离" },
        ],
        speakers: {
          S1: { name: "主讲 Jon", tone: "tag-2" },
          S2: { name: "观众提问", tone: "tag-3" },
        },
        transcriptSegments: [
          {
            id: 0,
            ts: 620000,
            speaker: "S1",
            text: "当 Future 返回 Poll::Pending 时，执行器并不会忙等，而是把当前任务的 Waker 交给底层反应器。",
          },
          {
            id: 1,
            ts: 1085000,
            speaker: "S1",
            text: "工作窃取队列保证了多线程吞吐，但在移动端大小核上要控制 worker 数量避免频繁核间迁移。",
          },
          {
            id: 2,
            ts: 1138000,
            speaker: "S1",
            quoted: true,
            text: "如果要在 Tauri Rust 线程里做音视频封装，应该放到 spawn_blocking 避免阻塞 async worker。",
          },
          {
            id: 3,
            ts: 1176000,
            speaker: "S2",
            text: "那在手机上做无损重封装（remux）需要打包 FFmpeg 吗？会不会让包体变大？",
          },
          {
            id: 4,
            ts: 1205000,
            speaker: "S1",
            text: "纯容器重封装只需要解析 moov 和 mdat，用零依赖纯 Rust 库就能完成，完全不需要携带编解码器。",
          },
          {
            id: 5,
            ts: 1860000,
            speaker: "S1",
            text: "把阻塞 IO 与容器重写放到独立线程池，并通过 Channel 向 WebView 推送阶段进度。",
          },
        ],
        activeNoteTabId: "tab-101-1",
        noteTabs: [
          {
            id: "tab-101-1",
            title: "核心笔记",
            nodes: [
              { type: "h2", text: "一、Waker 与零忙等唤醒" },
              {
                type: "p",
                ts: 620000,
                text: "Waker 本质是带虚表的引用计数指针，唤醒成本极低；避免在热路径里频繁 clone，移动端尤其要注意减少堆分配。",
              },
              {
                type: "shot",
                ts: 645000,
                label: "桌面同步截帧 · Tokio Work-Stealing Queue 结构图",
                grad: "linear-gradient(135deg, #3c4d57 0%, #6d5549 100%)",
              },
              { type: "h2", text: "二、移动端 Rust 封装线程隔离" },
              {
                type: "quote",
                ts: 1138000,
                text: "如果要在 Tauri Rust 线程里做音视频封装，应该放到 spawn_blocking 避免阻塞 async worker。",
              },
              {
                type: "p",
                ts: 1205000,
                text: "Bilibili DASH 分离流无损合流采用 shiguredo_mp4，放到独立阻塞线程池并通过 Channel 向 WebView 推进度。",
              },
            ],
          },
          {
            id: "tab-101-2",
            title: "移动端落地清单",
            nodes: [
              { type: "h2", text: "一期任务拆解" },
              {
                type: "p",
                ts: 1205000,
                text: "1. 接入 shiguredo_mp4 完成 B站 video.m4s + audio.m4s 无损封装 MP4。",
              },
              {
                type: "p",
                text: "2. 移动端插件宿主补齐 context.video / context.audio 注册，直接复用现有插件 Picker。",
              },
            ],
          },
        ],
      },
      {
        key: "audio:201",
        id: 201,
        kind: "audio",
        title: "小宇宙 · 独立开发者的产品节奏、设计边界与暖纸美学",
        author: "产品沉思录",
        venue: "小宇宙 · Vol.84",
        memo: "桌面端已完成双人说话人转写与章节划分，通勤路上手机直接听波形并继续编辑笔记。",
        tags: ["产品/设计", "播客"],
        watchStatus: "watching",
        prevWatchStatus: "watching",
        durationMs: 3140 * 1000,
        lastPositionMs: 1315 * 1000,
        lastOpenTime: Date.now() - 1000 * 60 * 40,
        sourceKind: "plugin",
        sourceLabel: "小宇宙",
        syncedFromDesktop: true,
        peaks: makePeaks(19, 48),
        sourceMissing: false,
        linkedProjects: [{ id: 8, title: "视觉语言手册" }],
        canFetchCaptions: false,
        transcriptState: "ready",
        transcriptOrigin: "desktop-asr",
        chapters: [
          { start: 0, title: "01 · 为什么不照搬桌面工具栏" },
          { start: 1200000, title: "02 · 暖纸语言与真实数据" },
        ],
        speakers: {
          S1: { name: "主播林夕", tone: "tag-1" },
          S2: { name: "嘉宾陈默", tone: "tag-4" },
        },
        transcriptSegments: [
          {
            id: 0,
            ts: 845000,
            speaker: "S1",
            quoted: true,
            text: "手机端不要把桌面端所有工具栏塞进来：不提供的能力直接隐藏，不要做一排置灰按钮。",
          },
          {
            id: 1,
            ts: 1240000,
            speaker: "S2",
            text: "更重要的是两端数据要完整互通——在电脑上转写好的长播客，出门用手机打开应该立刻能看说话人和章节。",
          },
          {
            id: 2,
            ts: 1315000,
            speaker: "S2",
            quoted: true,
            text: "音频卡片宁可多给一行高度展示真实波形，辨识度比省几十像素重要得多。",
          },
          {
            id: 3,
            ts: 1410000,
            speaker: "S1",
            text: "笔记正文两端统一用同一套富文本编辑器，不要在手机上退化成聊天式一条条卡片。",
          },
        ],
        activeNoteTabId: "tab-201-1",
        noteTabs: [
          {
            id: "tab-201-1",
            title: "收听摘记",
            nodes: [
              { type: "h2", text: "移动端克制与统一" },
              {
                type: "quote",
                ts: 845000,
                text: "手机端不要把桌面端所有工具栏塞进来：不提供的能力直接隐藏，不要做一排置灰按钮。",
              },
              {
                type: "p",
                ts: 1315000,
                text: "两端共用 Slate 富文本编辑器与 contents.id 正文，时间点作为行内节点嵌入段落里，随时可点跳回波形位置。",
              },
            ],
          },
        ],
      },
      {
        key: "video:103",
        id: 103,
        kind: "video",
        title: "深入理解 B+Tree 与 WAL 日志恢复（合集 P1）",
        author: "CMU 15-445 · 中字",
        venue: "Bilibili · BV19z4y1N7sA",
        memo: "在手机上通过 Bilibili 插件 Picker 添加，尚未在桌面转录，可直接拉取 B站 CC 字幕。",
        tags: ["技术/数据库"],
        watchStatus: "unwatched",
        prevWatchStatus: "unwatched",
        durationMs: 3620 * 1000,
        lastPositionMs: 0,
        lastOpenTime: Date.now() - 1000 * 60 * 90,
        sourceKind: "plugin",
        sourceLabel: "Bilibili",
        syncedFromDesktop: false,
        coverGrad: "linear-gradient(135deg, #60745d 0%, #7d8f69 52%, #a89f78 100%)",
        quality: "720P",
        qualities: ["1080P 高清", "720P 流畅"],
        splitStream: true,
        cacheState: "downloading",
        cacheProgress: 24,
        cacheSizeLabel: "240 MB",
        sourceMissing: false,
        linkedProjects: [],
        canFetchCaptions: true,
        transcriptState: "unfetched",
        transcriptOrigin: "none",
        chapters: [],
        speakers: {},
        transcriptSegments: [
          { id: 0, ts: 12000, text: "欢迎来到数据库系统导论，今天我们从磁盘页与缓冲池管理说起。" },
          {
            id: 1,
            ts: 46000,
            text: "WAL 的核心约束很简单：任何脏页刷盘前，对应日志记录必须先落盘。",
          },
          {
            id: 2,
            ts: 92000,
            text: "在移动端突然被系统杀进程时，WAL 能确保 SQLite 重启后状态完整一致。",
          },
          {
            id: 3,
            ts: 148000,
            text: "接下来我们看检查点（Checkpoint）如何控制恢复时间与 WAL 文件体积。",
          },
        ],
        activeNoteTabId: "tab-103-1",
        noteTabs: [
          {
            id: "tab-103-1",
            title: "默认笔记",
            nodes: [],
          },
        ],
      },
      {
        key: "audio:202",
        id: 202,
        kind: "audio",
        title: "产品周会录音：移动端音视频能力与插件适配评审",
        author: "本机录音",
        venue: "本机录音 · M4A",
        memo: "手机直接录音并同步记录会议纪要，后续同步回桌面可按需转录。",
        tags: ["工作/会议", "技术/Rust"],
        watchStatus: "watching",
        prevWatchStatus: "watching",
        durationMs: 1185 * 1000,
        lastPositionMs: 420 * 1000,
        lastOpenTime: Date.now() - 1000 * 60 * 180,
        sourceKind: "recording",
        sourceLabel: "录音",
        syncedFromDesktop: false,
        peaks: makePeaks(42, 48),
        sourceMissing: false,
        linkedProjects: [{ id: 12, title: "移动端架构演进" }],
        canFetchCaptions: false,
        transcriptState: "none",
        transcriptOrigin: "none",
        chapters: [],
        speakers: {},
        transcriptSegments: [],
        activeNoteTabId: "tab-202-1",
        noteTabs: [
          {
            id: "tab-202-1",
            title: "会议纪要",
            nodes: [
              { type: "h2", text: "已确认结论" },
              {
                type: "p",
                ts: 140000,
                text: "B站 DASH 音视频合流用纯 Rust shiguredo_mp4；音频合并能力留给播客插件，录音保持单段直录。",
              },
              {
                type: "p",
                ts: 415000,
                text: "插件 Picker 由移动端宿主统一挂载（md 走底部 Sheet / 居中卡，lg 走高 Sheet / 宽卡），大部分插件零改 UI。",
              },
            ],
          },
        ],
      },
      {
        key: "audio:203",
        id: 203,
        kind: "audio",
        title: "桌面端同步录音：用户访谈实录 #07（音频待按需拉取）",
        author: "桌面端同步",
        venue: "本地音频 · M4A · 数据库已全量同步",
        memo: "桌面端转写、说话人与笔记均已同步到位，仅原音频文件按需拉取，不阻塞阅读。",
        tags: ["产品/调研"],
        watchStatus: "unwatched",
        prevWatchStatus: "unwatched",
        durationMs: 1890 * 1000,
        lastPositionMs: 0,
        lastOpenTime: Date.now() - 1000 * 60 * 60 * 12,
        sourceKind: "local",
        sourceLabel: "M4A",
        syncedFromDesktop: true,
        peaks: makePeaks(88, 48),
        sourceMissing: true,
        linkedProjects: [{ id: 8, title: "视觉语言手册" }],
        canFetchCaptions: false,
        transcriptState: "ready",
        transcriptOrigin: "desktop-asr",
        chapters: [{ start: 0, title: "01 · 跨端同步与通勤阅读体验" }],
        speakers: {
          S1: { name: "访谈者", tone: "tag-2" },
          S2: { name: "重度用户 A", tone: "tag-5" },
        },
        transcriptSegments: [
          {
            id: 0,
            ts: 280000,
            speaker: "S1",
            text: "平时你在电脑上整理完视频和播客，出门用手机的时候最常用什么功能？",
          },
          {
            id: 1,
            ts: 320000,
            speaker: "S2",
            quoted: true,
            text: "主要是在地铁里翻电脑上已经转写好的文稿和截图笔记，偶尔补几段想法，不想等大文件全部下完才能看。",
          },
        ],
        activeNoteTabId: "tab-203-1",
        noteTabs: [
          {
            id: "tab-203-1",
            title: "访谈要点",
            nodes: [
              {
                type: "quote",
                ts: 320000,
                text: "主要是在地铁里翻电脑上已经转写好的文稿和截图笔记，偶尔补几段想法，不想等大文件全部下完才能看。",
              },
              {
                type: "p",
                text: "原文件未拉取时，下方同步下来的转写稿与富文本笔记依然 100% 可读可继续编辑。",
              },
            ],
          },
        ],
      },
    ];
  }

  function buildTagTree(items) {
    const root = new Map();
    const ensure = (path, seen) => {
      const parts = path.split("/").filter(Boolean);
      let cur = root;
      let acc = "";
      for (const seg of parts) {
        acc = acc ? `${acc}/${seg}` : seg;
        let node = cur.get(seg);
        if (!node) {
          node = { name: seg, path: acc, count: 0, children: new Map() };
          cur.set(seg, node);
        }
        if (!seen.has(acc)) {
          node.count += 1;
          seen.add(acc);
        }
        cur = node.children;
      }
    };
    for (const item of items) {
      if (item.watchStatus === "archived") continue;
      const seen = new Set();
      for (const t of item.tags) ensure(t, seen);
    }
    const freeze = map =>
      Array.from(map.values())
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
        .map(n => ({ name: n.name, path: n.path, count: n.count, children: freeze(n.children) }));
    return freeze(root);
  }

  return {
    fmtMs,
    statusLabel,
    makePeaks,
    countItemNotes,
    collectNoteMarkers,
    createInitialItems,
    buildTagTree,
  };
})();
