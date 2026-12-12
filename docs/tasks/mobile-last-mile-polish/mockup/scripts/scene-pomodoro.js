/* 场景 3：番茄钟绑定待办 / 日程（待办详情 / 日程详情 / 番茄页绑定选择 / 沉浸专注与完成收尾） */
window.ScenePomodoro = (function () {
  var ic = window.MockIcons;
  var esc = window.MockData.esc;

  function sameTarget(a, b) {
    return Boolean(a && b && a.kind === b.kind && a.id === b.id);
  }

  function findTodo(id) {
    return window.MockData.POMODORO_BIND_CANDIDATES.todos.find(function (t) {
      return t.id === id;
    });
  }
  function findEvent(id) {
    return window.MockData.POMODORO_BIND_CANDIDATES.events.find(function (e) {
      return e.id === id;
    });
  }
  function findPreset(id) {
    return (
      window.MockData.POMODORO_PRESETS.find(function (p) {
        return p.id === id;
      }) || window.MockData.POMODORO_PRESETS[0]
    );
  }

  function renderFocusBindBar(target, summaryText, state) {
    var active = state.activeSession;
    var boundHere = active && sameTarget(active.target, target);
    var actionHtml = "";

    if (boundHere) {
      actionHtml =
        '<button type="button" class="focus-live-pill tabular" data-action="goto-focus">' +
        '<span class="live-dot"></span>' +
        "<span>" +
        (active.paused ? "已暂停 " : "") +
        active.clock +
        "</span>" +
        ic.chevRight(13) +
        "</button>";
    } else if (active) {
      actionHtml =
        '<button type="button" class="m-btn-soft" data-action="rebind-active" data-kind="' +
        target.kind +
        '" data-id="' +
        target.id +
        '" data-title="' +
        esc(target.title) +
        '">' +
        ic.link(13) +
        "关联当前专注" +
        "</button>";
    } else {
      actionHtml =
        '<button type="button" class="m-btn-soft" data-action="open-preset-picker" data-kind="' +
        target.kind +
        '" data-id="' +
        target.id +
        '" data-title="' +
        esc(target.title) +
        '">' +
        ic.play(12) +
        "开始专注" +
        "</button>";
    }

    return (
      '<div class="focus-bind-card">' +
      '<span class="focus-bind-icon ' +
      (boundHere ? "live" : "") +
      '">' +
      ic.timer(18) +
      "</span>" +
      '<span class="focus-bind-main">' +
      '<span class="focus-bind-title">' +
      (boundHere ? "正在专注此项" : "番茄专注") +
      "</span>" +
      '<span class="focus-bind-sub tabular">' +
      esc(summaryText) +
      "</span>" +
      "</span>" +
      actionHtml +
      "</div>"
    );
  }

  function renderTodoDetail(state) {
    var todo = findTodo(201);
    var done = state.todoDone;
    var totalCount = todo.focusCount + (state.extraFocusDone ? 1 : 0);
    var totalMin = todo.focusMin + (state.extraFocusDone ? 25 : 0);
    var summary =
      totalCount > 0 ? "已专注 " + totalCount + " 次 · " + totalMin + " 分钟" : "尚未记录专注";

    var html =
      '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
      '<div class="m-page-header">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="返回待办列表">' +
      ic.back(20) +
      "</button>" +
      '<span class="m-header-title">待办详情</span>' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="待办更多操作">' +
      ic.more(19) +
      "</button>" +
      "</div>" +
      '<div class="m-scroll" style="padding:0 0 28px;">' +
      '<div class="todo-detail-head">' +
      '<button type="button" class="todo-circle ' +
      (done ? "done" : "") +
      '" data-action="toggle-todo-done" aria-label="完成待办">' +
      (done ? ic.check(13) : "") +
      "</button>" +
      '<h2 class="todo-title-text ' +
      (done ? "done" : "") +
      '">' +
      esc(todo.title) +
      "</h2>" +
      "</div>" +
      '<div class="todo-chips">' +
      '<span class="todo-prop-chip">' +
      ic.folder(12) +
      " " +
      esc(todo.group) +
      "</span>" +
      '<span class="todo-prop-chip tone-5" style="border:0">' +
      ic.flag(12) +
      " 高优先级</span>" +
      '<span class="todo-prop-chip tone-1" style="border:0">' +
      ic.clock(12) +
      " " +
      esc(todo.due) +
      "</span>" +
      '<span class="todo-prop-chip tone-accent" style="border:0">' +
      ic.bell(12) +
      " 提前 15 分钟</span>" +
      "</div>" +
      renderFocusBindBar({ kind: "todo", id: todo.id, title: todo.title }, summary, state) +
      '<div style="padding:0 16px;">' +
      '<div class="m-group-label">关联材料</div>' +
      '<div class="m-group-card">' +
      '<button type="button" class="m-row-btn" data-action="toast" data-msg="打开关联卡片：把「输出」做成和「输入」一样顺手">' +
      '<span class="as-tone-chip as-tone-apricot" style="width:30px;height:30px;">' +
      ic.layers(14) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label" style="font-size:13.5px">把「输出」做成和「输入」一样顺手</span><span class="as-item-desc">卡片 · 428 字</span></span>' +
      ic.chevRight(15) +
      "</button>" +
      "</div>" +
      '<div class="m-group-label">备注</div>' +
      '<div class="m-card" style="font-size:13.5px;color:var(--tau-ink-2);line-height:1.65;">' +
      "补全分享导出、卡片置顶排序、番茄绑定和脉络跳转 4 个场景，先给暖纸交互稿评审后再动代码。" +
      "</div>" +
      "</div>" +
      "</div>" +
      "</div>";

    return { html: html, surfaceTop: false };
  }

  function renderEventDetail(state) {
    var evt = findEvent(301);
    var summary =
      state.activeSession && sameTarget(state.activeSession.target, { kind: "event", id: evt.id })
        ? "本次专注将自动归入该日程专注条"
        : "专注记录同步后将自动吸收进日程时间线";

    var html =
      '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
      '<div class="m-page-header">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="返回日历">' +
      ic.back(20) +
      "</button>" +
      '<span class="m-header-title">日程详情</span>' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="日程更多操作">' +
      ic.more(19) +
      "</button>" +
      "</div>" +
      '<div class="m-scroll" style="padding:0 0 24px;">' +
      '<div style="padding:6px 20px 14px;">' +
      '<div style="display:flex;align-items:center;gap:7px;margin-bottom:6px;">' +
      '<span style="width:9px;height:9px;border-radius:99px;background:' +
      evt.color +
      '"></span>' +
      '<span style="font-size:12px;font-weight:700;color:var(--tau-ink-2);">' +
      esc(evt.calendar) +
      "日历</span>" +
      "</div>" +
      '<h2 class="todo-title-text">' +
      esc(evt.title) +
      "</h2>" +
      "</div>" +
      '<div style="padding:0 16px;">' +
      '<div class="m-group-card">' +
      '<div class="m-row-btn" style="cursor:default">' +
      '<span class="as-tone-chip as-tone-sky" style="width:32px;height:32px;">' +
      ic.clock(15) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label" style="font-size:13.5px">今天 · ' +
      esc(evt.time) +
      '</span><span class="as-item-desc">1 小时 · 提前 10 分钟提醒</span></span>' +
      "</div>" +
      '<div class="m-row-btn" style="cursor:default">' +
      '<span class="as-tone-chip as-tone-sage" style="width:32px;height:32px;">' +
      ic.mapPin(15) +
      "</span>" +
      '<span class="as-item-main"><span class="as-item-label" style="font-size:13.5px">书房 / 本地预览</span></span>' +
      "</div>" +
      "</div>" +
      "</div>" +
      renderFocusBindBar({ kind: "event", id: evt.id, title: evt.title }, summary, state) +
      (state.activeSession && !sameTarget(state.activeSession.target, { kind: "event", id: evt.id })
        ? '<p style="padding:0 20px;margin:0;font-size:11.5px;color:var(--tau-ink-3);line-height:1.6;">当前正在为「' +
          esc(state.activeSession.target.title) +
          "」计时；点击「关联当前专注」即可无缝改绑到本日程。</p>"
        : "") +
      "</div>" +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:10px 16px 24px;">' +
      '<button type="button" class="m-btn-secondary" data-action="toast" data-msg="删除日程确认">删除</button>' +
      '<button type="button" class="m-btn-primary" data-action="toast" data-msg="进入编辑日程">编辑</button>' +
      "</div>" +
      "</div>";

    return { html: html, surfaceTop: false };
  }

  function renderPomodoroHome(state) {
    var active = state.activeSession;
    var staged = state.stagedTarget;
    var activeBanner = active
      ? '<button type="button" class="focus-bind-card" style="margin:8px 0 10px;width:100%;text-align:left;border:1px solid color-mix(in srgb, var(--tau-accent) 32%, var(--tau-line-1));" data-action="goto-focus">' +
        '<span class="focus-bind-icon live">' +
        ic.timer(18) +
        "</span>" +
        '<span class="focus-bind-main">' +
        '<span class="focus-bind-title">' +
        esc(findPreset(active.presetId).name) +
        (active.paused ? " · 已暂停" : " · 专注中") +
        "</span>" +
        '<span class="focus-bind-sub">' +
        (active.target ? "绑定：" + esc(active.target.title) : "未绑定待办或日程") +
        "</span>" +
        "</span>" +
        '<span class="tabular" style="font-size:18px;font-weight:800;color:var(--tau-accent);">' +
        active.clock +
        "</span>" +
        ic.chevRight(15) +
        "</button>"
      : "";

    var html =
      '<div style="display:flex;flex-direction:column;height:100%;background:var(--tau-bg-page);">' +
      '<div class="m-page-header">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="返回我的">' +
      ic.back(20) +
      "</button>" +
      '<span class="m-header-title">番茄专注</span>' +
      '<div class="m-icon-actions">' +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="打开专注历史（每条展示绑定对象）">' +
      ic.clock(18) +
      "</button>" +
      '<button type="button" class="m-icon-btn brand" style="width:34px;height:34px;border-radius:11px;" data-action="toast" data-msg="新建专注预设">' +
      ic.plus(17) +
      "</button>" +
      "</div>" +
      "</div>" +
      '<div class="m-scroll">' +
      activeBanner +
      '<div class="pomo-hero-card">' +
      '<span class="focus-bind-icon" style="width:44px;height:44px;border-radius:14px;">' +
      ic.timer(22) +
      "</span>" +
      "<div>" +
      '<div class="pomo-hero-num tabular">' +
      (state.extraFocusDone ? "1h 15m" : "50 分钟") +
      "</div>" +
      '<div style="font-size:12px;color:var(--tau-ink-2);margin-top:2px;">今日已完成 ' +
      (state.extraFocusDone ? 3 : 2) +
      " 次专注</div>" +
      "</div>" +
      "</div>" +
      '<div class="m-group-label">本次专注于（可选）</div>' +
      '<div class="pomo-bind-bar ' +
      (staged ? "bound" : "") +
      '">' +
      '<button type="button" style="flex:1;min-width:0;display:flex;align-items:center;gap:9px;text-align:left;" data-action="open-bind-sheet">' +
      '<span style="color:' +
      (staged ? "var(--tau-accent)" : "var(--tau-ink-3)") +
      ';display:grid;place-items:center;">' +
      (staged ? (staged.kind === "event" ? ic.calendar(16) : ic.todo(16)) : ic.link(16)) +
      "</span>" +
      '<span style="min-width:0;flex:1;">' +
      '<span style="display:block;font-size:13.5px;font-weight:700;color:' +
      (staged ? "var(--tau-ink-1)" : "var(--tau-ink-3)") +
      ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
      (staged ? esc(staged.title) : "选择今日日程或待办…") +
      "</span>" +
      (staged
        ? '<span style="display:block;font-size:11px;color:var(--tau-ink-3);">' +
          (staged.kind === "event" ? "日程 · 结束后写入日历专注条" : "待办 · 累计到任务专注时长") +
          "</span>"
        : "") +
      "</span>" +
      "</button>" +
      (staged
        ? '<button type="button" class="pomo-bind-clear" data-action="clear-staged-bind" aria-label="清除关联">' +
          ic.x(14) +
          "</button>"
        : ic.chevRight(15)) +
      "</div>" +
      '<div class="m-group-label">专注预设</div>' +
      '<div class="m-group-card">' +
      window.MockData.POMODORO_PRESETS.map(function (p) {
        return (
          '<div class="pomo-preset-row">' +
          '<span class="as-tone-chip ' +
          p.tone +
          '" style="width:36px;height:36px;border-radius:12px;">' +
          ic.timer(17) +
          "</span>" +
          '<div style="flex:1;min-width:0;">' +
          '<div style="font-size:14.5px;font-weight:700;color:var(--tau-ink-1);">' +
          esc(p.name) +
          "</div>" +
          '<div style="font-size:11.5px;color:var(--tau-ink-3);">' +
          (p.mode === "countdown" ? p.minutes + " 分钟 · " : "") +
          esc(p.cycle) +
          "</div>" +
          "</div>" +
          '<button type="button" class="pomo-play-btn" data-action="start-preset" data-preset="' +
          p.id +
          '" aria-label="开始' +
          esc(p.name) +
          '">' +
          ic.play(14) +
          "</button>" +
          "</div>"
        );
      }).join("") +
      "</div>" +
      "</div>" +
      "</div>";

    return { html: html, surfaceTop: false };
  }

  function renderFocusImmersive(state) {
    var active = state.activeSession;
    if (state.justCompleted) {
      var target = state.lastCompletedTarget;
      var isTodo = target && target.kind === "todo";
      var done = state.todoDone;
      var htmlDone =
        '<div class="focus-immersive">' +
        '<div class="focus-center">' +
        '<div class="focus-ring-wrap">' +
        '<svg viewBox="0 0 200 200" style="width:100%;height:100%;transform:rotate(-90deg)">' +
        '<circle cx="100" cy="100" r="86" fill="none" stroke="var(--tau-ok)" stroke-width="9" stroke-linecap="round"/>' +
        "</svg>" +
        '<div class="focus-ring-inner">' +
        '<span class="as-tone-chip as-tone-sage" style="width:44px;height:44px;margin-bottom:8px;">' +
        ic.check(22) +
        "</span>" +
        '<span class="focus-sub" style="margin-top:0;color:var(--tau-ink-2);">已专注 25 分钟</span>' +
        "</div>" +
        "</div>" +
        '<div style="text-align:center;">' +
        '<div style="font-size:18px;font-weight:800;color:var(--tau-ink-1);">专注完成</div>' +
        '<div style="font-size:12px;color:var(--tau-ink-3);margin-top:4px;">已自动记入专注历史与关联记录</div>' +
        "</div>" +
        (isTodo
          ? '<button type="button" class="focus-done-todo-card" data-action="toggle-todo-done">' +
            '<span class="todo-circle ' +
            (done ? "done" : "") +
            '" style="margin-top:0;">' +
            (done ? ic.check(13) : "") +
            "</span>" +
            '<span style="flex:1;min-width:0;">' +
            '<span style="display:block;font-size:13px;font-weight:700;color:var(--tau-ink-1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
            esc(target.title) +
            "</span>" +
            '<span style="display:block;font-size:11.5px;color:var(--tau-ink-3);margin-top:1px;">' +
            (done ? "已标记该待办完成（点击可撤销）" : "顺手标记这项待办已完成") +
            "</span>" +
            "</span>" +
            "</button>"
          : "") +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;width:100%;margin-top:4px;">' +
        '<button type="button" class="m-btn-secondary" data-action="exit-completed">休息一下</button>' +
        '<button type="button" class="m-btn-primary" style="background:var(--tau-ok);" data-action="restart-focus">再来一轮</button>' +
        "</div>" +
        "</div>" +
        "</div>";
      return { html: htmlDone, surfaceTop: false };
    }

    var preset = findPreset(active ? active.presetId : 1);
    var targetNow = active ? active.target : null;
    var r = 86;
    var circ = 2 * Math.PI * r;
    var progress = 0.28;

    var html =
      '<div class="focus-immersive">' +
      '<div class="m-page-header">' +
      '<button type="button" class="m-back-btn" data-action="collapse-focus" aria-label="收起">' +
      ic.chevDown(22) +
      "</button>" +
      '<span class="m-header-title" style="font-size:13px;color:var(--tau-ink-2);">' +
      esc(preset.name) +
      " · " +
      (preset.minutes || 25) +
      " 分钟</span>" +
      '<button type="button" class="m-back-btn" data-action="toast" data-msg="提示音设置">' +
      ic.bell(18) +
      "</button>" +
      "</div>" +
      '<div class="focus-center">' +
      '<div class="focus-ring-wrap">' +
      '<svg viewBox="0 0 200 200" style="width:100%;height:100%;transform:rotate(-90deg)">' +
      '<circle cx="100" cy="100" r="' +
      r +
      '" fill="none" stroke="var(--ring-track)" stroke-width="9"/>' +
      '<circle cx="100" cy="100" r="' +
      r +
      '" fill="none" stroke="var(--tau-accent)" stroke-width="9" stroke-linecap="round" stroke-dasharray="' +
      circ +
      '" stroke-dashoffset="' +
      circ * (1 - progress) +
      '"/>' +
      "</svg>" +
      '<div class="focus-ring-inner">' +
      '<span class="focus-clock tabular">' +
      (active ? active.clock : "18:00") +
      "</span>" +
      '<span class="focus-sub tabular">' +
      (active && active.paused ? "已暂停" : "已进行 07:00 · 28%") +
      "</span>" +
      "</div>" +
      "</div>" +
      '<button type="button" class="focus-target-pill" data-action="open-bind-sheet">' +
      '<span style="color:' +
      (targetNow ? "var(--tau-accent)" : "var(--tau-ink-3)") +
      ';display:grid;place-items:center;">' +
      (targetNow ? (targetNow.kind === "event" ? ic.calendar(14) : ic.todo(14)) : ic.link(14)) +
      "</span>" +
      '<span class="trunc">' +
      (targetNow ? esc(targetNow.title) : "关联待办或日程…") +
      "</span>" +
      ic.chevDown(13) +
      "</button>" +
      '<button type="button" style="font-size:11.5px;font-weight:700;color:var(--tau-accent);padding:4px 10px;border-radius:99px;background:var(--tau-accent-soft);" data-action="simulate-finish">模拟倒计时自然完成 →</button>' +
      "</div>" +
      '<div class="focus-controls">' +
      '<button type="button" class="focus-pause-fab" data-action="toggle-pause" aria-label="暂停或继续">' +
      (active && active.paused ? ic.play(22) : ic.pause(22)) +
      "</button>" +
      '<button type="button" style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:var(--tau-ink-3);text-decoration:underline;text-underline-offset:4px;" data-action="end-focus">' +
      ic.square(10) +
      "结束本次专注" +
      "</button>" +
      '<div style="font-size:11.5px;color:var(--tau-ink-3);">通知栏同步显示当前绑定目标</div>' +
      "</div>" +
      "</div>";

    return { html: html, surfaceTop: false };
  }

  function renderPresetSheet(state) {
    var pending = state.pendingTarget;
    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="as-header">' +
      '<div class="as-kind">选择专注预设</div>' +
      '<div class="as-title">' +
      esc(pending ? pending.title : "") +
      "</div>" +
      '<div class="as-subtitle">选中后立即启动计时并绑定此' +
      (pending && pending.kind === "event" ? "日程" : "待办") +
      "</div>" +
      "</div>" +
      '<div class="as-list">' +
      window.MockData.POMODORO_PRESETS.map(function (p) {
        return (
          '<button type="button" class="as-item" data-action="confirm-start-target" data-preset="' +
          p.id +
          '">' +
          '<span class="as-tone-chip ' +
          p.tone +
          '">' +
          ic.timer(16) +
          "</span>" +
          '<span class="as-item-main">' +
          '<span class="as-item-label">' +
          esc(p.name) +
          "</span>" +
          '<span class="as-item-desc">' +
          (p.mode === "countdown" ? p.minutes + " 分钟 · " : "") +
          esc(p.cycle) +
          "</span>" +
          "</span>" +
          '<span class="as-item-trailing">' +
          ic.play(12) +
          "</span>" +
          "</button>"
        );
      }).join("") +
      "</div>" +
      '<div class="as-cancel-wrap"><button type="button" class="as-cancel-btn" data-action="close-sheet">取消</button></div>' +
      "</div>" +
      "</div>"
    );
  }

  function renderBindTargetSheet(state) {
    var q = (state.bindSearch || "").trim().toLowerCase();
    var current =
      state.view === "focus" && state.activeSession
        ? state.activeSession.target
        : state.stagedTarget;
    var events = window.MockData.POMODORO_BIND_CANDIDATES.events.filter(function (e) {
      return !q || e.title.toLowerCase().indexOf(q) >= 0;
    });
    var todos = window.MockData.POMODORO_BIND_CANDIDATES.todos.filter(function (t) {
      return !q || t.title.toLowerCase().indexOf(q) >= 0;
    });

    return (
      '<div class="m-sheet-backdrop" data-action="close-sheet">' +
      '<div class="m-sheet-panel" data-stop="1">' +
      '<div class="sheet-grab"></div>' +
      '<div class="bs-title">专注于…</div>' +
      '<div class="bs-body">' +
      '<div class="sheet-search-field">' +
      ic.search(15) +
      '<input type="text" placeholder="搜索今日日程或进行中待办…" value="' +
      esc(state.bindSearch) +
      '" data-input="bind-search" />' +
      "</div>" +
      (events.length
        ? '<div class="sheet-section-title">今日日程</div><div class="sheet-group-box">' +
          events
            .map(function (e) {
              var picked = sameTarget(current, { kind: "event", id: e.id });
              return (
                '<button type="button" class="as-item" style="border-radius:0;border-bottom:1px solid var(--tau-line-2);" data-action="pick-bind" data-kind="event" data-id="' +
                e.id +
                '" data-title="' +
                esc(e.title) +
                '">' +
                '<span class="as-tone-chip as-tone-sky" style="width:30px;height:30px;">' +
                ic.calendar(14) +
                "</span>" +
                '<span class="as-item-main"><span class="as-item-label" style="font-size:13.5px">' +
                esc(e.title) +
                '</span><span class="as-item-desc">' +
                esc(e.time) +
                " · " +
                esc(e.calendar) +
                "</span></span>" +
                (picked ? '<span class="check-bubble">' + ic.check(12) + "</span>" : "") +
                "</button>"
              );
            })
            .join("") +
          "</div>"
        : "") +
      (todos.length
        ? '<div class="sheet-section-title">进行中待办</div><div class="sheet-group-box">' +
          todos
            .map(function (t) {
              var picked = sameTarget(current, { kind: "todo", id: t.id });
              return (
                '<button type="button" class="as-item" style="border-radius:0;border-bottom:1px solid var(--tau-line-2);" data-action="pick-bind" data-kind="todo" data-id="' +
                t.id +
                '" data-title="' +
                esc(t.title) +
                '">' +
                '<span class="as-tone-chip as-tone-apricot" style="width:30px;height:30px;">' +
                ic.todo(14) +
                "</span>" +
                '<span class="as-item-main"><span class="as-item-label" style="font-size:13.5px">' +
                esc(t.title) +
                '</span><span class="as-item-desc">' +
                esc(t.group) +
                (t.due ? " · " + esc(t.due) : "") +
                "</span></span>" +
                (picked ? '<span class="check-bubble">' + ic.check(12) + "</span>" : "") +
                "</button>"
              );
            })
            .join("") +
          "</div>"
        : "") +
      '<button type="button" class="m-btn-secondary" style="height:40px;font-size:13.5px;" data-action="pick-bind-none">不关联对象</button>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return {
    createState: function () {
      var todo = findTodo(201);
      return {
        view: "todo", // todo | event | pomo | focus
        sheet: null, // null | preset | bind
        pendingTarget: null,
        stagedTarget: { kind: "todo", id: todo.id, title: todo.title },
        activeSession: null,
        justCompleted: false,
        lastCompletedTarget: null,
        todoDone: false,
        extraFocusDone: false,
        bindSearch: "",
      };
    },
    applySubstate: function (state, sub) {
      var todo = findTodo(201);
      state.sheet = null;
      state.justCompleted = false;
      if (sub === "todo-start") {
        state.view = "todo";
        state.activeSession = null;
      } else if (sub === "event-rebind") {
        state.view = "event";
        state.activeSession = {
          presetId: 1,
          clock: "18:42",
          paused: false,
          target: { kind: "todo", id: todo.id, title: todo.title },
        };
      } else if (sub === "pomo-bind") {
        state.view = "pomo";
        state.sheet = "bind";
      } else if (sub === "focus-bound") {
        state.view = "focus";
        state.activeSession = {
          presetId: 1,
          clock: "18:00",
          paused: false,
          target: { kind: "todo", id: todo.id, title: todo.title },
        };
      } else if (sub === "focus-done") {
        state.view = "focus";
        state.activeSession = null;
        state.justCompleted = true;
        state.lastCompletedTarget = { kind: "todo", id: todo.id, title: todo.title };
      }
    },
    render: function (state) {
      var screen;
      if (state.view === "event") screen = renderEventDetail(state);
      else if (state.view === "pomo") screen = renderPomodoroHome(state);
      else if (state.view === "focus") screen = renderFocusImmersive(state);
      else screen = renderTodoDetail(state);

      var sheetHtml = "";
      if (state.sheet === "preset") sheetHtml = renderPresetSheet(state);
      else if (state.sheet === "bind") sheetHtml = renderBindTargetSheet(state);
      return { screenHtml: screen.html, sheetHtml: sheetHtml, surfaceTop: screen.surfaceTop };
    },
    onAction: function (action, el, state, ctx) {
      switch (action) {
        case "open-preset-picker":
          state.pendingTarget = {
            kind: el.dataset.kind,
            id: Number(el.dataset.id),
            title: el.dataset.title,
          };
          state.sheet = "preset";
          return true;
        case "confirm-start-target": {
          var p = findPreset(Number(el.dataset.preset));
          state.activeSession = {
            presetId: p.id,
            clock:
              p.mode === "countdown" ? (p.minutes < 10 ? "0" : "") + p.minutes + ":00" : "00:01",
            paused: false,
            target: state.pendingTarget,
          };
          state.stagedTarget = state.pendingTarget;
          state.sheet = null;
          state.view = "focus";
          ctx.syncSubstate("focus-bound");
          ctx.toast("已开始「" + p.name + "」并绑定对象");
          return true;
        }
        case "rebind-active": {
          var target = {
            kind: el.dataset.kind,
            id: Number(el.dataset.id),
            title: el.dataset.title,
          };
          if (state.activeSession) state.activeSession.target = target;
          state.stagedTarget = target;
          ctx.toast("已将当前专注改绑至「" + target.title + "」");
          return true;
        }
        case "goto-focus":
          state.view = "focus";
          state.sheet = null;
          ctx.syncSubstate("focus-bound");
          return true;
        case "collapse-focus":
          state.view = "pomo";
          ctx.syncSubstate("pomo-bind");
          return true;
        case "open-bind-sheet":
          state.bindSearch = "";
          state.sheet = "bind";
          return true;
        case "clear-staged-bind":
          state.stagedTarget = null;
          ctx.toast("已取消本次关联");
          return true;
        case "pick-bind": {
          var picked = {
            kind: el.dataset.kind,
            id: Number(el.dataset.id),
            title: el.dataset.title,
          };
          if (state.view === "focus" && state.activeSession) {
            state.activeSession.target = picked;
            ctx.toast("已切换绑定：「" + picked.title + "」");
          } else {
            state.stagedTarget = picked;
            ctx.toast("本次专注将关联「" + picked.title + "」");
          }
          state.sheet = null;
          return true;
        }
        case "pick-bind-none":
          if (state.view === "focus" && state.activeSession) state.activeSession.target = null;
          else state.stagedTarget = null;
          state.sheet = null;
          ctx.toast("已设为不关联对象");
          return true;
        case "start-preset": {
          var preset = findPreset(Number(el.dataset.preset));
          state.activeSession = {
            presetId: preset.id,
            clock: preset.mode === "countdown" ? preset.minutes + ":00" : "00:01",
            paused: false,
            target: state.stagedTarget,
          };
          state.view = "focus";
          ctx.syncSubstate("focus-bound");
          ctx.toast(state.stagedTarget ? "已带绑定开始专注" : "已开始自由专注");
          return true;
        }
        case "toggle-pause":
          if (state.activeSession) state.activeSession.paused = !state.activeSession.paused;
          return true;
        case "simulate-finish":
          state.lastCompletedTarget = state.activeSession
            ? state.activeSession.target
            : state.stagedTarget;
          state.activeSession = null;
          state.justCompleted = true;
          state.extraFocusDone = true;
          ctx.syncSubstate("focus-done");
          return true;
        case "end-focus":
          state.activeSession = null;
          state.view = "todo";
          ctx.syncSubstate("todo-start");
          ctx.toast("已结束专注会话");
          return true;
        case "exit-completed":
          state.justCompleted = false;
          state.view = "todo";
          ctx.syncSubstate("todo-start");
          return true;
        case "restart-focus":
          state.justCompleted = false;
          state.activeSession = {
            presetId: 1,
            clock: "25:00",
            paused: false,
            target: state.lastCompletedTarget,
          };
          ctx.syncSubstate("focus-bound");
          return true;
        case "toggle-todo-done":
          state.todoDone = !state.todoDone;
          ctx.toast(state.todoDone ? "已标记待办完成" : "已撤销完成状态");
          return true;
        case "close-sheet":
          state.sheet = null;
          return true;
        default:
          return false;
      }
    },
    onInput: function (name, val, state) {
      if (name === "bind-search") {
        state.bindSearch = val;
        return true;
      }
      return false;
    },
  };
})();
