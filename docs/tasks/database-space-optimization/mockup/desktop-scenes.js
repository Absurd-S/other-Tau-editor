/* =========================================================================
   桌面端场景渲染：设置 → 同步 → 本地数据库（LocalDatabasePanel）及收起态工作区
   ========================================================================= */
(function () {
  const { ICONS, STAGE_NAMES, RUNNING_STATES, EXCEPTIONS } = window.TauOptMock;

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
        else if (n === activeStep) {
          if (isStopping) tag = "正在停止…";
          else if (n >= 5) tag = "临界步骤 · 暂不可停";
          else tag = "进行中";
        }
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
          "</span>" +
          "</div>"
        );
      }).join("") +
      "</div>"
    );
  }

  function renderWorkspaceCollapsed(live) {
    const pillRight = live.determinate
      ? live.step + "/6 (" + live.pct + "%)"
      : "第 " + live.step + "/6 步";
    return (
      '<div class="desk-win">' +
      '<div class="desk-titlebar">' +
      '<div style="display:flex;align-items:center;gap:12px"><div class="traffic-dots"><span></span><span></span><span></span></div>' +
      '<span style="font-size:12.5px;color:var(--tau-ink-2);font-weight:500">工作与研究 — Tau</span></div>' +
      '<button type="button" class="tb-pill tnum" data-action="expand-running" title="点击查看空间优化详细进度">' +
      '<span class="pulse-dot"></span><span>正在优化数据库 · ' +
      pillRight +
      " · " +
      fmtTime(live.elapsed) +
      "</span></button>" +
      "</div>" +
      '<div class="desk-body">' +
      '<aside class="desk-nav">' +
      '<div class="desk-nav-title">笔记目录</div>' +
      '<div class="desk-nav-item active"><span>增量同步架构纪要</span></div>' +
      '<div class="desk-nav-item"><span>SQLite 页存储实验</span></div>' +
      '<div class="desk-nav-item"><span>2026 阅读索引</span></div>' +
      '<div class="desk-nav-item"><span>周会讨论记录</span></div>' +
      "</aside>" +
      '<div class="desk-paper-wrap">' +
      '<div class="banner banner-info">' +
      '<div class="banner-main"><span class="icon" style="color:var(--tau-info);margin-top:2px">' +
      ICONS.info +
      "</span>" +
      '<div><div class="banner-title">当前数据库正在优化空间，暂为只读浏览</div>' +
      '<div class="banner-desc tnum">正在执行第 ' +
      live.step +
      "/6 步「" +
      STAGE_NAMES[live.step - 1] +
      "」，完成后自动恢复编辑与增量同步。</div></div></div>" +
      '<button type="button" class="btn btn-secondary btn-sm" data-action="expand-running">查看进度</button>' +
      "</div>" +
      '<article class="desk-paper">' +
      "<h3>增量同步架构与核验凭证设计纪要</h3>" +
      "<p>在多设备协同场景下，本地 SQLite 数据库在长期高频编辑与历史快照归档后，会产生一定比例的空闲分页与已确认同步日志。通过受管连接主动执行空间优化，可以在不破坏增量同步核验摘要的前提下安全回收磁盘空间。</p>" +
      "<p>优化进行期间，你可以照常翻阅和检索当前数据库中的全部既有笔记，正文排版与阅读体验不受打扰。</p>" +
      "</article>" +
      "</div></div></div>"
    );
  }

  function renderDialog(state, live) {
    const { scene, substate, modalDismissed } = state;
    if (scene === "entry") return "";
    if (scene === "exceptions" && substate === "interrupted" && modalDismissed) return "";

    if (scene === "precheck") {
      const checking = substate === "checking";
      return (
        '<div class="modal-mask"><div class="tau-dialog" role="dialog" aria-modal="true">' +
        '<div class="dlg-head"><h3 class="dlg-title">优化「工作与研究」数据库空间</h3>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="close-modal" aria-label="关闭"><span class="icon">' +
        ICONS.x +
        "</span></button></div>" +
        '<div class="dlg-body">' +
        (checking
          ? '<div class="prog-box"><div class="prog-head"><span class="prog-task">正在检查增量同步队列、可回收分页与磁盘剩余空间…</span><span class="prog-right">检查中</span></div><div class="prog-track"><div class="prog-glide"></div></div></div>'
          : '<div class="kv-grid tnum">' +
            '<div class="kv-cell"><span class="kv-label">当前数据库大小</span><span class="kv-val">1.42 GB</span><span class="kv-hint">含主库、索引与本地同步日志</span></div>' +
            '<div class="kv-cell"><span class="kv-label">预计可释放空间</span><span class="kv-val accent">约 420 – 470 MB</span><span class="kv-hint">空闲数据页与已确认冗余记录</span></div>' +
            '<div class="kv-cell"><span class="kv-label">临时空间要求</span><span class="kv-val ok">需 1.65 GB（可用 28.4 GB）</span><span class="kv-hint">用于在同目录创建完整安全副本</span></div>' +
            '<div class="kv-cell"><span class="kv-label">预计耗时</span><span class="kv-val">约 2 – 4 分钟</span><span class="kv-hint">视磁盘读写速度而定</span></div>' +
            "</div>") +
        '<div class="notice-box">' +
        "<div><strong>优化期间的影响：</strong>当前数据库将暂时切换为<strong>只读浏览</strong>并暂停增量同步（可收起窗口继续阅读笔记）；完成后自动更新同步核验凭证并恢复编辑。</div>" +
        "<div><strong>数据安全承诺：</strong>仅整理本机数据库文件，不影响云端及其他设备，不删除任何笔记正文、历史版本或同步事件。</div>" +
        "</div></div>" +
        '<div class="dlg-foot"><span style="font-size:12px;color:var(--tau-ink-3)">' +
        (checking ? "核对完成后方可启动" : "请确认当前无急需写入的内容") +
        "</span>" +
        '<div class="dlg-foot-right"><button type="button" class="btn btn-secondary" data-action="close-modal">取消</button>' +
        '<button type="button" class="btn btn-primary" data-action="start-optimize"' +
        (checking ? " disabled" : "") +
        ">开始优化</button></div></div>" +
        "</div></div>"
      );
    }

    if (scene === "running") {
      const rightLabel = live.isStopping
        ? "正在安全停止"
        : live.determinate
          ? live.pct + "%"
          : "第 " + live.step + "/6 步";
      let footHtml = "";
      if (live.confirmStop) {
        footHtml =
          '<div class="stop-bar"><span>停止后将丢弃本次临时副本，原数据库保持不变。确定停止吗？</span>' +
          '<div style="display:inline-flex;gap:6px;flex:none">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-action="cancel-stop">继续优化</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-action="confirm-stop">确认停止</button></div></div>';
      } else if (live.isStopping) {
        footHtml =
          '<span style="font-size:12px;color:var(--tau-ink-3)">底层清理确认前暂不恢复写入，请勿强制退出</span>' +
          '<div class="dlg-foot-right"><button type="button" class="btn btn-secondary" disabled>正在安全停止…</button></div>';
      } else if (!live.stoppable) {
        footHtml =
          '<span class="badge badge-neutral"><span class="icon" style="width:12px;height:12px">' +
          ICONS.lock +
          "</span>关键凭证切换阶段暂不可停止</span>" +
          '<div class="dlg-foot-right"><button type="button" class="btn btn-secondary" data-action="collapse-to-workspace">收起后台运行</button></div>';
      } else {
        footHtml =
          '<button type="button" class="btn btn-ghost" data-action="ask-stop">停止优化…</button>' +
          '<div class="dlg-foot-right"><button type="button" class="btn btn-secondary" data-action="collapse-to-workspace">收起后台运行</button></div>';
      }

      return (
        '<div class="modal-mask"><div class="tau-dialog" role="dialog" aria-modal="true">' +
        '<div class="dlg-head"><h3 class="dlg-title">正在优化「工作与研究」</h3>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="collapse-to-workspace"' +
        (live.isStopping ? " disabled" : "") +
        ">收起</button></div>" +
        '<div class="dlg-body">' +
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
        '<div class="metric-item"><span class="metric-k">当前处理进度</span><span class="metric-v">' +
        live.countDesk +
        "</span></div>" +
        '<div class="metric-item"><span class="metric-k">已用时间</span><span class="metric-v">' +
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
        '<div class="dlg-foot">' +
        footHtml +
        "</div></div></div>"
      );
    }

    if (scene === "done") {
      return (
        '<div class="modal-mask"><div class="tau-dialog" role="dialog" aria-modal="true">' +
        '<div class="dlg-head"><div style="display:flex;align-items:center;gap:8px"><h3 class="dlg-title">数据库空间优化完成</h3><span class="badge badge-ok">底层已核验</span></div></div>' +
        '<div class="dlg-body">' +
        '<div class="kv-grid tnum">' +
        '<div class="kv-cell"><span class="kv-label">优化前 → 优化后</span><span class="kv-val">1.42 GB → 998.4 MB</span><span class="kv-hint">work-research.tau</span></div>' +
        '<div class="kv-cell"><span class="kv-label">实际释放空间</span><span class="kv-val ok">455.2 MB（减少 31.3%）</span><span class="kv-hint">临时安全副本已自动清理</span></div>' +
        '<div class="kv-cell"><span class="kv-label">总耗时与完整性校验</span><span class="kv-val">02 分 54 秒 · 校验通过</span><span class="kv-hint">26 张表与索引页全部一致</span></div>' +
        '<div class="kv-cell"><span class="kv-label">编辑与同步状态</span><span class="kv-val ok">已恢复编辑与增量同步</span><span class="kv-hint">核验凭证已衔接，无需整库重放</span></div>' +
        "</div></div>" +
        '<div class="dlg-foot"><span style="font-size:12px;color:var(--tau-ink-3)">所有正文、历史版本与同步事件均完整保留</span>' +
        '<div class="dlg-foot-right"><button type="button" class="btn btn-primary" data-action="finish-done">完成</button></div></div>' +
        "</div></div>"
      );
    }

    if (scene === "exceptions") {
      const ex = EXCEPTIONS[substate] || EXCEPTIONS["no-need"];
      const badgeCls =
        ex.tone === "danger" ? "badge-danger" : ex.tone === "warn" ? "badge-warn" : "badge-info";
      return (
        '<div class="modal-mask"><div class="tau-dialog" role="dialog" aria-modal="true">' +
        '<div class="dlg-head"><div style="display:flex;align-items:center;gap:8px"><h3 class="dlg-title">' +
        ex.title +
        '</h3><span class="badge ' +
        badgeCls +
        '">' +
        ex.badge +
        "</span></div></div>" +
        '<div class="dlg-body">' +
        '<p style="margin:0;font-size:12.5px;color:var(--tau-ink-2)">' +
        ex.descDesk +
        "</p>" +
        '<div class="safety-triad">' +
        '<div class="triad-row"><span class="triad-k">数据安全</span><span class="triad-v">' +
        ex.safety +
        "</span></div>" +
        '<div class="triad-row"><span class="triad-k">继续使用</span><span class="triad-v">' +
        ex.usable +
        "</span></div>" +
        '<div class="triad-row"><span class="triad-k">下一步建议</span><span class="triad-v">' +
        ex.next +
        "</span></div>" +
        "</div></div>" +
        '<div class="dlg-foot"><span></span><div class="dlg-foot-right">' +
        (ex.secondaryLabel
          ? '<button type="button" class="btn btn-secondary" data-action="dismiss-exception">' +
            ex.secondaryLabel +
            "</button>"
          : "") +
        '<button type="button" class="btn btn-primary" data-action="exception-primary">' +
        ex.primaryLabel +
        "</button>" +
        "</div></div></div></div>"
      );
    }
    return "";
  }

  function renderDesktop(state, live) {
    if (state.scene === "entry" && state.substate === "collapsed-workspace") {
      return renderWorkspaceCollapsed(live);
    }

    const isBgRunning = state.scene === "entry" && state.substate === "collapsed-settings";
    const isDone = state.scene === "done";
    const isInterrupted = state.scene === "exceptions" && state.substate === "interrupted";
    const sizeText = isDone
      ? "998.4 MB · 刚刚完成优化（已释放 455.2 MB）"
      : "数据库文件 1.42 GB · 上次优化 18 天前";

    let topBanner = "";
    if (isInterrupted) {
      topBanner =
        '<div class="banner banner-warn"><div class="banner-main"><span class="icon" style="color:var(--tau-warn);margin-top:2px">' +
        ICONS.alert +
        "</span>" +
        '<div><div class="banner-title">上次空间优化意外中断，已自动恢复原数据库</div>' +
        '<div class="banner-desc">启动时底层已清理残留临时副本并校验原数据库完整无损，当前可正常编辑与同步。</div></div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-action="reopen-interrupted">查看详情</button></div>';
    }

    const optRowHtml = isBgRunning
      ? '<div class="db-opt-row" style="flex-direction:column;align-items:stretch;gap:8px">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px">' +
        '<div class="db-opt-label"><span class="pulse-dot"></span><span>正在优化空间 · 第 ' +
        live.step +
        "/6 步：" +
        STAGE_NAMES[live.step - 1] +
        "</span></div>" +
        '<div style="display:inline-flex;align-items:center;gap:10px"><span class="tnum" style="font-size:12px;color:var(--tau-ink-2)">已用 ' +
        fmtTime(live.elapsed) +
        "</span>" +
        '<button type="button" class="btn btn-secondary btn-sm" data-action="expand-running">查看详细进度</button></div></div>' +
        '<div class="prog-track">' +
        (live.determinate
          ? '<div class="prog-fill" style="width:' + live.pct + '%"></div>'
          : '<div class="prog-glide"></div>') +
        "</div></div>"
      : '<div class="db-opt-row">' +
        '<div class="db-opt-meta"><div class="db-opt-label"><span>空间优化</span></div>' +
        '<div class="db-opt-sub tnum">' +
        sizeText +
        "</div></div>" +
        '<button type="button" class="btn btn-secondary" data-action="open-precheck">空间优化…</button></div>';

    return (
      '<div class="desk-win">' +
      '<div class="desk-titlebar"><div style="display:flex;align-items:center;gap:12px"><div class="traffic-dots"><span></span><span></span><span></span></div>' +
      '<span style="font-size:12.5px;color:var(--tau-ink-2);font-weight:500">设置 — 同步与本地数据库</span></div>' +
      (isBgRunning
        ? '<button type="button" class="tb-pill tnum" data-action="expand-running"><span class="pulse-dot"></span><span>正在优化 · 第 ' +
          live.step +
          "/6 步</span></button>"
        : '<span style="font-size:11.5px;color:var(--tau-ink-3)">设置 → 同步 → 本地数据库</span>') +
      "</div>" +
      '<div class="desk-body">' +
      '<aside class="desk-nav">' +
      '<div class="desk-nav-title">设置</div>' +
      '<div class="desk-nav-item"><span>通用与外观</span></div>' +
      '<div class="desk-nav-item"><span>编辑器</span></div>' +
      '<div class="desk-nav-item active"><span>同步</span><span class="badge badge-ok">已开启</span></div>' +
      '<div class="desk-nav-item"><span>AI 助手</span></div>' +
      '<div class="desk-nav-item"><span>快捷键</span></div>' +
      '<div class="desk-nav-item"><span>关于 Tau</span></div>' +
      "</aside>" +
      '<section class="desk-main">' +
      '<div class="desk-page-head"><h2>本地数据库</h2><p>管理这台电脑上的数据库存储位置、多库切换与空间维护</p></div>' +
      topBanner +
      '<div class="s-group">' +
      '<div class="s-group-head"><span class="s-group-title">当前数据库</span></div>' +
      '<div class="s-card">' +
      '<div class="db-cur-top">' +
      '<div class="db-cur-main"><span class="db-avatar"><span class="icon">' +
      ICONS.db +
      "</span></span>" +
      '<div><div class="db-title-row"><span class="db-name">工作与研究</span><span class="badge badge-accent">正在使用</span><span class="badge badge-ok">已同步 · 3 台设备</span></div>' +
      '<div class="path-text">~/Library/Application Support/Tau/libraries/<strong>work-research.tau</strong></div></div></div>' +
      '<div class="s-group-actions">' +
      '<button type="button" class="btn btn-secondary btn-sm"><span class="icon">' +
      ICONS.folder +
      "</span>打开文件夹</button>" +
      '<button type="button" class="btn btn-secondary btn-sm"' +
      (isBgRunning ? " disabled" : "") +
      ">更改位置…</button></div></div>" +
      '<dl class="db-dl"><dt>这里面有</dt><dd>全部笔记正文、历史版本、标签结构与本地同步记录</dd>' +
      "<dt>不在这里</dt><dd>应用外观偏好、快捷键与账号登录凭证</dd></dl>" +
      optRowHtml +
      "</div></div>" +
      '<div class="s-group">' +
      '<div class="s-group-head"><span class="s-group-title">本机的数据库</span>' +
      '<div class="s-group-actions"><button type="button" class="btn btn-secondary btn-sm"' +
      (isBgRunning ? " disabled" : "") +
      ">打开已有…</button>" +
      '<button type="button" class="btn btn-secondary btn-sm"' +
      (isBgRunning ? " disabled" : "") +
      '><span class="icon">' +
      ICONS.plus +
      "</span>新建…</button></div></div>" +
      '<div class="s-card">' +
      '<div class="lib-row"><div class="db-cur-main"><span class="db-avatar tag3"><span class="icon">' +
      ICONS.db +
      "</span></span>" +
      '<div><div class="db-title-row"><span class="db-name" style="font-size:13px">个人归档</span><span class="badge badge-neutral">仅本机</span><span class="tnum" style="font-size:11.5px;color:var(--tau-ink-3)">312.4 MB</span></div>' +
      '<div class="path-text">~/Documents/Tau/<strong>personal-archive.tau</strong></div></div></div>' +
      '<div class="s-group-actions"><button type="button" class="btn btn-secondary btn-sm"' +
      (isBgRunning ? " disabled" : "") +
      ">切换</button>" +
      '<button type="button" class="btn btn-ghost btn-sm" aria-label="更多操作"><span class="icon">' +
      ICONS.dots +
      "</span></button></div></div>" +
      '<div class="lib-row"><div class="db-cur-main"><span class="db-avatar tag3"><span class="icon">' +
      ICONS.db +
      "</span></span>" +
      '<div><div class="db-title-row"><span class="db-name" style="font-size:13px">阅读摘录</span><span class="badge badge-ok">已同步</span><span class="tnum" style="font-size:11.5px;color:var(--tau-ink-3)">86.0 MB</span></div>' +
      '<div class="path-text">~/Documents/Tau/<strong>reading-notes.tau</strong></div></div></div>' +
      '<div class="s-group-actions"><button type="button" class="btn btn-secondary btn-sm"' +
      (isBgRunning ? " disabled" : "") +
      ">切换</button>" +
      '<button type="button" class="btn btn-ghost btn-sm" aria-label="更多操作"><span class="icon">' +
      ICONS.dots +
      "</span></button></div></div>" +
      "</div></div>" +
      '<div class="s-footnote"><span class="icon" style="margin-top:1px">' +
      ICONS.shield +
      "</span>" +
      "<span>空间优化仅回收本机空闲分页与已确认冗余记录，不删除正文和历史版本，也不影响云端及其他设备。</span></div>" +
      "</section></div>" +
      renderDialog(state, live) +
      "</div>"
    );
  }

  window.TauOptMock.renderDesktop = renderDesktop;
})();
