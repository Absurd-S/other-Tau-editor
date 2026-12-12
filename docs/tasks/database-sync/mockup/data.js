/*
 * 桌面端与移动端场景目录、子状态矩阵与模拟运行数据
 */
(function (global) {
  "use strict";

  var NS = (global.TauSyncMockup = global.TauSyncMockup || {});

  var DESKTOP_SIDEBAR_GROUPS = [
    {
      label: "通用",
      items: [
        { key: "appearance", label: "外观", icon: "sparkles" },
        { key: "features", label: "功能", icon: "sliders" },
        { key: "sync", label: "同步", icon: "cloud", active: true },
      ],
    },
    {
      label: "数据与扩展",
      items: [
        { key: "transfer", label: "导入与导出", icon: "fileText" },
        { key: "cache", label: "剪藏与缓存", icon: "folder" },
        { key: "plugins", label: "插件", icon: "plug" },
      ],
    },
  ];

  var DESKTOP_SCENES = [
    {
      id: "onboarding",
      label: "1. 未启用 · 选择与接入",
      brief: "选择同步方式后在下方直接展示对应完整界面；选「增量同步」同页提供本机启用与配对加入。",
      substates: [
        { id: "ready", label: "增量同步 · 就绪" },
        { id: "unconfigured", label: "尚未配置服务" },
        { id: "preparing", label: "新库首次准备中" },
        { id: "legacy-guide", label: "老用户升级引导" },
        { id: "legacy-plugins", label: "旧插件留本机只读" },
        { id: "legacy-migrating", label: "老库准备中" },
        { id: "pair-downloading", label: "配对下载资料中" },
        { id: "pair-retained", label: "配对中断 · 断点续传" },
        { id: "pair-version", label: "配对 · 版本不兼容" },
      ],
    },
    {
      id: "daily-status",
      label: "2. 已启用 · 日常运行整页",
      brief:
        "完整增量同步页：运行状态、本机配对码、已同步设备、云端自动整理同页纵向排布，无需跳转。",
      substates: [
        { id: "realtime-connected", label: "实时同步已连接" },
        { id: "realtime-degraded", label: "实时中断 · 降级轮询" },
        { id: "synced", label: "已同步（常规轮询）" },
        { id: "manual-pending", label: "自动关闭 · 有待同步改动" },
        { id: "syncing", label: "正在同步" },
        { id: "paused", label: "已暂停" },
        { id: "weak-network", label: "弱网等待重连" },
        { id: "error", label: "需处理的错误" },
        { id: "constraint-converged", label: "自动合并记录" },
      ],
    },
    {
      id: "devices-pair",
      label: "3. 已启用 · 配对码与设备",
      brief: "同页直接展开本机配对信息与二维码，以及移除设备二次确认弹窗。",
      substates: [
        { id: "pair-open", label: "展开本机配对码与二维码" },
        { id: "remove-modal", label: "移除设备二次确认" },
      ],
    },
    {
      id: "cloud-gc",
      label: "4. 已启用 · 云端自动整理",
      brief: "云端附件与旧历史默认后台自动整理，无需手动操作；仅在等待离线设备或需暂缓时轻提示。",
      substates: [
        { id: "auto-idle", label: "自动整理 · 正常" },
        { id: "auto-running", label: "后台自动整理中" },
        { id: "auto-waiting", label: "等待离线设备上线" },
        { id: "auto-aborted", label: "已暂缓/中止" },
        { id: "auto-unsupported", label: "服务不支持自动清理" },
        { id: "manual-dryrun", label: "手动立即检查（折叠入口）" },
      ],
    },
    {
      id: "diagnostics",
      label: "5. 已启用 · 排障诊断预览",
      brief: "在同步状态卡内原地展开脱敏诊断摘要，不含正文、对话、附件、账号或路径。",
      substates: [{ id: "summary", label: "展开脱敏诊断摘要" }],
    },
    {
      id: "overwrite",
      label: "6. 覆盖同步 · 完整视图",
      brief:
        "选中「覆盖同步」时下方只展示覆盖同步完整界面：版本对比、两阶段进度、大文件保护与强传确认。",
      substates: [
        { id: "latest", label: "版本一致与规则" },
        { id: "remote-newer", label: "云端有更新（拉取/强传）" },
        { id: "syncing-phases", label: "两阶段进度条" },
        { id: "large-file", label: "大文件拦截与弹窗" },
      ],
    },
    {
      id: "plugin-sync-server",
      label: "7. 插件设置 · 实时同步服务",
      brief:
        "tau.sync-server 插件详情设置页：连接配置、HTTPS 与 WebSocket 双通道检测、悬浮保存条与自部署速查。",
      substates: [
        { id: "connected", label: "连接正常 · 实时可用" },
        { id: "unconfigured", label: "首次未配置" },
        { id: "dirty", label: "编辑中 · 未保存修改" },
        { id: "ws-blocked", label: "代理拦截实时连接" },
        { id: "auth-error", label: "令牌或空间错误" },
      ],
    },
  ];

  var MOBILE_SCENES = [
    {
      id: "m-home",
      label: "1. 我的 › 同步首页",
      brief:
        "手机端「我的 › 同步」清晰呈现当前模式（增量同步 / 覆盖同步）、同步服务与首次配置列表。",
      substates: [
        { id: "incremental-home", label: "增量同步首页" },
        { id: "overwrite-home", label: "覆盖同步首页" },
        { id: "unconfigured", label: "未配置同步服务" },
      ],
    },
    {
      id: "m-pair",
      label: "2. 配对加入与续传",
      brief: "手机端粘贴配对码 / 扫码配对入口、分阶段基线拉取（含后台挂起提示）与断点续传。",
      substates: [
        { id: "input", label: "输入或扫码配对" },
        { id: "progress", label: "拉取基线与后台提示" },
        { id: "retained", label: "断点续传态" },
      ],
    },
    {
      id: "m-incremental",
      label: "3. 增量同步全状态",
      brief: "手机端增量同步 6 种状态切换、暂停/恢复控制、弱网保全与零隐私诊断复制。",
      substates: [
        { id: "realtime-connected", label: "实时同步已连接" },
        { id: "realtime-degraded", label: "实时中断 · 降级轮询" },
        { id: "synced", label: "已同步（常规轮询）" },
        { id: "manual-pending", label: "自动关闭 · 有待同步改动" },
        { id: "preparing", label: "准备中" },
        { id: "syncing", label: "正在同步" },
        { id: "paused", label: "已暂停" },
        { id: "weak-network", label: "弱网等待" },
        { id: "error", label: "需重试错误" },
      ],
    },
    {
      id: "m-devices-gc",
      label: "4. 设备与自动参与整理",
      brief:
        "手机端设备列表、移除设备 Bottom Sheet，以及电脑发起整理时手机自动参与确认与一键中止。",
      substates: [
        { id: "participating", label: "自动参与整理中" },
        { id: "idle", label: "暂无整理 · 设备管理" },
      ],
    },
    {
      id: "m-overwrite",
      label: "5. 覆盖同步与长按确认",
      brief:
        "居中 Orb 主按钮随版本变化、大文件 Bottom Sheet、以及「整库覆盖」1.6 秒真实按住确认交互。",
      substates: [
        { id: "remote-newer", label: "云端有更新（下载更新）" },
        { id: "local-newer", label: "本机更新（大文件提示）" },
        { id: "latest", label: "已是最新（立即同步）" },
        { id: "overwrite-drawer", label: "整库覆盖 · 长按确认" },
      ],
    },
    {
      id: "m-help-showcase",
      label: "6. 移动端 ? 说明抽屉",
      brief: "集中体验移动端全部 ? 问号说明的半屏 Bottom Sheet（任意其他页面的 ? 图标同样可点）。",
      substates: [{ id: "all-topics", label: "全部 ? 说明入口" }],
    },
    {
      id: "m-provider-sync-server",
      label: "7. 插件配置 · 实时同步服务",
      brief: "移动端独立二级配置页（SyncProviderPage）：服务器连接、双通道检测与设为当前服务。",
      substates: [
        { id: "connected", label: "连接正常 · 实时可用" },
        { id: "unconfigured", label: "首次未配置" },
        { id: "ws-blocked", label: "代理拦截实时连接" },
        { id: "auth-error", label: "令牌或空间错误" },
      ],
    },
  ];

  var PROVIDERS = [
    {
      id: "self-hosted-realtime",
      letter: "R",
      tileClass: "accent",
      name: "实时同步服务",
      summary: "未配置",
      realtimeCapable: true,
      configured: false,
      current: false,
    },
    {
      id: "webdav",
      letter: "W",
      tileClass: "t2",
      name: "WebDAV 存储",
      summary: "dav.example.net/tau-vault",
      realtimeCapable: false,
      configured: true,
      current: true,
    },
    {
      id: "s3",
      letter: "S",
      tileClass: "t4",
      name: "S3 同步存储",
      summary: "未配置",
      realtimeCapable: false,
      configured: false,
      current: false,
    },
    {
      id: "oss",
      letter: "O",
      tileClass: "t1",
      name: "阿里云 OSS 同步存储",
      summary: "未配置",
      realtimeCapable: false,
      configured: false,
      current: false,
    },
    {
      id: "github",
      letter: "G",
      tileClass: "t3",
      name: "GitHub 同步存储",
      summary: "未配置",
      realtimeCapable: false,
      configured: false,
      current: false,
    },
  ];

  var PAIRING_SAMPLE =
    "tau-pair:v2:eyJsaWJyYXJ5SWQiOiJsaWJfOWY4YzJhMTEiLCJwcm90b2NvbEVwb2NoIjozLCJwcm92aWRlciI6IndlYmRhdiIsImxpYnJhcnlOYW1lIjoi56CU56m25LiO5YaZ5L2cIiwiY2hlY2tzdW0iOiJhNzJjOWUxNCJ9";

  var DIAGNOSTICS_SUMMARY = {
    schema: "tau.replica.diagnostics",
    exportedAt: "2026-12-10T12:48:15.000Z",
    privacyGuarantee: {
      containsNoteContent: false,
      containsChatMessages: false,
      containsAttachmentBytes: false,
      containsCredentialsOrUrls: false,
      containsAbsolutePaths: false,
    },
    replica: {
      libraryFingerprint: "lib_9f8c2a11",
      actorShortId: "ac71e904",
      mode: "incremental",
      protocolEpoch: 3,
      providerKind: "webdav",
      phase: "idle",
      paused: false,
    },
    facets: {
      lifecycle: { state: "ready", uptimeSec: 4218, lastReconnectReason: null },
      capture: { pendingLocalOps: 0, lastSequence: 632419, transactionRetries: 0 },
      plan: { remoteHeadLag: 0, baselinePagesVerified: 24, pendingBatches: 0 },
      commit: { appliedEvents24h: 148, hardConstraintConvergences: 2, rollbackCount: 0 },
      transport: { inflightRequests: 0, retries24h: 1, lastLatencyMs: 142 },
      resource: { verifiedChunks: 3486, pendingUploads: 0, pendingDownloads: 0, gcActivePlans: 0 },
    },
    peers: {
      activeCount: 2,
      unconfirmedCount: 1,
      retiredCount: 1,
    },
    recentConstraintConvergences: [
      {
        code: "UNIQUE_SLUG_AUTO_SUFFIX",
        table: "articles",
        resolution: "deterministic-actor-order",
        at: "2026-12-10T11:20:04Z",
      },
      {
        code: "DELETED_PARENT_REHOME",
        table: "project_tasks",
        resolution: "moved-to-inbox",
        at: "2026-12-10T09:14:32Z",
      },
    ],
  };

  function createInitialState() {
    return {
      platform: "desktop",
      themeMode: "light",
      desktopScene: "onboarding",
      desktopSubstate: "ready",
      mobileScene: "m-home",
      mobileSubstate: "incremental-home",
      desktopTab: "sync",
      selectedSyncMode: "incremental",
      activeLibrary: "研究与写作.db",

      // 场景内交互态
      pairCardOpen: false,
      pairingCardOpen: false,
      showQrInPairing: true,
      autoSyncEnabled: true,
      autoSyncIntervalMin: 5,
      syncOnForeground: true,
      lastSyncedAt: "刚刚 · 22:03",
      pendingLocalCount: 0,
      resourceDownloadMode: "on-demand", // "on-demand" | "idle-prefetch"
      attachmentPreviewState: "loading", // "loading" | "offline"
      realtimeServerUrl: "https://sync.example.com",
      realtimeToken: "tau_rt_8f92c1e4a7b0f319",
      realtimeNamespace: "default",
      realtimeSavedUrl: "https://sync.example.com",
      realtimeSavedToken: "tau_rt_8f92c1e4a7b0f319",
      realtimeSavedNamespace: "default",
      realtimeConfigured: true,
      realtimeProviderActive: false,
      pluginDetailTab: "settings", // "intro" | "settings" | "permissions" | "versions"
      pluginEnabled: true,
      pluginFromSync: true,
      pluginFromScene: "onboarding",
      pluginFromSubstate: "ready",
      pluginSecretVisible: false,
      pluginProxyHelpOpen: false,
      pluginCheckState: "connected", // "idle" | "testing" | "connected" | "ws-blocked" | "auth-error"
      autoGcEnabled: true,
      autoGcManualOpen: false,
      legacyPluginConsent: false,
      legacyPluginsRefreshed: false,
      pairFormName: "研究与写作",
      pairFormCode: "",
      pairFormDir: "~/Documents/TauLibraries",
      pairRetainedMode: "resume",
      dailyErrorType: "auth",
      diagnosticsExpanded: false,
      constraintDetailOpen: false,

      // 设备列表（可真实触发移除）
      devices: [
        {
          actor: "ac71e904b82e",
          name: 'MacBook Pro 16"',
          kind: "laptop",
          current: true,
          state: "active",
          lastSync: "刚刚 · 20:52",
        },
        {
          actor: "fe209b17c41a",
          name: "iPhone 16 Pro",
          kind: "phone",
          current: false,
          state: "active",
          lastSync: "3 分钟前 · 20:49",
        },
        {
          actor: "77d41c09aa52",
          name: "iPad Air（书房）",
          kind: "tablet",
          current: false,
          state: "unconfirmed",
          lastSync: "6 天前 · 离线中",
        },
        {
          actor: "12a80f3c66e1",
          name: "旧 MacBook Air 2020",
          kind: "laptop",
          current: false,
          state: "retired",
          lastSync: "2026-10-18 14:12",
        },
      ],

      // 未适配旧插件列表
      legacyPlugins: [
        {
          pluginId: "weread",
          title: "微信读书同步",
          count: 32,
          note: "旧版划线笔记表尚未声明增量契约",
        },
        {
          pluginId: "anki-bridge",
          title: "Anki 卡片桥接",
          count: 14,
          note: "旧版牌组映射记录待插件迁移",
        },
      ],

      // 覆盖同步交互态
      launchCheck: true,
      largeThresholdMB: 50,
      overwriteDetailsOpen: false,
      overwriteFileFilter: "all",
      overwriteResourceStopped: false,
      excludedFiles: [
        { name: "2026-产品评审录屏-完整版.mov", size: "184.6 MB", scope: "upload" },
        { name: "扫描版参考书-算法导论.pdf", size: "76.2 MB", scope: "download" },
      ],
      largeFileCandidates: [
        { name: "访谈原声录音-第04期.wav", sizeMB: 82.4, direction: "upload", checked: false },
        { name: "实验演示视频-4K.mp4", sizeMB: 146.8, direction: "upload", checked: false },
        { name: "论文附图高清压缩包.zip", sizeMB: 61.5, direction: "download", checked: false },
      ],
      largeRememberSkipped: true,
      resourceFileEntries: [
        {
          name: "diagram-sync-architecture.png",
          size: "1.4 MB",
          dir: "upload",
          status: "uploaded",
          time: "2 分钟前",
        },
        {
          name: "meeting-whiteboard-1210.webp",
          size: "842 KB",
          dir: "download",
          status: "downloaded",
          time: "5 分钟前",
        },
        {
          name: "访谈原声录音-第04期.wav",
          size: "82.4 MB",
          dir: "upload",
          status: "large",
          time: "待确认",
        },
        {
          name: "voice-memo-20261210.m4a",
          size: "4.8 MB",
          dir: "upload",
          status: "error",
          time: "连接超时",
        },
        {
          name: "cover-reading-notes.jpg",
          size: "612 KB",
          dir: null,
          status: "skipped",
          time: "两端一致",
        },
      ],

      // 移动端交互态
      mobileOverwriteDirection: "upload",
      mobileSheet: null, // { kind: 'help'|'remove-device'|'large-files'|'overwrite-confirm'|'scan-qr', payload }
      mobileGcCancelled: false,
      mobilePairName: "研究与写作",
      mobilePairCode: "",
    };
  }

  NS.DESKTOP_SIDEBAR_GROUPS = DESKTOP_SIDEBAR_GROUPS;
  NS.DESKTOP_SCENES = DESKTOP_SCENES;
  NS.MOBILE_SCENES = MOBILE_SCENES;
  NS.PROVIDERS = PROVIDERS;
  NS.PAIRING_SAMPLE = PAIRING_SAMPLE;
  NS.DIAGNOSTICS_SUMMARY = DIAGNOSTICS_SUMMARY;
  NS.createInitialState = createInitialState;
})(window);
