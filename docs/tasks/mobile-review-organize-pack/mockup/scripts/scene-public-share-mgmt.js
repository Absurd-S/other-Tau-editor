/* 场景 2：公开分享管理页（「我的 → 公开分享」，含平板双列自适应与居中浮层） */
(function (global) {
  function esc(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderSettingsEntry(ctx) {
    var icon = global.TauIcons.render;
    var ps = ctx.state.publicShare;
    var publicCount = ps.shares.filter(function (s) {
      return s.status === "public";
    }).length;
    var pendingCount = ps.pendingPairings.length;

    return (
      '<header class="m-tab-header"><div class="t-center-col">' +
      '<div class="m-tab-title-group"><h2 class="m-tab-title">我的</h2><p class="m-tab-sub">主力知识库 · 本地离线可用</p></div>' +
      "</div></header>" +
      '<div class="m-scroll"><div class="t-center-col">' +
      '<div class="m-group-label">内容与回顾</div>' +
      '<div class="m-group-card">' +
      '<button type="button" class="m-row-btn" data-action="ps-jump-walk">' +
      '<span class="settings-icon-box tone-accent">' +
      icon("footprints", 17) +
      '</span><div class="settings-row-main"><div class="settings-row-title">漫步</div><div class="settings-row-desc">左右滑看沉淀的卡片、长文与批注</div></div>' +
      icon("chevronRight", 16) +
      "</button>" +
      '<button type="button" class="m-row-btn" data-action="ps-jump-articles">' +
      '<span class="settings-icon-box tone-2">' +
      icon("fileText", 17) +
      '</span><div class="settings-row-main"><div class="settings-row-title">文章库</div><div class="settings-row-desc">长文阅读、杂志流与多选批量整理</div></div>' +
      icon("chevronRight", 16) +
      "</button></div>" +
      '<div class="m-group-label">协作与共享</div>' +
      '<div class="m-group-card">' +
      '<button type="button" class="m-row-btn" data-action="toast" data-msg="进入多人实时协作管理">' +
      '<span class="settings-icon-box tone-1">' +
      icon("users", 17) +
      '</span><div class="settings-row-main"><div class="settings-row-title">多人协作</div><div class="settings-row-desc">已开启端到端协作文档</div></div>' +
      icon("chevronRight", 16) +
      "</button>" +
      '<button type="button" class="m-row-btn" data-action="ps-open-manage">' +
      '<span class="settings-icon-box tone-4">' +
      icon("globe", 17) +
      '</span><div class="settings-row-main"><div class="settings-row-title">公开分享</div><div class="settings-row-desc">' +
      publicCount +
      " 篇公开 · " +
      ps.usage.usedMb.toFixed(1) +
      " / " +
      ps.usage.limitMb +
      " MB</div></div>" +
      (pendingCount > 0
        ? '<span class="settings-badge-warn">' + pendingCount + " 条配对请求</span>"
        : '<span class="settings-badge-muted">' + ps.devices.length + " 台设备</span>") +
      icon("chevronRight", 16) +
      "</button></div>" +
      '<div class="m-group-label">数据与同步</div>' +
      '<div class="m-group-card">' +
      '<button type="button" class="m-row-btn" data-action="toast" data-msg="打开资料库与 WebDAV/S3 同步设置">' +
      '<span class="settings-icon-box tone-3">' +
      icon("database", 17) +
      '</span><div class="settings-row-main"><div class="settings-row-title">同步与备份</div><div class="settings-row-desc">上次同步：5 分钟前</div></div>' +
      icon("chevronRight", 16) +
      "</button></div>" +
      "</div></div>" +
      (ctx.device === "phone" ? ctx.renderPhoneDock("me") : "")
    );
  }

  function formatStatusBadge(status) {
    if (status === "public") return '<span class="share-status-pill public">公开中</span>';
    if (status === "disabled") return '<span class="share-status-pill disabled">已停用</span>';
    return '<span class="share-status-pill cancelled">已取消</span>';
  }

  function renderManagePage(ctx, isOffline) {
    var icon = global.TauIcons.render;
    var ps = ctx.state.publicShare;
    var pct = Math.min(100, Math.round((ps.usage.usedMb / ps.usage.limitMb) * 100));

    var counts = { all: ps.shares.length, public: 0, disabled: 0, cancelled: 0 };
    ps.shares.forEach(function (s) {
      counts[s.status] = (counts[s.status] || 0) + 1;
    });

    var q = ps.query.trim().toLowerCase();
    var filtered = ps.shares.filter(function (s) {
      if (ps.filter !== "all" && s.status !== ps.filter) return false;
      if (q && s.title.toLowerCase().indexOf(q) < 0) return false;
      return true;
    });

    var pairingHtml = "";
    if (ps.pendingPairings.length > 0) {
      var req = ps.pendingPairings[0];
      var formattedCode = req.code.slice(0, 3) + " " + req.code.slice(3);
      pairingHtml =
        '<button type="button" class="pairing-banner" data-action="ps-open-pairing" data-id="' +
        esc(req.pairingId) +
        '">' +
        '<span class="pairing-icon">' +
        icon("key", 16) +
        "</span>" +
        '<div class="pairing-banner-main">' +
        '<div class="pairing-title">' +
        esc(req.deviceName) +
        " 请求访问空间</div>" +
        '<div class="pairing-sub"><span>核对码</span><span class="pairing-code-inline tabular">' +
        esc(formattedCode) +
        "</span><span>· " +
        esc(req.createdAt) +
        "</span></div></div>" +
        '<span class="pairing-banner-cta">处理' +
        icon("chevronRight", 14) +
        "</span></button>";
    }

    var u = ps.usage;
    var filters = [
      { id: "all", label: "全部", count: counts.all },
      { id: "public", label: "公开中", count: counts.public },
      { id: "disabled", label: "已停用", count: counts.disabled },
      { id: "cancelled", label: "已取消", count: counts.cancelled },
    ];

    return (
      '<header class="m-page-header">' +
      '<button type="button" class="m-back-btn" data-action="ps-back-settings" aria-label="返回我的">' +
      icon("chevronLeft", 20) +
      "</button>" +
      '<div class="m-header-center"><span class="m-header-title">公开分享</span></div>' +
      '<button type="button" class="m-back-btn" data-action="ps-refresh" aria-label="刷新空间状态"' +
      (isOffline ? " disabled" : "") +
      ">" +
      icon("refresh", 17) +
      "</button></header>" +
      '<div class="m-scroll"><div class="t-wide-col">' +
      (isOffline
        ? '<div class="offline-banner">' +
          icon("wifiOff", 16) +
          "<span>当前离线：展示本地缓存，仍可复制链接，更新与审批需联网</span></div>"
        : "") +
      '<div class="ps-top-stack">' +
      pairingHtml +
      '<section class="quota-card" aria-label="公开空间额度">' +
      '<div class="quota-body">' +
      '<div class="quota-top"><span class="quota-label">公开空间额度</span><span class="quota-val tabular">' +
      u.usedMb.toFixed(1) +
      " / " +
      u.limitMb +
      " MB</span></div>" +
      '<div class="quota-bar-track"><div class="quota-bar-fill" style="width:' +
      pct +
      '%;"></div></div>' +
      '<div class="quota-breakdown-line tabular">' +
      "<span>快照 " +
      u.snapshotsMb.toFixed(1) +
      " MB</span><span>·</span><span>图片 " +
      u.imagesMb.toFixed(1) +
      " MB</span><span>·</span><span>插件 " +
      u.pluginsMb.toFixed(1) +
      " MB</span></div></div>" +
      '<button type="button" class="quota-device-row" data-action="ps-open-devices">' +
      "<span>已授权设备</span>" +
      '<span class="quota-device-trailing tabular">' +
      ps.devices.length +
      " 台" +
      icon("chevronRight", 14) +
      "</span></button></section>" +
      "</div>" +
      '<div class="share-search-wrap">' +
      icon("search", 15) +
      '<input type="text" placeholder="搜索已公开标题…" value="' +
      esc(ps.query) +
      '" data-input="ps-search" aria-label="搜索公开分享" />' +
      "</div>" +
      '<div class="share-filter-strip">' +
      filters
        .map(function (f) {
          return (
            '<button type="button" class="m-chip' +
            (ps.filter === f.id ? " active" : "") +
            '" data-action="ps-set-filter" data-filter="' +
            f.id +
            '">' +
            f.label +
            ' <span class="chip-count tabular">' +
            f.count +
            "</span></button>"
          );
        })
        .join("") +
      "</div>" +
      (filtered.length
        ? '<div class="share-list-grid">' +
          filtered
            .map(function (s) {
              var kMeta =
                global.TauMockData.KIND_META[s.kind] || global.TauMockData.KIND_META.article;
              return (
                '<div class="share-item-card">' +
                '<span class="share-item-icon ' +
                kMeta.tone +
                '">' +
                icon(kMeta.icon, 17) +
                "</span>" +
                '<div class="share-item-main"><div class="share-item-top"><span class="share-item-title">' +
                esc(s.title) +
                "</span>" +
                formatStatusBadge(s.status) +
                '</div><div class="share-item-meta tabular">v' +
                s.revision +
                " · " +
                esc(s.sizeText) +
                " · " +
                esc(s.deviceName) +
                " · " +
                esc(s.updatedAt) +
                "</div></div>" +
                '<div class="share-item-actions">' +
                (s.status === "public"
                  ? '<button type="button" class="share-mini-btn" data-action="ps-copy-link" data-id="' +
                    esc(s.shareId) +
                    '" title="复制公开链接">' +
                    icon("copy", 16) +
                    "</button>"
                  : "") +
                '<button type="button" class="share-mini-btn" data-action="ps-item-menu" data-id="' +
                esc(s.shareId) +
                '" title="更多操作">' +
                icon("more", 16) +
                "</button></div></div>"
              );
            })
            .join("") +
          "</div>"
        : '<div class="m-card" style="text-align:center;color:var(--tau-ink-3);padding:24px 16px;">当前筛选下暂无分享记录</div>') +
      "</div></div>"
    );
  }

  function openPairingSheet(ctx, req) {
    var isOffline = ctx.substate === "offline";
    var formattedCode = req.code.slice(0, 3) + " " + req.code.slice(3);
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">' +
      esc(req.deviceName) +
      " 请求访问公开空间</div>" +
      '<div class="bs-subtitle">发起于 ' +
      esc(req.createdAt) +
      " · 核对两边验证码一致后再批准</div>" +
      '<div class="bs-body">' +
      '<div class="pairing-code-box">' +
      '<span class="pairing-code-label">6 位配对码</span>' +
      '<span class="pairing-code-val tabular">' +
      esc(formattedCode) +
      "</span></div>" +
      '<p style="margin:0 2px 16px;font-size:12.5px;color:var(--tau-ink-3);line-height:1.6;">批准后，「' +
      esc(req.deviceName) +
      "」将可以发布、更新和取消该资料库的公开分享，随时可在「已授权设备」中撤销。</p>" +
      '<div style="display:grid;grid-template-columns:1fr 1.35fr;gap:9px;">' +
      '<button type="button" class="m-btn-secondary" data-action="ps-decide-pairing" data-approve="0" data-id="' +
      esc(req.pairingId) +
      '"' +
      (isOffline ? " disabled" : "") +
      ">拒绝</button>" +
      '<button type="button" class="m-btn-primary" data-action="ps-decide-pairing" data-approve="1" data-id="' +
      esc(req.pairingId) +
      '"' +
      (isOffline ? " disabled" : "") +
      ">核对一致并批准</button>" +
      "</div></div></div></div>";
    ctx.openSheet(html);
  }

  function openDevicesSheet(ctx) {
    var icon = global.TauIcons.render;
    var ps = ctx.state.publicShare;
    var isOffline = ctx.substate === "offline";
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div><div class="bs-title">已授权设备（' +
      ps.devices.length +
      '）</div><div class="bs-body"><div class="sheet-group-box">' +
      ps.devices
        .map(function (d) {
          var isPhone = d.name.indexOf("iOS") >= 0 || d.name.indexOf("iPhone") >= 0;
          return (
            '<div class="device-row"><span class="device-icon">' +
            icon(isPhone ? "smartphone" : "laptop", 17) +
            '</span><div class="device-main"><div class="device-name-row"><span class="device-name">' +
            esc(d.name) +
            "</span>" +
            (d.current ? '<span class="device-this-tag">当前设备</span>' : "") +
            '</div><div class="device-time">' +
            (d.current ? "授权于 " + esc(d.grantedAt) : "上次使用 " + esc(d.lastUsedAt)) +
            "</div></div>" +
            (!d.current
              ? '<button type="button" class="m-btn-danger-soft" data-action="ps-ask-revoke-device" data-id="' +
                esc(d.deviceId) +
                '"' +
                (isOffline ? " disabled" : "") +
                ">撤销</button>"
              : "") +
            "</div>"
          );
        })
        .join("") +
      '</div><p style="margin:0 2px 14px;font-size:12px;color:var(--tau-ink-3);">在桌面端或其他设备打开同一资料库的「公开分享」即可发起配对，请求会出现在管理页顶部。</p>' +
      '<button type="button" class="m-btn-secondary" data-action="sheet-close">完成</button>' +
      "</div></div></div>";
    ctx.openSheet(html);
  }

  function openShareActionSheet(ctx, share) {
    var icon = global.TauIcons.render;
    var isOffline = ctx.substate === "offline";
    var isActive = share.status === "public";
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div><div class="as-header"><div class="as-kind">公开分享 · v' +
      share.revision +
      '</div><div class="as-title">' +
      esc(share.title) +
      '</div><div class="as-subtitle">' +
      esc(share.url) +
      '</div></div><div class="as-list">' +
      (isActive
        ? '<button type="button" class="as-item" data-action="ps-copy-link" data-id="' +
          esc(share.shareId) +
          '"><span class="as-tone-chip as-tone-sky">' +
          icon("copy", 17) +
          '</span><div class="as-item-main"><span class="as-item-label">复制公开链接</span><span class="as-item-desc">离线时也可直接复制</span></div></button>' +
          '<button type="button" class="as-item" data-action="ps-open-browser" data-id="' +
          esc(share.shareId) +
          '"><span class="as-tone-chip as-tone-sage">' +
          icon("externalLink", 17) +
          '</span><div class="as-item-main"><span class="as-item-label">在浏览器中查看</span></div></button>'
        : "") +
      '<button type="button" class="as-item" data-action="ps-open-local" data-id="' +
      esc(share.shareId) +
      '"><span class="as-tone-chip as-tone-lilac">' +
      icon("fileText", 17) +
      '</span><div class="as-item-main"><span class="as-item-label">打开本地原文</span></div></button>' +
      (isActive
        ? '<button type="button" class="as-item" data-action="ps-update-snapshot" data-id="' +
          esc(share.shareId) +
          '"' +
          (isOffline ? " disabled" : "") +
          '><span class="as-tone-chip as-tone-apricot">' +
          icon("refresh", 17) +
          '</span><div class="as-item-main"><span class="as-item-label">立即更新快照</span><span class="as-item-desc">发布最新正文为 v' +
          (share.revision + 1) +
          '</span></div></button><div class="as-divider"></div>' +
          '<button type="button" class="as-item" data-action="ps-ask-cancel" data-id="' +
          esc(share.shareId) +
          '"' +
          (isOffline ? " disabled" : "") +
          '><span class="as-tone-chip as-tone-rose">' +
          icon("trash", 17) +
          '</span><div class="as-item-main"><span class="as-item-label danger">取消公开分享</span><span class="as-item-desc">公开链接将立即失效，保留本地原文</span></div></button>'
        : "") +
      '</div><div class="as-cancel-wrap"><button type="button" class="as-cancel-btn" data-action="sheet-close">取消</button></div>' +
      "</div></div>";
    ctx.openSheet(html);
  }

  function openConfirmSheet(ctx, opts) {
    var html =
      '<div class="m-sheet-backdrop" data-action="sheet-close">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div><div class="bs-title">' +
      esc(opts.title) +
      '</div><div class="bs-body"><p style="margin:0 2px 16px;font-size:13.5px;color:var(--tau-ink-2);line-height:1.6;">' +
      esc(opts.desc) +
      '</p><div style="display:grid;grid-template-columns:1fr 1fr;gap:9px;">' +
      '<button type="button" class="m-btn-secondary" data-action="sheet-close">先等等</button>' +
      '<button type="button" class="m-btn-danger" data-action="' +
      esc(opts.confirmAction) +
      '" data-id="' +
      esc(opts.id) +
      '">' +
      esc(opts.confirmLabel) +
      "</button></div></div></div></div>";
    ctx.openSheet(html);
  }

  function renderSpec(ctx) {
    var isTablet = ctx.device === "tablet";
    var badge = isTablet
      ? '<span class="spec-badge ios">平板 920px · 配对与额度并排 + 双列分享列表 + 居中浮层</span>'
      : '<span class="spec-badge full">手机 390px · 完整配对审批与空间管理闭环</span>';
    return (
      '<div class="spec-card">' +
      badge +
      "<h3>交互与平板适配要点</h3>" +
      '<ul class="spec-list">' +
      "<li><strong>顶部轻盈不拥挤</strong>：待批准配对收敛为单行轻提醒条（含设备名与 6 位核对码），点「处理 ›」弹出聚焦审批浮层，防误触又不占半屏。</li>" +
      "<li><strong>零框按钮额度卡</strong>：快照 / 图片 / 插件三项占用直接一行展示在进度条下（无需再藏进按钮弹层）；卡片底部仅保留一条原生分组行「已授权设备 · N 台 ›」。</li>" +
      "<li><strong>平板与离线适配</strong>：平板下左导航条常驻、列表自动双列、审批与设备浮层居中；离线保留缓存与复制链接，写操作安全禁用。</li>" +
      "</ul></div>" +
      '<div class="spec-card"><h3>可直接体验的交互</h3><div class="spec-try">' +
      '<span class="spec-try-chip">点顶部配对条弹浮层批准 MacBook Pro</span>' +
      '<span class="spec-try-chip">点「已授权设备」撤销 iPad Air</span>' +
      '<span class="spec-try-chip">点列表 ⋯ 更新或取消公开分享</span>' +
      '<span class="spec-try-chip">切平板与离线只读态对比</span>' +
      "</div></div>"
    );
  }

  global.TauScenePublicShare = {
    render: function (ctx) {
      if (ctx.substate === "settings") {
        return renderSettingsEntry(ctx);
      }
      return renderManagePage(ctx, ctx.substate === "offline");
    },
    afterRender: function (ctx) {
      if (ctx.substate === "devices") {
        openDevicesSheet(ctx);
      }
    },
    renderSpec: renderSpec,
    handleInput: function (ctx, inputKey, value) {
      if (inputKey === "ps-search") {
        ctx.state.publicShare.query = value;
        ctx.render({ preserveFocus: '[data-input="ps-search"]' });
        return true;
      }
      return false;
    },
    handleAction: function (ctx, action, el) {
      var ps = ctx.state.publicShare;
      if (action === "ps-open-manage") {
        ctx.setSubstate("manage");
        return true;
      }
      if (action === "ps-back-settings") {
        ctx.setSubstate("settings");
        return true;
      }
      if (action === "ps-jump-walk") {
        ctx.setScene("walk", "walk-h");
        return true;
      }
      if (action === "ps-jump-articles") {
        ctx.setScene("batch", "articles-select");
        return true;
      }
      if (action === "ps-refresh") {
        ctx.showToast("已刷新公开空间与配对状态");
        return true;
      }
      if (action === "ps-set-filter") {
        ps.filter = el.getAttribute("data-filter");
        ctx.render();
        return true;
      }
      if (action === "ps-open-pairing") {
        var openPid = el.getAttribute("data-id");
        var openReq = ps.pendingPairings.find(function (p) {
          return p.pairingId === openPid;
        });
        if (openReq) openPairingSheet(ctx, openReq);
        return true;
      }
      if (action === "ps-open-devices") {
        openDevicesSheet(ctx);
        return true;
      }
      if (action === "ps-decide-pairing") {
        var approve = el.getAttribute("data-approve") === "1";
        var pid = el.getAttribute("data-id");
        var req = ps.pendingPairings.find(function (p) {
          return p.pairingId === pid;
        });
        ps.pendingPairings = ps.pendingPairings.filter(function (p) {
          return p.pairingId !== pid;
        });
        ctx.closeSheet();
        if (approve && req) {
          ps.devices.push({
            deviceId: "dev-" + Date.now(),
            name: req.deviceName,
            current: false,
            grantedAt: "刚刚",
            lastUsedAt: "刚刚",
          });
          ctx.showToast("已批准 " + req.deviceName + " 访问公开空间");
        } else if (req) {
          ctx.showToast("已拒绝 " + req.deviceName + " 的配对请求");
        }
        ctx.render();
        return true;
      }
      if (action === "ps-ask-revoke-device") {
        var did = el.getAttribute("data-id");
        var dev = ps.devices.find(function (d) {
          return d.deviceId === did;
        });
        if (!dev) return true;
        openConfirmSheet(ctx, {
          title: "撤销「" + dev.name + "」的授权？",
          desc: "撤销后该设备将无法继续发布或取消公开分享，已发布的公开页面不受影响。",
          confirmLabel: "确认撤销",
          confirmAction: "ps-confirm-revoke-device",
          id: did,
        });
        return true;
      }
      if (action === "ps-confirm-revoke-device") {
        var revokeId = el.getAttribute("data-id");
        ps.devices = ps.devices.filter(function (d) {
          return d.deviceId !== revokeId;
        });
        ctx.closeSheet();
        ctx.showToast("已撤销该设备的空间授权");
        if (ctx.substate === "devices") {
          ctx.setSubstate("manage");
        } else {
          ctx.render();
        }
        return true;
      }
      if (action === "ps-copy-link") {
        var sid = el.getAttribute("data-id");
        var share = ps.shares.find(function (s) {
          return s.shareId === sid;
        });
        ctx.closeSheet();
        ctx.showToast("已复制链接：" + (share ? share.url : ""));
        return true;
      }
      if (action === "ps-item-menu") {
        var mId = el.getAttribute("data-id");
        var target = ps.shares.find(function (s) {
          return s.shareId === mId;
        });
        if (target) openShareActionSheet(ctx, target);
        return true;
      }
      if (action === "ps-open-browser") {
        ctx.closeSheet();
        ctx.showToast("已在系统浏览器打开公开快照页");
        return true;
      }
      if (action === "ps-open-local") {
        ctx.closeSheet();
        ctx.showToast("已跳转到本地原文编辑页");
        return true;
      }
      if (action === "ps-update-snapshot") {
        var uId = el.getAttribute("data-id");
        var item = ps.shares.find(function (s) {
          return s.shareId === uId;
        });
        if (item) {
          item.revision += 1;
          item.updatedAt = "刚刚";
          item.deviceName = "Tau iOS";
        }
        ctx.closeSheet();
        ctx.showToast("已发布最新快照 v" + (item ? item.revision : ""));
        ctx.render();
        return true;
      }
      if (action === "ps-ask-cancel") {
        var cId = el.getAttribute("data-id");
        var cItem = ps.shares.find(function (s) {
          return s.shareId === cId;
        });
        if (!cItem) return true;
        openConfirmSheet(ctx, {
          title: "取消公开分享？",
          desc: "「" + cItem.title + "」的公开链接将立即失效，本地原文与编辑历史完整保留。",
          confirmLabel: "取消分享",
          confirmAction: "ps-confirm-cancel",
          id: cId,
        });
        return true;
      }
      if (action === "ps-confirm-cancel") {
        var ccId = el.getAttribute("data-id");
        var ccItem = ps.shares.find(function (s) {
          return s.shareId === ccId;
        });
        if (ccItem) {
          ccItem.status = "cancelled";
          ccItem.updatedAt = "刚刚";
        }
        ctx.closeSheet();
        ctx.showToast("已取消公开分享，链接已失效");
        ctx.render();
        return true;
      }
      return false;
    },
  };
})(window);
