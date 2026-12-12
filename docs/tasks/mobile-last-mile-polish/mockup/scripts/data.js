/* 贴近真实业务的演示数据与辅助函数 */
window.MockData = (function () {
  var TAG_TONES = {
    产品: "tag-tone-1",
    架构: "tag-tone-2",
    阅读: "tag-tone-3",
    效率: "tag-tone-4",
    写作: "tag-tone-5",
  };

  function toneOf(tag) {
    var root = String(tag || "").split("/")[0];
    return TAG_TONES[root] || "tag-tone-2";
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function initialCards() {
    return [
      {
        id: 101,
        isTop: true,
        title: "把「输出」做成和「输入」一样顺手",
        excerpt:
          "移动端刚补齐了系统分享收入和小组件速记，但如果发给朋友时只能复制纯文本，整个知识闭环在最后一步是断的。",
        tags: ["产品/移动端", "写作"],
        createdAt: 1733904000,
        updatedAt: 1733986800,
        timeLabel: "今天 09:12",
        createdLabel: "昨天 10:00",
        words: 428,
        links: 6,
      },
      {
        id: 102,
        isTop: false,
        title: "卡片置顶不该破坏暖纸列表的克制感",
        excerpt:
          "列表项常态零占位，不在每张卡片右侧堆按钮；置顶状态用一颗轻柔的陶土橙微标提示，长按或详情菜单触发切换。",
        tags: ["产品/设计语言"],
        createdAt: 1733983200,
        updatedAt: 1733983200,
        timeLabel: "今天 08:15",
        createdLabel: "今天 08:15",
        words: 215,
        links: 2,
      },
      {
        id: 103,
        isTop: false,
        title: "《深度工作》读后：为浅层事务设明确边界",
        excerpt:
          "真正消耗注意力的不是某一次大任务，而是碎片化的切换成本。把待办拆到可绑定 25 分钟番茄的粒度后，启动阻力明显下降。",
        tags: ["阅读/方法论", "效率"],
        createdAt: 1733817600,
        updatedAt: 1733965000,
        timeLabel: "昨天 21:40",
        createdLabel: "3 天前",
        words: 892,
        links: 9,
      },
      {
        id: 104,
        isTop: false,
        title: "SQLite 高水位编号与跨端身份边界备忘",
        excerpt:
          "本机自增整数仅作库内寻址；跨端匹配依赖 sourceId + stable UUID，删除后不复用旧号，避免脉络和引用串台。",
        tags: ["架构/存储"],
        createdAt: 1733731200,
        updatedAt: 1733899000,
        timeLabel: "12月10日",
        createdLabel: "4 天前",
        words: 640,
        links: 5,
      },
      {
        id: 105,
        isTop: false,
        title: "周会前 5 分钟清单",
        excerpt: "确认本周发布边界、核对 iOS 非满血版裁剪项、收尾文档检查。",
        tags: ["效率"],
        createdAt: 1733979000,
        updatedAt: 1733979000,
        timeLabel: "今天 07:30",
        createdLabel: "今天 07:30",
        words: 96,
        links: 1,
      },
    ];
  }

  var SHARE_ARTICLE = {
    id: 42,
    title: "移动端高频闭环设计备忘",
    date: "2026-12-12",
    words: 618,
    tags: ["产品/移动端", "写作"],
    bodyParagraphs: [
      "手机端不是桌面端的缩略镜像，它承接的是通勤、午休、睡前这些离开电脑的碎片时刻。",
      "把收集、复习、专注和对外分享这几条高频动线打通后，哪怕只用手机打开两分钟，也能完成一次完整的输入或输出。",
    ],
    quote: "克制不是少做能力，而是把常用动线放在伸手就够得到的地方，把低频设置安静收好。",
    bullets: [
      "本地即用：复制 Markdown、导出 .md 系统分享、生成暖纸长图",
      "线上快照：单篇发布到 share.taunote.app，编辑原文不自动改动线上版",
    ],
    markdownRaw:
      "# 移动端高频闭环设计备忘\n\n" +
      "手机端不是桌面端的缩略镜像，它承接的是通勤、午休、睡前这些离开电脑的碎片时刻。\n\n" +
      "> 克制不是少做能力，而是把常用动线放在伸手就够得到的地方，把低频设置安静收好。\n\n" +
      "- 本地即用：复制 Markdown、导出 `.md` 系统分享、生成暖纸长图\n" +
      "- 线上快照：单篇发布到 `share.taunote.app`，编辑原文不自动改动线上版",
    quotaUsedBytes: 2.8, // MB
    quotaTotalBytes: 10.0,
    estimatedDeltaKB: 184,
    hostedImagesCount: 1,
  };

  var POMODORO_PRESETS = [
    {
      id: 1,
      name: "深度专注",
      mode: "countdown",
      minutes: 25,
      cycle: "4 轮 · 休 5 分",
      tone: "tone-accent",
    },
    { id: 2, name: "长时阅读", mode: "countdown", minutes: 45, cycle: "单次", tone: "tone-2" },
    { id: 3, name: "快速推进", mode: "countdown", minutes: 15, cycle: "单次", tone: "tone-1" },
    { id: 4, name: "自由正计时", mode: "countup", minutes: 0, cycle: "不限时长", tone: "tone-3" },
  ];

  var POMODORO_BIND_CANDIDATES = {
    events: [
      {
        kind: "event",
        id: 301,
        title: "评审移动端最后一公里设计稿",
        time: "10:00 – 11:00",
        calendar: "工作",
        color: "var(--tau-tag-2)",
      },
      {
        kind: "event",
        id: 302,
        title: "整理本周读书摘录",
        time: "20:30 – 21:30",
        calendar: "个人",
        color: "var(--tau-tag-1)",
      },
    ],
    todos: [
      {
        kind: "todo",
        id: 201,
        title: "补齐移动端分享导出与卡片排序交互稿",
        group: "移动端 0.12",
        due: "今天 18:00",
        priority: "high",
        focusCount: 1,
        focusMin: 25,
      },
      {
        kind: "todo",
        id: 202,
        title: "核对番茄钟绑定待办 Rust 接口字段",
        group: "移动端 0.12",
        due: "明天",
        priority: "medium",
        focusCount: 0,
        focusMin: 0,
      },
      {
        kind: "todo",
        id: 203,
        title: "整理《深度工作》第 4 章闪卡",
        group: "阅读计划",
        due: "",
        priority: "none",
        focusCount: 2,
        focusMin: 50,
      },
    ],
  };

  var CONTEXT_DATA = {
    selfTitle: "把「输出」做成和「输入」一样顺手",
    selfMeta: "卡片 · 428 字",
    aiSummary:
      "梳理了移动端分享导出、长图生成与单篇公开快照的交互收口方案，确保与桌面端保持统一契约。",
    sources: [
      {
        id: "chat-901",
        kind: "chat-session",
        kindLabel: "对话",
        title: "移动端补强方向：完善已有能力 vs 迁移桌面功能",
        meta: "主对话 · 今天 08:25",
        scope: "main-chat",
        missing: false,
      },
      {
        id: "pdf-ann-55",
        kind: "pdf-annotation",
        kindLabel: "PDF 标注",
        title: "Designing Mobile Workflows · 第 42 页高亮",
        meta: "桌面端电子书标注",
        excerpt: "“移动端的输入与输出如果不对称，工具很容易退化为只进不出的临时便签箱。”",
        location: "P.42 · 第二章 移动闭环",
        missing: false,
      },
    ],
    links: [
      {
        id: "art-42",
        kind: "article",
        kindLabel: "文章",
        title: "移动端高频闭环设计备忘",
        inlineOnly: false,
      },
      {
        id: "diary-88",
        kind: "diary-moment",
        kindLabel: "日记",
        title: "今天把手机端分享和导出动线走了一遍，顺手多了",
        date: "2026-12-12",
        momentTime: "08:42",
        inlineOnly: true,
      },
    ],
    backlinks: [
      {
        id: "proj-doc-19",
        kind: "project-item",
        kindLabel: "项目文档",
        title: "Tau 0.12 移动端规划",
        before: "本批聚焦高频闭环，优先落实 ",
        label: "把「输出」做成和「输入」一样顺手",
        after: " 里提到的 Markdown 与长图导出。",
      },
    ],
    derived: [
      {
        id: "fc-701",
        kind: "flashcard",
        kindLabel: "闪卡",
        deckId: 9,
        deckName: "产品设计原则",
        title: "移动端详情页新增多类导出能力时，为何要收口进二级 Sheet？",
        clozeFront:
          "移动端详情页新增多类导出能力时，应将其收口进统一的二级 Sheet，以避免拉长原有 {{c1::⋯ 操作菜单}} 并保持每屏至多 {{c2::一枚}} 主实心按钮。",
        answer: "收口进「分享与导出」BottomSheet，既保留快捷入口，又避免主菜单过长和主按钮竞争。",
        missing: false,
      },
      {
        id: "web-clip-12",
        kind: "web-clip",
        kindLabel: "剪藏",
        title: "Local-first Mobile UX Patterns",
        excerpt: "强调离线即用与明确回执：本地导出不依赖网络，云端分享明示快照语义与空间额度。",
        url: "https://example.com/local-first-mobile-ux",
        missing: false,
      },
      {
        id: "card-deleted-9",
        kind: "card",
        kindLabel: "卡片",
        title: "旧版导出草稿（已删除）",
        missing: true,
      },
    ],
    usages: [
      {
        id: "todo-201",
        kind: "todo",
        kindLabel: "待办",
        title: "补齐移动端分享导出与卡片排序交互稿",
        completed: false,
      },
      {
        id: "evt-301",
        kind: "calendar-event",
        kindLabel: "日程",
        title: "评审移动端最后一公里设计稿",
        meta: "今天 10:00 – 11:00",
        completed: false,
      },
    ],
  };

  return {
    toneOf: toneOf,
    esc: esc,
    initialCards: initialCards,
    SHARE_ARTICLE: SHARE_ARTICLE,
    POMODORO_PRESETS: POMODORO_PRESETS,
    POMODORO_BIND_CANDIDATES: POMODORO_BIND_CANDIDATES,
    CONTEXT_DATA: CONTEXT_DATA,
  };
})();
