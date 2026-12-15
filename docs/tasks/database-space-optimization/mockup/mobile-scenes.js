/* =========================================================================
   移动端场景渲染：我的 → 同步 → 数据库（DatabasesView）及 BottomSheet 弹层
   ========================================================================= */
(function () {
  const { ICONS, STAGE_NAMES, EXCEPTIONS } = window.TauOptMock;

  function fmtTime(sec) {
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    return m + ":" + s;
  }

  function renderStageList(activeStep, isStopping) {
    return (
      '<div class="stage-list">' +
      STAGE_NAMES.map(function (name, idx) {
        const n = idx + 1;
        const cls = n < activeStep ? "done" : n === activeStep ? "active" : "pending";
        const dot =
          n < activeStep
            ? '<span class="icon" style="width:11px;height:11px">' + ICONS.check + "</span>"
            : n;
        let tag = "待执行";
        if (n < activeStep) tag = "已完成";
        else if (n === activeStep) tag = isStopping ? "停止中…" : n >= 5 ? "暂不可停" : "进行中";
        return (
          '<div class="stage-row ' +
          cls +
          '">' +
          '<div class="stage-left"><span class="stage-dot tnum">' +
          dot +
          '</span><span class="stage-name">' +
          name +
          "</span></div>" +
          '<span class="stage-tag tnum">' +
          tag +
          "</span></div>"
        );
      }).join("") +
      "</div>"
    );
  }

  function renderMobileWorkspaceCollapsed(live) {
    return (
      '<div class="phone-shell"><div class="phone-screen">' +
      '<div class="m-statusbar"><span class="tnum">16:30</span><span class="tnum">5G · 86%</span></div>' +
      '<div class="m-header"><span class="m-back"><span class="icon">' +
      ICONS.chevLeft +
      "</span>笔记</span>" +
      '<span class="m-title">阅读笔记</span><span class="m-head-action badge badge-info">只读</span></div>' +
      '<button type="button" class="m-activity-bar tnum" data-action="expand-running">' +
      '<span style="display:inline-flex;align-items:center;gap:7px;font-weight:500;color:var(--tau-ink-1)">' +
      '<span class="pulse-dot"></span>正在优化数据库 · 第 ' +
      live.step +
      "/6 步</span>" +
      '<span style="display:inline-flex;align-items:center;gap:3px;color:var(--tau-accent-text);font-weight:600">' +
      fmtTime(live.elapsed) +
      " · 查看</span></button>" +
      '<div class="m-body">' +
      '<article class="s-card" style="padding:18px 16px">' +
      '<h3 style="margin:0 0 10px;font-family:var(--tau-font-serif);font-size:17px">增量同步架构与核验凭证设计</h3>' +
      '<p style="margin:0 0 10px;font-family:var(--tau-font-serif);font-size:14px;line-height:1.75;color:var(--tau-ink-2)">数据库空间优化在后台执行期间，你可以继续顺畅翻阅本地笔记。当前写入与同步暂时挂起，完成后将自动恢复编辑能力。</p>' +
      '<p style="margin:0;font-size:11.5px;color:var(--tau-ink-3)">点按上方进度条可随时展开查看六阶段详情。</p>' +
      "</article></div></div></div>"
    );
  }

  function renderSheet(state, live) {
    const { scene, substate, modalDismissed } = state;
    if (scene === "entry") return "";
    if (scene === "exceptions" && substate === "interrupted" && modalDismissed) return "";

    if (scene === "precheck") {
      const checking = substate === "checking";
      return (
        '<div class="sheet-mask"><div class="tau-sheet" role="dialog" aria-modal="true">' +
        '<div class="sheet-grab"></div>' +
        '<div class="sheet-head"><strong style="font-size:14.5px">优化「工作与研究」空间</strong>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="close-modal"><span class="icon">' +
        ICONS.x +
        "</span></button></div>" +
        '<div class="sheet-body">' +
        (checking
          ? '<div class="prog-box"><div class="prog-head"><span class="prog-task">正在检查同步状态与手机剩余存储…</span><span class="prog-right">检查中</span></div><div class="prog-track"><div class="prog-glide"></div></div></div>'
          : '<div class="kv-grid tnum">' +
            '<div class="kv-cell"><span class="kv-label">当前大小</span><span class="kv-val">684.5 MB</span><span class="kv-hint">本地主库与日志</span></div>' +
            '<div class="kv-cell"><span class="kv-label">预计可释放</span><span class="kv-val accent">190 – 225 MB</span><span class="kv-hint">空闲分页与冗余记录</span></div>' +
            '<div class="kv-cell"><span class="kv-label">临时空间要求</span><span class="kv-val ok">需 820 MB</span><span class="kv-hint">当前可用 19.6 GB</span></div>' +
            '<div class="kv-cell"><span class="kv-label">预计耗时</span><span class="kv-val">约 1 – 3 分钟</span><span class="kv-hint">建议保持应用在前台</span></div>' +
            "</div>") +
        '<div class="notice-box">' +
        "<div><strong>期间影响：</strong>暂时转为<strong>只读浏览</strong>并暂停同步，完成后自动衔接核验凭证并恢复编辑。</div>" +
        "<div><strong>数据边界：</strong>仅压缩本机数据库，不删除正文、历史版本，不影响云端与其他设备。</div>" +
        "</div></div>" +
        '<div class="sheet-foot">' +
        '<button type="button" class="btn btn-primary btn-block" data-action="start-optimize"' +
        (checking ? " disabled" : "") +
        ">开始优化</button>" +
        '<button type="button" class="btn btn-ghost btn-block" style="height:32px" data-action="close-modal">取消</button>' +
        "</div></div></div>"
      );
    }

    if (scene === "running") {
      const rightLabel = live.isStopping
        ? "停止中"
        : live.determinate
          ? live.pct + "%"
          : "第 " + live.step + "/6 步";
      let footHtml = "";
      if (live.confirmStop) {
        footHtml =
          '<div class="stop-bar" style="flex-direction:column;align-items:stretch">' +
          "<span>停止后将清理临时副本并保持原数据库不变，确定停止吗？</span>" +
          '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">' +
          '<button type="button" class="btn btn-secondary" data-action="cancel-stop">继续优化</button>' +
          '<button type="button" class="btn btn-danger" data-action="confirm-stop">确认停止</button></div></div>';
      } else if (live.isStopping) {
        footHtml =
          '<button type="button" class="btn btn-secondary btn-block" disabled>正在安全停止，等待底层确认…</button>';
      } else if (!live.stoppable) {
        footHtml =
          '<div style="text-align:center;font-size:11.5px;color:var(--tau-ink-3)">关键同步凭证切换阶段暂不可停止</div>' +
          '<button type="button" class="btn btn-secondary btn-block" data-action="collapse-to-workspace">收起继续阅读笔记</button>';
      } else {
        footHtml =
          '<button type="button" class="btn btn-secondary btn-block" data-action="collapse-to-workspace">收起继续阅读笔记</button>' +
          '<button type="button" class="btn btn-ghost btn-block" style="height:30px" data-action="ask-stop">停止优化…</button>';
      }

      return (
        '<div class="sheet-mask"><div class="tau-sheet" role="dialog" aria-modal="true">' +
        '<div class="sheet-grab"></div>' +
        '<div class="sheet-head"><strong style="font-size:14.5px">正在优化空间</strong>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="collapse-to-workspace"' +
        (live.isStopping ? " disabled" : "") +
        ">收起</button></div>" +
        '<div class="sheet-body">' +
        '<div class="prog-box">' +
        '<div class="prog-head"><span class="prog-task">' +
        live.task +
        '</span><span class="prog-right tnum">' +
        rightLabel +
        "</span></div>" +
        '<div class="prog-track">' +
        (live.determinate
          ? '<div class="prog-fill" style="width:' + live.pct + '%"></div>'
          : '<div class="prog-glide"></div>') +
        "</div>" +
        '<div class="metric-strip tnum">' +
        '<div class="metric-item"><span class="metric-k">处理进度</span><span class="metric-v">' +
        live.countMob +
        "</span></div>" +
        '<div class="metric-item"><span class="metric-k">已用</span><span class="metric-v">' +
        fmtTime(live.elapsed) +
        "</span></div>" +
        '<div class="metric-item"><span class="metric-k">预计剩余</span><span class="metric-v">' +
        live.eta +
        "</span></div>" +
        "</div></div>" +
        '<div class="stall-slot' +
        (live.isStall ? " is-stall" : "") +
        '"><span class="icon">' +
        ICONS.info +
        "</span><span>" +
        live.hint +
        "</span></div>" +
        renderStageList(live.step, live.isStopping) +
        "</div>" +
        '<div class="sheet-foot">' +
        footHtml +
        "</div></div></div>"
      );
    }

    if (scene === "done") {
      return (
        '<div class="sheet-mask"><div class="tau-sheet" role="dialog" aria-modal="true">' +
        '<div class="sheet-grab"></div>' +
        '<div class="sheet-head"><strong style="font-size:14.5px">空间优化完成</strong><span class="badge badge-ok">底层已核验</span></div>' +
        '<div class="sheet-body">' +
        '<div class="kv-grid tnum">' +
        '<div class="kv-cell"><span class="kv-label">优化前 → 优化后</span><span class="kv-val">684.5 → 472.0 MB</span></div>' +
        '<div class="kv-cell"><span class="kv-label">实际释放空间</span><span class="kv-val ok">212.5 MB (31%)</span></div>' +
        '<div class="kv-cell"><span class="kv-label">耗时与完整性</span><span class="kv-val">01 分 48 秒 · 通过</span></div>' +
        '<div class="kv-cell"><span class="kv-label">编辑与同步</span><span class="kv-val ok">已全部恢复</span></div>' +
        "</div></div>" +
        '<div class="sheet-foot"><button type="button" class="btn btn-primary btn-block" data-action="finish-done">完成</button></div>' +
        "</div></div>"
      );
    }

    if (scene === "exceptions") {
      const ex = EXCEPTIONS[substate] || EXCEPTIONS["no-need"];
      const badgeCls =
        ex.tone === "danger" ? "badge-danger" : ex.tone === "warn" ? "badge-warn" : "badge-info";
      return (
        '<div class="sheet-mask"><div class="tau-sheet" role="dialog" aria-modal="true">' +
        '<div class="sheet-grab"></div>' +
        '<div class="sheet-head"><strong style="font-size:14px">' +
        ex.title +
        '</strong><span class="badge ' +
        badgeCls +
        '">' +
        ex.badge +
        "</span></div>" +
        '<div class="sheet-body">' +
        '<p style="margin:0;font-size:12px;color:var(--tau-ink-2)">' +
        ex.descMob +
        "</p>" +
        '<div class="safety-triad">' +
        '<div class="triad-row"><span class="triad-k">数据安全</span><span class="triad-v">' +
        ex.safety +
        "</span></div>" +
        '<div class="triad-row"><span class="triad-k">继续使用</span><span class="triad-v">' +
        ex.usable +
        "</span></div>" +
        '<div class="triad-row"><span class="triad-k">下一步</span><span class="triad-v">' +
        ex.next +
        "</span></div>" +
        "</div></div>" +
        '<div class="sheet-foot">' +
        '<button type="button" class="btn btn-primary btn-block" data-action="exception-primary">' +
        ex.primaryLabel +
        "</button>" +
        (ex.secondaryLabel
          ? '<button type="button" class="btn btn-ghost btn-block" style="height:32px" data-action="dismiss-exception">' +
            ex.secondaryLabel +
            "</button>"
          : "") +
        "</div></div></div>"
      );
    }
    return "";
  }

  function renderMobile(state, live) {
    if (state.scene === "entry" && state.substate === "collapsed-workspace") {
      return renderMobileWorkspaceCollapsed(live);
    }

    const isBgRunning = state.scene === "entry" && state.substate === "collapsed-settings";
    const isDone = state.scene === "done";
    const isInterrupted = state.scene === "exceptions" && state.substate === "interrupted";
    const sheetOpen = state.scene !== "entry" && !(isInterrupted && state.modalDismissed);
    const subText = isDone ? "占用 472.0 MB · 刚刚完成优化" : "占用 684.5 MB · 上次优化 23 天前";

    return (
      '<div class="phone-shell"><div class="phone-screen">' +
      '<div class="m-statusbar"><span class="tnum">16:30</span><span class="tnum">5G · 86%</span></div>' +
      '<div class="m-header">' +
      '<span class="m-back"><span class="icon">' +
      ICONS.chevLeft +
      "</span>同步</span>" +
      '<span class="m-title">数据库</span>' +
      '<button type="button" class="m-head-action btn ' +
      (sheetOpen || isBgRunning ? "btn-secondary" : "btn-primary") +
      ' btn-sm"' +
      (isBgRunning ? " disabled" : "") +
      ">+ 新建</button></div>" +
      '<div class="m-body">' +
      (isInterrupted
        ? '<div class="banner banner-warn"><div class="banner-main"><span class="icon" style="color:var(--tau-warn);margin-top:2px">' +
          ICONS.alert +
          "</span>" +
          '<div><div class="banner-title">上次优化中断，已恢复原数据库</div><div class="banner-desc">临时文件已清理，原库与同步凭证完好。</div></div></div>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="reopen-interrupted">详情</button></div>'
        : "") +
      '<div class="m-group">' +
      '<div class="m-group-label">这台手机上的数据库</div>' +
      '<div class="m-card">' +
      '<div class="m-row"><div class="m-row-left"><span class="db-avatar tag3"><span class="icon">' +
      ICONS.db +
      "</span></span>" +
      '<div><div class="m-row-title"><span>工作与研究</span><span class="badge badge-accent">正在使用</span></div>' +
      '<div class="m-row-sub tnum">已同步 · 版本 1,284</div></div></div>' +
      '<span class="check-bubble on"><span class="icon" style="width:11px;height:11px">' +
      ICONS.check +
      "</span></span></div>" +
      '<div class="m-row"' +
      (isBgRunning ? ' style="opacity:0.5"' : "") +
      '><div class="m-row-left"><span class="db-avatar tag3"><span class="icon">' +
      ICONS.db +
      "</span></span>" +
      '<div><div class="m-row-title"><span>个人归档</span></div>' +
      '<div class="m-row-sub tnum">仅本机 · 尚未同步 · 148.2 MB</div></div></div>' +
      '<span class="check-bubble"></span></div>' +
      "</div>" +
      '<div class="m-note">点按可切换当前使用的数据库；优化进行期间暂锁定库切换。</div>' +
      "</div>" +
      '<div class="m-group">' +
      '<div class="m-group-label">当前数据库维护</div>' +
      '<div class="m-card">' +
      (isBgRunning
        ? '<button type="button" class="m-row clickable" data-action="expand-running" style="flex-direction:column;align-items:stretch;gap:8px">' +
          '<div style="display:flex;align-items:center;justify-content:space-between">' +
          '<span class="m-row-title"><span class="pulse-dot"></span>正在优化 · 第 ' +
          live.step +
          "/6 步</span>" +
          '<span class="m-row-right tnum" style="color:var(--tau-accent-text)">' +
          fmtTime(live.elapsed) +
          ' <span class="icon">' +
          ICONS.chevRight +
          "</span></span></div>" +
          '<div class="prog-track">' +
          (live.determinate
            ? '<div class="prog-fill" style="width:' + live.pct + '%"></div>'
            : '<div class="prog-glide"></div>') +
          "</div>" +
          '<div class="m-row-sub">' +
          STAGE_NAMES[live.step - 1] +
          "</div></button>"
        : '<button type="button" class="m-row clickable" data-action="open-precheck">' +
          '<div><div class="m-row-title">空间优化</div><div class="m-row-sub tnum">' +
          subText +
          "</div></div>" +
          '<span class="m-row-right">优化… <span class="icon">' +
          ICONS.chevRight +
          "</span></span></button>") +
      "</div>" +
      '<div class="m-note">仅整理本机数据库空闲空间，不删除正文、历史版本与同步事件。</div>' +
      "</div></div>" +
      renderSheet(state, live) +
      "</div></div>"
    );
  }

  window.TauOptMock.renderMobile = renderMobile;
})();
