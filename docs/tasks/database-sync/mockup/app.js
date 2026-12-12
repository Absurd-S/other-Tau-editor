/*
 * 总控交互：平台/场景/子状态/主题切换、? Popover 与 Bottom Sheet、弹窗与 1.6s 长按确认
 */
(function (global) {
  "use strict";

  var NS = (global.TauSyncMockup = global.TauSyncMockup || {});
  var state = NS.createInitialState();
  var activeModal = null; // { kind: 'remove-device'|'large-files'|'pull'|'force-upload', actor? }
  var holdTimer = null;

  var dom = {
    sceneNav: document.getElementById("sceneNav"),
    substateNav: document.getElementById("substateNav"),
    substateBar: document.getElementById("substateBar"),
    sceneBrief: document.getElementById("sceneBrief"),
    stageRoot: document.getElementById("stageRoot"),
    themeToggle: document.getElementById("themeToggle"),
    themeLabel: document.getElementById("themeLabel"),
    resetBtn: document.getElementById("resetSceneBtn"),
    helpPopover: document.getElementById("helpPopover"),
    helpPopoverTitle: document.getElementById("helpPopoverTitle"),
    helpPopoverBody: document.getElementById("helpPopoverBody"),
    helpPopoverClose: document.getElementById("helpPopoverClose"),
    modalBackdrop: document.getElementById("desktopModalBackdrop"),
    modalTitle: document.getElementById("desktopModalTitle"),
    modalSubtitle: document.getElementById("desktopModalSubtitle"),
    modalBody: document.getElementById("desktopModalBody"),
    modalFoot: document.getElementById("desktopModalFoot"),
    modalClose: document.getElementById("desktopModalClose"),
    toastHost: document.getElementById("toastHost"),
  };

  function showToast(message) {
    var el = document.createElement("div");
    el.className = "toast-item";
    el.textContent = message;
    dom.toastHost.appendChild(el);
    window.setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 2600);
  }

  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          showToast(okMsg);
        },
        function () {
          showToast(okMsg + "（离线演示模式）");
        }
      );
    } else {
      showToast(okMsg + "（离线演示模式）");
    }
  }

  function getCurrentScenes() {
    return state.platform === "desktop" ? NS.DESKTOP_SCENES : NS.MOBILE_SCENES;
  }

  function getCurrentSceneObj() {
    var list = getCurrentScenes();
    var id = state.platform === "desktop" ? state.desktopScene : state.mobileScene;
    return (
      list.find(function (s) {
        return s.id === id;
      }) || list[0]
    );
  }

  function closeHelpPopover() {
    dom.helpPopover.classList.add("hidden");
    var actives = document.querySelectorAll(".help-btn.active");
    for (var i = 0; i < actives.length; i++) actives[i].classList.remove("active");
  }

  function openHelpPopover(topicId, anchorEl) {
    var topic = NS.HELP_TOPICS[topicId];
    if (!topic) return;
    if (state.platform === "mobile") {
      state.mobileSheet = { kind: "help", topicId: topicId };
      render();
      return;
    }
    closeHelpPopover();
    if (anchorEl && anchorEl.classList.contains("help-btn")) {
      anchorEl.classList.add("active");
    }
    dom.helpPopoverTitle.textContent = topic.title;
    dom.helpPopoverBody.innerHTML = NS.renderHelpHtml(topicId);
    dom.helpPopover.classList.remove("hidden");

    var rect = anchorEl
      ? anchorEl.getBoundingClientRect()
      : { left: 200, bottom: 140, top: 120, right: 220 };
    var popW = dom.helpPopover.offsetWidth || 380;
    var popH = dom.helpPopover.offsetHeight || 260;
    var left = rect.left - 12;
    if (left + popW > window.innerWidth - 16) left = window.innerWidth - popW - 16;
    if (left < 16) left = 16;
    var top = rect.bottom + 8;
    if (top + popH > window.innerHeight - 16) {
      top = Math.max(16, rect.top - popH - 8);
    }
    dom.helpPopover.style.left = Math.round(left) + "px";
    dom.helpPopover.style.top = Math.round(top) + "px";
  }

  function closeDesktopModal() {
    activeModal = null;
    dom.modalBackdrop.classList.add("hidden");
    dom.modalBackdrop.setAttribute("aria-hidden", "true");
  }

  function renderDesktopModal() {
    if (!activeModal || state.platform !== "desktop") {
      dom.modalBackdrop.classList.add("hidden");
      dom.modalBackdrop.setAttribute("aria-hidden", "true");
      return;
    }
    var esc = NS.esc;
    var icon = NS.icon;
    var title = "";
    var subtitle = "";
    var body = "";
    var foot = "";

    if (activeModal.kind === "remove-device") {
      var dev =
        state.devices.find(function (d) {
          return d.actor === activeModal.actor;
        }) || state.devices[2];
      title = "移除设备";
      subtitle = dev ? dev.name + " · " + dev.actor.slice(0, 8) : "";
      body =
        '<div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;color:var(--tau-ink-1);font-weight:500">移除后云端整理不再等待这台设备 ' +
        NS.helpTrigger("remove-device") +
        "</div>" +
        "<p style='margin:0 0 10px'>如果这台设备以后再次联网，会自动以新身份重新加入，离线期间未同步的修改会完整保留并继续融合，不会丢失。</p>" +
        '<div class="help-note">本机与其他在线设备的增量同步不受任何影响。</div>';
      foot =
        '<button type="button" class="btn sm" data-modal-action="close">取消</button>' +
        '<button type="button" class="btn sm danger" data-modal-action="confirm-remove" data-actor="' +
        esc(dev ? dev.actor : "") +
        '">确认移除设备</button>';
    } else if (activeModal.kind === "large-files") {
      var selected = state.largeFileCandidates.filter(function (f) {
        return f.checked;
      });
      var totalMB = selected.reduce(function (s, f) {
        return s + f.sizeMB;
      }, 0);
      title = "包含超过 " + state.largeThresholdMB + " MB 的大文件";
      subtitle = "勾选本次要一并同步的文件；未勾选的将跳过，不影响数据库与常规附件同步。";
      body =
        '<div class="banner ok" style="margin-bottom:10px;padding:8px 11px"><span class="banner-icon">' +
        icon("checkCircle", 15) +
        '</span><div class="banner-body"><div class="banner-desc" style="margin:0;color:var(--tau-ink-1)">常规内容将照常同步：数据库、对话记录及 29 个常规附件</div></div></div>' +
        '<div class="item-list" style="border:1px solid var(--tau-line-1);border-radius:10px;overflow:hidden">' +
        state.largeFileCandidates
          .map(function (f, i) {
            return (
              '<div class="item-row clickable" data-action="toggle-large-file" data-idx="' +
              i +
              '" style="' +
              (f.checked ? "background:var(--tau-bg-selected)" : "") +
              '">' +
              '  <span class="check-box' +
              (f.checked ? " checked" : "") +
              '">' +
              (f.checked ? icon("check", 12) : "") +
              "</span>" +
              '  <span class="item-icon">' +
              icon("file", 14) +
              "</span>" +
              '  <div class="item-body"><div class="item-title mono" style="font-size:12px">' +
              esc(f.name) +
              '</div><div class="item-meta">' +
              (f.direction === "upload" ? "待上传" : "待下载") +
              "</div></div>" +
              '  <span class="tabular" style="color:var(--tau-warn);font-weight:600;font-size:12px">' +
              f.sizeMB.toFixed(1) +
              " MB</span>" +
              "</div>"
            );
          })
          .join("") +
        "</div>" +
        '<label class="check-row" style="margin-top:12px" data-action="toggle-large-remember">' +
        '  <span class="check-box' +
        (state.largeRememberSkipped ? " checked" : "") +
        '">' +
        (state.largeRememberSkipped ? icon("check", 12) : "") +
        "</span>" +
        "  <span>未勾选的大文件加入不参与同步，下次同步不再重复提示</span>" +
        "</label>";
      foot =
        '<button type="button" class="btn sm" data-modal-action="close">取消</button>' +
        '<button type="button" class="btn sm primary" data-modal-action="submit-large">' +
        (selected.length
          ? "立即同步（含 " + selected.length + " 个大文件 · " + totalMB.toFixed(1) + " MB）"
          : "跳过大文件，立即同步其余内容") +
        "</button>";
    } else if (activeModal.kind === "pull") {
      title = "拉取远程版本";
      subtitle = "研究与写作.db · 云端 v45 → 本机 v42";
      body =
        "<p style='margin:0 0 10px'>云端 v45 比本机更新，下载后将用云端版本覆盖本机并刷新已打开的页面。</p>" +
        '<div class="banner ok"><span class="banner-icon">' +
        icon("shield", 16) +
        '</span><div class="banner-body"><div class="banner-title">拉取前自动本地备份</div><div class="banner-desc">原资料库与对话记录会自动备份到资料库文件夹的 backup/ 目录，随时可找回。</div></div></div>';
      foot =
        '<button type="button" class="btn sm" data-modal-action="close">取消</button>' +
        '<button type="button" class="btn sm primary" data-modal-action="confirm-pull">备份并拉取远程</button>';
    } else if (activeModal.kind === "force-upload") {
      title = "强制上传覆盖云端？";
      subtitle = "研究与写作.db · 本机 v42 → 覆盖云端 v45";
      body =
        '<div class="banner danger"><span class="banner-icon">' +
        icon("shieldAlert", 17) +
        '</span><div class="banner-body"><div class="banner-title">云端新版本的变更将丢失</div><div class="banner-desc">本机 v42 落后于云端 v45，继续强制上传将用本机整份资料库直接覆盖云端，另一台设备上传的修改会被清除且无法撤销。</div></div></div>';
      foot =
        '<button type="button" class="btn sm" data-modal-action="close">取消</button>' +
        '<button type="button" class="btn sm danger" data-modal-action="confirm-force-upload">确认强制上传</button>';
    }

    dom.modalTitle.textContent = title;
    dom.modalSubtitle.textContent = subtitle;
    dom.modalSubtitle.classList.toggle("hidden", !subtitle);
    dom.modalBody.innerHTML = body;
    dom.modalFoot.innerHTML = foot;
    dom.modalBackdrop.classList.remove("hidden");
    dom.modalBackdrop.setAttribute("aria-hidden", "false");
  }

  function renderWorkbenchNav() {
    var platformBtns = document.querySelectorAll("[data-platform]");
    for (var i = 0; i < platformBtns.length; i++) {
      var btn = platformBtns[i];
      var isOn = btn.getAttribute("data-platform") === state.platform;
      btn.classList.toggle("active", isOn);
      btn.setAttribute("aria-selected", isOn ? "true" : "false");
    }

    document.documentElement.setAttribute("data-mode", state.themeMode);
    dom.themeLabel.textContent = state.themeMode === "light" ? "深色主题" : "浅色主题";

    var scenes = getCurrentScenes();
    var currentScene = getCurrentSceneObj();
    dom.sceneNav.innerHTML = scenes
      .map(function (s) {
        return (
          '<button type="button" class="wb-pill' +
          (s.id === currentScene.id ? " active" : "") +
          '" data-scene-id="' +
          NS.esc(s.id) +
          '">' +
          NS.esc(s.label) +
          "</button>"
        );
      })
      .join("");

    var currentSub = state.platform === "desktop" ? state.desktopSubstate : state.mobileSubstate;
    dom.substateBar.classList.toggle("hidden", currentScene.substates.length <= 1);
    dom.substateNav.innerHTML = currentScene.substates
      .map(function (st) {
        return (
          '<button type="button" class="wb-pill sub' +
          (st.id === currentSub ? " active" : "") +
          '" data-sub-id="' +
          NS.esc(st.id) +
          '">' +
          NS.esc(st.label) +
          "</button>"
        );
      })
      .join("");

    dom.sceneBrief.innerHTML = "<span><strong>" + NS.esc(currentScene.label) + "</strong></span>";
  }

  function renderStage() {
    if (state.platform === "desktop") {
      if (state.desktopScene === "plugin-sync-server") {
        dom.stageRoot.innerHTML = NS.renderDesktopSyncServerPlugin(state);
      } else {
        var inner = NS.renderDesktopSetupScene(state) || NS.renderDesktopDailyScene(state);
        dom.stageRoot.innerHTML = NS.renderDesktopShell(state, inner);
      }
    } else {
      dom.stageRoot.innerHTML = NS.renderMobileStage(state);
      bindHoldButton();
    }
  }

  function applyPluginSubstate(subId) {
    state.pluginDetailTab = "settings";
    state.pluginProxyHelpOpen = false;
    if (subId === "unconfigured") {
      state.realtimeServerUrl = "";
      state.realtimeToken = "";
      state.realtimeNamespace = "";
      state.realtimeSavedUrl = "";
      state.realtimeSavedToken = "";
      state.realtimeSavedNamespace = "";
      state.realtimeConfigured = false;
      state.realtimeProviderActive = false;
      state.pluginCheckState = "idle";
    } else if (subId === "dirty") {
      state.realtimeSavedUrl = "https://sync.example.com";
      state.realtimeSavedToken = "tau_rt_8f92c1e4a7b0f319";
      state.realtimeSavedNamespace = "default";
      state.realtimeServerUrl = "https://sync.my-nas.internal";
      state.realtimeToken = "tau_rt_8f92c1e4a7b0f319";
      state.realtimeNamespace = "work";
      state.realtimeConfigured = true;
      state.pluginCheckState = "connected";
    } else if (subId === "ws-blocked") {
      state.realtimeServerUrl = state.realtimeSavedUrl = "https://sync.example.com";
      state.realtimeToken = state.realtimeSavedToken = "tau_rt_8f92c1e4a7b0f319";
      state.realtimeNamespace = state.realtimeSavedNamespace = "default";
      state.realtimeConfigured = true;
      state.pluginCheckState = "ws-blocked";
    } else if (subId === "auth-error") {
      state.realtimeServerUrl = state.realtimeSavedUrl = "https://sync.example.com";
      state.realtimeToken = state.realtimeSavedToken = "tau_rt_invalid_0000";
      state.realtimeNamespace = state.realtimeSavedNamespace = "default";
      state.realtimeConfigured = true;
      state.pluginCheckState = "auth-error";
    } else {
      state.realtimeServerUrl = state.realtimeSavedUrl = "https://sync.example.com";
      state.realtimeToken = state.realtimeSavedToken = "tau_rt_8f92c1e4a7b0f319";
      state.realtimeNamespace = state.realtimeSavedNamespace = "default";
      state.realtimeConfigured = true;
      state.pluginCheckState = "connected";
    }
  }

  function cancelHold() {
    if (holdTimer !== null) {
      window.clearTimeout(holdTimer);
      holdTimer = null;
    }
    var fill = document.getElementById("mobileHoldFill");
    var label = document.getElementById("mobileHoldLabel");
    var btn = document.getElementById("mobileHoldBtn");
    if (fill) {
      fill.style.transition = "width 140ms ease-out";
      fill.style.width = "0%";
    }
    if (label && btn) {
      var isUpload = btn.getAttribute("data-hold-dir") === "upload";
      label.textContent = isUpload ? "按住覆盖云端" : "按住覆盖本机";
    }
  }

  function bindHoldButton() {
    var btn = document.getElementById("mobileHoldBtn");
    if (!btn) return;
    var duration = 1600;
    btn.addEventListener("pointerdown", function (e) {
      e.preventDefault();
      cancelHold();
      var fill = document.getElementById("mobileHoldFill");
      var label = document.getElementById("mobileHoldLabel");
      if (label) label.textContent = "继续按住…";
      if (fill) {
        fill.style.transition = "width " + duration + "ms linear";
        // 强制回流以确保动画平滑从 0% 启动
        void fill.offsetWidth;
        fill.style.width = "100%";
      }
      var dir = btn.getAttribute("data-hold-dir");
      holdTimer = window.setTimeout(function () {
        holdTimer = null;
        state.mobileSheet = null;
        showToast(
          dir === "upload" ? "已按本机 v42 强制覆盖云端" : "已按云端 v45 覆盖本机（原库已备份）"
        );
        render();
      }, duration);
    });
    btn.addEventListener("pointerup", cancelHold);
    btn.addEventListener("pointerleave", cancelHold);
    btn.addEventListener("pointercancel", cancelHold);
    btn.addEventListener("contextmenu", function (e) {
      e.preventDefault();
    });
  }

  function scrollDesktopToBlock(sceneId) {
    var map = {
      "devices-pair": "dt-block-pairing",
      "cloud-gc": "dt-block-gc",
      diagnostics: "dt-block-status",
    };
    var targetId = map[sceneId];
    if (!targetId) return;
    var el = document.getElementById(targetId);
    if (el && el.scrollIntoView) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  function render() {
    renderWorkbenchNav();
    renderStage();
    renderDesktopModal();
  }

  /* 全局事件委托 */
  document.addEventListener("click", function (e) {
    var target = e.target;

    // 1. 问号说明触发器（最高优先级）
    var helpBtn = target.closest("[data-help-topic]");
    if (helpBtn) {
      e.stopPropagation();
      openHelpPopover(helpBtn.getAttribute("data-help-topic"), helpBtn);
      return;
    }

    // 点外部关闭桌面端 Popover
    if (!dom.helpPopover.classList.contains("hidden") && !dom.helpPopover.contains(target)) {
      closeHelpPopover();
    }

    // 2. 顶部工作台：平台切换
    var platBtn = target.closest("[data-platform]");
    if (platBtn) {
      state.platform = platBtn.getAttribute("data-platform");
      state.mobileSheet = null;
      closeDesktopModal();
      closeHelpPopover();
      render();
      return;
    }

    // 3. 顶部工作台：场景切换
    var sceneBtn = target.closest("[data-scene-id]");
    if (sceneBtn) {
      var sid = sceneBtn.getAttribute("data-scene-id");
      var list = getCurrentScenes();
      var obj = list.find(function (s) {
        return s.id === sid;
      });
      if (obj) {
        if (state.platform === "desktop") {
          state.desktopScene = obj.id;
          state.desktopSubstate = obj.substates[0].id;
          state.desktopTab = "sync";
          state.selectedSyncMode = obj.id === "overwrite" ? "overwrite" : "incremental";
          state.pairingCardOpen = obj.id === "devices-pair" && obj.substates[0].id === "pair-open";
          state.diagnosticsExpanded = obj.id === "diagnostics";
          state.autoGcManualOpen = false;
          if (
            obj.id === "daily-status" &&
            (state.desktopSubstate === "realtime-connected" ||
              state.desktopSubstate === "realtime-degraded")
          ) {
            state.autoSyncEnabled = true;
          }
          if (obj.id === "plugin-sync-server") {
            applyPluginSubstate(state.desktopSubstate);
          }
          closeDesktopModal();
          render();
          scrollDesktopToBlock(obj.id);
          return;
        } else {
          state.mobileScene = obj.id;
          state.mobileSubstate = obj.substates[0].id;
          if (
            obj.id === "m-incremental" &&
            (state.mobileSubstate === "realtime-connected" ||
              state.mobileSubstate === "realtime-degraded")
          ) {
            state.autoSyncEnabled = true;
          }
          if (obj.id === "m-provider-sync-server") {
            applyPluginSubstate(state.mobileSubstate);
          }
          state.mobileSheet = null;
        }
        closeDesktopModal();
        render();
      }
      return;
    }

    // 4. 顶部工作台：子状态切换
    var subBtn = target.closest("[data-sub-id]");
    if (subBtn) {
      var subId = subBtn.getAttribute("data-sub-id");
      if (state.platform === "desktop") {
        state.desktopSubstate = subId;
        if (state.desktopScene === "daily-status" && subId === "manual-pending") {
          state.autoSyncEnabled = false;
          state.pendingLocalCount = 5;
          closeDesktopModal();
        } else if (
          state.desktopScene === "daily-status" &&
          (subId === "realtime-connected" || subId === "realtime-degraded")
        ) {
          state.autoSyncEnabled = true;
          state.pendingLocalCount = 0;
          closeDesktopModal();
        } else if (state.desktopScene === "daily-status" && subId === "synced") {
          state.autoSyncEnabled = true;
          state.pendingLocalCount = 0;
          closeDesktopModal();
        } else if (state.desktopScene === "devices-pair" && subId === "pair-open") {
          state.pairingCardOpen = true;
          closeDesktopModal();
        } else if (state.desktopScene === "devices-pair" && subId === "remove-modal") {
          activeModal = { kind: "remove-device", actor: "77d41c09aa52" };
        } else if (state.desktopScene === "plugin-sync-server") {
          applyPluginSubstate(subId);
          closeDesktopModal();
        } else {
          closeDesktopModal();
        }
      } else {
        state.mobileSubstate = subId;
        state.mobileGcCancelled = false;
        if (state.mobileScene === "m-incremental" && subId === "manual-pending") {
          state.autoSyncEnabled = false;
          state.pendingLocalCount = 5;
        } else if (
          state.mobileScene === "m-incremental" &&
          (subId === "realtime-connected" || subId === "realtime-degraded" || subId === "synced")
        ) {
          state.autoSyncEnabled = true;
          state.pendingLocalCount = 0;
        } else if (state.mobileScene === "m-provider-sync-server") {
          applyPluginSubstate(subId);
        }
        state.mobileSheet =
          state.mobileScene === "m-overwrite" && subId === "overwrite-drawer"
            ? { kind: "overwrite-confirm", dir: "upload" }
            : null;
      }
      render();
      return;
    }

    // 5. 桌面弹窗动作
    var modalAct = target.closest("[data-modal-action]");
    if (modalAct) {
      var ma = modalAct.getAttribute("data-modal-action");
      if (ma === "close") {
        closeDesktopModal();
      } else if (ma === "confirm-remove") {
        var actor = modalAct.getAttribute("data-actor");
        state.devices = state.devices.map(function (d) {
          return d.actor === actor ? Object.assign({}, d, { state: "retired" }) : d;
        });
        if (state.desktopScene === "devices-pair") state.desktopSubstate = "pair-open";
        closeDesktopModal();
        showToast("已移除设备；其再次联网时将自动以新身份保留离线修改重连");
        render();
      } else if (ma === "submit-large") {
        var selCount = state.largeFileCandidates.filter(function (f) {
          return f.checked;
        }).length;
        closeDesktopModal();
        state.desktopSubstate = "syncing-phases";
        showToast(
          selCount
            ? "已开始同步（含 " + selCount + " 个大文件）"
            : "已跳过大文件，正在同步数据库与常规附件"
        );
        render();
      } else if (ma === "confirm-pull") {
        closeDesktopModal();
        state.desktopSubstate = "syncing-phases";
        showToast("原资料库已自动备份至 backup/，开始拉取云端 v45");
        render();
      } else if (ma === "confirm-force-upload") {
        closeDesktopModal();
        state.desktopSubstate = "syncing-phases";
        showToast("已开始强制上传本机 v42 覆盖云端");
        render();
      }
      return;
    }

    // 6. 场景内统一交互动作
    var actEl = target.closest("[data-action]");
    if (!actEl) return;
    var act = actEl.getAttribute("data-action");

    switch (act) {
      case "toast":
        showToast(actEl.getAttribute("data-msg") || "已完成");
        break;
      case "sidebar-hint":
        showToast(
          "当前设计稿聚焦「同步」设置分区（点击项：" + actEl.getAttribute("data-label") + "）"
        );
        break;
      case "dt-tab":
        state.desktopTab = actEl.getAttribute("data-tab");
        render();
        break;
      case "select-mode":
        var nextMode = actEl.getAttribute("data-mode");
        state.selectedSyncMode = nextMode;
        if (state.desktopScene === "onboarding") {
          state.desktopSubstate = "ready";
        } else if (nextMode === "overwrite") {
          state.lastIncScene = state.desktopScene;
          state.lastIncSub = state.desktopSubstate;
          state.desktopScene = "overwrite";
          state.desktopSubstate = "latest";
        } else if (state.desktopScene === "overwrite") {
          state.desktopScene = state.lastIncScene || "daily-status";
          state.desktopSubstate = state.lastIncSub || "synced";
        }
        closeDesktopModal();
        render();
        break;
      case "finish-enable-demo":
        state.desktopScene = "daily-status";
        state.desktopSubstate = "synced";
        state.pairingCardOpen = true;
        showToast("增量同步已就绪，下方可直接查看本机配对码");
        render();
        break;
      case "toggle-pair-card":
        state.pairCardOpen = !state.pairCardOpen;
        render();
        break;
      case "toggle-pairing-card":
        state.pairingCardOpen = !state.pairingCardOpen;
        render();
        break;
      case "sync-now-incremental":
        var now = new Date();
        var hh = String(now.getHours()).padStart(2, "0");
        var mm = String(now.getMinutes()).padStart(2, "0");
        var ss = String(now.getSeconds()).padStart(2, "0");
        state.lastSyncedAt = "刚刚 · " + hh + ":" + mm + ":" + ss;
        state.pendingLocalCount = 0;
        if (state.platform === "desktop" && state.desktopScene === "daily-status") {
          state.desktopSubstate = "synced";
        } else if (state.platform === "mobile" && state.mobileScene === "m-incremental") {
          state.mobileSubstate = "synced";
        }
        showToast("已完成增量同步（" + hh + ":" + mm + ":" + ss + "）");
        render();
        break;
      case "toggle-auto-sync":
        state.autoSyncEnabled = !state.autoSyncEnabled;
        if (!state.autoSyncEnabled) {
          state.pendingLocalCount = state.pendingLocalCount || 3;
          showToast("自动同步已关闭并断开实时连接，本机改动已安全保留，可随时手动立即同步");
        } else {
          state.pendingLocalCount = 0;
          if (state.platform === "desktop" && state.desktopSubstate === "manual-pending") {
            state.desktopSubstate = state.realtimeProviderActive ? "realtime-connected" : "synced";
          } else if (state.platform === "mobile" && state.mobileSubstate === "manual-pending") {
            state.mobileSubstate = state.realtimeProviderActive ? "realtime-connected" : "synced";
          }
          showToast("已开启自动同步（每 " + state.autoSyncIntervalMin + " 分钟）");
        }
        render();
        break;
      case "set-sync-interval":
        state.autoSyncIntervalMin = Number(actEl.getAttribute("data-min")) || 5;
        showToast("同步频率已设为每 " + state.autoSyncIntervalMin + " 分钟");
        render();
        break;
      case "toggle-sync-foreground":
        state.syncOnForeground = !state.syncOnForeground;
        showToast(
          state.syncOnForeground
            ? "已开启：打开或回到前台时立即同步一次"
            : "已关闭：回到前台时不自动触发"
        );
        render();
        break;
      case "set-download-mode":
        var dlMode =
          actEl.getAttribute("data-mode") === "idle-prefetch" ? "idle-prefetch" : "on-demand";
        state.resourceDownloadMode = dlMode;
        showToast(
          dlMode === "idle-prefetch"
            ? "已切换为「闲时预同步」（受本地缓存上限保护）"
            : "已切换为「按需加载」（打开笔记与附件时自动下载）"
        );
        render();
        break;
      case "set-att-preview":
        state.attachmentPreviewState =
          actEl.getAttribute("data-preview") === "offline" ? "offline" : "loading";
        render();
        break;
      case "open-sync-server-plugin":
        if (state.platform === "desktop") {
          state.pluginFromSync = true;
          state.pluginFromScene = state.desktopScene;
          state.pluginFromSubstate = state.desktopSubstate;
          state.desktopScene = "plugin-sync-server";
          state.desktopSubstate = state.realtimeConfigured ? "connected" : "unconfigured";
          state.pluginDetailTab = "settings";
          if (!state.realtimeConfigured) applyPluginSubstate("unconfigured");
        } else {
          state.mobileScene = "m-provider-sync-server";
          state.mobileSubstate = state.realtimeConfigured ? "connected" : "unconfigured";
          if (!state.realtimeConfigured) applyPluginSubstate("unconfigured");
          state.mobileSheet = null;
        }
        render();
        break;
      case "back-to-sync-settings":
        state.desktopScene = state.pluginFromScene || "onboarding";
        state.desktopSubstate = state.pluginFromSubstate || "ready";
        if (
          state.desktopScene === "onboarding" &&
          state.desktopSubstate === "unconfigured" &&
          state.realtimeProviderActive
        ) {
          state.desktopSubstate = "ready";
        }
        render();
        break;
      case "select-provider":
        var provId = actEl.getAttribute("data-provider");
        state.realtimeProviderActive = provId === "self-hosted-realtime";
        showToast(
          state.realtimeProviderActive
            ? "已切换同步服务：实时同步服务（支持实时推送）"
            : "已切换同步服务：WebDAV 存储"
        );
        render();
        break;
      case "switch-plugin-tab":
        state.pluginDetailTab = actEl.getAttribute("data-tab") || "settings";
        render();
        break;
      case "toggle-plugin-enabled":
        state.pluginEnabled = !state.pluginEnabled;
        showToast(
          state.pluginEnabled ? "已启用「实时同步服务」插件" : "已停用「实时同步服务」插件"
        );
        render();
        break;
      case "toggle-plugin-secret":
        state.pluginSecretVisible = !state.pluginSecretVisible;
        render();
        break;
      case "toggle-proxy-help":
        state.pluginProxyHelpOpen = !state.pluginProxyHelpOpen;
        render();
        break;
      case "copy-proxy-snippet":
        copyText(
          'proxy_http_version 1.1;\nproxy_set_header Upgrade $http_upgrade;\nproxy_set_header Connection "upgrade";',
          "已复制反向代理 WebSocket 配置片段"
        );
        break;
      case "copy-docker-snippet":
        copyText(
          'docker run -d --name tau-sync-server -p 8787:8787 -v tau-sync-data:/data -e TAU_SYNC_TOKENS="default:<token>" ghcr.io/tau-app/tau-sync-server:latest',
          "已复制 Docker 启动命令"
        );
        break;
      case "fill-sync-server-sample":
        state.realtimeServerUrl = "https://sync.example.com";
        state.realtimeToken = "tau_rt_8f92c1e4a7b0f319";
        state.realtimeNamespace = "default";
        showToast("已填入示例连接信息，点击「保存并测试」");
        render();
        break;
      case "reset-plugin-form":
        state.realtimeServerUrl = state.realtimeSavedUrl;
        state.realtimeToken = state.realtimeSavedToken;
        state.realtimeNamespace = state.realtimeSavedNamespace;
        if (
          state.platform === "desktop" &&
          state.desktopScene === "plugin-sync-server" &&
          state.desktopSubstate === "dirty"
        ) {
          state.desktopSubstate = "connected";
        }
        showToast("已恢复上次保存的配置");
        render();
        break;
      case "save-test-plugin-form":
        var urlTrim = state.realtimeServerUrl.trim();
        var tokTrim = state.realtimeToken.trim();
        if (!urlTrim || !tokTrim) {
          showToast("请先填写服务器地址与访问令牌");
          break;
        }
        state.realtimeSavedUrl = urlTrim;
        state.realtimeSavedToken = tokTrim;
        state.realtimeSavedNamespace = state.realtimeNamespace.trim() || "default";
        state.realtimeNamespace = state.realtimeSavedNamespace;
        state.realtimeConfigured = true;
        if (/invalid/i.test(tokTrim)) {
          state.pluginCheckState = "auth-error";
          if (state.platform === "desktop") state.desktopSubstate = "auth-error";
          else state.mobileSubstate = "auth-error";
          showToast("已保存，但连接测试失败（HTTP 401）");
        } else {
          state.pluginCheckState = "connected";
          if (state.platform === "desktop") state.desktopSubstate = "connected";
          else state.mobileSubstate = "connected";
          showToast("连接正常 · HTTPS 与实时推送（WSS）已就绪");
        }
        render();
        break;
      case "activate-sync-server":
        state.realtimeConfigured = true;
        state.realtimeProviderActive = true;
        showToast("已将「实时同步服务」设为当前同步服务");
        render();
        break;
      case "toggle-auto-gc":
        state.autoGcEnabled = !state.autoGcEnabled;
        showToast(state.autoGcEnabled ? "已开启后台自动整理云端冗余" : "已关闭后台自动整理");
        render();
        break;
      case "toggle-manual-gc":
        state.autoGcManualOpen = !state.autoGcManualOpen;
        if (
          state.desktopScene === "cloud-gc" &&
          state.desktopSubstate === "manual-dryrun" &&
          !state.autoGcManualOpen
        ) {
          state.desktopSubstate = "auto-idle";
        }
        render();
        break;
      case "jump-scene":
        state.desktopScene = actEl.getAttribute("data-scene");
        state.desktopSubstate = actEl.getAttribute("data-sub");
        state.desktopTab = "sync";
        closeDesktopModal();
        render();
        break;
      case "jump-mobile":
        state.mobileScene = actEl.getAttribute("data-scene");
        state.mobileSubstate = actEl.getAttribute("data-sub");
        state.mobileSheet = null;
        render();
        break;
      case "mobile-back":
        state.mobileScene = "m-home";
        state.mobileSubstate = "incremental-home";
        state.mobileSheet = null;
        render();
        break;
      case "copy-pairing":
        copyText(NS.PAIRING_SAMPLE, "已复制本机配对信息");
        break;
      case "toggle-qr":
        state.showQrInPairing = !state.showQrInPairing;
        render();
        break;
      case "toggle-plugin-consent":
        state.legacyPluginConsent = !state.legacyPluginConsent;
        render();
        break;
      case "refresh-legacy-plugins":
        state.legacyPluginsRefreshed = !state.legacyPluginsRefreshed;
        showToast(
          state.legacyPluginsRefreshed
            ? "刷新检查完成：2 个旧插件已适配"
            : "已恢复为未适配拦截态便于预览"
        );
        render();
        break;
      case "fill-pair-sample":
        state.pairFormCode = NS.PAIRING_SAMPLE;
        showToast("已填入示例配对码");
        render();
        break;
      case "toggle-retained-mode":
        state.pairRetainedMode = state.pairRetainedMode === "resume" ? "rewrite" : "resume";
        render();
        break;
      case "daily-error-type":
        state.dailyErrorType = actEl.getAttribute("data-err");
        render();
        break;
      case "toggle-constraint-detail":
        state.constraintDetailOpen = !state.constraintDetailOpen;
        render();
        break;
      case "copy-diagnostics":
        copyText(JSON.stringify(NS.DIAGNOSTICS_SUMMARY, null, 2), "已复制诊断摘要（零隐私脱敏）");
        break;
      case "toggle-diag-preview":
        state.diagnosticsExpanded = !state.diagnosticsExpanded;
        render();
        break;
      case "open-remove-device":
        activeModal = { kind: "remove-device", actor: actEl.getAttribute("data-actor") };
        renderDesktopModal();
        break;
      case "stop-ow-resource":
        state.overwriteResourceStopped = true;
        showToast("已仅停止资源传输；数据库同步结果已保留");
        render();
        break;
      case "resume-ow-resource":
        state.overwriteResourceStopped = false;
        showToast("已继续同步剩余资源文件");
        render();
        break;
      case "open-large-modal":
        activeModal = { kind: "large-files" };
        renderDesktopModal();
        break;
      case "open-pull-modal":
        activeModal = { kind: "pull" };
        renderDesktopModal();
        break;
      case "open-force-upload-modal":
        activeModal = { kind: "force-upload" };
        renderDesktopModal();
        break;
      case "toggle-launch-check":
        state.launchCheck = !state.launchCheck;
        showToast(state.launchCheck ? "已开启启动时静默检查" : "已关闭启动时静默检查");
        render();
        break;
      case "set-threshold":
        state.largeThresholdMB = Number(actEl.getAttribute("data-val"));
        showToast(
          state.largeThresholdMB
            ? "单文件提醒阈值已设为 " + state.largeThresholdMB + " MB"
            : "已设为不限大文件大小"
        );
        render();
        break;
      case "restore-excluded":
        var fname = actEl.getAttribute("data-name");
        state.excludedFiles = state.excludedFiles.filter(function (f) {
          return f.name !== fname;
        });
        showToast("已恢复同步：" + fname);
        render();
        break;
      case "toggle-ow-details":
        state.overwriteDetailsOpen = !state.overwriteDetailsOpen;
        render();
        break;
      case "toggle-large-file":
        var idx = Number(actEl.getAttribute("data-idx"));
        if (state.largeFileCandidates[idx]) {
          state.largeFileCandidates[idx].checked = !state.largeFileCandidates[idx].checked;
          if (state.platform === "desktop") renderDesktopModal();
          else render();
        }
        break;
      case "toggle-large-remember":
        state.largeRememberSkipped = !state.largeRememberSkipped;
        if (state.platform === "desktop") renderDesktopModal();
        else render();
        break;
      case "open-mobile-sheet":
        state.mobileSheet = { kind: actEl.getAttribute("data-sheet") };
        render();
        break;
      case "open-mobile-remove":
        state.mobileSheet = { kind: "remove-device", actor: actEl.getAttribute("data-actor") };
        render();
        break;
      case "confirm-mobile-remove":
        var mActor = actEl.getAttribute("data-actor");
        state.devices = state.devices.map(function (d) {
          return d.actor === mActor ? Object.assign({}, d, { state: "retired" }) : d;
        });
        state.mobileSheet = null;
        showToast("已移除设备；重连后自动新身份保留离线修改");
        render();
        break;
      case "mobile-cancel-gc":
        state.mobileGcCancelled = true;
        showToast("已暂缓本次自动整理，下次空闲时会自动继续");
        render();
        break;
      case "open-mobile-large":
        state.mobileSheet = { kind: "large-files" };
        render();
        break;
      case "submit-mobile-large":
        var cnt = state.largeFileCandidates.filter(function (f) {
          return f.checked;
        }).length;
        state.mobileSheet = null;
        showToast(
          cnt ? "开始上传（含 " + cnt + " 个大文件）" : "已跳过大文件，正在同步数据库与常规附件"
        );
        render();
        break;
      case "open-mobile-overwrite":
        state.mobileSheet = {
          kind: "overwrite-confirm",
          dir: actEl.getAttribute("data-dir") || "upload",
        };
        render();
        break;
      case "close-mobile-sheet":
        cancelHold();
        state.mobileSheet = null;
        render();
        break;
      case "sheet-backdrop-close":
        if (target === actEl) {
          cancelHold();
          state.mobileSheet = null;
          render();
        }
        break;
      case "fill-mobile-pair":
      case "mock-qr-scanned":
        state.mobilePairCode = NS.PAIRING_SAMPLE;
        state.mobileSheet = null;
        showToast("已填入配对信息，点击「添加资料库」继续");
        render();
        break;
      case "toast-download":
        showToast("原资料库已自动备份，正在下载云端 v45…");
        break;
      case "toast-sync-now":
        showToast("已是最新，已完成核验与资源同步");
        break;
    }
  });

  // 表单输入绑定
  document.addEventListener("input", function (e) {
    var bind = e.target && e.target.getAttribute && e.target.getAttribute("data-bind");
    if (!bind) return;
    state[bind] = e.target.value;
    if (bind === "realtimeServerUrl" || bind === "realtimeToken" || bind === "realtimeNamespace") {
      var selStart = e.target.selectionStart;
      var selEnd = e.target.selectionEnd;
      render();
      var nextInput = dom.stageRoot.querySelector('[data-bind="' + bind + '"]');
      if (nextInput) {
        nextInput.focus();
        try {
          if (typeof selStart === "number") nextInput.setSelectionRange(selStart, selEnd);
        } catch (_err) {
          // 忽略不支持光标选区的输入框类型
        }
      }
      return;
    }
    // 更新提交按钮可用态而不破坏当前输入框焦点
    var btn = dom.stageRoot.querySelector(
      'button[data-action="jump-scene"][data-sub="pair-downloading"], button[data-action="jump-mobile"][data-sub="progress"]'
    );
    if (btn) {
      if (state.platform === "desktop") {
        btn.disabled = !(state.pairFormName.trim() && state.pairFormCode.trim());
      } else {
        btn.disabled = !state.mobilePairCode.trim();
      }
    }
  });

  // 顶部按钮与关闭事件
  dom.themeToggle.addEventListener("click", function () {
    state.themeMode = state.themeMode === "light" ? "dark" : "light";
    render();
  });

  dom.resetBtn.addEventListener("click", function () {
    var keepPlat = state.platform;
    var keepTheme = state.themeMode;
    var keepDtScene = state.desktopScene;
    var keepDtSub = state.desktopSubstate;
    var keepMbScene = state.mobileScene;
    var keepMbSub = state.mobileSubstate;
    state = NS.createInitialState();
    state.platform = keepPlat;
    state.themeMode = keepTheme;
    state.desktopScene = keepDtScene;
    state.desktopSubstate = keepDtSub;
    state.mobileScene = keepMbScene;
    state.mobileSubstate = keepMbSub;
    if (keepPlat === "desktop" && keepDtScene === "plugin-sync-server") {
      applyPluginSubstate(keepDtSub);
    } else if (keepPlat === "mobile" && keepMbScene === "m-provider-sync-server") {
      applyPluginSubstate(keepMbSub);
    }
    activeModal = null;
    closeHelpPopover();
    showToast("已重置当前演示数据");
    render();
  });

  dom.helpPopoverClose.addEventListener("click", closeHelpPopover);
  dom.modalClose.addEventListener("click", closeDesktopModal);
  dom.modalBackdrop.addEventListener("click", function (e) {
    if (e.target === dom.modalBackdrop) closeDesktopModal();
  });

  document.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      if (
        (state.platform === "desktop" && state.desktopScene === "plugin-sync-server") ||
        (state.platform === "mobile" && state.mobileScene === "m-provider-sync-server")
      ) {
        e.preventDefault();
        var saveBtn = dom.stageRoot.querySelector('[data-action="save-test-plugin-form"]');
        if (saveBtn && !saveBtn.disabled) saveBtn.click();
        return;
      }
    }
    if (e.key === "Escape") {
      if (!dom.helpPopover.classList.contains("hidden")) {
        closeHelpPopover();
      } else if (activeModal) {
        closeDesktopModal();
      } else if (state.mobileSheet) {
        cancelHold();
        state.mobileSheet = null;
        render();
      }
    }
  });

  render();
})(window);
