// TXT AI 分章 & MOBI / AZW3 交互设计稿数据与前端实时分章引擎

window.TM_DATA = (() => {
  const PRESETS = [
    {
      id: "smart",
      label: "默认智能",
      pattern:
        "^\\s*(?:第[零一二三四五六七八九十百千万0-9]+[章回节卷集部篇]|Chapter\\s+\\d+|Part\\s+\\d+|序言|前言|楔子|尾声|后记|番外.*).*$",
      maxHeadingLen: 48,
      maxChapterChars: 20000,
      skipLeadingToc: false,
      note: "匹配常见中英文章节、序言、尾声与番外",
    },
    {
      id: "english",
      label: "英文章节",
      pattern: "^\\s*(?:Chapter|Part|Section|Prologue|Epilogue)\\b.*$",
      maxHeadingLen: 60,
      maxChapterChars: 20000,
      skipLeadingToc: false,
      note: "匹配英文 Chapter / Part / Prologue 等标题",
    },
    {
      id: "numeric",
      label: "数字编号",
      pattern: "^\\s*(?:\\d{1,4}[\\.、\\s]|【\\d+】|[一二三四五六七八九十]+[、\\.])\\s*.+$",
      maxHeadingLen: 44,
      maxChapterChars: 20000,
      skipLeadingToc: false,
      note: "匹配 001 / 1. / 一、/ 【1】 开头的标题行",
    },
    {
      id: "length-only",
      label: "仅按字数切分",
      pattern: "",
      maxHeadingLen: 48,
      maxChapterChars: 8000,
      skipLeadingToc: false,
      note: "不识别标题，纯按段落边界匀速切分",
    },
  ];

  // 3 份不同风格的真实感样本 TXT（支持实时在浏览器里用正则真跑分章）
  const TXT_SAMPLES = [
    {
      id: "diary",
      fileName: "民国日记与书信选.txt",
      shortName: "非标准格式 · 民国书信",
      detectedEncoding: "UTF-8",
      sizeLabel: "1.4 MB · 约 18.6 万字",
      defaultPromptHints: [
        "按【年份】和 === 标题分章，跳过开头目录",
        "只按【年份】分大章，不要切太细",
        "没有规律，按每 8000 字段落切分",
      ],
      garbledSample:
        "銆1934骞寸銆戝寳骞虫潵淇\n\n杩戞棩鍖楀钩绉嬮璧疯嚜瑗垮北锛岀獥澶栨鍙跺凡榛勩€傚墠鏃ユ墍瀵勪箣銆婃眽涔︺€嬭甯ф瀬浣筹紝闃呬箣涓嶅繊閲婃墜……",
      rawText: [
        "民国日记与书信选（精校全本）",
        "目录",
        "【1934年秋】北平来信",
        "【1934年冬】雪夜寄友人",
        "=== 1935年春 · 上海书简 ===",
        "【1935年夏】庐山读书札记",
        "=== 1936年秋 · 江南行记 ===",
        "后记：整理说明",
        "",
        "【1934年秋】北平来信",
        "近日北平秋风起自西山，窗外槐叶已黄。前日所寄之《汉书》装帧极佳，阅之不忍释手。城南旧书肆新得明刻零本数册，纸色如旧玉，墨气清润。",
        "昨与诸君茶叙于中山公园来今雨轩，谈及近代编译之难，皆叹术语未定、译笔参差。归来灯下草成数页札记，待明日抄清再寄。",
        "",
        "【1934年冬】雪夜寄友人",
        "大雪封门三日，炭炉微红，庭中松枝积雪半尺。夜读《世说新语》，觉魏晋人语短而韵长，今人行文动辄数千言而意反晦。",
        "闻君南下执教，南方冬日虽无大雪，然湿冷入骨，望多添衣。所托校勘之讲义已竣十之七八，下月邮局通畅即寄上。",
        "",
        "=== 1935年春 · 上海书简 ===",
        "抵沪已旬日，寓居霞飞路小楼，晨起可闻电车叮当声。此间报馆林立，新书月出百种，诚与北平古都气象迥异。",
        "午后赴商务印书馆晤故人，商议丛书编目体例。议定先出史地与笔记两辑，版式力求疏朗耐读，不尚浮华。",
        "",
        "【1935年夏】庐山读书札记",
        "避暑牯岭，山岚晨昏变幻，松涛穿窗而过。每日清晨读史二小时，午后散步至含鄱口，远眺鄱阳湖水天一色。",
        "今日重读清代考据诸家序跋，深感做学问须有「不轻信、不武断」六字，凡引书必核原刻，不可辗转相抄。",
        "",
        "=== 1936年秋 · 江南行记 ===",
        "自杭州乘舟至绍兴，两岸乌篷往来，秋水澄澈。访兰亭与青藤书屋，老梅虬枝犹存，碑刻多经风雨而风骨未减。",
        "晚宿客栈，听雨打芭蕉，记所见风土与方言异同凡三千余言，拟并入明年刊行之文集。",
        "",
        "后记：整理说明",
        "本书据民国旧刊及私人手稿底本整理，保留原书信日期与地名抬头，仅统一新式标点，以便现代读者顺畅披览。",
      ].join("\n"),
      aiAuto: {
        pattern: "^\\s*(?:【\\d{4}年[^】]{1,8}】.*|===\\s*\\d{4}年.+===|后记.*)$",
        maxHeadingLen: 48,
        maxChapterChars: 20000,
        skipLeadingToc: true,
        ruleLabel: "AI · 按【年份】与 === 书信抬头分章",
        explanation:
          "在样本第 10、14、18、22 行识别到「【年份】标题」与「=== 年份 · 地点 ===」两种章节抬头，并检测到前 8 行为前置目录，已自动跳过。",
      },
    },
    {
      id: "scifi",
      fileName: "三体（精校版）.txt",
      shortName: "标准网文 · GB18030",
      detectedEncoding: "GB18030",
      sizeLabel: "2.8 MB · 约 88.2 万字",
      defaultPromptHints: [
        "按「卷」合并大章，不要拆成单章",
        "跳过开头出版说明，保留番外",
        "每 2 万字上限切分超长章",
      ],
      garbledSample:
        "绗竴绔 绉戝杈圭晫\n\n姹负瑙夊緱锛屽叏涓栫晫鐨勭墿鐞嗗瀹朵技涔庨兘鍦ㄤ竴澶滀箣闂村け鍘讳簡鏂瑰悜……",
      rawText: [
        "书名：三体全集（精校版）",
        "作者：刘慈欣",
        "",
        "第一卷 地球往事",
        "",
        "第1章 科学边界",
        "汪淼觉得，把看似毫不相干的事物联系起来思考，是人类理性最迷人也最危险的习惯。那天清晨，作战中心派来的车停在纳米中心楼下。",
        "会议室里烟雾缭绕，大史递过来一支烟，桌上摊开着近半年来基础物理实验异常的数据曲线。",
        "",
        "第2章 台球",
        "丁仪把黑八摆在台球桌中央，问汪淼如果每次击球结果都完全不同，物理学还是否存在。白球撞击的脆响在空旷的客厅里回荡。",
        "“加速器给出的结果像是一场荒诞的恶作剧。”丁仪低头看着球桌上的粉笔灰。",
        "",
        "第3章 射手和农场主",
        "申玉菲的声音在电话那头平静而克制。她推荐汪淼去看看宇宙微波背景辐射的实时观测曲线，并提醒他留意倒计时的尽头。",
        "在密云射电天文观测基地的夜风中，巨大的抛物面天线齐刷刷指向深空。",
        "",
        "第二卷 黑暗森林",
        "",
        "第4章 危机纪年第3年",
        "罗辑在冬日的校园小径上接到通知时，完全没料到自己即将成为面壁计划中的第四位成员。世界已经进入长达四个世纪的战略对峙。",
        "联合国大厦的广场上旗帜猎猎作响，人类第一次真正以一个整体面对来自四光年外的凝视。",
        "",
        "番外 时间的尽头",
        "在一切尘埃落定之后，留存于小宇宙里的那枚生态球仍在幽暗中发出微弱的蓝光，记录着一段跨越亿万年的记忆。",
      ].join("\n"),
      aiAuto: {
        pattern: "^\\s*(?:第[零一二三四五六七八九十百千万0-9]+[卷章回]|番外).*$",
        maxHeadingLen: 40,
        maxChapterChars: 20000,
        skipLeadingToc: false,
        ruleLabel: "AI · 第X卷/章 + 番外分章",
        explanation:
          "检测到标准中文章节结构（第一卷 / 第1章 / 番外），文件编码为 GB18030，已自动解码并保留卷章与番外层级。",
      },
    },
    {
      id: "essay",
      fileName: "产品思考随笔合集.txt",
      shortName: "无标题长文 · 纯散文",
      detectedEncoding: "UTF-8",
      sizeLabel: "420 KB · 约 6.4 万字",
      defaultPromptHints: [
        "没有标题，每 500 字演示按段落均分",
        "把带 # 的短行识别成小节",
        "忽略一切标题，整本按字数切",
      ],
      garbledSample: "好的工具应当像一张铺在书桌上的暖纸……",
      rawText: [
        "好的工具应当像一张铺在书桌上的暖纸，当你坐下来思考时，它不会用闪烁的角标和层层弹窗抢走注意力，只在你需要翻页、划线、记一句随想时恰到好处地出现。",
        "",
        "很多人把「功能强大」误解为把所有按钮铺满屏幕。实际上，阅读和写作是高度专注的心流活动，任何常驻的边栏、红点与多余边框都在悄悄消耗工作记忆。",
        "",
        "做电子书阅读器时，我越来越相信一个原则：格式只是容器，阅读时的心智必须统一。无论是 PDF 论文、EPUB 专著，还是朋友发来的一份纯文本书稿，划线、批注、摘录到笔记和向 AI 提问的肌肉记忆都应该一模一样。",
        "",
        "关于长文本的结构化，机器并不需要强迫人类先手动排版。如果读者拖入一份没有目录的草稿，软件应该先给出一份合理的默认切分，同时允许读者用自然语言告诉它「这里应该按日期分」或「按每万字分」，把繁琐的正则藏在幕后。",
        "",
        "知识沉淀的终点从来不是把书存进文件夹，而是让读过的句子能在几个月后被随时检索、串联、反哺到新的文章与白板推演之中。",
        "",
        "当回跳链接能精准落回原书那一行并轻闪一下时，笔记才真正与原文血脉相连，不再是孤立的摘抄碎片。",
      ].join("\n"),
      aiAuto: {
        pattern: "",
        maxHeadingLen: 48,
        maxChapterChars: 180,
        skipLeadingToc: false,
        ruleLabel: "AI · 无标题长文按段落均分",
        explanation:
          "抽样扫描全书未发现规律性章节标题（属于连续随笔散文），建议不启用标题正则，改按段落边界匀速切分虚拟章（此处按较短字数演示切分效果，实际默认 15,000 字）。",
      },
    },
  ];

  const MIXED_IMPORT_ITEMS = [
    {
      id: "m1",
      name: "数据密集型应用系统设计.epub",
      format: "epub",
      tag: "技术/系统设计",
      status: "new",
      meta: "OPF 元数据 + 封面已提取 · 12 章",
      checked: true,
    },
    {
      id: "m2",
      name: "深入理解计算机系统.mobi",
      format: "mobi",
      tag: "技术/系统设计",
      status: "new",
      meta: "MOBI/EXTH 元数据 + 封面已提取 · 14 章",
      checked: true,
    },
    {
      id: "m3",
      name: "民国日记与书信选.txt",
      format: "txt",
      tag: "社科/史料",
      status: "new",
      meta: "自动 · UTF-8",
      txtRule: "AI · 按【年份】与 === 分章",
      txtChapters: 6,
      checked: true,
    },
    {
      id: "m4",
      name: "三体（精校版）.txt",
      format: "txt",
      tag: "文学/科幻",
      status: "new",
      meta: "自动 · GB18030",
      txtRule: "默认智能分章",
      txtChapters: 7,
      checked: true,
    },
    {
      id: "m5",
      name: "Raft Consensus Paper.pdf",
      format: "pdf",
      tag: "技术/系统设计",
      status: "dup",
      meta: "库中已存在相同文件 · 仅追加标签",
      checked: true,
    },
    {
      id: "m6",
      name: "Kindle商店加密样书.azw3",
      format: "azw3",
      tag: "文学/科幻",
      status: "drm",
      meta: "检测到 Kindle DRM 加密 · 暂不支持解密阅读",
      checked: false,
    },
  ];

  const LIBRARY_BOOKS = [
    {
      id: 1,
      title: "设计心理学",
      author: "唐·诺曼",
      pub: "中信出版",
      format: "epub",
      progress: 34,
      anns: 8,
      bg: "#7d4a36",
      fg: "#f8efe6",
    },
    {
      id: 2,
      title: "深入理解计算机系统",
      author: "Randal E. Bryant",
      pub: "机械工业",
      format: "mobi",
      progress: 52,
      anns: 14,
      bg: "#344c63",
      fg: "#edf3f8",
    },
    {
      id: 3,
      title: "民国日记与书信选",
      author: "精校整理本",
      pub: "TXT · AI 分章",
      format: "txt",
      progress: 28,
      anns: 6,
      bg: "#5f6e59",
      fg: "#f4f6f0",
    },
    {
      id: 4,
      title: "Attention Is All You Need",
      author: "Ashish Vaswani et al.",
      pub: "NeurIPS · 2017",
      format: "pdf",
      progress: 60,
      anns: 11,
      bg: "#fbf7ef",
      fg: "#3a3126",
    },
    {
      id: 5,
      title: "人类简史（Kindle 版）",
      author: "尤瓦尔·赫拉利",
      pub: "AZW3 · KF8",
      format: "azw3",
      progress: 18,
      anns: 4,
      bg: "#68556e",
      fg: "#f6f2f8",
    },
    {
      id: 6,
      title: "三体（精校版）",
      author: "刘慈欣",
      pub: "TXT · GB18030",
      format: "txt",
      progress: 76,
      anns: 19,
      bg: "#8a6d46",
      fg: "#fcf8f0",
    },
    {
      id: 7,
      title: "数据密集型应用系统设计",
      author: "Martin Kleppmann",
      pub: "O'REILLY",
      format: "epub",
      progress: 62,
      anns: 22,
      bg: "#2f475e",
      fg: "#eef3f7",
    },
    {
      id: 8,
      title: "卡片笔记写作法",
      author: "申克·阿伦斯",
      pub: "方法论",
      format: "mobi",
      progress: 100,
      anns: 9,
      bg: "#47604c",
      fg: "#eff4ef",
    },
    {
      id: 9,
      title: "产品思考随笔合集",
      author: "个人文稿",
      pub: "TXT · 段落切分",
      format: "txt",
      progress: 45,
      anns: 3,
      bg: "#6e5d4f",
      fg: "#f8f3ec",
    },
    {
      id: 10,
      title: "Distributed Systems: Raft",
      author: "MIT 6.824",
      pub: "讲义 · 28p",
      format: "pdf",
      progress: 100,
      anns: 7,
      bg: "#faf6ee",
      fg: "#3a3126",
    },
  ];

  // 真实浏览器侧逐行分章引擎（预览所见即所得）
  function splitTxt(rawText, options) {
    const lines = rawText.replace(/\r\n/g, "\n").split("\n");
    const startLine = options.skipLeadingToc ? Math.min(8, Math.floor(lines.length / 3)) : 0;
    const activeLines = lines.slice(startLine);

    let regex = null;
    let regexError = null;
    if (options.pattern && options.pattern.trim()) {
      try {
        regex = new RegExp(options.pattern.trim(), "i");
      } catch (err) {
        regexError = err instanceof Error ? err.message : "正则表达式语法错误";
      }
    }

    const chapters = [];
    if (regex) {
      let currentTitle = "序 / 开篇";
      let currentHit = null;
      let buf = [];
      const flush = () => {
        const text = buf.join("\n").trim();
        if (text) {
          chapters.push({
            index: chapters.length,
            title: currentTitle,
            hitLine: currentHit,
            text,
            charCount: text.replace(/\s+/g, "").length,
          });
        }
        buf = [];
      };

      for (const line of activeLines) {
        const trimmed = line.trim();
        const isHeading =
          trimmed.length > 0 &&
          trimmed.length <= (options.maxHeadingLen || 48) &&
          regex.test(trimmed);
        if (isHeading) {
          flush();
          currentTitle = trimmed;
          currentHit = trimmed;
        } else {
          buf.push(line);
        }
      }
      flush();
    }

    // 无正则或命中不足时按字数在段落边界切分
    const maxChars = Math.max(120, Number(options.maxChapterChars) || 20000);
    if (!regex || chapters.length <= 1) {
      const joined = activeLines.join("\n").trim();
      const paras = joined.split(/\n{2,}/).filter(Boolean);
      const chunked = [];
      let cur = [];
      let curLen = 0;
      const pushChunk = () => {
        if (!cur.length) return;
        const body = cur.join("\n\n");
        chunked.push({
          index: chunked.length,
          title: `第 ${chunked.length + 1} 节（按字数切分）`,
          hitLine: null,
          text: body,
          charCount: body.replace(/\s+/g, "").length,
        });
        cur = [];
        curLen = 0;
      };
      for (const p of paras) {
        if (cur.length && curLen + p.length > maxChars) pushChunk();
        cur.push(p);
        curLen += p.length;
      }
      pushChunk();
      return {
        chapters: chunked,
        matchedByRule: false,
        regexError,
      };
    }

    return {
      chapters,
      matchedByRule: true,
      regexError,
    };
  }

  return { PRESETS, TXT_SAMPLES, MIXED_IMPORT_ITEMS, LIBRARY_BOOKS, splitTxt };
})();
