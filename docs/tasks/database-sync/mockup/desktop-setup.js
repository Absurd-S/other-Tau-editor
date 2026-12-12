/*
 * 桌面端设置壳层、顶部模式单选器与「未启用 · 接入整页」
 * 选中增量同步或覆盖同步后，正下方直接完整呈现该模式的整页内容，零跳转
 */
(function (global) {
  "use strict";

  var NS = (global.TauSyncMockup = global.TauSyncMockup || {});

  function renderDesktopShell(state, innerHtml) {
    var esc = NS.esc;
    var icon = NS.icon;
    var navHtml = NS.DESKTOP_SIDEBAR_GROUPS.map(function (group) {
      var items = group.items
        .map(function (item) {
          return (
            '<button type="button" class="dt-nav-row' +
            (item.active ? " active" : "") +
            '" data-action="sidebar-hint" data-label="' +
            esc(item.label) +
            '">' +
            icon(item.icon, 15) +
            '<span class="truncate">' +
            esc(item.label) +
            "</span></button>"
          );
        })
        .join("");
      return (
        '<div class="dt-nav-group-label">' +
        esc(group.label) +
        '</div><div class="dt-nav-list">' +
        items +
        "</div>"
      );
    }).join("");

    var bodyHtml = state.desktopTab === "database" ? renderLocalDatabaseTab(state) : innerHtml;

    return (
      '<div class="desktop-window">' +
      '  <aside class="dt-sidebar" aria-label="设置分区">' +
      '    <div class="dt-titlebar"><div class="mac-lights"><span></span><span></span><span></span></div></div>' +
      '    <div class="dt-nav-scroll">' +
      navHtml +
      "</div>" +
      "  </aside>" +
      '  <section class="dt-main">' +
      '    <div class="dt-main-headbar">' +
      '      <span class="dt-lib-pill">' +
      icon("database", 13) +
      "<span>" +
      esc(state.activeLibrary) +
      "</span></span>" +
      "    </div>" +
      '    <div class="dt-scroll"><div class="dt-content">' +
      '      <header class="dt-page-header"><h2>同步</h2></header>' +
      '      <div class="settings-tabs" role="tablist">' +
      '        <button type="button" class="settings-tab' +
      (state.desktopTab === "sync" ? " active" : "") +
      '" data-action="dt-tab" data-tab="sync">同步方式</button>' +
      '        <button type="button" class="settings-tab' +
      (state.desktopTab === "database" ? " active" : "") +
      '" data-action="dt-tab" data-tab="database">本地数据库</button>' +
      "      </div>" +
      bodyHtml +
      "    </div></div>" +
      "  </section>" +
      "</div>"
    );
  }

  /* 顶部常驻模式单选卡：点选后正下方只呈现所选模式的完整界面 */
  function renderModeSelector(selectedMode, state) {
    var icon = NS.icon;
    var incOn = selectedMode === "incremental";
    var owOn = selectedMode === "overwrite";
    var isRt =
      state &&
      (state.realtimeProviderActive ||
        (state.desktopScene === "daily-status" &&
          (state.desktopSubstate === "realtime-connected" ||
            state.desktopSubstate === "realtime-degraded")));
    var svcBadge = isRt
      ? '<span class="chip soft-ok">实时同步服务 · 支持实时推送</span>'
      : '<span class="chip soft-ok">WebDAV 存储 · 已连接</span>';
    return (
      '<div class="s-group">' +
      '  <div class="s-group-head">' +
      '    <h3 class="s-group-title">同步方式</h3>' +
      svcBadge +
      "  </div>" +
      '  <div class="mode-grid" role="radiogroup" aria-label="选择同步方式">' +
      '    <button type="button" class="mode-card' +
      (incOn ? " selected" : "") +
      '" role="radio" aria-checked="' +
      (incOn ? "true" : "false") +
      '" data-action="select-mode" data-mode="incremental">' +
      '      <div class="mode-card-head">' +
      '        <div style="display:flex;gap:10px;align-items:center">' +
      '          <span class="mode-icon-box accent">' +
      icon("zap", 16) +
      "</span>" +
      '          <div><h4>增量同步 <span class="chip soft-accent">推荐</span></h4><div class="mode-card-sub">多端实时增量融合 · 离线编辑自动合并</div></div>' +
      "        </div>" +
      '        <span class="mode-radio" aria-hidden="true"></span>' +
      "      </div>" +
      "    </button>" +
      '    <button type="button" class="mode-card' +
      (owOn ? " selected" : "") +
      '" role="radio" aria-checked="' +
      (owOn ? "true" : "false") +
      '" data-action="select-mode" data-mode="overwrite">' +
      '      <div class="mode-card-head">' +
      '        <div style="display:flex;gap:10px;align-items:center">' +
      '          <span class="mode-icon-box info">' +
      icon("layers", 16) +
      "</span>" +
      '          <div><h4>覆盖同步</h4><div class="mode-card-sub">整库快照手动上传/拉取 · 适合单端写作</div></div>' +
      "        </div>" +
      '        <span class="mode-radio" aria-hidden="true"></span>' +
      "      </div>" +
      "    </button>" +
      "  </div>" +
      "</div>"
    );
  }

  function renderLocalDatabaseTab(state) {
    var esc = NS.esc;
    var icon = NS.icon;
    return (
      '<div class="s-group">' +
      '  <div class="s-group-head"><h3 class="s-group-title">当前数据库</h3></div>' +
      '  <div class="panel tight">' +
      '    <div class="item-row">' +
      '      <span class="item-icon t3">' +
      icon("database", 16) +
      "</span>" +
      '      <div class="item-body"><div class="item-title">' +
      esc(state.activeLibrary) +
      ' <span class="chip ok"><span class="chip-dot"></span>使用中</span></div>' +
      '      <div class="item-meta mono">~/Documents/TauLibraries/研究与写作</div></div>' +
      '      <button type="button" class="btn sm" data-action="toast" data-msg="已在访达中打开资料库文件夹">打开文件夹</button>' +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  function renderProviderList(configured, lockedByIncremental, state) {
    var esc = NS.esc;
    var icon = NS.icon;
    var rtActive = Boolean(
      state &&
      (state.realtimeProviderActive ||
        (state.desktopScene === "daily-status" &&
          (state.desktopSubstate === "realtime-connected" ||
            state.desktopSubstate === "realtime-degraded")))
    );
    var rtConfigured = Boolean(state && state.realtimeConfigured);
    var rtSummary =
      rtConfigured && state
        ? (state.realtimeSavedUrl || "https://sync.example.com").replace(/^https?:\/\//, "") +
          (state.realtimeSavedNamespace ? " · 空间 " + state.realtimeSavedNamespace : "")
        : "尚未配置";

    return (
      '<div class="s-group" id="dt-block-providers">' +
      '  <div class="s-group-head">' +
      '    <h3 class="s-group-title">同步服务</h3>' +
      (lockedByIncremental
        ? '<span class="item-meta">当前资料库已绑定 ' +
          (rtActive ? "实时同步服务" : "WebDAV 存储") +
          "</span>"
        : '<button type="button" class="btn sm" data-action="toast" data-msg="已前往插件中心 · 同步分类">添加同步服务</button>') +
      "  </div>" +
      '  <div class="panel tight"><div class="item-list">' +
      NS.PROVIDERS.map(function (p) {
        var isRtItem = p.id === "self-hosted-realtime";
        var itemConfigured = isRtItem ? rtConfigured : p.configured;
        var active = configured && (rtActive ? isRtItem : p.current);
        if (lockedByIncremental && !active) return "";

        var summaryText = isRtItem ? rtSummary : p.summary;
        var btnHtml = isRtItem
          ? '<button type="button" class="btn sm' +
            (!configured && !itemConfigured ? " primary" : "") +
            '" data-action="open-sync-server-plugin">' +
            (itemConfigured ? "配置" : "去配置") +
            " " +
            icon("chevronRight", 13) +
            "</button>"
          : '<button type="button" class="btn sm" data-action="toast" data-msg="已打开「' +
            esc(p.name) +
            '」插件设置页">' +
            (itemConfigured ? "配置" : "去配置") +
            " " +
            icon("chevronRight", 13) +
            "</button>";

        return (
          '<div class="item-row' +
          (active
            ? " radio-row selected"
            : itemConfigured && !lockedByIncremental
              ? " radio-row"
              : "") +
          '" style="align-items:center">' +
          (!lockedByIncremental
            ? '<button type="button" class="mode-radio" aria-label="选择' +
              esc(p.name) +
              '"' +
              (itemConfigured
                ? ' data-action="select-provider" data-provider="' + esc(p.id) + '"'
                : ' disabled style="opacity:.35;cursor:not-allowed"') +
              "></button>"
            : "") +
          '  <span class="item-icon ' +
          p.tileClass +
          '"><strong>' +
          esc(p.letter) +
          "</strong></span>" +
          '  <div class="item-body"><div class="item-title">' +
          esc(p.name) +
          (p.realtimeCapable ? ' <span class="chip soft-accent">支持实时推送</span>' : "") +
          (active ? ' <span class="chip soft-ok">当前</span>' : "") +
          '</div><div class="item-meta mono">' +
          esc(summaryText) +
          "</div></div>" +
          btnHtml +
          "</div>"
        );
      }).join("") +
      "  </div></div>" +
      "</div>"
    );
  }

  function renderQrSvg() {
    return (
      '<svg class="qr-svg" viewBox="0 0 21 21" aria-label="配对二维码示意">' +
      '<rect width="21" height="21" fill="#ffffff"/>' +
      '<path fill="#2b241c" d="M1 1h7v7H1zm1 1v5h5V2zm1 1h3v3H3zm10-2h7v7h-7zm1 1v5h5V2zm1 1h3v3h-3zM1 13h7v7H1zm1 1v5h5v-5zm1 1h3v3H3zm7-13h2v2h-2zm0 4h2v3h-2zm-2 4h3v2H8zm4 0h3v2h-3zm4 0h4v2h-4zm-6 3h2v3h-2zm3 0h3v2h-3zm4 0h2v4h-2zm-4 3h2v4h-2zm3 2h4v2h-4zm-7 1h2v2H9z"/>' +
      "</svg>"
    );
  }

  /* 未启用整页：卡片 1「开启增量同步」 */
  function renderEnableCard(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var esc = NS.esc;
    var sub = state.desktopSubstate;

    if (sub === "preparing" || sub === "legacy-migrating") {
      var isLegacy = sub === "legacy-migrating";
      var pct = isLegacy ? 54 : 68;
      var stepText = isLegacy
        ? "正在上传已有资料（13 / 24 · 仅首次较慢，以后秒级）"
        : "正在上传初始资料（16 / 24 · 仅首次较慢）";
      return (
        '<div class="s-group">' +
        '  <div class="s-group-head">' +
        '    <h3 class="s-group-title">' +
        (isLegacy ? "正在为已有资料准备增量同步" : "正在准备增量同步") +
        "</h3>" +
        '    <span class="chip accent"><span class="chip-dot"></span>准备中 · ' +
        pct +
        "%</span>" +
        "  </div>" +
        '  <div class="panel">' +
        '    <div class="progress-wrap" style="margin-top:0">' +
        '      <div class="progress-head"><span>' +
        stepText +
        '</span><span class="tabular">' +
        pct +
        "%</span></div>" +
        '      <div class="progress-track"><div class="progress-fill" style="width:' +
        pct +
        '%"></div></div>' +
        "    </div>" +
        (isLegacy
          ? '<div class="sync-stats"><div><div class="stat-label">旧插件</div><div class="stat-val ok">2 项留本机只读</div></div><div><div class="stat-label">附件</div><div class="stat-val tabular">3,486 个</div></div><div><div class="stat-label">原资料</div><div class="stat-val ok">完整保留</div></div></div>'
          : "") +
        '    <div class="btn-row" style="margin-top:14px">' +
        '      <button type="button" class="btn primary" data-action="finish-enable-demo">模拟准备完成</button>' +
        '      <button type="button" class="btn" data-action="toast" data-msg="已刷新进度">刷新状态</button>' +
        "    </div>" +
        "  </div>" +
        "</div>"
      );
    }

    if (sub === "legacy-plugins") {
      var allClear = state.legacyPluginsRefreshed;
      var canEnable = allClear || state.legacyPluginConsent;
      return (
        '<div class="s-group">' +
        '  <div class="s-group-head">' +
        '    <h3 class="s-group-title">开启增量同步 · 旧插件检查</h3>' +
        '    <span class="chip ' +
        (allClear ? "ok" : "warn") +
        '"><span class="chip-dot"></span>' +
        (allClear ? "全部兼容" : "2 个插件待处理") +
        "</span>" +
        "  </div>" +
        '  <div class="panel">' +
        (allClear
          ? '<div class="banner ok"><span class="banner-icon">' +
            icon("checkCircle", 16) +
            '</span><div class="banner-body"><div class="banner-title">所有插件均已兼容，可直接启用</div></div></div>'
          : '<div class="item-list">' +
            state.legacyPlugins
              .map(function (pl) {
                return (
                  '<div class="item-row">' +
                  '  <span class="item-icon t5">' +
                  icon("plug", 15) +
                  "</span>" +
                  '  <div class="item-body"><div class="item-title"><span class="mono">' +
                  esc(pl.pluginId) +
                  "</span> · " +
                  esc(pl.title) +
                  ' <span class="chip soft-warn">' +
                  pl.count +
                  " 项旧资料</span></div></div>" +
                  '  <button type="button" class="btn sm" data-action="toast" data-msg="已前往插件页更新：' +
                  esc(pl.title) +
                  '">去插件页更新</button>' +
                  "</div>"
                );
              })
              .join("") +
            "</div>" +
            '<div class="panel-divider"></div>' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
            '  <label class="check-row" data-action="toggle-plugin-consent">' +
            '    <span class="check-box' +
            (state.legacyPluginConsent ? " checked" : "") +
            '">' +
            (state.legacyPluginConsent ? icon("check", 12) : "") +
            "</span>" +
            "    <span>这些旧资料仅留本机只读，插件完成迁移后再同步</span>" +
            "  </label>" +
            help("legacy-plugins") +
            "</div>") +
        '    <div class="btn-row" style="margin-top:14px">' +
        '      <button type="button" class="btn primary"' +
        (canEnable ? "" : " disabled") +
        ' data-action="jump-scene" data-scene="onboarding" data-sub="legacy-migrating">立即启用增量同步</button>' +
        '      <button type="button" class="btn" data-action="refresh-legacy-plugins">' +
        icon("refresh", 14) +
        "刷新检查</button>" +
        "    </div>" +
        "  </div>" +
        "</div>"
      );
    }

    var showLegacyWarn = sub === "legacy-guide";
    return (
      '<div class="s-group">' +
      '  <div class="s-group-head">' +
      '    <h3 class="s-group-title">在本机开启增量同步</h3>' +
      '    <span class="chip"><span class="chip-dot"></span>尚未启用</span>' +
      "  </div>" +
      '  <div class="panel">' +
      (showLegacyWarn
        ? '<div class="banner warn" style="margin-bottom:14px"><span class="banner-icon">' +
          icon("alert", 16) +
          '</span><div class="banner-body"><div class="banner-title">已有旧资料时，请先同步齐再在主设备开启</div><div class="banner-desc">只需在内容最全的一台设备开启一次，其余设备在下方直接配对加入。</div></div></div>'
        : "") +
      '    <div class="sync-stats" style="margin-top:0;padding-top:0;border-top:0">' +
      '      <div><div class="stat-label">当前同步服务</div><div class="stat-val">' +
      (state.realtimeProviderActive ? "实时同步服务" : "WebDAV 存储") +
      "</div></div>" +
      '      <div><div class="stat-label">旧插件检查</div><div class="stat-val ok">全部兼容</div></div>' +
      '      <div><div class="stat-label">预计首次准备</div><div class="stat-val tabular">约 10 秒</div></div>' +
      "    </div>" +
      '    <div class="btn-row" style="margin-top:14px">' +
      '      <button type="button" class="btn primary" data-action="jump-scene" data-scene="onboarding" data-sub="' +
      (showLegacyWarn ? "legacy-plugins" : "preparing") +
      '">启用增量同步</button>' +
      '      <span class="item-meta">只需在第一台主设备开启一次，其他设备在下方配对加入即可。</span>' +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  /* 未启用整页：卡片 2「连接其他设备的资料库」（就在开启卡正下方，无需跳转） */
  function renderPairCard(state) {
    var icon = NS.icon;
    var esc = NS.esc;
    var sub = state.desktopSubstate;

    if (sub === "pair-downloading") {
      return (
        '<div class="s-group">' +
        '  <div class="s-group-head"><h3 class="s-group-title">连接其他设备的资料库</h3><span class="chip accent"><span class="chip-dot"></span>下载中 · 75%</span></div>' +
        '  <div class="panel">' +
        '    <div class="progress-wrap" style="margin-top:0">' +
        '      <div class="progress-head"><span>正在下载「研究与写作」（18 / 24 · 248 / 330 MiB）</span><span class="tabular">75%</span></div>' +
        '      <div class="progress-track"><div class="progress-fill" style="width:75%"></div></div>' +
        "    </div>" +
        '    <div class="btn-row" style="margin-top:14px">' +
        '      <button type="button" class="btn" data-action="jump-scene" data-scene="onboarding" data-sub="pair-retained">模拟中途断网</button>' +
        '      <button type="button" class="btn primary" data-action="jump-scene" data-scene="daily-status" data-sub="synced">模拟加入完成</button>' +
        "    </div>" +
        "  </div>" +
        "</div>"
      );
    }

    if (sub === "pair-retained") {
      var rewrite = state.pairRetainedMode === "rewrite";
      return (
        '<div class="s-group">' +
        '  <div class="s-group-head"><h3 class="s-group-title">连接其他设备的资料库</h3><span class="chip warn"><span class="chip-dot"></span>待续传 · 18/24</span></div>' +
        '  <div class="panel">' +
        '    <div class="banner warn">' +
        '      <span class="banner-icon">' +
        icon("refresh", 16) +
        "</span>" +
        '      <div class="banner-body"><div class="banner-title">上次配对尚未结束，已保留下载进度</div>' +
        '      <div class="banner-desc">资料库「研究与写作」已完成 18 / 24，继续即可接着下载。</div></div>' +
        "    </div>" +
        (rewrite
          ? '<div style="margin-top:12px"><div class="field"><label class="field-label"><span>本机资料库名称</span></label><input type="text" class="input" value="研究与写作-新" /></div>' +
            '<div class="field"><label class="field-label"><span>配对信息</span></label><textarea class="textarea mono" rows="2" placeholder="粘贴新的配对码…"></textarea></div></div>'
          : '<div class="progress-wrap"><div class="progress-head"><span>已保留进度：18 / 24</span><span class="tabular">75%</span></div><div class="progress-track"><div class="progress-fill warn" style="width:75%"></div></div></div>') +
        '    <div class="btn-row" style="margin-top:14px">' +
        (rewrite
          ? '<button type="button" class="btn primary" data-action="jump-scene" data-scene="onboarding" data-sub="pair-downloading">按新信息配对</button>' +
            '<button type="button" class="btn" data-action="toggle-retained-mode">继续保留的配对</button>'
          : '<button type="button" class="btn primary" data-action="jump-scene" data-scene="onboarding" data-sub="pair-downloading">继续保留的配对</button>' +
            '<button type="button" class="btn" data-action="toggle-retained-mode">保留并重新填写</button>') +
        "    </div>" +
        "  </div>" +
        "</div>"
      );
    }

    if (sub === "pair-version") {
      return (
        '<div class="s-group">' +
        '  <div class="s-group-head"><h3 class="s-group-title">连接其他设备的资料库</h3><span class="chip danger"><span class="chip-dot"></span>需要更新版本</span></div>' +
        '  <div class="panel">' +
        '    <div class="banner danger">' +
        '      <span class="banner-icon">' +
        icon("shieldAlert", 17) +
        "</span>" +
        '      <div class="banner-body"><div class="banner-title">需要更新 Tau 版本后才能加入</div>' +
        '      <div class="banner-desc">云端资料库由更新版本的 Tau 创建，请先更新软件后再重新配对。</div></div>' +
        "    </div>" +
        '    <div class="btn-row" style="margin-top:14px">' +
        '      <button type="button" class="btn primary" data-action="toast" data-msg="正在检查 Tau 桌面端更新…">检查软件更新</button>' +
        "    </div>" +
        "  </div>" +
        "</div>"
      );
    }

    var open = state.pairCardOpen;
    var canSubmit = state.pairFormName.trim() && state.pairFormCode.trim();
    return (
      '<div class="s-group">' +
      '  <div class="panel">' +
      '    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">' +
      '      <div><div style="font-weight:500;color:var(--tau-ink-1)">连接其他设备的资料库</div>' +
      '      <div class="item-meta">另一台设备已开启增量同步时，在此输入配对码加入</div></div>' +
      '      <button type="button" class="btn sm" data-action="toggle-pair-card">' +
      (open ? "收起" : "配对加入") +
      "</button>" +
      "    </div>" +
      (open
        ? '<div class="panel-divider"></div>' +
          '<div class="field">' +
          '  <label class="field-label"><span>本机资料库名称</span></label>' +
          '  <input type="text" class="input" data-bind="pairFormName" value="' +
          esc(state.pairFormName) +
          '" placeholder="例如：研究与写作" />' +
          "</div>" +
          '<div class="field">' +
          '  <label class="field-label"><span>配对信息</span><button type="button" class="help-inline-link" data-action="fill-pair-sample">填入示例</button></label>' +
          '  <textarea class="textarea mono" rows="2" data-bind="pairFormCode" placeholder="粘贴另一台设备的配对码…">' +
          esc(state.pairFormCode) +
          "</textarea>" +
          "</div>" +
          '<div class="field">' +
          '  <label class="field-label"><span>本地目录</span></label>' +
          '  <div style="display:flex;gap:8px;align-items:center">' +
          '    <input type="text" class="input mono" readonly value="' +
          esc(state.pairFormDir) +
          '" />' +
          '    <button type="button" class="btn" data-action="toast" data-msg="已选择目录：~/Documents/TauLibraries">选择位置…</button>' +
          "  </div>" +
          "</div>" +
          '<div class="btn-row" style="margin-top:14px">' +
          '  <button type="button" class="btn primary"' +
          (canSubmit ? "" : " disabled") +
          ' data-action="jump-scene" data-scene="onboarding" data-sub="pair-downloading">添加并拉取</button>' +
          "</div>"
        : "") +
      "  </div>" +
      "</div>"
    );
  }

  /* 场景 1：未启用 · 选择与接入完整单页 */
  function renderOnboardingScene(state) {
    var icon = NS.icon;
    if (state.desktopSubstate === "unconfigured") {
      return (
        '<div class="s-group"><div class="panel">' +
        '  <div class="banner warn">' +
        '    <span class="banner-icon">' +
        icon("cloudOff", 17) +
        "</span>" +
        '    <div class="banner-body"><div class="banner-title">尚未配置同步服务</div>' +
        '    <div class="banner-desc">请先在下方配置一个你自己的存储服务，完成后即可选择同步方式。</div></div>' +
        '    <div class="banner-action"><button type="button" class="btn primary sm" data-action="jump-scene" data-scene="onboarding" data-sub="ready">模拟已完成配置</button></div>' +
        "  </div>" +
        "</div></div>" +
        renderProviderList(false, false, state)
      );
    }

    var mode = state.selectedSyncMode || "incremental";
    if (mode === "overwrite") {
      return (
        renderModeSelector("overwrite", state) +
        NS.renderDesktopOverwriteBody(state) +
        renderProviderList(true, false, state)
      );
    }

    return (
      renderModeSelector("incremental", state) +
      renderEnableCard(state) +
      renderPairCard(state) +
      renderProviderList(true, false, state)
    );
  }

  /* 场景 7：桌面端 tau.sync-server 插件详情与设置页 */
  function isPluginDirty(state) {
    return (
      state.realtimeServerUrl !== state.realtimeSavedUrl ||
      state.realtimeToken !== state.realtimeSavedToken ||
      state.realtimeNamespace !== state.realtimeSavedNamespace
    );
  }

  function countPluginChanges(state) {
    var n = 0;
    if (state.realtimeServerUrl !== state.realtimeSavedUrl) n++;
    if (state.realtimeToken !== state.realtimeSavedToken) n++;
    if (state.realtimeNamespace !== state.realtimeSavedNamespace) n++;
    return n;
  }

  function deriveWsPreview(url) {
    var trimmed = String(url || "").trim();
    if (!trimmed) return null;
    if (/^https:\/\//i.test(trimmed)) {
      return {
        ok: true,
        text: "实时通道：" + trimmed.replace(/^https:\/\//i, "wss://").replace(/\/+$/, ""),
      };
    }
    if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
      return {
        ok: true,
        text: "本地调试实时通道：" + trimmed.replace(/^http:\/\//i, "ws://").replace(/\/+$/, ""),
      };
    }
    if (/^http:\/\//i.test(trimmed)) {
      return { ok: false, text: "公网服务需使用 HTTPS（仅 localhost 允许 HTTP）" };
    }
    return { ok: false, text: "请输入以 https:// 开头的完整服务地址" };
  }

  function renderDesktopSyncServerPlugin(state) {
    var esc = NS.esc;
    var icon = NS.icon;
    var dirty = isPluginDirty(state);
    var changeCount = countPluginChanges(state);
    var check = state.pluginCheckState || "connected";
    var configured = state.realtimeConfigured && check !== "idle";
    var active = state.realtimeProviderActive && configured;
    var tab = state.pluginDetailTab || "settings";
    var wsInfo = deriveWsPreview(state.realtimeServerUrl);
    var nsVal = (state.realtimeNamespace || "default").trim() || "default";

    var capStatusChip = active
      ? '<span class="chip ok"><span class="chip-dot"></span>正在使用</span>'
      : configured
        ? '<span class="chip"><span class="chip-dot"></span>已保存，尚未使用</span>'
        : '<span class="chip"><span class="chip-dot"></span>未配置</span>';

    var canActivate = configured && (check === "connected" || check === "ws-blocked") && !dirty;
    var activateBtn = active
      ? '<button type="button" class="btn sm" data-action="back-to-sync-settings">前往同步设置</button>'
      : '<button type="button" class="btn sm' +
        (canActivate ? " primary" : "") +
        '"' +
        (canActivate ? "" : " disabled") +
        ' data-action="activate-sync-server">设为同步服务</button>';

    var probeHtml = "";
    if (check === "idle") {
      probeHtml =
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">' +
        '  <span class="item-meta">填写服务器地址与访问令牌后，保存并测试连通性与实时推送能力。</span>' +
        '  <div class="btn-row">' +
        '    <button type="button" class="btn sm" data-action="fill-sync-server-sample">填入示例</button>' +
        '    <button type="button" class="btn sm primary"' +
        (state.realtimeServerUrl.trim() && state.realtimeToken.trim() ? "" : " disabled") +
        ' data-action="save-test-plugin-form">保存并测试</button>' +
        "  </div>" +
        "</div>";
    } else if (check === "connected") {
      probeHtml =
        '<div class="probe-list">' +
        '  <div class="probe-row"><span class="probe-dot ok"></span><span class="probe-name">服务连接（HTTPS）</span><span class="probe-detail">已连通 · 24 ms · 空间 <span class="mono">' +
        esc(nsVal) +
        "</span></span></div>" +
        '  <div class="probe-row"><span class="probe-dot ok"></span><span class="probe-name">实时推送（WSS）</span><span class="probe-detail">已就绪 · 多端修改约 1 秒送达</span></div>' +
        "</div>";
    } else if (check === "ws-blocked") {
      var proxySnippet =
        "# Caddy（默认自动转发 WebSocket）\n" +
        "sync.example.com { reverse_proxy 127.0.0.1:8787 }\n\n" +
        "# Nginx（需保留 Upgrade 响应头）\n" +
        "proxy_http_version 1.1;\n" +
        "proxy_set_header Upgrade $http_upgrade;\n" +
        'proxy_set_header Connection "upgrade";';
      probeHtml =
        '<div class="probe-list">' +
        '  <div class="probe-row"><span class="probe-dot ok"></span><span class="probe-name">服务连接（HTTPS）</span><span class="probe-detail">已连通 · 28 ms · 空间 <span class="mono">' +
        esc(nsVal) +
        "</span></span></div>" +
        '  <div class="probe-row"><span class="probe-dot warn"></span><span class="probe-name">实时推送（WSS）</span><span class="probe-detail">反向代理未转发实时连接，仍可按分钟轮询同步</span>' +
        '    <button type="button" class="help-inline-link" data-action="toggle-proxy-help">' +
        (state.pluginProxyHelpOpen ? "收起配置" : "查看代理配置") +
        "</button>" +
        "  </div>" +
        "</div>" +
        (state.pluginProxyHelpOpen
          ? '<pre class="probe-code">' +
            esc(proxySnippet) +
            "</pre>" +
            '<div class="btn-row" style="margin-top:8px"><button type="button" class="btn sm" data-action="copy-proxy-snippet">' +
            icon("copy", 13) +
            "复制代理片段</button></div>"
          : "");
    } else if (check === "auth-error") {
      probeHtml =
        '<div class="probe-list">' +
        '  <div class="probe-row"><span class="probe-dot danger"></span><span class="probe-name">服务连接（HTTPS）</span><span class="probe-detail" style="color:var(--tau-danger)">认证失败（HTTP 401）· 请核对访问令牌或空间授权</span></div>' +
        '  <div class="probe-row"><span class="probe-dot"></span><span class="probe-name">实时推送（WSS）</span><span class="probe-detail">待服务认证通过后自动检测</span></div>' +
        "</div>";
    }

    var tabBody = "";
    if (tab === "intro") {
      var dockerCmd =
        "docker run -d --name tau-sync-server \\\n" +
        "  -p 8787:8787 -v tau-sync-data:/data \\\n" +
        '  -e TAU_SYNC_TOKENS="default:<你的访问令牌>" \\\n' +
        "  ghcr.io/tau-app/tau-sync-server:latest";
      tabBody =
        '<div class="outline-card">' +
        '  <div class="outline-card-section">' +
        '    <div class="outline-sec-label">自部署服务端（Docker）</div>' +
        '    <p style="margin:0 0 10px;font-size:var(--tau-text-meta);color:var(--tau-ink-2)">在自有服务器或 NAS 运行同步服务，通过 HTTPS 反向代理暴露后即可在「设置」页填入连接。</p>' +
        '    <pre class="probe-code">' +
        esc(dockerCmd) +
        "</pre>" +
        '    <div class="btn-row" style="margin-top:12px">' +
        '      <button type="button" class="btn sm" data-action="copy-docker-snippet">' +
        icon("copy", 13) +
        "复制启动命令</button>" +
        '      <button type="button" class="btn sm primary" data-action="switch-plugin-tab" data-tab="settings">前往填写连接</button>' +
        "    </div>" +
        "  </div>" +
        "</div>";
    } else if (tab === "permissions") {
      tabBody =
        '<div class="outline-card"><div class="outline-card-section"><div class="item-list">' +
        '  <div class="item-row"><span class="item-icon t2">' +
        icon("cloud", 15) +
        '</span><div class="item-body"><div class="item-title">网络访问</div><div class="item-meta">仅连接你在设置中填写的服务器地址（HTTPS / WSS）</div></div></div>' +
        '  <div class="item-row"><span class="item-icon accent">' +
        icon("radio", 15) +
        '</span><div class="item-body"><div class="item-title">同步服务提供方</div><div class="item-meta">向 Tau 提供对象读写与实时变更通知能力</div></div></div>' +
        "</div></div></div>";
    } else if (tab === "versions") {
      tabBody =
        '<div class="outline-card"><div class="outline-card-section"><div class="item-list">' +
        '  <div class="item-row"><span class="mono" style="font-weight:600;width:64px">0.1.0</span><div class="item-body"><div class="item-title">当前版本 <span class="chip soft-ok">最新</span></div><div class="item-meta">支持自部署同步服务、HTTPS 分块传输与 WebSocket 实时通知</div></div></div>' +
        "</div></div></div>";
    } else {
      var draftBar =
        dirty || check === "auth-error"
          ? '<div class="draft-bar-wrap">' +
            '  <div class="draft-bar" role="region" aria-label="未保存修改">' +
            '    <div class="draft-bar-status">' +
            (dirty
              ? '<span class="probe-dot" style="background:var(--tau-accent)"></span><span>有 ' +
                changeCount +
                " 项未保存修改</span>"
              : '<span class="probe-dot danger"></span><span style="color:var(--tau-danger)">上次测试失败，修改后可重试</span>') +
            "    </div>" +
            (dirty
              ? '<button type="button" class="btn ghost sm" data-action="reset-plugin-form">重置</button>'
              : "") +
            '    <button type="button" class="btn primary sm" data-action="save-test-plugin-form">保存并测试 <kbd>⌘S</kbd></button>' +
            "  </div>" +
            "</div>"
          : "";

      tabBody =
        (state.pluginFromSync
          ? '<div class="plugin-return-bar">' +
            icon("arrowLeft", 14) +
            "<span>从「同步」设置进入</span>" +
            '<button type="button" class="btn sm" data-action="back-to-sync-settings">返回同步设置</button>' +
            "</div>"
          : "") +
        '<div class="outline-card">' +
        '  <div class="outline-card-head">' +
        '    <div class="outline-card-title">' +
        icon("cloud", 16) +
        "<span>同步服务</span>" +
        capStatusChip +
        (check === "connected" ? '<span class="chip soft-accent">实时推送可用</span>' : "") +
        "    </div>" +
        activateBtn +
        "  </div>" +
        '  <div class="outline-card-section">' +
        '    <div class="outline-sec-label">服务器连接</div>' +
        '    <div class="h-row">' +
        '      <div class="h-row-label"><strong>服务器地址</strong><div class="h-row-note">自部署服务端访问地址</div></div>' +
        '      <div class="h-row-control">' +
        '        <input type="text" class="input mono" data-bind="realtimeServerUrl" value="' +
        esc(state.realtimeServerUrl) +
        '" placeholder="https://sync.example.com" />' +
        (wsInfo
          ? '<div class="field-subhint' +
            (wsInfo.ok ? " mono" : " warn") +
            '">' +
            esc(wsInfo.text) +
            "</div>"
          : "") +
        "      </div>" +
        "    </div>" +
        '    <div class="h-row">' +
        '      <div class="h-row-label"><strong>访问令牌</strong><div class="h-row-note">与服务端配置的令牌一致</div></div>' +
        '      <div class="h-row-control">' +
        '        <div class="input-with-action">' +
        '          <input type="' +
        (state.pluginSecretVisible ? "text" : "password") +
        '" class="input mono" data-bind="realtimeToken" value="' +
        esc(state.realtimeToken) +
        '" placeholder="输入访问令牌" />' +
        '          <button type="button" class="input-icon-btn" data-action="toggle-plugin-secret" aria-label="' +
        (state.pluginSecretVisible ? "隐藏令牌" : "显示令牌") +
        '">' +
        icon(state.pluginSecretVisible ? "eyeOff" : "eye", 15) +
        "          </button>" +
        "        </div>" +
        "      </div>" +
        "    </div>" +
        '    <div class="h-row">' +
        '      <div class="h-row-label"><strong>空间</strong><div class="h-row-note">可选，留空使用 default</div></div>' +
        '      <div class="h-row-control">' +
        '        <input type="text" class="input mono" data-bind="realtimeNamespace" value="' +
        esc(state.realtimeNamespace) +
        '" placeholder="default" />' +
        "      </div>" +
        "    </div>" +
        "  </div>" +
        '  <div class="outline-card-section">' +
        '    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px">' +
        '      <div class="outline-sec-label" style="margin:0">连接检测</div>' +
        (check !== "idle"
          ? '<button type="button" class="btn sm" data-action="save-test-plugin-form">' +
            icon("refresh", 13) +
            "重新检测</button>"
          : "") +
        "    </div>" +
        probeHtml +
        "  </div>" +
        "</div>" +
        draftBar;
    }

    return (
      '<div class="plugin-window">' +
      '  <div class="plugin-chrome">' +
      '    <div style="display:flex;align-items:center;gap:14px">' +
      '      <div class="mac-lights"><span></span><span></span><span></span></div>' +
      '      <div class="plugin-crumb"><span>插件</span>' +
      icon("chevronRight", 13) +
      "<strong>实时同步服务</strong></div>" +
      "    </div>" +
      '    <span class="dt-lib-pill">' +
      icon("database", 13) +
      "<span>" +
      esc(state.activeLibrary) +
      "</span></span>" +
      "  </div>" +
      '  <div class="plugin-scroll">' +
      '    <div class="plugin-paper">' +
      '      <div class="plugin-grid">' +
      '        <div class="plugin-main">' +
      '          <header class="plugin-header">' +
      '            <div class="plugin-avatar">R</div>' +
      '            <div class="plugin-header-body">' +
      '              <div class="plugin-title-row">' +
      "                <h2>实时同步服务</h2>" +
      '                <span class="chip">v0.1.0</span>' +
      '                <span class="chip ' +
      (state.pluginEnabled ? "ok" : "") +
      '"><span class="chip-dot"></span>' +
      (state.pluginEnabled ? "已启用" : "已停用") +
      "</span>" +
      "              </div>" +
      '              <p class="plugin-subtitle">连接自部署的实时同步服务，多端修改秒级送达。</p>' +
      "            </div>" +
      '            <div class="plugin-header-actions">' +
      '              <button type="button" role="switch" aria-checked="' +
      (state.pluginEnabled ? "true" : "false") +
      '" class="switch' +
      (state.pluginEnabled ? " on" : "") +
      '" data-action="toggle-plugin-enabled" aria-label="启用插件"></button>' +
      '              <button type="button" class="btn sm ghost" data-action="toast" data-msg="插件菜单：检查更新 / 卸载" aria-label="更多操作">' +
      icon("more", 15) +
      "</button>" +
      "            </div>" +
      "          </header>" +
      '          <nav class="plugin-tabs" role="tablist">' +
      '            <button type="button" class="plugin-tab' +
      (tab === "intro" ? " active" : "") +
      '" data-action="switch-plugin-tab" data-tab="intro">介绍</button>' +
      '            <button type="button" class="plugin-tab' +
      (tab === "settings" ? " active" : "") +
      '" data-action="switch-plugin-tab" data-tab="settings">设置' +
      (dirty ? '<span class="plugin-tab-dot" aria-label="有未保存修改"></span>' : "") +
      "</button>" +
      '            <button type="button" class="plugin-tab' +
      (tab === "permissions" ? " active" : "") +
      '" data-action="switch-plugin-tab" data-tab="permissions">权限</button>' +
      '            <button type="button" class="plugin-tab' +
      (tab === "versions" ? " active" : "") +
      '" data-action="switch-plugin-tab" data-tab="versions">版本</button>' +
      "          </nav>" +
      tabBody +
      "        </div>" +
      '        <aside class="plugin-aside">' +
      '          <div class="aside-sec">' +
      "            <h4>信息</h4>" +
      '            <dl class="aside-dl">' +
      '              <dt>插件 ID</dt><dd class="mono">tau.sync-server</dd>' +
      "              <dt>当前版本</dt><dd>0.1.0</dd>" +
      '              <dt>分类</dt><dd><span class="chip">同步</span></dd>' +
      "              <dt>支持平台</dt><dd>Desktop / iOS / Android</dd>" +
      "            </dl>" +
      "          </div>" +
      '          <div class="aside-sec">' +
      "            <h4>提供能力</h4>" +
      '            <div class="item-meta" style="color:var(--tau-ink-1)">同步服务 · 支持实时推送</div>' +
      "          </div>" +
      '          <div class="aside-sec">' +
      '            <button type="button" class="aside-link-btn" data-action="switch-plugin-tab" data-tab="intro">' +
      icon("terminal", 14) +
      "<span>还没部署服务端？查看部署指引</span></button>" +
      "          </div>" +
      "        </aside>" +
      "      </div>" +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  NS.renderDesktopShell = renderDesktopShell;
  NS.renderModeSelector = renderModeSelector;
  NS.renderProviderList = renderProviderList;
  NS.renderQrSvg = renderQrSvg;
  NS.renderDesktopSyncServerPlugin = renderDesktopSyncServerPlugin;
  NS.renderDesktopSetupScene = function (state) {
    if (state.desktopScene === "onboarding") {
      return renderOnboardingScene(state);
    }
    return "";
  };
})(window);
