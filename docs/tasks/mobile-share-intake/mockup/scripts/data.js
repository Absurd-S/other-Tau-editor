(function () {
  function tagTone(tag) {
    var root = String(tag || "").split("/")[0];
    var hash = 2166136261;
    for (var i = 0; i < root.length; i += 1) {
      hash ^= root.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    var idx = ((hash >>> 0) % 5) + 1;
    return {
      index: idx,
      color: "var(--tau-tag-" + idx + ")",
      soft: "var(--tau-tag-" + idx + "-soft)",
    };
  }

  var LIBRARY_TAGS = ["灵感", "工作/移动端", "读书", "稍后读", "设计", "日常"];
  var DIARY_TAGS = ["日常", "读书", "工作", "随拍", "想法"];
  var TODO_GROUPS = ["收件箱", "工作清单", "个人"];
  var DUE_OPTIONS = ["不设截止", "今天", "明天"];

  var SCENES = [
    {
      id: "text",
      tab: "文字 / 转发",
      sourceApp: "微信读书",
      sourceMeta: "划词分享 · 纯文本",
      defaultDest: "card",
      destinations: ["card", "diary", "todo", "article"],
      aiLabel: "交给 AI 提炼卡片",
      previewTitle: "好的工具软件应当安静地待在手边…",
      previewSub: "来自微信读书 · 96 字",
      payload: {
        kind: "text",
        text: "好的工具软件应当安静地待在手边，在灵感闪现的三秒内接住它，而不是先要求你决定文件夹、命名规范和排版格式。",
        note: "",
        title: "关于工具软件的摩擦感",
        suggestedTags: ["读书", "设计"],
      },
      spec: {
        eyebrow: "场景 1 · 纯文字 / 摘录",
        title: "三秒收入，默认存卡片，可一键转日记或待办",
        summary:
          "从微信、读书 App、备忘录分享纯文本时，系统直接弹出暖纸「收入 Tau」BottomSheet：正文可就地微调、顶部单行切换去向、下方轻点彩色标签即可归档。",
        bullets: [
          "默认命中「卡片」，不强迫填标题；切到「待办」时自动把首句截成任务标题，其余放进备注。",
          "输入框与卡片保持同表面底色 + 1px line-1 细描边，绝不出现暗灰凹槽。",
          "满血版底部提供次级按钮「交给 AI 提炼卡片」（直接带入 aiChat）；切换到「iOS 非满血」时该按钮彻底隐藏。",
        ],
      },
    },
    {
      id: "url",
      tab: "网页链接",
      sourceApp: "Safari / 浏览器",
      sourceMeta: "网页分享 · URL + 标题",
      defaultDest: "card",
      destinations: ["card", "diary", "todo"],
      aiLabel: "交给 AI 总结链接",
      previewTitle: "SQLite WAL 与移动端离线同步设计实践",
      previewSub: "engineering.example.com/mobile-offline-sync",
      payload: {
        kind: "url",
        url: "https://engineering.example.com/mobile-offline-sync",
        domain: "engineering.example.com",
        title: "SQLite WAL 与移动端离线同步设计实践",
        excerpt: "拆解单向增量投影、断点续传与冲突恢复在手机端弱网场景下的取舍。",
        note: "重点看第 3 节关于手机端后台被杀时的恢复策略。",
        suggestedTags: ["工作/移动端", "稍后读"],
      },
      spec: {
        eyebrow: "场景 2 · 网页链接",
        title: "离线立即可用，自动拆分标题、域名与批注",
        summary:
          "浏览器或公众号分享常把「标题 + URL」混在一段 `EXTRA_TEXT` 里。接收层自动提取 URL、域名与标题，直接渲染为干净的链接预览卡 + 可选批注框，不阻塞在网络抓标题上。",
        bullets: [
          "落库为原生 Slate 链接段落 + 用户批注，打开卡片可直接点击外链；切到「待办」自动生成「稍后阅读：…」任务。",
          "弱网或内网链接也能秒收不报错；不做静默后台爬虫请求。",
          "满血版支持一键转交 AI 总结，非满血版仅保留纯净本地归档。",
        ],
      },
    },
    {
      id: "images",
      tab: "单图 / 多图",
      sourceApp: "系统相册",
      sourceMeta: "多图分享 · 3 张图片",
      defaultDest: "card",
      destinations: ["card", "diary"],
      aiLabel: "交给 AI 识图整理",
      previewTitle: "3 张图片 · 共 2.4 MB",
      previewSub: "白板架构草图、会议纪要拍屏、书页标注",
      payload: {
        kind: "images",
        note: "下午白板讨论后的三张定稿草图",
        suggestedTags: ["工作/移动端", "灵感"],
        images: [
          {
            id: "img-1",
            name: "白板架构草图.jpg",
            size: "920 KB",
            bg: "linear-gradient(135deg, #7c9070 0%, #50634c 100%)",
          },
          {
            id: "img-2",
            name: "交互定稿拍屏.png",
            size: "840 KB",
            bg: "linear-gradient(135deg, #6d8ca8 0%, #48637d 100%)",
          },
          {
            id: "img-3",
            name: "书页批注.jpg",
            size: "680 KB",
            bg: "linear-gradient(135deg, #b87e66 0%, #8c5540 100%)",
          },
        ],
      },
      spec: {
        eyebrow: "场景 3 · 单图 / 多图（最多 9 张）",
        title: "支持单张删减与补充说明，原生入库图片资源",
        summary:
          "Android `ACTION_SEND_MULTIPLE` 与 iOS 多选相册图片共享同一网格预览：可随手点 × 去掉误选的照片，补一句说明，保存时复用 `uploadResource` 自动压缩并插入 Slate `image` 块。",
        bullets: [
          "默认去向「卡片」，也可一键切到「日记」作为图文碎碎念发进今天日记。",
          "满血版提供「交给 AI 识图整理」，直接把图片作为附件带入 `aiChat`（与现有图片附件链路复用）；非满血版隐藏。",
          "若误删到 0 张图且无说明文字，主按钮自动禁用防空写入。",
        ],
      },
    },
    {
      id: "files",
      tab: "文件 / Markdown",
      sourceApp: "系统文件 / 微信",
      sourceMeta: "文件分享 · 支持附件与 .md 分流",
      defaultDest: "card",
      destinations: ["card", "diary"],
      aiLabel: "",
      previewTitle: "Q4-移动端规划.pdf 等 2 个文件",
      previewSub: "通用文件走附件块；单篇 .md 自动进暖纸预览页",
      payload: {
        kind: "files",
        subMode: "generic",
        note: "周会评审用的最终版 PDF 和现场录音",
        suggestedTags: ["工作/移动端"],
        files: [
          {
            id: "f-1",
            name: "Q4-移动端规划.pdf",
            size: "3.2 MB",
            category: "pdf",
            tone: 5,
            label: "PDF 文档",
          },
          {
            id: "f-2",
            name: "评审讨论录音.m4a",
            size: "6.8 MB",
            category: "audio",
            tone: 3,
            label: "音频文件",
          },
        ],
        mdFile: {
          title: "移动端分享链路评审笔记",
          words: 1420,
          minutes: 4,
          paragraphs: [
            "移动端收集场景的核心指标只有一个：从系统分享面板点下 Tau，到看见“已收入卡片”，全过程不超过 3 秒。",
            "单篇 Markdown 文件已有成熟的暖纸只读预览与目录跳转能力（MarkdownImportScreen），因此接收层识别到单篇 .md 后直接复用既有预览页，可存为卡片、文章或挂入项目文档。",
            "其余纯文本、网页链接、图片与通用文件统一进入轻量底部 Sheet，避免长链路跳转打断阅读心流。",
          ],
        },
      },
      spec: {
        eyebrow: "场景 4 · 通用文件 & 单篇 .md 智能分流",
        title: "通用文件落附件块，单篇 Markdown 无缝复用既有预览页",
        summary:
          "复用桌面/移动端统一的 `file-attachment` 节点与 5 色分类图标；遇到单篇 `.md` 文件时自动识别并跳转已有的暖纸 `MarkdownImportScreen`（支持目录大纲与存入文章/项目）。",
        bullets: [
          "上方可一键切换查看「通用文件（PDF + 音频）」与「单篇 .md 分流」两种形态。",
          "附件走本机 `uploadResource` 写入资料库资源目录，离线可看且遵循大文件同步阈值。",
          "不引入新表、不改现有 Schema。",
        ],
      },
    },
    {
      id: "edge",
      tab: "iOS 扩展 & 异常态",
      sourceApp: "Safari / 文件",
      sourceMeta: "iOS Share Extension & 边界兜底",
      defaultDest: "card",
      destinations: ["card", "diary"],
      aiLabel: "",
      previewTitle: "2 个文件（含 1 个超限文件）",
      previewSub: "展示 iOS 原位轻扩展 / 超限提示 / 未建库排队",
      payload: {
        kind: "edge",
        edgeMode: "ios-ext",
        note: "先随手存进卡片，回 Tau 再慢慢整理。",
        url: "https://developer.apple.com/documentation/foundation/nsextensionitem",
        domain: "developer.apple.com",
        title: "NSExtensionItem — Apple Developer Documentation",
        suggestedTags: ["工作/移动端"],
        oversizedFiles: [
          {
            id: "e-1",
            name: "接口设计图.png",
            size: "1.8 MB",
            category: "image",
            tone: 2,
            label: "图片",
            oversized: false,
          },
          {
            id: "e-2",
            name: "高清录屏演示.mov",
            size: "86.4 MB",
            category: "file",
            tone: 5,
            label: "超出单文件 50 MB 上限",
            oversized: true,
          },
        ],
      },
      spec: {
        eyebrow: "场景 5 · iOS 扩展模式对比 & 异常边界",
        title: "严守 iOS 120 MB 扩展内存红线，异常项局部跳过不丢数据",
        summary:
          "iOS Share Extension 独立进程不能启动 WebView/SQLite。通过 App Group 共享目录，同时支持「扩展内一键存卡片（零切 App）」与「拉起主 App 完整整理」两种节奏。",
        bullets: [
          "点击下方状态切换：对比「iOS 原位轻扩展卡」「部分文件超限（50 MB）」「冷启动尚未建库暂存」三种真实边界。",
          "部分文件超限时只标红超限项，允许一键移除超限项后照常收入其余合法文件。",
          "资料库未初始化时把分享批次保留在本地队列，建库完成后自动重新弹出，绝不吞掉用户分享内容。",
        ],
      },
    },
  ];

  window.SHARE_DATA = {
    SCENES: SCENES,
    LIBRARY_TAGS: LIBRARY_TAGS,
    DIARY_TAGS: DIARY_TAGS,
    TODO_GROUPS: TODO_GROUPS,
    DUE_OPTIONS: DUE_OPTIONS,
    tagTone: tagTone,
  };
})();
