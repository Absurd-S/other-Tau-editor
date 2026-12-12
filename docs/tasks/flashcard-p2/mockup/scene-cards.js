/* ── Scene 3: 真实复习纸面下的分组 Cloze / 双向卡 / TTS ── */
(function () {
  function renderBlank(text, group, st) {
    const isActive = st.clozeMode === "single" || st.activeClozeGroup === group;
    if (!isActive) return `<strong style="color:var(--tau-ink-1)">${text}</strong>`;
    if (st.clozeFlipped) {
      return `<span class="cloze-slot" style="background:var(--tau-ok-soft);color:var(--tau-ok);border-bottom-color:var(--tau-ok)">✓ ${text}</span>`;
    }
    return `<span class="cloze-slot">[ c${group} · 空格揭晓 ]</span>`;
  }

  window.renderSceneCloze = function (st) {
    const isCloze = st.cardLabTab === "cloze";
    const ttsBtn = `
      <button type="button" class="tts-pill ${st.ttsPlaying ? "on" : ""}" data-act="tts-toggle">
        <span class="tts-wave ${st.ttsPlaying ? "playing" : ""}"><i style="height:5px"></i><i style="height:11px"></i><i style="height:7px"></i></span>
        <span>${st.ttsPlaying ? "朗读中" : "朗读"}</span>
        <span class="kbd">R</span>
      </button>`;

    return `
      <div class="win">
        ${window.P2_RAIL("flashcards")}
        <div class="workspace">
          <div class="topbar">
            <span class="topbar-title">闪卡复习 <span class="topbar-sub">/ ${isCloze ? "分组 Cloze（同源自动搁置）" : "双向卡（正反独立排期）"}</span></span>
            <span class="sp"></span>
            <div class="seg">
              <button type="button" class="${isCloze ? "on" : ""}" data-act="lab-tab" data-val="cloze">分组 Cloze</button>
              <button type="button" class="${!isCloze ? "on" : ""}" data-act="lab-tab" data-val="reversible">双向卡</button>
            </div>
          </div>
          <div style="flex:1;min-height:0;display:flex">
            <div class="paper">
              <div class="rev-progress"><i style="width:48%"></i></div>
              <div class="rev-head">
                <button type="button" class="btn btn-sm btn-ghost">✕ 结束</button>
                <span style="font-size:12.5px;color:var(--tau-ink-2);font-weight:500">${isCloze ? "💻 计算机基础 / 内存管理" : "📖 语言学习 / 英语学术表达"}</span>
                <span style="flex:1"></span>
                ${
                  isCloze
                    ? `<div class="seg">
                         <button type="button" class="${st.clozeMode === "grouped" ? "on" : ""}" data-act="cloze-mode" data-val="grouped">按分组拆卡</button>
                         <button type="button" class="${st.clozeMode === "single" ? "on" : ""}" data-act="cloze-mode" data-val="single">全挖兼容</button>
                       </div>`
                    : ""
                }
                ${ttsBtn}
              </div>

              <div class="rev-stage">
                <div class="rev-meta">
                  <span class="badge accent">${isCloze ? (st.clozeMode === "grouped" ? `分组填空 · 子卡 c${st.activeClozeGroup} / 3` : "填空 · 全挖模式") : st.revDirection === "forward" ? "双向 · 正向卡" : "双向 · 反向卡"}</span>
                  ${st.burySiblings ? `<span class="badge warn">其余同源卡今日自动搁置</span>` : ""}
                  <span style="flex:1"></span>
                  <span style="font-size:11.5px;color:var(--tau-ink-3)">${st.ttsEngine === "plugin" ? "Tau 插件 TTS" : "系统语音兜底"} · ${st.ttsRate}</span>
                </div>

                ${
                  isCloze
                    ? `<div class="rev-question" style="font-weight:500;line-height:1.95">
                         在虚拟内存系统中，CPU 发出的虚拟地址先查询
                         ${renderBlank("TLB 快表", 1, st)}；若命中则直接获得
                         ${renderBlank("物理页帧号 PFN", 1, st)}；若未命中则由硬件遍历
                         ${renderBlank("多级页表", 2, st)}，只有页表项有效位为 0 时才陷入内核触发
                         ${renderBlank("缺页中断", 3, st)}。
                       </div>
                       ${
                         st.clozeFlipped
                           ? `<div class="rev-answer">
                                <div style="font-size:11.5px;color:var(--tau-ink-3);margin-bottom:4px;font-weight:600">解析与同源说明</div>
                                <div style="font-size:13.5px;color:var(--tau-ink-2)">本张子卡仅考 c${st.activeClozeGroup}，其余分组作为完整语境呈现；评分后同组其余 2 张子卡自动写入 <code>buriedUntil</code> 至明日切点恢复，避免当天剧透。</div>
                              </div>`
                           : ""
                       }`
                    : `<div class="rev-question">
                         ${st.revDirection === "forward" ? "Idempotency（幂等性）的准确定义是什么？" : "「同一操作重复执行一次与多次，最终状态完全一致」对应的术语是？"}
                       </div>
                       ${
                         st.revFlipped
                           ? `<div class="rev-answer">
                                <div style="font-size:11.5px;color:var(--tau-ink-3);margin-bottom:6px;font-weight:600">参考答案</div>
                                <div>${st.revDirection === "forward" ? "同一操作重复执行一次与执行多次，系统最终状态完全一致（如 HTTP GET / PUT / DELETE）。" : "Idempotency（幂等性）· HTTP PUT requests should be idempotent."}</div>
                              </div>`
                           : ""
                       }`
                }
              </div>

              <div class="rev-dock">
                ${
                  (isCloze && st.clozeFlipped) || (!isCloze && st.revFlipped)
                    ? `<div class="rating-grid">
                         <button type="button" class="rate-btn" data-act="toast" data-msg="已评分「忘记」"><kbd>1</kbd><b style="color:var(--tau-danger)">忘记</b><span>10 分钟后</span></button>
                         <button type="button" class="rate-btn" data-act="toast" data-msg="已评分「模糊」"><kbd>2</kbd><b style="color:var(--tau-warn)">模糊</b><span>2 天后</span></button>
                         <button type="button" class="rate-btn rec" data-act="toast" data-msg="已评分「记得」，同源子卡今日已自动搁置"><kbd>3</kbd><b style="color:var(--tau-info)">记得</b><span>9 天后</span></button>
                         <button type="button" class="rate-btn" data-act="toast" data-msg="已评分「轻松」"><kbd>4</kbd><b style="color:var(--tau-ok)">轻松</b><span>21 天后</span></button>
                       </div>`
                    : `<div style="display:flex;justify-content:center">
                         <button type="button" class="btn btn-primary" style="min-width:190px;height:36px" data-act="${isCloze ? "cloze-flip" : "rev-flip"}">显示答案（空格）</button>
                       </div>`
                }
              </div>
            </div>

            <aside class="side-drawer">
              <div class="side-drawer-head">
                <div style="font-size:11px;color:var(--tau-ink-3);font-weight:600">同源子卡与朗读策略</div>
                <div style="font-size:13.5px;font-weight:600;margin-top:2px">${isCloze ? "siblingGroupId · 3 张独立子卡" : "正反双向联卡"}</div>
              </div>
              <div class="side-drawer-body">
                ${
                  isCloze
                    ? [
                        [1, "子卡 c1：TLB 快表 + PFN（同组 2 空）", "今日到期 · 稳定度 6.2 天"],
                        [
                          2,
                          "子卡 c2：多级页表",
                          st.burySiblings
                            ? "今日自动搁置（明日 04:00）"
                            : "今日到期 · 稳定度 4.1 天",
                        ],
                        [
                          3,
                          "子卡 c3：缺页中断",
                          st.burySiblings
                            ? "今日自动搁置（明日 04:00）"
                            : "3 天后到期 · 稳定度 12 天",
                        ],
                      ]
                        .map(
                          ([g, t, sub]) =>
                            `<button type="button" class="ctx-para ${st.activeClozeGroup === g ? "hit" : ""}" style="text-align:left;width:100%" data-act="cloze-group" data-val="${g}">
                              <div style="font-weight:600;color:var(--tau-ink-1);font-size:12.5px">${t}</div>
                              <div style="font-size:11px;color:var(--tau-ink-3);margin-top:2px">${sub}</div>
                            </button>`
                        )
                        .join("")
                    : [
                        ["forward", "正向卡：术语 → 释义", "稳定度 18 天 · 识别记忆"],
                        ["reverse", "反向卡：释义 → 术语", "稳定度 4 天 · 主动回忆独立排期"],
                      ]
                        .map(
                          ([dir, t, sub]) =>
                            `<button type="button" class="ctx-para ${st.revDirection === dir ? "hit" : ""}" style="text-align:left;width:100%" data-act="rev-dir" data-val="${dir}">
                              <div style="font-weight:600;color:var(--tau-ink-1);font-size:12.5px">${t}</div>
                              <div style="font-size:11px;color:var(--tau-ink-3);margin-top:2px">${sub}</div>
                            </button>`
                        )
                        .join("")
                }

                <div style="padding-top:10px;border-top:1px solid var(--tau-line-2);display:flex;flex-direction:column;gap:8px">
                  <span class="field-lbl" style="margin:0">防剧透与语音设置</span>
                  <button type="button" class="chip ${st.burySiblings ? "on" : ""}" data-act="toggle-bury-siblings">${st.burySiblings ? "✓ " : ""}同日自动搁置同源卡</button>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button type="button" class="chip ${st.ttsAutoFront ? "on" : ""}" data-act="tts-auto-front">正面自动读</button>
                    <button type="button" class="chip ${st.ttsAutoBack ? "on" : ""}" data-act="tts-auto-back">翻面自动读</button>
                    <button type="button" class="chip" data-act="tts-engine">${st.ttsEngine === "plugin" ? "插件 TTS" : "系统语音"}</button>
                  </div>
                  <div class="seg" style="align-self:flex-start">
                    ${["0.8x", "1.0x", "1.25x"].map(r => `<button type="button" class="${st.ttsRate === r ? "on" : ""}" data-act="tts-rate" data-val="${r}">${r}</button>`).join("")}
                  </div>
                </div>
              </div>
            </aside>
          </div>
        </div>
      </div>`;
  };
})();
