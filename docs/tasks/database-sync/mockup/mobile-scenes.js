/*
 * 移动端竖屏外框与 6 个极简原生场景 + Bottom Sheet（主界面无说明负担，概念收进 ? 抽屉）
 */
(function (global) {
  "use strict";

  var NS = (global.TauSyncMockup = global.TauSyncMockup || {});

  function renderMobileStage(state) {
    var icon = NS.icon;
    var navTitleMap = {
      "m-home": "同步",
      "m-pair": "连接资料库",
      "m-incremental": "增量同步",
      "m-devices-gc": "设备与整理",
      "m-overwrite": state.mobileSubstate === "overwrite-drawer" ? "整库覆盖" : "覆盖同步",
      "m-help-showcase": "同步说明",
      "m-provider-sync-server": "实时同步服务",
    };
    var navTitle = navTitleMap[state.mobileScene] || "同步";
    var isProviderPage = state.mobileScene === "m-provider-sync-server";
    var providerDirty =
      state.realtimeServerUrl !== state.realtimeSavedUrl ||
      state.realtimeToken !== state.realtimeSavedToken ||
      state.realtimeNamespace !== state.realtimeSavedNamespace;
    var navRightHtml = isProviderPage
      ? '<button type="button" class="phone-nav-action"' +
        (providerDirty || state.pluginCheckState === "idle" ? "" : " disabled") +
        ' data-action="save-test-plugin-form">保存</button>'
      : "";

    var bodyHtml = "";
    switch (state.mobileScene) {
      case "m-home":
        bodyHtml = renderMobileHome(state);
        break;
      case "m-pair":
        bodyHtml = renderMobilePair(state);
        break;
      case "m-incremental":
        bodyHtml = renderMobileIncremental(state);
        break;
      case "m-devices-gc":
        bodyHtml = renderMobileDevicesGc(state);
        break;
      case "m-overwrite":
        bodyHtml = renderMobileOverwrite(state);
        break;
      case "m-help-showcase":
        bodyHtml = renderMobileHelpShowcase();
        break;
      case "m-provider-sync-server":
        bodyHtml = renderMobileSyncServerPage(state);
        break;
      default:
        bodyHtml = renderMobileHome(state);
    }

    return (
      '<div class="mobile-stage">' +
      '  <div class="phone-frame" aria-label="移动端同步预览">' +
      '    <div class="phone-screen">' +
      '      <div class="phone-statusbar">' +
      '        <span class="tabular">20:54</span>' +
      '        <div class="phone-notch" aria-hidden="true"></div>' +
      "        <span>5G · 92%</span>" +
      "      </div>" +
      '      <div class="phone-navbar">' +
      '        <button type="button" class="phone-back" data-action="mobile-back">' +
      icon("chevronLeft", 16) +
      "<span>" +
      (isProviderPage ? "同步" : "我的") +
      "</span></button>" +
      '        <span class="phone-nav-title">' +
      NS.esc(navTitle) +
      "</span>" +
      '        <div class="phone-nav-right">' +
      navRightHtml +
      "</div>" +
      "      </div>" +
      '      <div class="phone-scroll">' +
      bodyHtml +
      "      </div>" +
      '      <div class="phone-homebar"><span></span></div>' +
      renderMobileSheet(state) +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  /* 场景 1：移动端「我的 › 同步」首页 */
  function renderMobileHome(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var esc = NS.esc;
    var sub = state.mobileSubstate;

    if (sub === "unconfigured") {
      return (
        '<div class="m-card m-hero">' +
        '  <div class="m-orb accent">' +
        icon("cloud", 28) +
        "</div>" +
        "  <h3>尚未配置同步服务</h3>" +
        "</div>" +
        '<div class="m-label"><span>选择存储服务</span></div>' +
        '<div class="m-card">' +
        NS.PROVIDERS.map(function (p) {
          var isRt = p.id === "self-hosted-realtime";
          return (
            '<button type="button" class="m-row clickable" ' +
            (isRt
              ? 'data-action="open-sync-server-plugin"'
              : 'data-action="jump-mobile" data-scene="m-home" data-sub="incremental-home"') +
            ">" +
            '  <span class="item-icon ' +
            p.tileClass +
            '"><strong>' +
            esc(p.letter) +
            "</strong></span>" +
            '  <span class="item-body"><span class="item-title">' +
            esc(p.name) +
            (p.realtimeCapable ? ' <span class="chip soft-accent">实时推送</span>' : "") +
            "</span></span>" +
            '  <span style="color:var(--tau-ink-3)">' +
            icon("chevronRight", 16) +
            "</span>" +
            "</button>"
          );
        }).join("") +
        '  <button type="button" class="m-row clickable" data-action="toast" data-msg="已打开插件中心 · 同步分类">' +
        '    <span class="item-body" style="color:var(--tau-accent-text);font-weight:500">添加更多同步服务</span>' +
        '    <span style="color:var(--tau-ink-3)">' +
        icon("chevronRight", 16) +
        "</span>" +
        "  </button>" +
        "</div>"
      );
    }

    if (sub === "overwrite-home") {
      return (
        '<div class="m-card m-hero">' +
        '  <div class="m-orb warn">' +
        icon("cloudDown", 28) +
        "</div>" +
        '  <div style="display:flex;align-items:center;justify-content:center;gap:6px"><span class="chip"><span class="chip-dot"></span>覆盖同步</span>' +
        help("overwrite-no-auto") +
        "</div>" +
        '  <h3 style="margin-top:6px">云端有更新</h3>' +
        '  <p class="tabular" style="margin-top:4px">本机 v42 · 云端 v45</p>' +
        "</div>" +
        '<div style="margin-top:10px"><button type="button" class="m-action-btn primary" data-action="jump-mobile" data-scene="m-overwrite" data-sub="remote-newer">下载更新</button></div>' +
        '<div class="m-label"><span>多端同步</span></div>' +
        '<div class="m-card">' +
        '  <button type="button" class="m-row clickable" data-action="jump-mobile" data-scene="m-pair" data-sub="input">' +
        '    <span class="item-icon accent">' +
        icon("link", 16) +
        "</span>" +
        '    <span class="item-body"><span class="item-title">连接其他设备的资料库</span></span>' +
        '    <span style="color:var(--tau-ink-3)">' +
        icon("chevronRight", 16) +
        "</span>" +
        "  </button>" +
        '  <button type="button" class="m-row clickable" data-action="jump-mobile" data-scene="m-overwrite" data-sub="overwrite-drawer">' +
        '    <span class="item-icon t5">' +
        icon("shieldAlert", 16) +
        "</span>" +
        '    <span class="item-body"><span class="item-title">整库覆盖</span></span>' +
        '    <span style="color:var(--tau-ink-3)">' +
        icon("chevronRight", 16) +
        "</span>" +
        "  </button>" +
        "</div>"
      );
    }

    // incremental-home
    var homeRt = state.autoSyncEnabled && state.realtimeProviderActive;
    var homePending = !state.autoSyncEnabled && state.pendingLocalCount > 0;
    var homeClosed = !state.autoSyncEnabled && !homePending;
    return (
      '<div class="m-card m-hero">' +
      '  <div class="m-orb ' +
      (homePending ? "info" : homeClosed ? "accent" : "ok") +
      '">' +
      icon(homePending ? "cloudUp" : homeRt ? "radio" : "checkCircle", 28) +
      "</div>" +
      '  <div style="display:flex;align-items:center;justify-content:center;gap:6px">' +
      '    <span class="chip soft-accent">增量同步</span>' +
      (homeRt ? '<span class="chip ok"><span class="chip-dot"></span>实时同步已连接</span>' : "") +
      "  </div>" +
      '  <h3 style="margin-top:6px">' +
      (homePending
        ? "本机有待同步改动"
        : homeClosed
          ? "自动同步已关闭"
          : homeRt
            ? "实时同步已连接"
            : "已同步") +
      "</h3>" +
      "  <p>" +
      (homePending
        ? state.pendingLocalCount + " 条修改保留在本机 · 上次同步 " + state.lastSyncedAt
        : homeClosed
          ? "本机改动已安全保留，可随时手动立即同步"
          : homeRt
            ? "本机修改约 1 秒自动推送 · 上次同步 " + state.lastSyncedAt
            : "上次同步 " + state.lastSyncedAt) +
      "</p>" +
      '  <div class="m-btn-pair" style="margin-top:14px">' +
      '    <button type="button" class="m-action-btn primary" data-action="sync-now-incremental">立即同步</button>' +
      '    <button type="button" class="m-action-btn" data-action="jump-mobile" data-scene="m-incremental" data-sub="' +
      (homeRt ? "realtime-connected" : "synced") +
      '">状态</button>' +
      "  </div>" +
      "</div>" +
      renderMobileAutoSyncCard(state, homeRt, false) +
      renderMobileDownloadModeCard(state) +
      '<div class="m-label"><span>管理</span></div>' +
      '<div class="m-card">' +
      '  <button type="button" class="m-row clickable" data-action="jump-mobile" data-scene="m-devices-gc" data-sub="participating">' +
      '    <span class="item-icon t2">' +
      icon("laptop", 16) +
      "</span>" +
      '    <span class="item-body"><span class="item-title">已同步设备与整理</span></span>' +
      '    <span class="chip soft-accent">3 台</span>' +
      '    <span style="color:var(--tau-ink-3)">' +
      icon("chevronRight", 15) +
      "</span>" +
      "  </button>" +
      '  <button type="button" class="m-row clickable" data-action="jump-mobile" data-scene="m-pair" data-sub="input">' +
      '    <span class="item-icon t1">' +
      icon("qr", 16) +
      "</span>" +
      '    <span class="item-body"><span class="item-title">连接其他设备的资料库</span></span>' +
      '    <span style="color:var(--tau-ink-3)">' +
      icon("chevronRight", 15) +
      "</span>" +
      "  </button>" +
      "</div>" +
      '<div class="m-label"><span>服务与资料库</span></div>' +
      '<div class="m-card">' +
      '  <button type="button" class="m-row clickable" data-action="open-sync-server-plugin">' +
      '    <span class="item-icon ' +
      (state.realtimeProviderActive ? "accent" : "t2") +
      '"><strong>' +
      (state.realtimeProviderActive ? "R" : "W") +
      "</strong></span>" +
      '    <span class="item-body"><span class="item-title">' +
      (state.realtimeProviderActive ? "实时同步服务" : "WebDAV 存储") +
      '</span><span class="item-meta mono">' +
      (state.realtimeProviderActive
        ? esc(state.realtimeSavedUrl.replace(/^https?:\/\//, ""))
        : "dav.example.net/tau-vault") +
      "</span></span>" +
      '    <span class="chip soft-ok">' +
      (state.realtimeProviderActive ? "实时推送" : "正常") +
      "</span>" +
      '    <span style="color:var(--tau-ink-3)">' +
      icon("chevronRight", 15) +
      "</span>" +
      "  </button>" +
      '  <div class="m-row">' +
      '    <span class="item-icon t3">' +
      icon("database", 16) +
      "</span>" +
      '    <span class="item-body"><span class="item-title">研究与写作.db</span></span>' +
      "  </div>" +
      "</div>"
    );
  }

  /* 场景 2：移动端配对加入与断点续传 */
  function renderMobilePair(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var esc = NS.esc;
    var sub = state.mobileSubstate;

    if (sub === "progress") {
      return (
        '<div class="m-card m-card-pad">' +
        '  <div style="display:flex;align-items:center;justify-content:space-between">' +
        "    <strong>正在下载资料</strong>" +
        '    <span class="chip accent"><span class="chip-dot"></span>62%</span>' +
        "  </div>" +
        '  <div class="progress-wrap">' +
        '    <div class="progress-head"><span>15 / 24 · 204 / 330 MiB</span><span class="tabular">62%</span></div>' +
        '    <div class="progress-track"><div class="progress-fill" style="width:62%"></div></div>' +
        "  </div>" +
        '  <div class="m-btn-pair" style="margin-top:14px">' +
        '    <button type="button" class="m-action-btn" data-action="jump-mobile" data-scene="m-pair" data-sub="retained">模拟中断</button>' +
        '    <button type="button" class="m-action-btn primary" data-action="jump-mobile" data-scene="m-incremental" data-sub="synced">模拟完成</button>' +
        "  </div>" +
        "</div>" +
        '<div class="m-note">切到后台时系统可能暂停网络，回前台自动续传。</div>'
      );
    }

    if (sub === "retained") {
      return (
        '<div class="m-card m-card-pad">' +
        '  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">' +
        "    <strong>上次配对尚未结束</strong>" +
        "  </div>" +
        '  <div class="progress-wrap" style="margin-top:4px">' +
        '    <div class="progress-head"><span>研究与写作 · 已保留 15 / 24</span><span class="tabular">62%</span></div>' +
        '    <div class="progress-track"><div class="progress-fill warn" style="width:62%"></div></div>' +
        "  </div>" +
        '  <div style="display:flex;flex-direction:column;gap:8px;margin-top:14px">' +
        '    <button type="button" class="m-action-btn primary" data-action="jump-mobile" data-scene="m-pair" data-sub="progress">继续保留的配对</button>' +
        '    <button type="button" class="m-action-btn" data-action="jump-mobile" data-scene="m-pair" data-sub="input">保留并重新填写</button>' +
        "  </div>" +
        "</div>"
      );
    }

    // input
    return (
      '<div class="m-card m-card-pad">' +
      '  <button type="button" class="m-action-btn" style="margin-bottom:12px" data-action="open-mobile-sheet" data-sheet="scan-qr">' +
      icon("qr", 16) +
      "扫码配对</button>" +
      '  <div class="field">' +
      '    <label class="field-label"><span>本机资料库名称</span></label>' +
      '    <input type="text" class="input" data-bind="mobilePairName" value="' +
      esc(state.mobilePairName) +
      '" />' +
      "  </div>" +
      '  <div class="field">' +
      '    <label class="field-label"><span>配对信息</span><button type="button" class="help-inline-link" data-action="fill-mobile-pair">填入示例</button></label>' +
      '    <textarea class="textarea mono" rows="3" data-bind="mobilePairCode" placeholder="粘贴配对码…">' +
      esc(state.mobilePairCode) +
      "</textarea>" +
      "  </div>" +
      '  <button type="button" class="m-action-btn primary" style="margin-top:8px"' +
      (state.mobilePairCode.trim() ? "" : " disabled") +
      ' data-action="jump-mobile" data-scene="m-pair" data-sub="progress">添加资料库</button>' +
      "</div>"
    );
  }

  /* 移动端复用的「自动同步」设置卡（实时推送在线时隐藏频率选择，非实时/降级时展示） */
  function renderMobileAutoSyncCard(state, isRtOnline, isRtDegraded) {
    var help = NS.helpTrigger;
    var freqs = [
      { min: 1, label: "1 分钟" },
      { min: 5, label: "5 分钟（推荐）" },
      { min: 10, label: "10 分钟" },
    ];
    var freqHtml = freqs
      .map(function (f) {
        return (
          '<button type="button" class="' +
          (state.autoSyncIntervalMin === f.min ? "active" : "") +
          '" data-action="set-sync-interval" data-min="' +
          f.min +
          '">' +
          f.label +
          "</button>"
        );
      })
      .join("");
    var nextHint = isRtOnline
      ? "实时推送在线，修改约 1 秒同步"
      : isRtDegraded
        ? "实时中断，已暂切每 " + state.autoSyncIntervalMin + " 分钟检查"
        : state.autoSyncIntervalMin === 1
          ? "预计 1 分钟内自动同步"
          : "预计约 " + (state.autoSyncIntervalMin - 1) + " 分钟后自动同步";

    return (
      '<div class="m-label"><span>自动同步</span></div>' +
      '<div class="m-card">' +
      '  <div class="m-row">' +
      '    <div class="item-body"><div class="item-title">自动同步</div>' +
      '    <div class="item-meta">' +
      (state.autoSyncEnabled ? nextHint : "不进行后台自动同步，修改保留在本机") +
      "</div></div>" +
      '    <button type="button" role="switch" aria-checked="' +
      (state.autoSyncEnabled ? "true" : "false") +
      '" class="switch' +
      (state.autoSyncEnabled ? " on" : "") +
      '" data-action="toggle-auto-sync" aria-label="自动同步"></button>' +
      "  </div>" +
      (state.autoSyncEnabled && !isRtOnline
        ? '  <div class="m-row" style="flex-direction:column;align-items:stretch;gap:8px">' +
          '    <div><div class="item-title">同步频率 ' +
          help("auto-sync-frequency") +
          "</div>" +
          (isRtDegraded ? '<div class="item-meta">实时连接恢复前，暂按此频率定时检查</div>' : "") +
          "    </div>" +
          '    <div class="seg-inline" style="width:100%;display:grid;grid-template-columns:repeat(3,1fr)">' +
          freqHtml +
          "</div>" +
          "  </div>"
        : "") +
      (state.autoSyncEnabled
        ? '  <div class="m-row">' +
          '    <div class="item-body"><div class="item-title">打开或回到前台时立即同步</div></div>' +
          '    <button type="button" role="switch" aria-checked="' +
          (state.syncOnForeground ? "true" : "false") +
          '" class="switch' +
          (state.syncOnForeground ? " on" : "") +
          '" data-action="toggle-sync-foreground" aria-label="打开或回到前台时立即同步"></button>' +
          "  </div>"
        : "") +
      "</div>"
    );
  }

  /* 移动端复用的「附件下载方式」设置卡 + 懒加载轻占位态 */
  function renderMobileDownloadModeCard(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var isOnDemand = state.resourceDownloadMode !== "idle-prefetch";
    var previewOffline = state.attachmentPreviewState === "offline";

    return (
      '<div class="m-label"><span>附件下载方式</span>' +
      help("resource-download-mode") +
      "</div>" +
      '<div class="m-card">' +
      '  <button type="button" class="m-row clickable radio-row' +
      (isOnDemand ? " selected" : "") +
      '" role="radio" aria-checked="' +
      (isOnDemand ? "true" : "false") +
      '" data-action="set-download-mode" data-mode="on-demand">' +
      '    <span class="mode-radio" aria-hidden="true"></span>' +
      '    <span class="item-body"><span class="item-title">按需加载 <span class="chip soft-accent">推荐</span></span>' +
      '    <span class="item-meta">打开笔记或查看图片、音频、PDF 时自动下载，最省流量与空间</span></span>' +
      "  </button>" +
      '  <button type="button" class="m-row clickable radio-row' +
      (!isOnDemand ? " selected" : "") +
      '" role="radio" aria-checked="' +
      (!isOnDemand ? "true" : "false") +
      '" data-action="set-download-mode" data-mode="idle-prefetch">' +
      '    <span class="mode-radio" aria-hidden="true"></span>' +
      '    <span class="item-body"><span class="item-title">闲时预同步</span>' +
      '    <span class="item-meta">空闲时提前下载最近看过的附件，离线也能直接打开</span></span>' +
      "  </button>" +
      '  <div class="m-row" style="flex-direction:column;align-items:stretch;gap:8px">' +
      '    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">' +
      '      <span class="item-meta">未下载附件占位示意</span>' +
      '      <div class="seg-inline">' +
      '        <button type="button" class="' +
      (!previewOffline ? "active" : "") +
      '" data-action="set-att-preview" data-preview="loading">获取中</button>' +
      '        <button type="button" class="' +
      (previewOffline ? "active" : "") +
      '" data-action="set-att-preview" data-preview="offline">离线</button>' +
      "      </div>" +
      "    </div>" +
      '    <div class="att-placeholder">' +
      (previewOffline
        ? '<span class="item-icon">' +
          icon("wifiOff", 14) +
          '</span><div class="item-body"><div class="item-title" style="font-size:12px">此附件尚未下载到本机，联网后将自动加载</div><div class="item-meta mono">现场图.png · 3.8 MB</div></div>'
        : '<span class="item-icon accent">' +
          icon("refresh", 14, "spin") +
          '</span><div class="item-body"><div class="item-title" style="font-size:12px">正在获取附件…</div><div class="item-meta mono">现场图.png · 3.8 MB</div></div>') +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  /* 场景 3：移动端增量同步全状态 */
  function renderMobileIncremental(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var sub = state.mobileSubstate;
    var isRtConnected =
      state.autoSyncEnabled &&
      (sub === "realtime-connected" || (state.realtimeProviderActive && sub === "synced"));
    var isRtDegraded = state.autoSyncEnabled && sub === "realtime-degraded";
    var isManualClosed =
      !state.autoSyncEnabled &&
      (sub === "manual-pending" ||
        sub === "synced" ||
        sub === "realtime-connected" ||
        sub === "realtime-degraded");
    var isManualPending =
      sub === "manual-pending" || (isManualClosed && state.pendingLocalCount > 0);
    var pendingNum = Math.max(state.pendingLocalCount, 5);

    var cfgMap = {
      "realtime-connected": {
        orb: "ok",
        ic: "radio",
        chip: '<span class="chip ok"><span class="chip-dot"></span>实时同步已连接</span>',
        title: "实时同步已连接",
        desc: "本机修改约 1 秒自动推送，其他设备改动秒级送达",
      },
      "realtime-degraded": {
        orb: "warn",
        ic: "radio",
        chip: '<span class="chip warn"><span class="chip-dot"></span>已降级轮询</span>',
        title: "实时连接暂时中断",
        desc: "已自动切回每 " + state.autoSyncIntervalMin + " 分钟检查（重连后自动补齐）",
      },
      synced: {
        orb: "ok",
        ic: "checkCircle",
        title: "已同步",
        desc: "上次同步 " + state.lastSyncedAt,
      },
      "manual-pending": {
        orb: "info",
        ic: "cloudUp",
        title: "本机有待同步改动",
        desc: pendingNum + " 条修改已安全保留，可随时手动立即同步",
      },
      "manual-closed": {
        orb: "accent",
        ic: "checkCircle",
        title: "自动同步已关闭",
        desc: "本机改动已安全保留，可随时手动立即同步",
      },
      preparing: {
        orb: "accent",
        ic: "refresh",
        spin: true,
        title: "准备中",
        desc: "首次准备同步",
        progress: 48,
      },
      syncing: {
        orb: "info",
        ic: "refresh",
        spin: true,
        title: "正在同步",
        desc: "3 条修改 · 2 个附件",
        progress: 72,
      },
      paused: { orb: "warn", ic: "pause", title: "已暂停", desc: "待同步 6 条修改" },
      "weak-network": { orb: "warn", ic: "wifiOff", title: "等待重连", desc: "已暂存 4 条修改" },
      error: { orb: "danger", ic: "alert", title: "同步需要重试", desc: "连接超时 · 原资料已保留" },
    };
    var cur = isManualPending
      ? cfgMap["manual-pending"]
      : isManualClosed
        ? cfgMap["manual-closed"]
        : isRtConnected
          ? cfgMap["realtime-connected"]
          : isRtDegraded
            ? cfgMap["realtime-degraded"]
            : cfgMap[sub] || cfgMap.synced;

    return (
      '<div class="m-card m-hero">' +
      '  <div class="m-orb ' +
      cur.orb +
      '">' +
      icon(cur.ic, 28, cur.spin ? "spin" : "") +
      "</div>" +
      '  <div style="display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap"><span class="chip soft-accent">增量同步</span>' +
      (cur.chip || "") +
      "</div>" +
      '  <h3 style="margin-top:6px">' +
      cur.title +
      "</h3>" +
      "  <p>" +
      cur.desc +
      "</p>" +
      (cur.progress
        ? '<div class="progress-wrap" style="text-align:left"><div class="progress-track"><div class="progress-fill" style="width:' +
          cur.progress +
          '%"></div></div></div>'
        : "") +
      "</div>" +
      '<div style="display:flex;flex-direction:column;gap:8px;margin-top:12px">' +
      '  <button type="button" class="m-action-btn primary" data-action="sync-now-incremental">立即同步</button>' +
      '  <div class="m-btn-pair">' +
      (sub === "paused"
        ? '<button type="button" class="m-action-btn" data-action="jump-mobile" data-scene="m-incremental" data-sub="syncing">恢复同步</button>'
        : isRtDegraded
          ? '<button type="button" class="m-action-btn" data-action="jump-mobile" data-scene="m-incremental" data-sub="realtime-connected">尝试重连</button>'
          : '<button type="button" class="m-action-btn" data-action="jump-mobile" data-scene="m-incremental" data-sub="paused">暂停同步</button>') +
      '    <button type="button" class="m-action-btn" data-action="copy-diagnostics">复制诊断摘要</button>' +
      "  </div>" +
      "</div>" +
      renderMobileAutoSyncCard(state, isRtConnected, isRtDegraded) +
      renderMobileDownloadModeCard(state) +
      '<div class="m-note" style="display:flex;align-items:center;justify-content:center;gap:6px;margin-top:6px"><span>诊断摘要不含笔记与密码</span>' +
      help("diagnostics-privacy") +
      "</div>"
    );
  }

  /* 场景 4：移动端已同步设备与自动参与云端整理 */
  function renderMobileDevicesGc(state) {
    var esc = NS.esc;
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var participating = state.mobileSubstate === "participating" && !state.mobileGcCancelled;

    var devRows = state.devices
      .map(function (dev) {
        var isMe = dev.actor === "fe209b17c41a";
        var stText =
          dev.state === "active" ? "参与同步" : dev.state === "unconfirmed" ? "等待确认" : "已移除";
        var ic = dev.kind === "phone" ? "phone" : dev.kind === "tablet" ? "tablet" : "laptop";
        return (
          '<div class="m-row">' +
          '  <span class="item-icon ' +
          (isMe ? "accent" : "t2") +
          '">' +
          icon(ic, 16) +
          "</span>" +
          '  <div class="item-body">' +
          '    <div class="item-title">' +
          esc(dev.name) +
          (isMe ? ' <span class="chip soft-accent">本机</span>' : "") +
          "</div>" +
          '    <div class="item-meta">' +
          stText +
          " · " +
          esc(dev.lastSync) +
          "</div>" +
          "  </div>" +
          (!isMe && dev.state !== "retired"
            ? '<button type="button" class="btn sm danger-soft" data-action="open-mobile-remove" data-actor="' +
              esc(dev.actor) +
              '">移除</button>'
            : "") +
          "</div>"
        );
      })
      .join("");

    return (
      (participating
        ? '<div class="m-label"><span>云端自动整理</span>' +
          help("cloud-gc") +
          "</div>" +
          '<div class="m-card m-card-pad">' +
          '  <div style="display:flex;align-items:center;gap:8px;font-weight:600;color:var(--tau-ink-1)">' +
          icon("refresh", 15, "spin") +
          "<span>正在自动配合清理云端冗余…</span></div>" +
          '  <div class="item-meta" style="margin-top:4px">约 386.4 MB · 不影响使用</div>' +
          '  <button type="button" class="m-action-btn danger-soft" style="margin-top:10px" data-action="mobile-cancel-gc">暂缓本次整理</button>' +
          "</div>"
        : state.mobileGcCancelled
          ? '<div class="m-note">已暂缓本次自动整理，下次空闲时会自动继续。</div>'
          : "") +
      '<div class="m-label"><span>已同步设备</span></div>' +
      '<div class="m-card">' +
      devRows +
      "</div>"
    );
  }

  /* 场景 5：移动端覆盖同步与整库覆盖长按确认 */
  function renderMobileOverwrite(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var sub = state.mobileSubstate;

    if (sub === "overwrite-drawer") {
      return (
        '<div class="m-label"><span>整库覆盖</span></div>' +
        '<div class="m-card">' +
        '  <button type="button" class="m-row clickable" data-action="open-mobile-overwrite" data-dir="upload">' +
        '    <span class="item-icon t5">' +
        icon("cloudUp", 16) +
        "</span>" +
        '    <span class="item-body"><span class="item-title">以本机为准</span><span class="item-meta tabular">v42 → 覆盖云端 v45</span></span>' +
        '    <span style="color:var(--tau-ink-3)">' +
        icon("chevronRight", 16) +
        "</span>" +
        "  </button>" +
        '  <button type="button" class="m-row clickable" data-action="open-mobile-overwrite" data-dir="download">' +
        '    <span class="item-icon t5">' +
        icon("cloudDown", 16) +
        "</span>" +
        '    <span class="item-body"><span class="item-title">以云端为准</span><span class="item-meta tabular">v45 → 覆盖本机 v42</span></span>' +
        '    <span style="color:var(--tau-ink-3)">' +
        icon("chevronRight", 16) +
        "</span>" +
        "  </button>" +
        "</div>" +
        '<div class="m-note">被覆盖一侧未同步的修改无法撤销。</div>'
      );
    }

    var heroCfg =
      sub === "local-newer"
        ? {
            orb: "accent",
            ic: "cloudUp",
            title: "本机版本更新",
            btn: "上传改动",
            action: "open-mobile-large",
            lVer: 46,
            rVer: 45,
          }
        : sub === "latest"
          ? {
              orb: "ok",
              ic: "checkCircle",
              title: "已是最新",
              btn: "立即同步",
              action: "toast-sync-now",
              lVer: 45,
              rVer: 45,
            }
          : {
              orb: "warn",
              ic: "cloudDown",
              title: "云端有更新",
              btn: "下载更新",
              action: "toast-download",
              lVer: 42,
              rVer: 45,
            };

    return (
      '<div class="m-card m-hero">' +
      '  <div class="m-orb ' +
      heroCfg.orb +
      '">' +
      icon(heroCfg.ic, 28) +
      "</div>" +
      '  <div style="display:flex;align-items:center;justify-content:center;gap:6px"><span class="chip"><span class="chip-dot"></span>覆盖同步</span>' +
      help("overwrite-no-auto") +
      "</div>" +
      '  <h3 style="margin-top:6px">' +
      heroCfg.title +
      "</h3>" +
      '  <p class="tabular" style="margin-top:4px">本机 v' +
      heroCfg.lVer +
      " · 云端 v" +
      heroCfg.rVer +
      "</p>" +
      "</div>" +
      '<div style="margin-top:10px">' +
      '  <button type="button" class="m-action-btn primary" data-action="' +
      heroCfg.action +
      '">' +
      heroCfg.btn +
      "</button>" +
      "</div>" +
      '<div class="m-label"><span>内容与更多</span></div>' +
      '<div class="m-card">' +
      '  <button type="button" class="m-row clickable" data-action="open-mobile-large">' +
      '    <span class="item-icon t4">' +
      icon("image", 16) +
      "</span>" +
      '    <span class="item-body"><span class="item-title">资源文件</span><span class="item-meta">3 个大文件待确认</span></span>' +
      '    <span class="chip soft-warn">大文件</span>' +
      '    <span style="color:var(--tau-ink-3)">' +
      icon("chevronRight", 15) +
      "</span>" +
      "  </button>" +
      '  <button type="button" class="m-row clickable" data-action="jump-mobile" data-scene="m-overwrite" data-sub="overwrite-drawer">' +
      '    <span class="item-icon t5">' +
      icon("shieldAlert", 16) +
      "</span>" +
      '    <span class="item-body"><span class="item-title">整库覆盖</span></span>' +
      '    <span style="color:var(--tau-ink-3)">' +
      icon("chevronRight", 15) +
      "</span>" +
      "  </button>" +
      "</div>"
    );
  }

  /* 场景 6：移动端 ? 问号说明抽屉集中预览 */
  function renderMobileHelpShowcase() {
    var keys = [
      "mode-compare",
      "realtime-push",
      "auto-sync-frequency",
      "resource-download-mode",
      "self-hosted-realtime",
      "overwrite-no-auto",
      "legacy-migration",
      "legacy-plugins",
      "conflict-merge",
      "remove-device",
      "cloud-gc",
      "diagnostics-privacy",
    ];
    return (
      '<div class="m-label"><span>常见说明（点击弹出底部抽屉）</span></div>' +
      '<div class="m-card">' +
      keys
        .map(function (k) {
          var topic = NS.HELP_TOPICS[k];
          return (
            '<button type="button" class="m-row clickable" data-help-topic="' +
            k +
            '">' +
            '  <span class="item-body"><span class="item-title">' +
            NS.esc(topic.title) +
            "</span></span>" +
            '  <span class="help-btn" aria-hidden="true">?</span>' +
            "</button>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  /* 场景 7：移动端独立二级页 SyncProviderPage（实时同步服务） */
  function renderMobileSyncServerPage(state) {
    var esc = NS.esc;
    var icon = NS.icon;
    var check = state.pluginCheckState || "connected";
    var configured = state.realtimeConfigured && check !== "idle";
    var active = state.realtimeProviderActive && configured;
    var dirty =
      state.realtimeServerUrl !== state.realtimeSavedUrl ||
      state.realtimeToken !== state.realtimeSavedToken ||
      state.realtimeNamespace !== state.realtimeSavedNamespace;
    var canActivate = configured && (check === "connected" || check === "ws-blocked") && !dirty;
    var nsVal = (state.realtimeNamespace || "default").trim() || "default";

    var statusChip = active
      ? '<span class="chip ok"><span class="chip-dot"></span>正在使用</span>'
      : configured
        ? '<span class="chip"><span class="chip-dot"></span>已保存</span>'
        : '<span class="chip"><span class="chip-dot"></span>未配置</span>';

    var probeBody = "";
    if (check === "idle") {
      probeBody = '<div class="item-meta">保存地址与令牌后将自动检测 HTTPS 与实时推送通道。</div>';
    } else if (check === "connected") {
      probeBody =
        '<div class="probe-list">' +
        '  <div class="probe-row"><span class="probe-dot ok"></span><span class="probe-detail"><strong style="color:var(--tau-ink-1)">HTTPS 已连通</strong> · 24 ms · 空间 <span class="mono">' +
        esc(nsVal) +
        "</span></span></div>" +
        '  <div class="probe-row"><span class="probe-dot ok"></span><span class="probe-detail"><strong style="color:var(--tau-ink-1)">实时推送可用</strong> · 约 1 秒送达</span></div>' +
        "</div>";
    } else if (check === "ws-blocked") {
      probeBody =
        '<div class="probe-list">' +
        '  <div class="probe-row"><span class="probe-dot ok"></span><span class="probe-detail"><strong style="color:var(--tau-ink-1)">HTTPS 已连通</strong> · 28 ms</span></div>' +
        '  <div class="probe-row"><span class="probe-dot warn"></span><span class="probe-detail"><strong style="color:var(--tau-ink-1)">实时推送未打通</strong> · 反向代理未转发 Upgrade，可降级轮询</span></div>' +
        "</div>";
    } else if (check === "auth-error") {
      probeBody =
        '<div class="probe-list">' +
        '  <div class="probe-row"><span class="probe-dot danger"></span><span class="probe-detail" style="color:var(--tau-danger)">认证失败（401）· 请检查访问令牌或空间</span></div>' +
        "</div>";
    }

    return (
      '<div class="m-label"><span>使用</span></div>' +
      '<div class="m-card">' +
      '  <div class="m-row">' +
      '    <span class="item-icon accent"><strong>R</strong></span>' +
      '    <div class="item-body"><div class="item-title">实时同步服务</div><div class="item-meta" style="margin-top:2px">' +
      statusChip +
      "</div></div>" +
      (active
        ? '<span class="chip soft-ok">当前</span>'
        : '<button type="button" class="btn sm' +
          (canActivate ? " primary" : "") +
          '"' +
          (canActivate ? "" : " disabled") +
          ' data-action="activate-sync-server">设为当前</button>') +
      "  </div>" +
      "</div>" +
      '<div class="m-label"><span>服务器连接</span>' +
      (check === "idle"
        ? '<button type="button" class="help-inline-link" data-action="fill-sync-server-sample">填入示例</button>'
        : "") +
      "</div>" +
      '<div class="m-card m-card-pad">' +
      '  <div class="field">' +
      '    <label class="field-label"><span>服务器地址</span></label>' +
      '    <input type="text" class="input mono" data-bind="realtimeServerUrl" value="' +
      esc(state.realtimeServerUrl) +
      '" placeholder="https://sync.example.com" />' +
      "  </div>" +
      '  <div class="field">' +
      '    <label class="field-label"><span>访问令牌</span></label>' +
      '    <div class="input-with-action">' +
      '      <input type="' +
      (state.pluginSecretVisible ? "text" : "password") +
      '" class="input mono" data-bind="realtimeToken" value="' +
      esc(state.realtimeToken) +
      '" placeholder="输入访问令牌" />' +
      '      <button type="button" class="input-icon-btn" data-action="toggle-plugin-secret" aria-label="切换令牌可见">' +
      icon(state.pluginSecretVisible ? "eyeOff" : "eye", 15) +
      "</button>" +
      "    </div>" +
      "  </div>" +
      '  <div class="field" style="margin-bottom:0">' +
      '    <label class="field-label"><span>空间</span><span style="color:var(--tau-ink-3)">可选，默认 default</span></label>' +
      '    <input type="text" class="input mono" data-bind="realtimeNamespace" value="' +
      esc(state.realtimeNamespace) +
      '" placeholder="default" />' +
      "  </div>" +
      "</div>" +
      '<div class="m-label"><span>连接检测</span></div>' +
      '<div class="m-card m-card-pad">' +
      probeBody +
      '  <div class="m-btn-pair" style="margin-top:12px">' +
      '    <button type="button" class="m-action-btn primary" data-action="save-test-plugin-form">' +
      (dirty || check === "idle" ? "保存并测试" : "重新测试") +
      "</button>" +
      (dirty
        ? '    <button type="button" class="m-action-btn" data-action="reset-plugin-form">重置</button>'
        : "") +
      "  </div>" +
      "</div>" +
      '<div class="m-note">tau.sync-server · v0.1.0</div>'
    );
  }

  /* 手机内底部 Bottom Sheet */
  function renderMobileSheet(state) {
    var sheet = state.mobileSheet;
    if (!sheet) return "";
    var esc = NS.esc;
    var icon = NS.icon;
    var title = "";
    var body = "";

    if (sheet.kind === "help") {
      var topic = NS.HELP_TOPICS[sheet.topicId];
      title = topic ? topic.title : "说明";
      body = NS.renderHelpHtml(sheet.topicId);
    } else if (sheet.kind === "remove-device") {
      var dev = state.devices.find(function (d) {
        return d.actor === sheet.actor;
      });
      title = "移除设备";
      body =
        '<p style="margin-top:0">移除 <strong>' +
        esc(dev ? dev.name : "该设备") +
        "</strong> 后，云端整理不再等待它；重连时会自动以新身份保留离线修改。</p>" +
        '<div style="display:flex;flex-direction:column;gap:8px;margin-top:14px">' +
        '  <button type="button" class="m-action-btn danger-soft" data-action="confirm-mobile-remove" data-actor="' +
        esc(sheet.actor) +
        '">移除设备</button>' +
        '  <button type="button" class="m-action-btn" data-action="close-mobile-sheet">取消</button>' +
        "</div>";
    } else if (sheet.kind === "large-files") {
      var selected = state.largeFileCandidates.filter(function (f) {
        return f.checked;
      });
      var sumMB = selected.reduce(function (acc, f) {
        return acc + f.sizeMB;
      }, 0);
      title = "超过 " + state.largeThresholdMB + " MB 的大文件";
      body =
        '<div class="m-card" style="box-shadow:none;border:1px solid var(--tau-line-1);margin-bottom:10px">' +
        state.largeFileCandidates
          .map(function (f, i) {
            return (
              '<button type="button" class="m-row clickable" data-action="toggle-large-file" data-idx="' +
              i +
              '">' +
              '  <span class="check-box' +
              (f.checked ? " checked" : "") +
              '">' +
              (f.checked ? icon("check", 12) : "") +
              "</span>" +
              '  <span class="item-body"><span class="item-title truncate" style="font-size:12.5px">' +
              esc(f.name) +
              '</span><span class="item-meta">' +
              (f.direction === "upload" ? "待上传" : "待下载") +
              "</span></span>" +
              '  <span class="tabular" style="color:var(--tau-warn);font-weight:600;font-size:12px">' +
              f.sizeMB.toFixed(1) +
              " MB</span>" +
              "</button>"
            );
          })
          .join("") +
        "</div>" +
        '<label class="check-row" style="margin-bottom:12px" data-action="toggle-large-remember">' +
        '  <span class="check-box' +
        (state.largeRememberSkipped ? " checked" : "") +
        '">' +
        (state.largeRememberSkipped ? icon("check", 12) : "") +
        "</span>" +
        "  <span>记住未勾选文件，下次不再提示</span>" +
        "</label>" +
        '<div style="display:flex;flex-direction:column;gap:8px">' +
        '  <button type="button" class="m-action-btn primary" data-action="submit-mobile-large">' +
        (selected.length
          ? "同步（含 " + selected.length + " 个 · " + sumMB.toFixed(1) + " MB）"
          : "跳过大文件，立即同步") +
        "</button>" +
        '  <button type="button" class="m-action-btn" data-action="close-mobile-sheet">取消</button>' +
        "</div>";
    } else if (sheet.kind === "overwrite-confirm") {
      var isUpload = sheet.dir === "upload";
      title = isUpload ? "以本机为准？" : "以云端为准？";
      body =
        '<div class="overwrite-endpoints">' +
        '  <div class="ow-ep"><div class="ow-ep-box src">' +
        icon(isUpload ? "phone" : "cloud", 20) +
        '</div><div style="font-weight:600;color:var(--tau-ink-1)">' +
        (isUpload ? "本机" : "云端") +
        '</div><div class="tabular">' +
        (isUpload ? "v42" : "v45") +
        "</div></div>" +
        '  <span style="color:var(--tau-danger)">' +
        icon("arrowRight", 20) +
        "</span>" +
        '  <div class="ow-ep"><div class="ow-ep-box dst">' +
        icon(isUpload ? "cloud" : "phone", 20) +
        '</div><div style="font-weight:600;color:var(--tau-ink-1)">' +
        (isUpload ? "云端" : "本机") +
        '</div><div class="tabular ow-ep-ver struck">' +
        (isUpload ? "v45" : "v42") +
        "</div></div>" +
        "</div>" +
        '<p style="text-align:center;margin:0 0 14px">' +
        (isUpload
          ? '<strong style="color:var(--tau-danger)">云端较新版本的修改将丢失，无法撤销。</strong>'
          : "本机未上传的修改将被替换（覆盖前自动备份）。") +
        "</p>" +
        '<button type="button" class="hold-btn" id="mobileHoldBtn" data-hold-dir="' +
        esc(sheet.dir) +
        '">' +
        '  <span class="hold-btn-fill" id="mobileHoldFill"></span>' +
        '  <span class="hold-btn-label" id="mobileHoldLabel">' +
        (isUpload ? "按住覆盖云端" : "按住覆盖本机") +
        "</span>" +
        "</button>" +
        '<button type="button" class="m-action-btn" style="margin-top:8px" data-action="close-mobile-sheet">取消</button>';
    } else if (sheet.kind === "scan-qr") {
      title = "扫码配对";
      body =
        '<div style="background:var(--tau-bg-subtle);border:1.5px dashed var(--tau-accent);border-radius:14px;padding:24px 16px;text-align:center;margin-bottom:12px">' +
        '  <div style="color:var(--tau-accent-text);margin-bottom:6px">' +
        icon("qr", 36) +
        "</div>" +
        '  <div style="font-weight:600;color:var(--tau-ink-1)">对准电脑端配对二维码</div>' +
        "</div>" +
        '<button type="button" class="m-action-btn primary" data-action="mock-qr-scanned">模拟扫码填入</button>';
    }

    return (
      '<div class="m-sheet-backdrop" data-action="sheet-backdrop-close">' +
      '  <div class="m-sheet" role="dialog" aria-modal="true" aria-label="' +
      esc(title) +
      '">' +
      '    <div class="m-sheet-handle"></div>' +
      '    <div class="m-sheet-head">' +
      '      <h4 class="m-sheet-title">' +
      esc(title) +
      "</h4>" +
      '      <button type="button" class="icon-close-btn" data-action="close-mobile-sheet" aria-label="关闭抽屉">×</button>' +
      "    </div>" +
      '    <div class="m-sheet-body">' +
      body +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  NS.renderMobileStage = renderMobileStage;
})(window);
