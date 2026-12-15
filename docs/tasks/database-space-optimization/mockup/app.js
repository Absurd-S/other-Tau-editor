/* =========================================================================
   原型控制器：场景切换、明暗纸张主题、双端视口切换与六阶段实时仿真引擎
   ========================================================================= */
(function () {
  const { SCENES, RUNNING_STATES, renderDesktop, renderMobile } = window.TauOptMock;

  const PLAY_ORDER = [
    "stage-1",
    "stage-2",
    "stage-3",
    "stage-4-stall",
    "stage-5-locked",
    "stage-6-locked",
  ];

  const state = {
    viewport: "both",
    mode: "light",
    scene: "entry",
    substate: "normal",
    modalDismissed: false,
    autoPlaying: false,
    activeRunKey: "stage-3",
    liveOffsetSec: 0,
    livePctBoost: 0,
  };

  let tickTimer = null;
  let stepTimer = null;
  let transTimer = null;
  let toastTimer = null;

  function clearTimers() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (stepTimer) {
      clearTimeout(stepTimer);
      stepTimer = null;
    }
    if (transTimer) {
      clearTimeout(transTimer);
      transTimer = null;
    }
    state.autoPlaying = false;
  }

  function showToast(msg) {
    const host = document.getElementById("toastHost");
    if (!host) return;
    host.innerHTML = '<div class="toast">' + msg + "</div>";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      host.innerHTML = "";
    }, 2400);
  }

  function getSceneObj(id) {
    return (
      SCENES.find(function (s) {
        return s.id === id;
      }) || SCENES[0]
    );
  }

  function buildLiveSnapshot() {
    const key = state.scene === "running" ? state.substate : state.activeRunKey;
    const base = RUNNING_STATES[key] || RUNNING_STATES["stage-3"];
    const snap = Object.assign({}, base);
    snap.elapsed = base.elapsed + state.liveOffsetSec;
    if (snap.determinate && typeof snap.pct === "number") {
      snap.pct = Math.min(96, base.pct + state.livePctBoost);
      if (snap.step === 2) {
        const curD = Math.round((372380 * snap.pct) / 100);
        const curM = Math.round((175232 * snap.pct) / 100);
        snap.countDesk = curD.toLocaleString("en-US") + " / 372,380 页";
        snap.countMob = curM.toLocaleString("en-US") + " / 175,232 页";
      } else if (snap.step === 3) {
        const curD = Math.round((123840 * snap.pct) / 100);
        const curM = Math.round((61050 * snap.pct) / 100);
        snap.countDesk = curD.toLocaleString("en-US") + " / 123,840 条记录";
        snap.countMob = curM.toLocaleString("en-US") + " / 61,050 条记录";
      }
    }
    return snap;
  }

  function startAutoPlay(fromKey) {
    clearTimers();
    state.autoPlaying = true;
    state.activeRunKey = fromKey || "stage-1";
    if (state.scene === "running") state.substate = state.activeRunKey;
    state.liveOffsetSec = 0;
    state.livePctBoost = 0;

    tickTimer = setInterval(function () {
      state.liveOffsetSec += 1;
      state.livePctBoost += 8;
      renderStageOnly();
    }, 900);

    function scheduleNext() {
      stepTimer = setTimeout(function () {
        if (!state.autoPlaying) return;
        const idx = PLAY_ORDER.indexOf(state.activeRunKey);
        if (idx >= 0 && idx < PLAY_ORDER.length - 1) {
          state.activeRunKey = PLAY_ORDER[idx + 1];
          if (state.scene === "running") state.substate = state.activeRunKey;
          state.liveOffsetSec = 0;
          state.livePctBoost = 0;
          renderAll();
          scheduleNext();
        } else {
          clearTimers();
          state.scene = "done";
          state.substate = "success";
          renderAll();
          showToast("底层校验与核验凭证更新已完成");
        }
      }, 2500);
    }
    scheduleNext();
    renderAll();
  }

  function selectScene(sceneId, subId) {
    clearTimers();
    const sc = getSceneObj(sceneId);
    state.scene = sc.id;
    state.substate = subId || sc.substates[0].id;
    state.modalDismissed = false;
    state.liveOffsetSec = 0;
    state.livePctBoost = 0;
    if (
      sc.id === "running" &&
      RUNNING_STATES[state.substate] &&
      !state.substate.startsWith("stop")
    ) {
      state.activeRunKey = state.substate;
    }
    renderAll();
  }

  function renderNav() {
    const sceneNav = document.getElementById("sceneNav");
    const subNav = document.getElementById("substateNav");
    const brief = document.getElementById("sceneBrief");
    const sc = getSceneObj(state.scene);
    const sub =
      sc.substates.find(function (x) {
        return x.id === state.substate;
      }) || sc.substates[0];

    sceneNav.innerHTML = SCENES.map(function (s) {
      return (
        '<button type="button" class="nav-pill' +
        (s.id === state.scene ? " active" : "") +
        '" data-scene="' +
        s.id +
        '">' +
        s.label +
        "</button>"
      );
    }).join("");

    subNav.innerHTML = sc.substates
      .map(function (st) {
        return (
          '<button type="button" class="nav-pill' +
          (st.id === state.substate ? " active" : "") +
          '" data-substate="' +
          st.id +
          '">' +
          st.label +
          "</button>"
        );
      })
      .join("");

    const canSim =
      state.scene === "running" || (state.scene === "entry" && state.substate !== "normal");
    const simHtml = canSim
      ? '<div class="wb-sim-tools"><button type="button" class="wb-btn" data-action="toggle-autoplay">' +
        (state.autoPlaying ? "暂停仿真推进" : "自动演示六阶段推进") +
        "</button></div>"
      : "";

    brief.innerHTML = "<div><strong>设计要点：</strong>" + sub.note + "</div>" + simHtml;
  }

  function renderStageOnly() {
    const root = document.getElementById("stageRoot");
    root.className = "wb-stage " + state.viewport;
    const live = buildLiveSnapshot();
    const parts = [];
    if (state.viewport === "both" || state.viewport === "desktop") {
      parts.push(
        '<div class="device-col">' +
          '<div class="device-caption"><span>桌面端 · 设置 → 同步 → 本地数据库</span><span>LocalDatabasePanel + Dialog</span></div>' +
          renderDesktop(state, live) +
          "</div>"
      );
    }
    if (state.viewport === "both" || state.viewport === "mobile") {
      parts.push(
        '<div class="device-col">' +
          '<div class="device-caption"><span>移动端 · 我的 → 同步 → 数据库</span><span>DatabasesView + BottomSheet</span></div>' +
          renderMobile(state, live) +
          "</div>"
      );
    }
    root.innerHTML = parts.join("");
  }

  function renderAll() {
    renderNav();
    renderStageOnly();
  }

  document.addEventListener("click", function (e) {
    const vpBtn = e.target.closest("[data-viewport]");
    if (vpBtn) {
      state.viewport = vpBtn.getAttribute("data-viewport");
      document.querySelectorAll("[data-viewport]").forEach(function (b) {
        const on = b.getAttribute("data-viewport") === state.viewport;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      });
      renderStageOnly();
      return;
    }

    const scBtn = e.target.closest("[data-scene]");
    if (scBtn) {
      selectScene(scBtn.getAttribute("data-scene"));
      return;
    }

    const subBtn = e.target.closest("[data-substate]");
    if (subBtn) {
      selectScene(state.scene, subBtn.getAttribute("data-substate"));
      return;
    }

    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const act = actEl.getAttribute("data-action");

    if (act === "open-precheck") {
      selectScene("precheck", "checking");
      transTimer = setTimeout(function () {
        if (state.scene === "precheck" && state.substate === "checking") {
          state.substate = "ready";
          renderAll();
        }
      }, 560);
    } else if (act === "close-modal" || act === "finish-done") {
      selectScene("entry", "normal");
    } else if (act === "start-optimize") {
      state.scene = "running";
      state.substate = "stage-1";
      startAutoPlay("stage-1");
    } else if (act === "toggle-autoplay") {
      if (state.autoPlaying) {
        clearTimers();
        renderAll();
      } else {
        const startKey = PLAY_ORDER.includes(state.activeRunKey) ? state.activeRunKey : "stage-1";
        startAutoPlay(startKey);
      }
    } else if (act === "collapse-to-workspace") {
      const keepAuto = state.autoPlaying;
      state.scene = "entry";
      state.substate = "collapsed-workspace";
      if (!keepAuto) {
        state.liveOffsetSec = 0;
      }
      renderAll();
      showToast("已收起至后台，当前数据库为只读浏览模式");
    } else if (act === "expand-running") {
      state.scene = "running";
      state.substate = state.activeRunKey || "stage-3";
      renderAll();
    } else if (act === "ask-stop") {
      clearTimers();
      state.scene = "running";
      state.substate = "stop-confirm";
      renderAll();
    } else if (act === "cancel-stop") {
      state.scene = "running";
      state.substate = state.activeRunKey || "stage-3";
      renderAll();
    } else if (act === "confirm-stop") {
      clearTimers();
      state.scene = "running";
      state.substate = "stopping";
      renderAll();
      transTimer = setTimeout(function () {
        selectScene("exceptions", "user-stopped");
        showToast("底层已确认清理临时副本并恢复原数据库连接");
      }, 1250);
    } else if (act === "dismiss-exception") {
      if (state.substate === "interrupted") {
        state.modalDismissed = true;
        renderStageOnly();
      } else {
        selectScene("entry", "normal");
      }
    } else if (act === "reopen-interrupted") {
      state.modalDismissed = false;
      renderStageOnly();
    } else if (act === "exception-primary") {
      if (
        state.substate === "sync-busy" ||
        state.substate === "disk-full" ||
        state.substate === "interrupted"
      ) {
        actEl.blur();
        selectScene("precheck", "checking");
        transTimer = setTimeout(function () {
          state.substate = "ready";
          renderAll();
        }, 560);
      } else if (state.substate === "integrity-failed") {
        showToast("已复制本地诊断标识：SQLITE_CORRUPT_VTAB_PAGE_91402");
      } else if (state.substate === "sync-pending") {
        showToast("正在重试连接增量同步通道…");
        transTimer = setTimeout(function () {
          selectScene("done", "success");
          showToast("增量同步连接已恢复");
        }, 700);
      } else {
        selectScene("entry", "normal");
      }
    }
  });

  document.getElementById("themeToggle").addEventListener("click", function () {
    state.mode = state.mode === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-mode", state.mode);
    document.getElementById("themeLabel").textContent =
      state.mode === "light" ? "深色主题" : "浅色主题";
  });

  document.getElementById("resetBtn").addEventListener("click", function () {
    selectScene("entry", "normal");
    showToast("已重置演示状态");
  });

  renderAll();
})();
