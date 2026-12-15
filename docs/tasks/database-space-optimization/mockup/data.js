/* =========================================================================
   仿真数据字典：真实数据库目录、六阶段契约矩阵与七类异常安全三要素
   注意：全部为独立前端演示数据，不接触任何真实 SQLite 数据库或同步状态
   ========================================================================= */
(function () {
  const ICONS = {
    db: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>',
    folder:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    check:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    alert:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4m0 4h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4m0-4h.01"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
    chevRight:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
    chevLeft:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
    dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    shield:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 5-3.5 8.2-7 9-3.5-.8-7-4-7-9V6l7-3z"/></svg>',
  };

  const STAGE_NAMES = [
    "检查数据库及同步状态",
    "创建安全副本",
    "压缩历史记录与数据库内容",
    "校验数据完整性",
    "更新同步核验凭证",
    "恢复编辑与同步",
  ];

  const SCENES = [
    {
      id: "entry",
      label: "1. 优化入口",
      substates: [
        {
          id: "normal",
          label: "日常状态",
          note: "融入现有「当前数据库」卡片底部，展示占用与上次优化时间，不新增一级菜单与多余卡片。",
        },
        {
          id: "collapsed-workspace",
          label: "收起后·浏览笔记",
          note: "优化收起后可继续只读浏览笔记；桌面端从标题栏胶囊或纸面提示条查看进度，移动端从顶部胶囊唤回。",
        },
        {
          id: "collapsed-settings",
          label: "收起后·数据库页",
          note: "回到数据库管理页可直接看到实时阶段进度；期间切换、新建、更改位置按钮自动禁用保护。",
        },
      ],
    },
    {
      id: "precheck",
      label: "2. 优化前检查",
      substates: [
        {
          id: "checking",
          label: "正在检查",
          note: "先核对同步队列与本机磁盘余量；结果返回前锁定「开始优化」按钮。",
        },
        {
          id: "ready",
          label: "检查通过·待确认",
          note: "清晰列出当前大小、预计可释放空间、临时空间要求、预计耗时，以及优化期间只读与暂停同步的影响。",
        },
      ],
    },
    {
      id: "running",
      label: "3. 优化进行中",
      substates: [
        {
          id: "stage-1",
          label: "1/6 检查状态",
          note: "无法计算百分比时使用平缓流光轨表达真实活动，禁止伪造递增百分比。",
        },
        {
          id: "stage-2",
          label: "2/6 创建安全副本",
          note: "基于总页数展示确定性进度与可靠预计剩余时间，支持随时安全停止。",
        },
        {
          id: "stage-3",
          label: "3/6 压缩数据库",
          note: "基于待整理记录与空闲页展示处理计数（tabular-nums 等宽不跳字），定高槽位零布局抖动。",
        },
        {
          id: "stage-4-stall",
          label: "4/6 完整性校验(长耗时无变化)",
          note: "SQLite 整库 B-Tree 校验期间无逐条计数回调，超过 8 秒主动解释原因，消除假死焦虑。",
        },
        {
          id: "stage-5-locked",
          label: "5/6 更新核验凭证(不可停)",
          note: "受管连接内原子衔接增量同步凭证，临界区锁定停止按钮并说明「防止触发整库重放」。",
        },
        {
          id: "stage-6-locked",
          label: "6/6 恢复编辑与同步(不可停)",
          note: "释放只读锁并唤醒增量同步通道，几秒内完成，暂不可中断。",
        },
        {
          id: "stop-confirm",
          label: "主动停止·二次确认",
          note: "阶段 1–4 点击停止后在页脚行内展开确认，避免误触丢失已执行数分钟的压缩进度。",
        },
        {
          id: "stopping",
          label: "正在安全停止…",
          note: "底层尚未确认清理临时副本前，严禁提前宣称「已恢复」或「数据安全」，所有操作锁定等待回调。",
        },
      ],
    },
    {
      id: "done",
      label: "4. 优化完成",
      substates: [
        {
          id: "success",
          label: "优化完成",
          note: "底层全部确认后展示优化前后体积、实际释放空间、耗时、完整性校验通过及增量同步已恢复。",
        },
      ],
    },
    {
      id: "exceptions",
      label: "5. 异常情况（7类）",
      substates: [
        {
          id: "no-need",
          label: "无需优化",
          note: "空闲碎片率极低（预计可释放不足 10 MB），建议无需执行，减少无意义的写入与等待。",
        },
        {
          id: "sync-busy",
          label: "同步尚未完成",
          note: "检测到待上传或正在拉取的同步变更，拦截启动以避免核验基线冲突。",
        },
        {
          id: "disk-full",
          label: "磁盘空间不足",
          note: "本机剩余空间不足以创建完整安全副本与临时整理文件，明确列出所需差额。",
        },
        {
          id: "user-stopped",
          label: "用户主动停止",
          note: "底层已确认删除临时副本并恢复原库连接后，明确告知原数据未受改动、可立即继续编辑。",
        },
        {
          id: "interrupted",
          label: "应用退出/异常中断",
          note: "重启进入时在数据库页顶展示恢复横幅与核实结果，说明已自动清理残留临时文件、原库完好。",
        },
        {
          id: "integrity-failed",
          label: "完整性校验失败",
          note: "新副本未通过校验，底层已自动弃用副本并回退至原始数据库，附带本地诊断标识。",
        },
        {
          id: "sync-pending",
          label: "完成但同步未恢复",
          note: "本地空间已释放且校验通过、可正常编辑笔记；但网络或服务端暂未响应，提供一键重试同步。",
        },
      ],
    },
  ];

  const RUNNING_STATES = {
    "stage-1": {
      step: 1,
      determinate: false,
      pct: null,
      stoppable: true,
      task: "正在核对增量同步队列并锁定只读快照…",
      countDesk: "已扫描 3 张同步状态表",
      countMob: "已扫描 3 张同步状态表",
      elapsed: 4,
      eta: "计算中…",
      hint: "本机优化不影响云端与其他设备，不删除任何正文、历史版本或同步事件。",
      isStall: false,
    },
    "stage-2": {
      step: 2,
      determinate: true,
      pct: 42,
      stoppable: true,
      task: "正在将当前数据库页复制至本机安全副本…",
      countDesk: "156,400 / 372,380 页",
      countMob: "73,600 / 175,232 页",
      elapsed: 28,
      eta: "约 1 分 15 秒",
      hint: "安全副本创建于同目录临时文件中，异常中断时可直接回退原库。",
      isStall: false,
    },
    "stage-3": {
      step: 3,
      determinate: true,
      pct: 68,
      stoppable: true,
      task: "正在归并冗余同步日志并紧缩空闲数据页…",
      countDesk: "84,210 / 123,840 条记录",
      countMob: "41,520 / 61,050 条记录",
      elapsed: 112,
      eta: "约 38 秒",
      hint: "全部笔记正文、历史版本与同步事件均完整保留，仅回收已失效的底层分页。",
      isStall: false,
    },
    "stage-4-stall": {
      step: 4,
      determinate: false,
      pct: null,
      stoppable: true,
      task: "正在对优化后的数据库执行整库 B-Tree 与索引一致性校验…",
      countDesk: "整库结构核验中（共 26 张表）",
      countMob: "整库结构核验中（共 26 张表）",
      elapsed: 154,
      eta: "视磁盘速度而定",
      hint: "该阶段由 SQLite 连续扫描全部数据页，期间不会逐条刷新计数（已持续 14 秒），任务仍在正常推进，请耐心等待。",
      isStall: true,
    },
    "stage-5-locked": {
      step: 5,
      determinate: false,
      pct: null,
      stoppable: false,
      task: "正在受管连接内刷新增量同步核验凭证并原子切换文件…",
      countDesk: "正在写入核验摘要 (1 / 1)",
      countMob: "正在写入核验摘要 (1 / 1)",
      elapsed: 169,
      eta: "即将完成",
      hint: "正处于文件切换与同步凭证写入临界区，为避免凭证失配引发整库重放，当前阶段暂不可停止。",
      isStall: false,
    },
    "stage-6-locked": {
      step: 6,
      determinate: false,
      pct: null,
      stoppable: false,
      task: "正在解除编辑只读锁定并恢复增量同步通道…",
      countDesk: "正在重连同步工作线程…",
      countMob: "正在重连同步通道…",
      elapsed: 173,
      eta: "即将完成",
      hint: "正在完成最后收尾，马上恢复笔记编辑与增量同步。",
      isStall: false,
    },
    "stop-confirm": {
      step: 3,
      determinate: true,
      pct: 68,
      stoppable: true,
      confirmStop: true,
      task: "正在归并冗余同步日志并紧缩空闲数据页…",
      countDesk: "84,210 / 123,840 条记录",
      countMob: "41,520 / 61,050 条记录",
      elapsed: 112,
      eta: "约 38 秒",
      hint: "确认停止后将丢弃本次临时副本，保持原数据库不变；下次优化需重新执行。",
      isStall: false,
    },
    stopping: {
      step: 3,
      determinate: false,
      pct: null,
      stoppable: false,
      isStopping: true,
      task: "正在安全停止，等待底层清理临时副本并核实原库连接…",
      countDesk: "正在清理 work-research.tau.compact-tmp",
      countMob: "正在清理临时副本文件…",
      elapsed: 114,
      eta: "请勿关闭应用",
      hint: "正在等待底层确认清理结果；确认完成前请稍候，暂未恢复写入。",
      isStall: false,
    },
  };

  const EXCEPTIONS = {
    "no-need": {
      tone: "info",
      badge: "无需执行",
      title: "当前数据库结构紧凑，无需优化",
      descDesk: "当前数据库大小 1.42 GB，底层空闲分页与可归并记录仅约 6.4 MB（低于 1%）。",
      descMob: "当前数据库大小 684.5 MB，底层可回收碎片仅约 3.1 MB（低于 1%）。",
      safety: "未对数据库执行任何写入，本机与同步状态保持原样。",
      usable: "现在即可正常编辑笔记与同步。",
      next: "日常正常使用即可；当大量删除附件或长期高频同步后再来检查。",
      primaryLabel: "知道了",
      secondaryLabel: null,
    },
    "sync-busy": {
      tone: "warn",
      badge: "需等待同步完成",
      title: "有尚未完成的同步任务，暂不能开始优化",
      descDesk:
        "检测到当前有 14 条本地变更正在上传、2 个远端批次待合并。若此时压缩可能打断同步核验基线。",
      descMob: "检测到当前有 9 条变更正在同步中。为确保增量核验凭证连续，请等待本轮同步完成。",
      safety: "尚未启动优化，本地数据库与待同步变更均完好无损。",
      usable: "可以继续浏览和编辑笔记，后台同步仍在继续推进。",
      next: "待同步状态变为「已同步」后，点击「重新检查」即可开始优化。",
      primaryLabel: "重新检查",
      secondaryLabel: "关闭",
    },
    "disk-full": {
      tone: "danger",
      badge: "磁盘空间不足",
      title: "本机剩余存储空间不足，无法创建安全副本",
      descDesk:
        "安全优化需要至少 1.65 GB 临时可用空间（用于完整安全副本与整理缓冲），当前磁盘仅剩 890 MB，还差约 780 MB。",
      descMob: "安全优化需要至少 820 MB 手机可用存储空间，当前仅剩 460 MB，还差约 360 MB。",
      safety: "优化已在启动前安全拦截，未对原数据库做任何修改。",
      usable: "可继续正常阅读与编辑，但建议尽快清理设备磁盘空间以免影响后续保存。",
      next: "清理系统磁盘空间（或桌面端将数据库迁移至更大磁盘）后重试。",
      primaryLabel: "重新检查空间",
      secondaryLabel: "关闭",
    },
    "user-stopped": {
      tone: "info",
      badge: "底层已确认回退",
      title: "已按你的请求安全停止空间优化",
      descDesk:
        "底层已确认删除临时副本文件（work-research.tau.compact-tmp），原数据库保持优化前状态（1.42 GB）。",
      descMob: "底层已确认清理临时副本文件，原数据库保持优化前状态（684.5 MB）。",
      safety: "经底层确认：原始数据库、历史版本及增量同步凭证均完好未改动。",
      usable: "已解除只读锁定并恢复同步，现在可以继续正常编辑笔记。",
      next: "你可在空闲时间随时再次发起空间优化。",
      primaryLabel: "完成",
      secondaryLabel: null,
    },
    interrupted: {
      tone: "warn",
      badge: "异常中断已恢复",
      title: "上次空间优化未完成，已自动恢复原数据库",
      descDesk:
        "检测到应用在上次优化阶段（第 3/6 步）意外退出。启动时底层已自动清理残留临时副本并校验原数据库。",
      descMob: "检测到应用在上次优化途中退出。本次启动已完成残留临时文件清理并核实原数据库。",
      safety: "经底层启动校验确认：原数据库（未替换）完整无损，同步核验凭证有效。",
      usable: "当前可正常编辑笔记与增量同步，无任何内容丢失。",
      next: "如需释放空间，可在保持应用前台或供电充足时重新执行优化。",
      primaryLabel: "重新优化…",
      secondaryLabel: "知道了",
    },
    "integrity-failed": {
      tone: "danger",
      badge: "已回退至原数据库",
      title: "优化副本完整性校验未通过，已自动弃用",
      descDesk:
        "在第 4/6 步校验新生成的压缩副本时发现索引页校验异常（诊断码：SQLITE_CORRUPT_VTAB_PAGE_91402），已立即丢弃该副本。",
      descMob:
        "第 4/6 步校验压缩副本未通过（诊断码：SQLITE_CORRUPT_PAGE_41820），系统已自动丢弃临时副本。",
      safety: "经底层确认：原始数据库全程未被覆盖，当前仍使用原数据库，数据完整安全。",
      usable: "已恢复原数据库的正常编辑与同步能力，不影响日常使用。",
      next: "建议先检查磁盘健康状况，或复制诊断信息反馈给支持团队，暂勿反复重试。",
      primaryLabel: "复制诊断信息",
      secondaryLabel: "关闭",
    },
    "sync-pending": {
      tone: "warn",
      badge: "本地已完成 · 同步待恢复",
      title: "空间优化已完成，但增量同步暂未恢复连接",
      descDesk:
        "数据库已从 1.42 GB 压缩至 998.4 MB（释放 455.2 MB）并通过完整性校验，核验凭证已更新；但重连同步服务超时。",
      descMob:
        "数据库已从 684.5 MB 压缩至 472.0 MB（释放 212.5 MB）并通过完整性校验；当前网络暂无法连接同步服务。",
      safety: "经底层确认：本地压缩后数据库完整安全，核验凭证已就绪，下次联网不会触发整库重放。",
      usable: "本机现在即可正常新建与编辑笔记，所有修改会正常记入本地待同步队列。",
      next: "检查网络连接后点击「立即重试同步」，或稍后在同步设置中查看状态。",
      primaryLabel: "立即重试同步",
      secondaryLabel: "稍后处理",
    },
  };

  window.TauOptMock = { ICONS, STAGE_NAMES, SCENES, RUNNING_STATES, EXCEPTIONS };
})();
