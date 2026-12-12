/*
 * 桌面端「已启用增量同步」完整单页 + 「覆盖同步」完整单页
 * 已启用页中：运行状态（含诊断预览）、本机配对码（原地展开）、已同步设备、云端自动整理、同步服务同页纵向呈现，绝不跳转
 */
(function (global) {
  "use strict";

  var NS = (global.TauSyncMockup = global.TauSyncMockup || {});

  /* 区块 1：同步状态 + 诊断摘要原地预览 */
  function renderStatusBlock(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var esc = NS.esc;
    var sub = state.desktopScene === "daily-status" ? state.desktopSubstate : "synced";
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
    var pendingCount =
      sub === "paused"
        ? 14
        : sub === "weak-network"
          ? 4
          : sub === "error"
            ? 7
            : isManualPending
              ? Math.max(state.pendingLocalCount, 5)
              : 0;

    var statusMeta = isManualPending
      ? {
          chip: "info",
          chipText: "有待同步改动",
          title: "本机有待同步改动",
          desc:
            "自动同步已关闭，本机改动已安全保留，可随时手动立即同步 · 上次同步 " +
            state.lastSyncedAt,
        }
      : isManualClosed
        ? {
            chip: "",
            chipText: "仅手动同步",
            title: "自动同步已关闭",
            desc: "本机改动已安全保留，可随时手动立即同步 · 上次同步 " + state.lastSyncedAt,
          }
        : isRtConnected
          ? {
              chip: "ok",
              chipText: "实时同步已连接",
              title: "实时同步已连接",
              desc:
                "本机修改约 1 秒自动推送，其他设备改动秒级送达 · 上次同步 " + state.lastSyncedAt,
            }
          : isRtDegraded
            ? {
                chip: "warn",
                chipText: "已降级轮询",
                title: "实时连接暂时中断",
                desc:
                  "已自动切回每 " +
                  state.autoSyncIntervalMin +
                  " 分钟检查（重连后自动补齐） · 上次同步 " +
                  state.lastSyncedAt,
              }
            : {
                synced: {
                  chip: "ok",
                  chipText: "已同步",
                  title: "已同步",
                  desc: "上次同步 " + state.lastSyncedAt,
                },
                syncing: {
                  chip: "accent",
                  chipText: "正在同步",
                  title: "正在同步",
                  desc: "笔记与附件实时上传中",
                },
                paused: {
                  chip: "warn",
                  chipText: "已暂停",
                  title: "已暂停",
                  desc: "保留本机 14 条修改，恢复后自动续传",
                },
                "weak-network": {
                  chip: "warn",
                  chipText: "等待重连",
                  title: "弱网等待重连",
                  desc: "已暂存 4 条修改 · 12 秒后自动重试",
                },
                error: {
                  chip: "danger",
                  chipText: "需要处理",
                  title: "同步需要重试",
                  desc: "原资料与待同步队列已保留",
                },
                "constraint-converged": {
                  chip: "ok",
                  chipText: "已同步",
                  title: "已同步 · 2 处同时修改已自动合并",
                  desc: "两边内容均已保留 · 上次同步 " + state.lastSyncedAt,
                },
              }[sub] || {
                chip: "ok",
                chipText: "已同步",
                title: "已同步",
                desc: "上次同步 " + state.lastSyncedAt,
              };

    var detailBlock = "";
    if (isRtDegraded) {
      detailBlock =
        '<div class="banner warn" style="margin-top:12px">' +
        '  <span class="banner-icon">' +
        icon("radio", 16) +
        "</span>" +
        '  <div class="banner-body"><div class="banner-title">实时连接暂时中断，已自动切回每 ' +
        state.autoSyncIntervalMin +
        " 分钟检查</div>" +
        '  <div class="banner-desc">正常写入不受影响，通道恢复后会自动重连并补齐漏掉的改动。</div></div>' +
        '  <div class="banner-action"><button type="button" class="btn sm" data-action="jump-scene" data-scene="daily-status" data-sub="realtime-connected">尝试重连</button></div>' +
        "</div>";
    } else if (sub === "syncing") {
      detailBlock =
        '<div class="progress-wrap"><div class="progress-head"><span>笔记与待办（12 处改动）</span><span class="tabular">100%</span></div><div class="progress-track"><div class="progress-fill ok" style="width:100%"></div></div></div>' +
        '<div class="progress-wrap"><div class="progress-head"><span>长文档与白板（2 篇）</span><span class="tabular">74%</span></div><div class="progress-track"><div class="progress-fill" style="width:74%"></div></div></div>' +
        '<div class="progress-wrap"><div class="progress-head"><span>图片与附件（3 / 5 · 14.2 MB）</span><span class="tabular">60%</span></div><div class="progress-track"><div class="progress-fill info" style="width:60%"></div></div></div>';
    } else if (sub === "weak-network") {
      detailBlock =
        '<div class="banner warn" style="margin-top:12px">' +
        '  <span class="banner-icon">' +
        icon("wifiOff", 16) +
        "</span>" +
        '  <div class="banner-body"><div class="banner-title">WebDAV 连接不稳定，联网后自动续传</div></div>' +
        '  <div class="banner-action"><button type="button" class="btn sm" data-action="jump-scene" data-scene="daily-status" data-sub="syncing">立即重连</button></div>' +
        "</div>";
    } else if (sub === "error") {
      var errType = state.dailyErrorType;
      var errMap = {
        auth: {
          title: "WebDAV 认证已失效（HTTP 401）",
          desc: "原资料与 7 条待同步修改已保留。",
          cta: "更新凭据",
        },
        disk: {
          title: "磁盘空间不足（剩余 180 MB）",
          desc: "原资料未受损，清理后即可重试。",
          cta: "清理缓存",
        },
        plugin: {
          title: "同步插件「WebDAV 存储」未启用",
          desc: "重新启用后将沿原队列自动续传。",
          cta: "去启用插件",
        },
      };
      var curErr = errMap[errType] || errMap.auth;
      detailBlock =
        '<div style="margin-top:12px;display:flex;gap:6px;flex-wrap:wrap">' +
        '  <button type="button" class="wb-pill sub' +
        (errType === "auth" ? " active" : "") +
        '" data-action="daily-error-type" data-err="auth">认证失效</button>' +
        '  <button type="button" class="wb-pill sub' +
        (errType === "disk" ? " active" : "") +
        '" data-action="daily-error-type" data-err="disk">磁盘空间不足</button>' +
        '  <button type="button" class="wb-pill sub' +
        (errType === "plugin" ? " active" : "") +
        '" data-action="daily-error-type" data-err="plugin">插件缺失</button>' +
        "</div>" +
        '<div class="banner danger" style="margin-top:10px">' +
        '  <span class="banner-icon">' +
        icon("alert", 16) +
        "</span>" +
        '  <div class="banner-body"><div class="banner-title">' +
        curErr.title +
        '</div><div class="banner-desc">' +
        curErr.desc +
        "</div></div>" +
        '  <div class="banner-action"><button type="button" class="btn sm" data-action="toast" data-msg="已跳转：' +
        curErr.cta +
        '">' +
        curErr.cta +
        "</button></div>" +
        "</div>";
    } else if (sub === "constraint-converged") {
      detailBlock =
        '<div class="banner" style="margin-top:12px">' +
        '  <span class="banner-icon">' +
        icon("checkCircle", 16) +
        "</span>" +
        '  <div class="banner-body"><div class="banner-title">有 2 处同时修改已自动合并妥当 ' +
        help("conflict-merge") +
        "</div></div>" +
        '  <div class="banner-action"><button type="button" class="btn sm" data-action="toggle-constraint-detail">' +
        (state.constraintDetailOpen ? "收起" : "查看详情") +
        "</button></div>" +
        "</div>" +
        (state.constraintDetailOpen
          ? '<div class="item-list" style="margin-top:8px;padding:4px 8px;background:var(--tau-bg-subtle);border:1px solid var(--tau-line-2);border-radius:10px">' +
            '  <div class="item-row"><span class="item-icon t2">' +
            icon("fileText", 14) +
            '</span><div class="item-body"><div class="item-title">两台设备新建了同名文章，已自动区分并保留两篇</div><div class="item-meta">11:20</div></div></div>' +
            '  <div class="item-row"><span class="item-icon t1">' +
            icon("layers", 14) +
            '</span><div class="item-body"><div class="item-title">手机新建的待办原项目已删，已为你保留在收集箱</div><div class="item-meta">09:14</div></div></div>' +
            "</div>"
          : "");
    }

    var pauseResumeBtn =
      sub === "paused"
        ? '<button type="button" class="btn" data-action="jump-scene" data-scene="daily-status" data-sub="syncing">' +
          icon("play", 14) +
          "恢复同步</button>"
        : '<button type="button" class="btn" data-action="jump-scene" data-scene="daily-status" data-sub="paused">' +
          icon("pause", 14) +
          "暂停同步</button>";

    var pairingDrawer = state.pairingCardOpen
      ? '<div id="dt-block-pairing">' +
        '  <div class="panel-divider"></div>' +
        '  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px">' +
        '    <div><div style="font-weight:500;color:var(--tau-ink-1)">添加其他设备</div>' +
        '    <div class="item-meta">在手机或另一台电脑上扫码，或粘贴下方配对码即可加入当前资料库</div></div>' +
        '    <button type="button" class="btn ghost sm" data-action="toggle-pairing-card">收起</button>' +
        "  </div>" +
        '  <div class="pairing-layout">' +
        "    <div>" +
        '      <textarea class="textarea mono" rows="4" readonly aria-label="本机配对信息">' +
        esc(NS.PAIRING_SAMPLE) +
        "</textarea>" +
        '      <div class="btn-row" style="margin-top:10px">' +
        '        <button type="button" class="btn primary sm" data-action="copy-pairing">' +
        icon("copy", 14) +
        "一键复制配对码</button>" +
        '        <button type="button" class="btn sm" data-action="toggle-qr">' +
        icon("qr", 14) +
        (state.showQrInPairing ? "隐藏二维码" : "显示二维码") +
        "</button>" +
        "      </div>" +
        "    </div>" +
        (state.showQrInPairing
          ? '<div class="qr-box">' +
            NS.renderQrSvg() +
            '<div class="qr-caption">手机扫码加入</div></div>'
          : '<div class="qr-box"><span style="color:var(--tau-ink-3)">' +
            icon("qr", 26) +
            '</span><div class="qr-caption">二维码已收起</div></div>') +
        "  </div>" +
        "</div>"
      : "";

    var diagPreview = state.diagnosticsExpanded
      ? '<pre class="code-preview">' +
        esc(JSON.stringify(NS.DIAGNOSTICS_SUMMARY, null, 2)) +
        "</pre>"
      : "";

    return (
      '<div class="s-group" id="dt-block-status">' +
      '  <div class="s-group-head">' +
      '    <h3 class="s-group-title">运行状态</h3>' +
      '    <span class="chip ' +
      statusMeta.chip +
      '"><span class="chip-dot"></span>' +
      statusMeta.chipText +
      "</span>" +
      "  </div>" +
      '  <div class="panel">' +
      '    <div><div style="font-size:14.5px;font-weight:600;color:var(--tau-ink-1)">' +
      statusMeta.title +
      "</div>" +
      '    <div style="font-size:12.5px;color:var(--tau-ink-2);margin-top:2px">' +
      statusMeta.desc +
      "</div></div>" +
      detailBlock +
      '    <div class="sync-stats four">' +
      '      <div><div class="stat-label">待同步改动</div><div class="stat-val tabular ' +
      (pendingCount > 0
        ? sub === "error"
          ? "danger"
          : isManualPending
            ? "accent"
            : "warn"
        : "ok") +
      '">' +
      pendingCount +
      " 条</div></div>" +
      '      <div><div class="stat-label">在线设备</div><div class="stat-val tabular">2 / 3 台</div></div>' +
      '      <div><div class="stat-label">已同步附件</div><div class="stat-val tabular">3,486</div></div>' +
      '      <div><div class="stat-label">触发方式</div><div class="stat-val">' +
      (!state.autoSyncEnabled
        ? "仅手动"
        : isRtConnected
          ? "实时推送"
          : isRtDegraded
            ? "降级轮询 · " + state.autoSyncIntervalMin + " 分钟"
            : "每 " + state.autoSyncIntervalMin + " 分钟") +
      "</div></div>" +
      "    </div>" +
      '    <div class="btn-row" style="margin-top:14px">' +
      '      <button type="button" class="btn primary" data-action="sync-now-incremental">' +
      icon("refresh", 14) +
      "立即同步</button>" +
      '      <button type="button" class="btn" data-action="toggle-pairing-card">' +
      icon("qr", 14) +
      (state.pairingCardOpen ? "收起配对码" : "添加其他设备") +
      "</button>" +
      pauseResumeBtn +
      '      <span style="margin-left:auto;display:inline-flex;align-items:center;gap:6px">' +
      '        <button type="button" class="btn ghost sm" data-action="copy-diagnostics">' +
      icon("copy", 13) +
      "复制诊断</button>" +
      help("diagnostics-privacy") +
      '        <button type="button" class="btn ghost sm" data-action="toggle-diag-preview">' +
      (state.diagnosticsExpanded ? "收起预览" : "预览") +
      "</button>" +
      "      </span>" +
      "    </div>" +
      pairingDrawer +
      diagPreview +
      "  </div>" +
      "</div>"
    );
  }

  /* 区块 1.5：触发方式（自动同步开关 + 同步频率 + 回到前台同步，联动实时推送） */
  function renderTriggerControlBlock(state) {
    var help = NS.helpTrigger;
    var sub = state.desktopScene === "daily-status" ? state.desktopSubstate : "synced";
    var isRtConnected =
      state.autoSyncEnabled &&
      (sub === "realtime-connected" || (state.realtimeProviderActive && sub === "synced"));
    var isRtDegraded = state.autoSyncEnabled && sub === "realtime-degraded";
    var freqs = [
      { min: 1, label: "1 分钟" },
      { min: 5, label: "5 分钟（推荐）" },
      { min: 10, label: "10 分钟" },
    ];
    var freqBtns = freqs
      .map(function (item) {
        return (
          '<button type="button" class="' +
          (state.autoSyncIntervalMin === item.min ? "active" : "") +
          '" data-action="set-sync-interval" data-min="' +
          item.min +
          '">' +
          item.label +
          "</button>"
        );
      })
      .join("");
    var nextHint = isRtConnected
      ? "实时推送在线"
      : isRtDegraded
        ? "实时中断 · 暂每 " + state.autoSyncIntervalMin + " 分钟检查"
        : state.autoSyncIntervalMin === 1
          ? "预计 1 分钟内自动同步"
          : "预计约 " + (state.autoSyncIntervalMin - 1) + " 分钟后自动同步";

    return (
      '<div class="s-group" id="dt-block-trigger">' +
      '  <div class="s-group-head">' +
      '    <h3 class="s-group-title">自动同步</h3>' +
      (state.autoSyncEnabled ? '<span class="item-meta tabular">' + nextHint + "</span>" : "") +
      "  </div>" +
      '  <div class="panel tight">' +
      '    <div class="s-row">' +
      '      <div class="s-row-main"><div class="s-row-title">自动同步</div>' +
      '      <div class="s-row-desc">' +
      (state.autoSyncEnabled
        ? isRtConnected
          ? "实时推送已连接，修改约 1 秒自动同步"
          : isRtDegraded
            ? "实时连接暂时中断，已自动切回定时检查，重连后恢复实时"
            : "后台按设定周期增量同步，无需手动操作"
        : "不进行后台自动同步，修改会安全保留在本机") +
      "</div></div>" +
      '      <button type="button" role="switch" aria-checked="' +
      (state.autoSyncEnabled ? "true" : "false") +
      '" class="switch' +
      (state.autoSyncEnabled ? " on" : "") +
      '" data-action="toggle-auto-sync" aria-label="自动同步"></button>' +
      "    </div>" +
      (state.autoSyncEnabled && !isRtConnected
        ? '    <div class="s-row">' +
          '      <div class="s-row-main"><div class="s-row-title">同步频率 ' +
          help("auto-sync-frequency") +
          "</div>" +
          (isRtDegraded ? '<div class="s-row-desc">实时连接恢复前，暂按此频率定时检查</div>' : "") +
          "</div>" +
          '      <div class="seg-inline">' +
          freqBtns +
          "</div>" +
          "    </div>"
        : "") +
      (state.autoSyncEnabled
        ? '    <div class="s-row">' +
          '      <div class="s-row-main"><div class="s-row-title">打开应用或回到前台时立即同步一次</div></div>' +
          '      <button type="button" role="switch" aria-checked="' +
          (state.syncOnForeground ? "true" : "false") +
          '" class="switch' +
          (state.syncOnForeground ? " on" : "") +
          '" data-action="toggle-sync-foreground" aria-label="打开应用或回到前台时立即同步一次"></button>' +
          "    </div>"
        : "") +
      "  </div>" +
      "</div>"
    );
  }

  /* 区块 1.8：附件下载方式（按需加载 vs 闲时预同步 + 懒加载轻占位态示意） */
  function renderResourceDownloadBlock(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var isOnDemand = state.resourceDownloadMode !== "idle-prefetch";
    var previewOffline = state.attachmentPreviewState === "offline";

    return (
      '<div class="s-group" id="dt-block-download-mode">' +
      '  <div class="s-group-head">' +
      '    <div class="s-group-title-row"><h3 class="s-group-title">附件下载方式</h3>' +
      help("resource-download-mode") +
      "</div>" +
      '    <span class="item-meta">仅对本机生效</span>' +
      "  </div>" +
      '  <div class="panel tight">' +
      '    <button type="button" class="s-row radio-row' +
      (isOnDemand ? " selected" : "") +
      '" role="radio" aria-checked="' +
      (isOnDemand ? "true" : "false") +
      '" data-action="set-download-mode" data-mode="on-demand">' +
      '      <span class="mode-radio" aria-hidden="true"></span>' +
      '      <div class="s-row-main"><div class="s-row-title">按需加载 <span class="chip soft-accent">推荐</span></div>' +
      '      <div class="s-row-desc">打开笔记或查看图片、音频、PDF 时再下载，最省流量与空间</div></div>' +
      "    </button>" +
      '    <button type="button" class="s-row radio-row' +
      (!isOnDemand ? " selected" : "") +
      '" role="radio" aria-checked="' +
      (!isOnDemand ? "true" : "false") +
      '" data-action="set-download-mode" data-mode="idle-prefetch">' +
      '      <span class="mode-radio" aria-hidden="true"></span>' +
      '      <div class="s-row-main"><div class="s-row-title">闲时预同步</div>' +
      '      <div class="s-row-desc">空闲时提前下载最近看过的附件，离线也能直接打开</div></div>' +
      "    </button>" +
      '    <div class="s-row" style="display:block">' +
      '      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">' +
      '        <span class="item-meta">未下载附件打开效果示意</span>' +
      '        <div class="seg-inline">' +
      '          <button type="button" class="' +
      (!previewOffline ? "active" : "") +
      '" data-action="set-att-preview" data-preview="loading">点开获取中</button>' +
      '          <button type="button" class="' +
      (previewOffline ? "active" : "") +
      '" data-action="set-att-preview" data-preview="offline">离线未下载</button>' +
      "        </div>" +
      "      </div>" +
      '      <div class="att-placeholder">' +
      (previewOffline
        ? '<span class="item-icon">' +
          icon("wifiOff", 15) +
          '</span><div class="item-body"><div class="item-title">此附件尚未下载到本机，联网后将自动加载</div><div class="item-meta mono">实验记录-现场图.png · 3.8 MB</div></div>'
        : '<span class="item-icon accent">' +
          icon("refresh", 15, "spin") +
          '</span><div class="item-body"><div class="item-title">正在获取附件…</div><div class="item-meta mono">实验记录-现场图.png · 3.8 MB</div></div>') +
      "      </div>" +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  /* 区块 2：已同步设备 */
  function renderDevicesBlock(state) {
    var esc = NS.esc;
    var icon = NS.icon;
    var stateMap = {
      active: { cls: "ok", text: "参与同步" },
      unconfirmed: { cls: "warn", text: "等待确认" },
      retired: { cls: "", text: "已移除" },
    };

    var rows = state.devices
      .map(function (dev) {
        var st = stateMap[dev.state] || stateMap.active;
        var ic = dev.kind === "phone" ? "phone" : dev.kind === "tablet" ? "tablet" : "laptop";
        return (
          '<div class="item-row">' +
          '  <span class="item-icon ' +
          (dev.current ? "accent" : dev.state === "retired" ? "" : "t2") +
          '">' +
          icon(ic, 16) +
          "</span>" +
          '  <div class="item-body">' +
          '    <div class="item-title">' +
          esc(dev.name) +
          '      <span class="mono" style="font-size:11.5px;color:var(--tau-ink-3)">' +
          esc(dev.actor.slice(0, 8)) +
          "</span>" +
          (dev.current ? '<span class="chip soft-accent">本机</span>' : "") +
          '      <span class="chip ' +
          st.cls +
          '"><span class="chip-dot"></span>' +
          st.text +
          "</span>" +
          "    </div>" +
          '    <div class="item-meta">最近同步：' +
          esc(dev.lastSync) +
          "</div>" +
          "  </div>" +
          (!dev.current && dev.state !== "retired"
            ? '<button type="button" class="btn sm danger-soft" data-action="open-remove-device" data-actor="' +
              esc(dev.actor) +
              '">移除设备</button>'
            : "") +
          "</div>"
        );
      })
      .join("");

    return (
      '<div class="s-group" id="dt-block-devices">' +
      '  <div class="s-group-head"><h3 class="s-group-title">已同步设备</h3></div>' +
      '  <div class="panel tight"><div class="item-list">' +
      rows +
      "</div></div>" +
      "</div>"
    );
  }

  /* 区块 4：云端空间自动整理（默认后台自动，绝不把手动运维按钮堆给用户） */
  function renderAutoGcBlock(state) {
    var icon = NS.icon;
    var help = NS.helpTrigger;
    var gcSub = state.desktopScene === "cloud-gc" ? state.desktopSubstate : "auto-idle";

    var extraStatus = "";
    if (gcSub === "auto-running") {
      extraStatus =
        '<div style="padding:4px 12px 10px">' +
        '  <div class="progress-wrap" style="margin-top:0">' +
        '    <div class="progress-head"><span>正在后台自动清理云端冗余（386.4 MB · 1,280 条旧历史）</span><span class="tabular">58%</span></div>' +
        '    <div class="progress-track"><div class="progress-fill" style="width:58%"></div></div>' +
        "  </div>" +
        '  <div class="btn-row" style="margin-top:10px">' +
        '    <button type="button" class="btn sm danger-soft" data-action="jump-scene" data-scene="cloud-gc" data-sub="auto-aborted">中止本次整理</button>' +
        '    <button type="button" class="btn sm" data-action="jump-scene" data-scene="cloud-gc" data-sub="auto-idle">模拟整理完成</button>' +
        "  </div>" +
        "</div>";
    } else if (gcSub === "auto-waiting") {
      extraStatus =
        '<div style="padding:2px 12px 10px">' +
        '  <div class="banner warn">' +
        '    <span class="banner-icon">' +
        icon("alert", 16) +
        "</span>" +
        '    <div class="banner-body"><div class="banner-title">有 386.4 MB 云端空间待自动清理，正等待离线设备确认</div>' +
        '    <div class="banner-desc">iPad Air（书房）已离线 6 天，它上线后会自动继续；若不再使用，可在上方设备列表中移除。</div></div>' +
        '    <div class="banner-action"><button type="button" class="btn sm danger-soft" data-action="jump-scene" data-scene="cloud-gc" data-sub="auto-aborted">暂缓</button></div>' +
        "  </div>" +
        "</div>";
    } else if (gcSub === "auto-aborted") {
      extraStatus =
        '<div style="padding:2px 12px 10px;display:flex;align-items:center;justify-content:space-between;gap:10px">' +
        '  <span class="item-meta">本次自动整理已中止，所有云端文件均已保留，将在下次空闲时自动重试。</span>' +
        '  <button type="button" class="btn sm" data-action="jump-scene" data-scene="cloud-gc" data-sub="auto-running">立即继续</button>' +
        "</div>";
    } else if (gcSub === "auto-unsupported") {
      extraStatus =
        '<div style="padding:2px 12px 10px"><div class="banner warn">' +
        '  <span class="banner-icon">' +
        icon("cloudOff", 16) +
        "</span>" +
        '  <div class="banner-body"><div class="banner-title">当前存储服务不支持删除云端旧文件</div>' +
        '  <div class="banner-desc">无法自动回收空间，但日常增量同步完全不受影响。</div></div>' +
        "</div></div>";
    } else if (gcSub === "manual-dryrun" || state.autoGcManualOpen) {
      extraStatus =
        '<div style="padding:4px 12px 10px;border-top:1px solid var(--tau-line-2)">' +
        '  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:6px">' +
        '    <div class="item-meta">本次试算（未删除）：可释放 <strong>386.4 MB</strong> 冗余附件 · <strong>1,280 条</strong>旧历史</div>' +
        '    <button type="button" class="btn sm primary" data-action="jump-scene" data-scene="cloud-gc" data-sub="auto-running">立即整理</button>' +
        "  </div>" +
        "</div>";
    }

    var rowDesc =
      gcSub === "auto-unsupported"
        ? "当前存储服务无删除权限"
        : state.autoGcEnabled
          ? "已开启 · 空闲时自动清理无用附件与旧历史，上次自动释放 386.4 MB"
          : "已关闭 · 云端旧附件与编辑历史将保留不清理";

    return (
      '<div class="s-group" id="dt-block-gc">' +
      '  <div class="s-group-head">' +
      '    <div class="s-group-title-row"><h3 class="s-group-title">云端空间维护</h3>' +
      help("cloud-gc") +
      "</div>" +
      (gcSub !== "auto-unsupported"
        ? '<button type="button" class="btn ghost sm" data-action="toggle-manual-gc">' +
          (state.autoGcManualOpen || gcSub === "manual-dryrun" ? "收起手动检查" : "立即检查一次") +
          "</button>"
        : "") +
      "  </div>" +
      '  <div class="panel tight">' +
      '    <div class="s-row">' +
      '      <div class="s-row-main"><div class="s-row-title">后台自动整理云端冗余</div><div class="s-row-desc">' +
      rowDesc +
      "</div></div>" +
      '      <button type="button" role="switch" aria-checked="' +
      (state.autoGcEnabled ? "true" : "false") +
      '" class="switch' +
      (state.autoGcEnabled ? " on" : "") +
      '" data-action="toggle-auto-gc"' +
      (gcSub === "auto-unsupported" ? " disabled" : "") +
      ' aria-label="后台自动整理云端冗余"></button>' +
      "    </div>" +
      extraStatus +
      "  </div>" +
      "</div>"
    );
  }

  /* 覆盖同步主体（选中「覆盖同步」时只呈现这一套完整界面） */
  function renderDesktopOverwriteBody(state) {
    var esc = NS.esc;
    var icon = NS.icon;
    var sub = state.desktopScene === "overwrite" ? state.desktopSubstate : "latest";

    var isRemoteNewer = sub === "remote-newer";
    var isSyncing = sub === "syncing-phases";
    var isLarge = sub === "large-file";

    var chipHtml = isSyncing
      ? state.overwriteResourceStopped
        ? '<span class="chip warn"><span class="chip-dot"></span>资源已停止</span>'
        : '<span class="chip accent"><span class="chip-dot"></span>传输中</span>'
      : isRemoteNewer
        ? '<span class="chip warn"><span class="chip-dot"></span>云端有更新</span>'
        : isLarge
          ? '<span class="chip warn"><span class="chip-dot"></span>3 个大文件待确认</span>'
          : '<span class="chip ok"><span class="chip-dot"></span>已是最新</span>';

    var progressBlock = "";
    if (isSyncing) {
      progressBlock = state.overwriteResourceStopped
        ? '<div class="banner ok" style="margin-top:12px"><span class="banner-icon">' +
          icon("checkCircle", 16) +
          '</span><div class="banner-body"><div class="banner-title">数据库已完成，资源传输已停止</div></div><div class="banner-action"><button type="button" class="btn sm" data-action="resume-ow-resource">继续资源传输</button></div></div>'
        : '<div class="progress-wrap"><div class="progress-head"><span>1/2 数据库与对话记录</span><span style="color:var(--tau-ok)">已完成</span></div><div class="progress-track"><div class="progress-fill ok" style="width:100%"></div></div></div>' +
          '<div class="progress-wrap"><div class="progress-head"><span>2/2 资源文件（18 / 32）</span><span class="tabular">56%</span></div><div class="progress-track"><div class="progress-fill" style="width:56%"></div></div>' +
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px"><span class="mono" style="font-size:11.5px;color:var(--tau-ink-3)">diagram-architecture-v2.png</span><button type="button" class="btn sm" data-action="stop-ow-resource">' +
          icon("square", 12) +
          "仅停止资源传输</button></div></div>";
    }

    var largeBanner = isLarge
      ? '<div class="banner warn" style="margin-top:12px">' +
        '  <span class="banner-icon">' +
        icon("file", 16) +
        "</span>" +
        '  <div class="banner-body"><div class="banner-title">3 个超过 ' +
        state.largeThresholdMB +
        " MB 的大文件（共 290.7 MB）</div></div>" +
        '  <div class="banner-action"><button type="button" class="btn primary sm" data-action="open-large-modal">查看并决定</button></div>' +
        "</div>"
      : "";

    var actionsHtml = isRemoteNewer
      ? '<button type="button" class="btn primary" data-action="open-pull-modal">' +
        icon("cloudDown", 15) +
        "拉取远程</button>" +
        '<button type="button" class="btn danger-soft" data-action="open-force-upload-modal">' +
        icon("cloudUp", 15) +
        "强制上传</button>"
      : isLarge
        ? '<button type="button" class="btn primary" data-action="open-large-modal">' +
          icon("cloudUp", 15) +
          "同步到云端</button>" +
          '<button type="button" class="btn" data-action="toast" data-msg="检查完成：3 个大文件待确认">' +
          icon("refresh", 14) +
          "检查</button>"
        : '<button type="button" class="btn primary" data-action="jump-scene" data-scene="overwrite" data-sub="syncing-phases">' +
          icon("cloudUp", 15) +
          "同步到云端</button>" +
          '<button type="button" class="btn" data-action="toast" data-msg="云端已是最新版本 v42">' +
          icon("refresh", 14) +
          "检查</button>";

    var thresholdPresets = [20, 50, 100, 0]
      .map(function (v) {
        return (
          '<button type="button" class="' +
          (state.largeThresholdMB === v ? "active" : "") +
          '" data-action="set-threshold" data-val="' +
          v +
          '">' +
          (v === 0 ? "不限" : v + " MB") +
          "</button>"
        );
      })
      .join("");

    var excludedRows = state.excludedFiles.length
      ? state.excludedFiles
          .map(function (f) {
            return (
              '<div class="item-row">' +
              '  <div class="item-body"><div class="item-title mono" style="font-size:12px">' +
              esc(f.name) +
              "</div>" +
              '  <div class="item-meta">' +
              esc(f.size) +
              " · " +
              (f.scope === "upload" ? "不上传云端" : "仅本机跳过下载") +
              "</div></div>" +
              '  <button type="button" class="btn sm" data-action="restore-excluded" data-name="' +
              esc(f.name) +
              '">恢复同步</button>' +
              "</div>"
            );
          })
          .join("")
      : '<div class="item-meta" style="padding:4px 10px">暂无</div>';

    var detailFiles = state.overwriteDetailsOpen
      ? '<div class="item-list" style="margin-top:6px">' +
        state.resourceFileEntries
          .map(function (e) {
            var badgeMap = {
              uploaded: ["ok", "已上传"],
              downloaded: ["ok", "已下载"],
              large: ["warn", "大文件"],
              error: ["danger", "需重传"],
              skipped: ["", "已跳过"],
            };
            var b = badgeMap[e.status] || ["", e.status];
            return (
              '<div class="item-row">' +
              '  <span class="item-icon">' +
              icon(e.name.match(/\.(png|jpg|webp)$/) ? "image" : "file", 14) +
              "</span>" +
              '  <div class="item-body"><div class="item-title mono" style="font-size:12px">' +
              esc(e.name) +
              '</div><div class="item-meta">' +
              esc(e.size) +
              " · " +
              esc(e.time) +
              "</div></div>" +
              '  <span class="chip ' +
              b[0] +
              '"><span class="chip-dot"></span>' +
              b[1] +
              "</span>" +
              (e.status === "error"
                ? '<button type="button" class="btn sm" data-action="toast" data-msg="已重试：' +
                  esc(e.name) +
                  '">重试</button>'
                : "") +
              "</div>"
            );
          })
          .join("") +
        "</div>"
      : "";

    return (
      '<div class="s-group">' +
      '  <div class="s-group-head"><div class="s-group-title-row"><h3 class="s-group-title">覆盖同步状态</h3>' +
      NS.helpTrigger("overwrite-no-auto") +
      "</div>" +
      chipHtml +
      "</div>" +
      '  <div class="panel">' +
      '    <div class="sync-stats" style="margin-top:0;padding-top:0;border-top:0">' +
      '      <div><div class="stat-label">本机版本</div><div class="stat-val tabular">v42</div></div>' +
      '      <div><div class="stat-label">云端版本</div><div class="stat-val tabular ' +
      (isRemoteNewer ? "accent" : "") +
      '">' +
      (isRemoteNewer ? "v45（较新）" : "v42") +
      "</div></div>" +
      '      <div><div class="stat-label">资源文件</div><div class="stat-val ' +
      (isLarge ? "warn" : "ok") +
      '">' +
      (isLarge ? "3 个大文件" : "已是最新") +
      "</div></div>" +
      "    </div>" +
      progressBlock +
      largeBanner +
      '    <div class="btn-row equal" style="margin-top:14px">' +
      actionsHtml +
      "</div>" +
      "  </div>" +
      "</div>" +
      '<div class="s-group">' +
      '  <div class="s-group-head"><h3 class="s-group-title">同步规则与大文件保护</h3></div>' +
      '  <div class="panel tight">' +
      '    <div class="s-row">' +
      '      <div class="s-row-main"><div class="s-row-title">启动时静默检查云端更新</div></div>' +
      '      <button type="button" role="switch" aria-checked="' +
      (state.launchCheck ? "true" : "false") +
      '" class="switch' +
      (state.launchCheck ? " on" : "") +
      '" data-action="toggle-launch-check" aria-label="启动时静默检查云端更新"></button>' +
      "    </div>" +
      '    <div class="s-row">' +
      '      <div class="s-row-main"><div class="s-row-title">单文件提醒阈值</div></div>' +
      '      <div class="seg-inline">' +
      thresholdPresets +
      "</div>" +
      "    </div>" +
      '    <div class="s-row" style="display:block">' +
      '      <div class="s-row-title" style="margin-bottom:4px">不参与同步的文件</div>' +
      excludedRows +
      "    </div>" +
      '    <div class="s-row" style="display:block">' +
      '      <button type="button" class="btn ghost sm" style="width:100%;justify-content:space-between" data-action="toggle-ow-details">' +
      "        <span>" +
      (state.overwriteDetailsOpen ? "收起" : "查看") +
      "资源文件明细（" +
      state.resourceFileEntries.length +
      "）</span>" +
      icon(state.overwriteDetailsOpen ? "chevronDown" : "chevronRight", 15) +
      "      </button>" +
      detailFiles +
      "    </div>" +
      "  </div>" +
      "</div>"
    );
  }

  /* 完整已启用增量同步单页 */
  function renderEnabledIncrementalPage(state) {
    return (
      NS.renderModeSelector("incremental", state) +
      renderStatusBlock(state) +
      renderTriggerControlBlock(state) +
      renderResourceDownloadBlock(state) +
      renderDevicesBlock(state) +
      renderAutoGcBlock(state) +
      NS.renderProviderList(true, true, state)
    );
  }

  NS.renderDesktopOverwriteBody = renderDesktopOverwriteBody;
  NS.renderDesktopDailyScene = function (state) {
    if (state.desktopScene === "overwrite") {
      return (
        NS.renderModeSelector("overwrite", state) +
        renderDesktopOverwriteBody(state) +
        NS.renderProviderList(true, false, state)
      );
    }
    return renderEnabledIncrementalPage(state);
  };
})(window);
