/* ── Tau 闪卡 P2 示例状态与真实感数据（无图片遮挡；AI 三工具单一职责） ── */
window.P2_DECKS = [
  { id: 1, path: "计算机基础 / 操作系统 / 内存管理" },
  { id: 2, path: "计算机基础 / 操作系统 / 进程同步" },
  { id: 3, path: "计算机基础 / 计算机网络" },
  { id: 4, path: "语言学习 / 英语学术表达" },
];

window.P2_INITIAL = function () {
  return {
    scene: "capture",
    // Scene 1: 划词制卡
    captureSurface: "editor", // editor | pdf | companion
    captureDeckId: 1,
    captureType: "cloze", // cloze | qa | reversible
    captureSavedCount: 0,

    // Scene 2: 块级回跳
    jumpSource: "note", // note | pdf | web
    jumpFlipped: true,
    jumpDrawerOpen: true,
    jumpedView: false,

    // Scene 3: 分组 Cloze + 双向 + TTS
    cardLabTab: "cloze", // cloze | reversible
    clozeMode: "grouped", // grouped | single
    activeClozeGroup: 1,
    burySiblings: true,
    clozeFlipped: false,
    revDirection: "forward", // forward | reverse
    revSyncBack: true,
    revFlipped: false,
    ttsPlaying: false,
    ttsRate: "1.0x",
    ttsAutoFront: true,
    ttsAutoBack: false,
    ttsEngine: "plugin", // plugin | system

    // Scene 4: AI 制卡可控化 + 去重
    aiDeckId: 1,
    aiGranularity: "standard", // concise | standard | deep
    aiTypes: ["qa", "cloze", "reversible"],
    aiDedupOn: true,
    aiCandidates: [
      {
        id: "g1",
        type: "分组填空",
        status: "new",
        similarity: 14,
        resolution: "add",
        prompt:
          "当 TLB 未命中但页表项有效位为 1 时，硬件只需 {{c1::遍历页表并回填 TLB}}，不会触发 {{c2::磁盘缺页中断}}。",
        source: "块 #4 · 《虚拟内存核心笔记》",
      },
      {
        id: "g2",
        type: "问答",
        status: "similar",
        similarity: 88,
        resolution: "skip", // skip | merge | add
        expanded: true,
        prompt: "TLB 缺失（TLB Miss）的完整处理流程是什么？",
        answer:
          "先查多级页表；若页表项有效则写入 TLB 并重执行指令；若有效位为 0 则陷入内核触发缺页异常。",
        existingCard: {
          id: 104,
          stability: "稳定度 19.4 天 · 已复习 7 次",
          prompt: "简述 TLB 缺失时的处理步骤。",
          answer: "CPU 访问内存中的页表获取物理地址，并把映射缓存回 TLB。",
        },
        source: "块 #4 · 《虚拟内存核心笔记》",
      },
      {
        id: "g3",
        type: "双向卡",
        status: "new",
        similarity: 22,
        resolution: "add",
        prompt: "ASID（Address Space Identifier）在 TLB 中的作用",
        answer: "标记页表项所属进程，使上下文切换时无需清空整个 TLB。",
        source: "块 #6 · 《虚拟内存核心笔记》",
      },
      {
        id: "g4",
        type: "判断",
        status: "duplicate",
        similarity: 96,
        resolution: "skip",
        expanded: false,
        prompt: "每次进程切换都必须刷新全部 TLB 条目。",
        answer: "错误（支持 ASID / PCID 的处理器可按进程隔离条目）。",
        existingCard: {
          id: 98,
          stability: "稳定度 42 天 · 成熟卡",
          prompt: "进程上下文切换时必须清空 TLB？（判断）",
          answer: "错误，现代 CPU 可借助 ASID 保留条目。",
        },
        source: "块 #6 · 《虚拟内存核心笔记》",
      },
    ],

    // Scene 5: 停靠式 AI 薄弱点诊断（三工具单一职责：query / prepare_practice / manage）
    diagToolsExpanded: false,
    diagDrillActive: false,
    diagManageStatus: "idle", // idle | pending | applied

    // Scene 6: 移动端对齐
    mobClozeRevealed: false,
    mobTtsPlaying: false,
    mobDedupMode: "merge", // skip | merge | add
  };
};

