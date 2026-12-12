/* 三场景演示数据与元数据（含多段长文样本，方便测试长文阅读与滑动手感） */
(function (global) {
  var SCENES = [
    {
      id: "walk",
      label: "1. 漫步滑动与首页轻回顾",
      brief:
        "<strong>整屏一张暖纸（零底栏）：</strong>状态栏与正文融为一体，顶栏极淡且<strong>轻点纸面即可隐藏</strong>；按住纸面可左右/上下整页翻动，平板按单纸书页居中（不设第二侧栏）。",
      substates: [
        { id: "walk-h", label: "漫步 · 左右翻页（推荐）" },
        { id: "walk-v", label: "漫步 · 上下刷页（对比）" },
        { id: "home", label: "首页轻入口" },
        { id: "prefs", label: "漫步偏好 Sheet" },
      ],
    },
    {
      id: "public-share",
      label: "2. 公开分享管理页",
      brief:
        "<strong>顶部克制精简：</strong>配对请求收为单行提醒条（点击弹审批浮层），空间明细一行直出无需框按钮，仅留一条「已授权设备 ›」原生分组行；平板自动双列列表与居中浮层。",
      substates: [
        { id: "settings", label: "我的页入口" },
        { id: "manage", label: "管理主页（含配对）" },
        { id: "devices", label: "设备管理 Sheet" },
        { id: "offline", label: "离线只读态" },
      ],
    },
    {
      id: "batch",
      label: "3. 卡片 & 文章批量整理",
      brief:
        "<strong>重做三态标签浮层 + 平板两列：</strong>标签浮层改为对齐 ContentTagTreeSheet 的暖纸分组列表（每标签仅一行，支持全选/半选/移除三态与即搜即建）；平板自动双列网格 + 居中批量浮岛。",
      substates: [
        { id: "cards-idle", label: "卡片库常态（零占位）" },
        { id: "cards-select", label: "卡片多选态" },
        { id: "batch-tags", label: "批量标签 Sheet（重做）" },
        { id: "articles-select", label: "文章库多选态" },
      ],
    },
  ];

  var KIND_META = {
    card: { label: "卡片", icon: "stack", tone: "tone-2" },
    article: { label: "文章", icon: "fileText", tone: "tone-accent" },
    "diary-moment": { label: "日记", icon: "bookOpen", tone: "tone-1" },
    "project-item": { label: "项目文档", icon: "folder", tone: "tone-3" },
    "pdf-annotation": { label: "PDF 批注", icon: "highlighter", tone: "tone-4" },
  };

  var TAG_TONE = {
    产品: 1,
    效率: 4,
    架构: 2,
    设计: 5,
    阅读: 3,
    回顾: 1,
  };

  function getTagTone(tag) {
    return TAG_TONE[tag] || (tag.charCodeAt(0) % 5) + 1;
  }

  function createInitialState() {
    var walkItems = {
      "article:201": {
        key: "article:201",
        kind: "article",
        title: "为什么离线优先的知识库值得多写一层同步协议",
        createdAt: "2026年10月31日",
        onThisDay: false,
        staleDays: 42,
        pinned: true,
        muted: false,
        words: 2480,
        readMins: 6,
        isLong: true,
        tags: ["架构", "产品"],
        firstLine:
          "在地铁和飞机上仍能零延迟打开十万字笔记，本质上是把「本地 SQLite」当作唯一事实源。",
        paragraphs: [
          "在地铁和飞机上仍能零延迟打开十万字笔记，本质上是把「本地 SQLite」当作唯一事实源，云端只负责安全同步与单篇快照分发。",
          "许多笔记软件把「随时在线」当成默认前提，结果在弱网环境里每次点开旧文章都要等转圈。知识沉淀恰恰最常发生在通勤、候机、睡前这些网络并不稳定的碎片时刻。",
          "本地优先并不意味着放弃多端协作：正文按 CRDT / Yjs 基线增量合并，结构化元数据沿统一 Schema 版本同步，公开分享则只把已定稿的一份只读快照推到边缘节点。",
          "长文在移动端「漫步」场景里更需要清晰边界——横滑模式允许在卡内顺手上下滚读前几段判断是否值得深读，真正需要标注、改写或查双链时再一键切入原文精读页。",
          "（此处为 2,480 字长文节选，左右翻页模式可继续上下滚动试读，随时左滑翻到下一页；点文末「继续精读全文」或右上角「⋯」可进入完整精读。）",
        ],
        neighbors: [
          {
            key: "card:101",
            kind: "card",
            title: "暖纸界面的克制原则：让信息呼吸，而不是塞满瓷砖",
            reasonType: "link",
            reasonText: "双向链接 · 互相关联",
          },
          {
            key: "pdf-annotation:501",
            kind: "pdf-annotation",
            title: "Designing Data-Intensive Applications · 第 5 章摘录",
            reasonType: "tag",
            reasonText: "共同标签 #架构",
          },
          {
            key: "project-item:401",
            kind: "project-item",
            title: "移动端高频闭环验收清单（2026 Q4）",
            reasonType: "tag",
            reasonText: "共同标签 #产品",
          },
        ],
      },
      "card:101": {
        key: "card:101",
        kind: "card",
        title: "暖纸界面的克制原则：让信息呼吸，而不是塞满瓷砖",
        createdAt: "2025年12月12日",
        onThisDay: true,
        staleDays: 365,
        pinned: true,
        muted: false,
        words: 196,
        readMins: 1,
        isLong: false,
        tags: ["设计", "产品"],
        firstLine:
          "好的个人知识工具应该像一本常翻的纸质手账，克制的留白比密密麻麻的数据徽章更耐看。",
        paragraphs: [
          "好的个人知识工具应该像一本常翻的纸质手账，克制的留白比密密麻麻的数据徽章更耐看。",
          "每屏至多放一枚实心主操作按钮，次要动作退回柔和底色或动作表；当页面没有任何紧急操作时，让内容本身占满视线。",
        ],
        neighbors: [
          {
            key: "article:201",
            kind: "article",
            title: "为什么离线优先的知识库值得多写一层同步协议",
            reasonType: "link",
            reasonText: "双向链接 · 互相关联",
          },
          {
            key: "card:102",
            kind: "card",
            title: "把「输出」做成和「输入」一样顺手",
            reasonType: "tag",
            reasonText: "共同标签 #设计",
          },
        ],
      },
      "pdf-annotation:501": {
        key: "pdf-annotation:501",
        kind: "pdf-annotation",
        title: "Designing Data-Intensive Applications · 第 5 章摘录",
        createdAt: "2026年09月18日",
        onThisDay: false,
        staleDays: 85,
        pinned: false,
        muted: false,
        words: 310,
        readMins: 1,
        isLong: false,
        tags: ["架构", "阅读"],
        firstLine: "冲突解决最稳妥的策略不是试图猜用户意图，而是先保留清晰边界再给可预测合并。",
        pdfQuote:
          "Conflict resolution is not merely a technical problem; it defines what guarantees an application can honestly promise to its users.",
        paragraphs: [
          "笔记：把复杂表结构收口为清晰的版本号与独立快照表后，移动端几乎不需要感知同步冲突细节。",
        ],
        neighbors: [
          {
            key: "article:201",
            kind: "article",
            title: "为什么离线优先的知识库值得多写一层同步协议",
            reasonType: "tag",
            reasonText: "共同标签 #架构",
          },
        ],
      },
      "diary-moment:301": {
        key: "diary-moment:301",
        kind: "diary-moment",
        title: "2026年10月04日 · 秋夜散步随记",
        createdAt: "2026年10月04日",
        onThisDay: false,
        staleDays: 69,
        pinned: false,
        muted: false,
        words: 158,
        readMins: 1,
        isLong: false,
        tags: ["回顾"],
        firstLine: "晚饭后沿着河边走了四十分钟，没带耳机，反而把困了两周的导航层级想通了。",
        paragraphs: [
          "晚饭后沿着河边走了四十分钟，没带耳机，反而把困了两周的导航层级想通了。",
          "很多问题不是想得不够久，而是屏幕切换太频繁，打断了思绪自然沉淀的节奏。",
        ],
        neighbors: [
          {
            key: "card:102",
            kind: "card",
            title: "把「输出」做成和「输入」一样顺手",
            reasonType: "tag",
            reasonText: "共同标签 #回顾",
          },
        ],
      },
      "project-item:401": {
        key: "project-item:401",
        kind: "project-item",
        title: "移动端高频闭环验收清单（2026 Q4）",
        createdAt: "2026年11月02日",
        onThisDay: false,
        staleDays: 40,
        pinned: false,
        muted: false,
        words: 1120,
        readMins: 3,
        isLong: true,
        tags: ["产品", "效率"],
        firstLine: "确认每一项新功能在 iOS 非满血版与平板横竖屏里都不残缺，也不依赖新表迁移。",
        paragraphs: [
          "确认每一项新功能在 iOS 非满血版与平板横竖屏里都不残缺，也不依赖新表迁移。",
          "1. 手机单手主路径：首页顺便看看 1 点进入漫步，左右滑动直接翻看，长文不与手势冲突。",
          "2. 平板宽屏适配：左侧 80px 导航条常驻，卡片库自动双列，漫步右侧展开岔路与足迹，所有 Sheet 自动居中模态化。",
          "3. 断网可用性：公开分享管理页离线可读缓存并复制链接，漫步完全本地离线运行。",
        ],
        neighbors: [
          {
            key: "card:101",
            kind: "card",
            title: "暖纸界面的克制原则：让信息呼吸，而不是塞满瓷砖",
            reasonType: "tag",
            reasonText: "共同标签 #产品",
          },
        ],
      },
      "card:102": {
        key: "card:102",
        kind: "card",
        title: "把「输出」做成和「输入」一样顺手",
        createdAt: "2026年08月21日",
        onThisDay: false,
        staleDays: 113,
        pinned: false,
        muted: false,
        words: 174,
        readMins: 1,
        isLong: false,
        tags: ["设计", "回顾", "效率"],
        firstLine: "如果记录了三百条笔记却很难挑出三张发给朋友，知识库就只是只进不出的仓库。",
        paragraphs: [
          "如果记录了三百条笔记却很难挑出三张发给朋友，知识库就只是只进不出的仓库。",
          "多选合并导出 Markdown 和单篇公开分享，刚好打通了从私密积累到轻量表达的出口。",
        ],
        neighbors: [
          {
            key: "card:101",
            kind: "card",
            title: "暖纸界面的克制原则：让信息呼吸，而不是塞满瓷砖",
            reasonType: "tag",
            reasonText: "共同标签 #设计",
          },
          {
            key: "diary-moment:301",
            kind: "diary-moment",
            title: "2026年10月04日 · 秋夜散步随记",
            reasonType: "tag",
            reasonText: "共同标签 #回顾",
          },
        ],
      },
    };

    return {
      walk: {
        items: walkItems,
        dailyDeckKeys: [
          "card:101",
          "article:201",
          "pdf-annotation:501",
          "diary-moment:301",
          "project-item:401",
        ],
        dailyCursor: 0,
        /* 初始放 2 步且当前落在长文 article:201，方便一打开就体验左右回看 + 长文滚读 + 下一条预露 */
        trail: [
          { key: "card:101", via: { type: "start" } },
          {
            key: "article:201",
            via: { type: "neighbor", label: "沿着「暖纸界面的克制原则…」的双链走过来" },
          },
        ],
        trailIndex: 1,
        chromeHidden: false,
        prefs: {
          kinds: ["card", "article", "diary-moment", "project-item", "pdf-annotation"],
          bias: "stale",
        },
      },
      publicShare: {
        spaceName: "主力知识库",
        usage: {
          usedMb: 3.4,
          limitMb: 10,
          snapshotsMb: 1.1,
          imagesMb: 2.0,
          pluginsMb: 0.3,
        },
        pendingPairings: [
          {
            pairingId: "pair-901",
            deviceName: "MacBook Pro",
            code: "593218",
            createdAt: "2 分钟前",
          },
        ],
        devices: [
          {
            deviceId: "dev-ios",
            name: "Tau iOS（iPhone 16 Pro）",
            current: true,
            grantedAt: "2026年11月04日",
            lastUsedAt: "刚刚",
          },
          {
            deviceId: "dev-ipad",
            name: "iPad Air",
            current: false,
            grantedAt: "2026年11月19日",
            lastUsedAt: "3 天前",
          },
        ],
        filter: "all",
        query: "",
        shares: [
          {
            shareId: "sh-1",
            kind: "article",
            title: "为什么离线优先的知识库值得多写一层同步协议",
            status: "public",
            revision: 3,
            sizeText: "1.4 MB",
            deviceName: "Tau iOS",
            updatedAt: "2 小时前",
            url: "https://share.taunote.app/s/k8m2x9",
          },
          {
            shareId: "sh-2",
            kind: "card",
            title: "暖纸界面的克制原则：让信息呼吸，而不是塞满瓷砖",
            status: "public",
            revision: 2,
            sizeText: "320 KB",
            deviceName: "iPad Air",
            updatedAt: "昨天",
            url: "https://share.taunote.app/s/p4n7q1",
          },
          {
            shareId: "sh-3",
            kind: "project-item",
            title: "移动端高频闭环验收清单（2026 Q4）",
            status: "public",
            revision: 1,
            sizeText: "680 KB",
            deviceName: "Tau iOS",
            updatedAt: "4 天前",
            url: "https://share.taunote.app/s/w2v5r8",
          },
          {
            shareId: "sh-4",
            kind: "article",
            title: "Tau 插件跨端宿主设计备忘录",
            status: "disabled",
            revision: 4,
            sizeText: "1.0 MB",
            deviceName: "iPad Air",
            updatedAt: "2 周前",
            url: "https://share.taunote.app/s/d9f3t6",
          },
          {
            shareId: "sh-5",
            kind: "card",
            title: "上周周会临时纪要（已归档）",
            status: "cancelled",
            revision: 1,
            sizeText: "48 KB",
            deviceName: "Tau iOS",
            updatedAt: "1 个月前",
            url: "https://share.taunote.app/s/z1c4b7",
          },
        ],
      },
      batch: {
        cardTagFilter: "all",
        articleTagFilter: "all",
        cardSort: "最近创建",
        articlesIdle: false,
        cardsSelected: [1, 3],
        articlesSelected: [11, 12],
        cards: [
          {
            id: 1,
            title: "把「输出」做成和「输入」一样顺手",
            excerpt: "如果记录了三百条笔记却很难挑出三张发给朋友，知识库就只是只进不出的仓库。",
            tags: ["产品", "设计"],
            isTop: true,
            timeLabel: "昨天 10:00",
            words: 186,
          },
          {
            id: 2,
            title: "暖纸界面的克制原则：让信息呼吸",
            excerpt: "每屏至多放一枚实心主操作按钮，次要动作退回柔和底色或动作表。",
            tags: ["设计"],
            isTop: false,
            timeLabel: "3 天前",
            words: 214,
          },
          {
            id: 3,
            title: "移动端零 Schema 演进的边界清单",
            excerpt: "优先复用 walk_visits 与既有 JSON 空间缓存，把数据库迁移成本压到最低。",
            tags: ["架构", "产品"],
            isTop: false,
            timeLabel: "5 天前",
            words: 162,
          },
          {
            id: 4,
            title: "每周日十分钟清理未归档卡片",
            excerpt: "通过多选批量打标 + 合并导出周报 Markdown，把零碎闪念收敛成可读片段。",
            tags: ["效率"],
            isTop: false,
            timeLabel: "1 周前",
            words: 128,
          },
          {
            id: 5,
            title: "离线搜索与本地索引的延迟体感对比",
            excerpt: "50ms 以内几乎无感，超过 180ms 用户就会怀疑点击没生效。",
            tags: ["效率", "架构"],
            isTop: false,
            timeLabel: "2 周前",
            words: 195,
          },
        ],
        articles: [
          {
            id: 11,
            title: "为什么离线优先的知识库值得多写一层同步协议",
            excerpt:
              "在地铁和飞机上仍能零延迟打开十万字笔记，本质上是把本地 SQLite 当作唯一事实源。",
            tags: ["架构", "产品"],
            isTop: true,
            hasCover: true,
            coverCaption: "置顶精选 · 本地优先架构",
            timeLabel: "昨天",
            words: 2480,
            readMins: 6,
          },
          {
            id: 12,
            title: "设计系统里的「暖纸感」是如何通过对比度守住可读性的",
            excerpt:
              "高饱和亮色在深色暖纸下极易发飘，用 ink-inverse 搭配温润陶土色才能兼顾辨识与舒缓。",
            tags: ["设计", "产品"],
            isTop: false,
            hasCover: false,
            timeLabel: "4 天前",
            words: 1840,
            readMins: 5,
          },
          {
            id: 13,
            title: "碎片时间里的非压力回顾：为什么漫步不打分也不设复习红点",
            excerpt:
              "闪卡负责记得牢，漫步负责再相遇。没有到期红点，反而更愿意在等咖啡时随手翻三张。",
            tags: ["效率", "回顾"],
            isTop: false,
            hasCover: false,
            timeLabel: "1 周前",
            words: 1520,
            readMins: 4,
          },
          {
            id: 14,
            title: "跨端单篇公开分享的安全边界与 10 MB 空间设计",
            excerpt: "设备授权码配对避免账密负担，单空间配额让轻分享既有界限又无需复杂套餐。",
            tags: ["架构"],
            isTop: false,
            hasCover: false,
            timeLabel: "2 周前",
            words: 2110,
            readMins: 5,
          },
        ],
      },
    };
  }

  global.TauMockData = {
    SCENES: SCENES,
    KIND_META: KIND_META,
    getTagTone: getTagTone,
    createInitialState: createInitialState,
  };
})(window);