window.P2_BANNERS = {
  capture: {
    text: "<strong>① 划词即制卡</strong>：切换「编辑器 / PDF 划线 / 浏览器伴读」，选中文字原地生成挖空、问答或双向卡，自动记录块号或 PDF 标注锚点。",
    chips: ["复用 FloatToolbar", "EntityLocation { block }", "零原生 <select>"],
  },
  jumpback: {
    text: "<strong>① 块级回跳与原处对照</strong>：真实 <code>ReviewSession</code> 纸面，翻面先在右侧非模态抽屉看前后语境，点「跳回原处」直达原文块或 PDF 标注并可一键返回复习队列。",
    chips: ["openEntity / openMaterial", "复习队列保活", "非模态 ReferenceDrawer"],
  },
  cloze: {
    text: "<strong>② 分组 Cloze · 双向卡 · TTS</strong>：同一来源拆出多张独立排期子卡，复习一张自动当日搁置同源卡；点击朗读或按 <b>R</b> 体验 Tau 原生 TTS。",
    chips: ["c1/c2/c3 分组", "siblingGroupId", "复用 P1 buriedUntil", "快捷键 R 朗读"],
  },
  aigen: {
    text: "<strong>③ AI 制卡可控化 + 已有卡组去重</strong>：配置粒度与题型；对 88% 相似卡展开原卡对照，支持「合并补充（保留 FSRS 进度）」。",
    chips: ["词面+语义双重去重", "保留原卡稳定度", "自定义 Select"],
  },
  aidiag: {
    text: "<strong>③ 停靠式 AI 薄弱点诊断（三工具职责专一）</strong>：<code>flashcard_query(diagnosis)</code> 只查数据，<code>flashcard_prepare_practice</code> 只建专练卡片，<code>flashcard_manage</code> 唯一负责写卡并走统一审批。",
    chips: ["RightChatPanel 并排停靠", "零双轨写入", "ToolCard 渲染器"],
  },
  mobile: {
    text: "<strong>移动端 P2 对齐</strong>：1:1 还原 3D 堆叠纸卡（分组 Cloze + TTS + PDF 回跳）、半透明遮罩 AI 去重 BottomSheet，以及统计页 AI 薄弱诊断入口。",
    chips: ["3D 堆叠纸卡", "四色实底评分", "零原生 <select>"],
  },
};

window.P2_RAIL = function (active) {
  const items = [
    ["cards", "▤", "卡片笔记"],
    ["pdf", "📄", "PDF 精读"],
    ["board", "◇", "白板"],
    ["flashcards", "✦", "闪卡复习", "42"],
    ["walk", "◐", "漫步"],
  ];
  return `
    <aside class="rail" aria-label="Tau 侧边导航">
      <div class="dots"><i></i><i></i><i></i></div>
      ${items
        .map(
          ([k, icon, title, badge]) =>
            `<div class="rail-btn ${active === k ? "on" : ""}" title="${title}">
              ${icon}${badge ? `<span class="rail-badge tnum">${badge}</span>` : ""}
            </div>`
        )
        .join("")}
    </aside>`;
};

window.P2_DECK_SELECT = function (id, selectedId) {
  const cur = window.P2_DECKS.find(d => d.id === selectedId) || window.P2_DECKS[0];
  return `
    <div class="tau-select" data-select-id="${id}" style="width:100%">
      <button type="button" class="tau-select-trigger" aria-expanded="false">
        <span class="trunc">${cur.path}</span>
        <span style="color:var(--tau-ink-3);font-size:10px">▾</span>
      </button>
      <div class="tau-select-menu">
        ${window.P2_DECKS.map(
          d =>
            `<button type="button" class="tau-select-opt ${d.id === selectedId ? "on" : ""}" data-select-opt="${d.id}">
              <span class="trunc">${d.path}</span>${d.id === selectedId ? "<span>✓</span>" : ""}
            </button>`
        ).join("")}
      </div>
    </div>`;
};
