/* ── Scene 6: 1:1 还原真实移动端（分组 Cloze + TTS + 原处回跳 / AI 去重 BottomSheet / 统计页联动） ── */
(function () {
  window.renderSceneMobile = function (st) {
    return `
      <div class="mobile-showcase">
        <!-- Phone 1: 真实 3D 堆叠纸卡复习（分组 Cloze c1 + TTS + PDF 标注回跳） -->
        <div class="phone">
          <div class="phone-status">
            <span>9:41</span><span class="phone-notch"></span><span>5G 98%</span>
          </div>
          <div class="m-top">
            <div style="display:flex;gap:6px">
              <button type="button" class="m-round-btn" data-act="toast" data-msg="退出复习（已答进度已实时保存）">✕</button>
              <button type="button" class="m-round-btn" data-act="toast" data-msg="撤销上一张评分">↶</button>
            </div>
            <span style="font-size:12.5px;font-weight:800;color:var(--tau-ink-2)" class="tnum">内存管理 3 / 14</span>
            <div style="display:flex;gap:6px">
              <button type="button" class="m-pill-btn ${st.mobTtsPlaying ? "on" : ""}" data-act="mob-tts">
                ${st.mobTtsPlaying ? "■ 朗读中" : "▶ 朗读"}
              </button>
              <button type="button" class="m-round-btn" data-act="toast" data-msg="更多操作：编辑 / 今日搁置 / 手动改期 / 暂停">⋯</button>
            </div>
          </div>
          <div class="m-prog"><i style="width:24%"></i></div>

          <div class="m-deck-wrap">
            <div class="m-ghost-2"></div>
            <div class="m-ghost-1"></div>
            <div class="m-paper-card">
              <div class="m-card-stripe"></div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:12px">
                <span class="badge accent" style="font-weight:800">分组填空 · c1 / 3</span>
                <span class="badge warn" style="font-size:10px;font-weight:700">同源 c2/c3 今日搁置</span>
              </div>

              <div style="font-size:16.5px;line-height:1.85;font-weight:700;color:var(--tau-ink-1);margin-top:4px">
                当 TLB 未命中但页表有效位为 1 时，硬件只需
                ${
                  st.mobClozeRevealed
                    ? `<span class="cloze-slot" style="background:var(--tau-ok-soft);color:var(--tau-ok);border-bottom-color:var(--tau-ok)">✓ 遍历页表并回填 TLB</span>`
                    : `<button type="button" class="cloze-slot" data-act="mob-cloze">[ c1 · 轻点揭晓 ]</button>`
                }，而无需触发 <strong>磁盘缺页中断</strong>。
              </div>

              ${
                st.mobClozeRevealed
                  ? `<div style="margin-top:14px;padding:10px 12px;border-radius:14px;background:var(--tau-bg-hover);font-size:12px;color:var(--tau-ink-2);line-height:1.65">
                       <strong>解析：</strong>仅当有效位为 0 时才陷入 OS 内核执行换页；本卡评分后 c2/c3 今日自动搁置，明日 04:00 恢复。
                     </div>`
                  : `<div style="margin-top:16px;font-size:12px;color:var(--tau-ink-3);font-weight:600">
                       轻点空白处或下方按钮揭晓答案；顶栏可随时点击朗读（支持插件 TTS / 系统语音）。
                     </div>`
              }

              <button type="button" class="m-ref-pill" data-act="toast" data-msg="已跳回 PDF 第 142 页标注 #18">
                <span class="trunc">📎 OSTEP_VirtualMemory.pdf · P142</span>
                <span style="color:var(--tau-accent-text);flex:none">回跳 ›</span>
              </button>
            </div>
          </div>

          <div class="m-rate-dock">
            ${
              st.mobClozeRevealed
                ? `<div style="display:flex;justify-content:space-between;padding:0 2px 8px;font-size:11px;font-weight:800">
                     <span style="color:var(--tau-tag-5)">← 吃力</span>
                     <span style="color:var(--tau-ink-3)">滑动卡片评分</span>
                     <span style="color:var(--tau-tag-2)">还行 →</span>
                   </div>
                   <div class="m-rates-4">
                     <button type="button" class="m-rate-pill" style="background:var(--tau-tag-5)" data-act="toast" data-msg="评分：吃力 · 10 分钟后"><b>吃力</b><small>10 分钟</small></button>
                     <button type="button" class="m-rate-pill" style="background:var(--tau-tag-4)" data-act="toast" data-msg="评分：模糊 · 2 天后"><b>模糊</b><small>2 天</small></button>
                     <button type="button" class="m-rate-pill" style="background:var(--tau-tag-2)" data-act="toast" data-msg="评分：还行 · 9 天后"><b>还行</b><small>9 天</small></button>
                     <button type="button" class="m-rate-pill" style="background:var(--tau-tag-1)" data-act="toast" data-msg="评分：轻松 · 21 天后"><b>轻松</b><small>21 天</small></button>
                   </div>`
                : `<button type="button" class="m-cta" data-act="mob-cloze">显示答案</button>`
            }
          </div>
        </div>

        <!-- Phone 2: 真实半透明遮罩 BottomSheet（AI 制卡去重与合并确认） -->
        <div class="phone">
          <div class="phone-status">
            <span>9:41</span><span class="phone-notch"></span><span>5G 98%</span>
          </div>
          <div class="m-top">
            <span class="m-round-btn">‹</span>
            <span style="font-size:14px;font-weight:800">内存管理</span>
            <span class="m-round-btn">＋</span>
          </div>
          <div style="padding:8px 16px;display:flex;flex-direction:column;gap:10px">
            <div class="m-card" style="background:var(--tau-accent);color:var(--tau-ink-inverse)">
              <div style="font-size:11px;opacity:0.85;font-weight:700">计算机基础 / 内存管理</div>
              <div style="font-size:26px;font-weight:800;margin-top:2px" class="tnum">18 <span style="font-size:12px">张待复习</span></div>
            </div>
            <div class="m-card" style="height:82px;opacity:0.7"></div>
          </div>

          <div class="m-scrim">
            <div class="m-sheet">
              <div class="m-handle"></div>
              <div style="display:flex;align-items:center;justify-content:space-between">
                <strong style="font-size:15px;font-weight:800">AI 制卡去重确认</strong>
                <span class="badge warn" style="font-weight:800">1 张撞题</span>
              </div>
              <div style="font-size:12px;color:var(--tau-ink-2)">已生成 4 张，其中 2 张全新将直接入库；检测到 1 张与已有卡高度相似：</div>

              <div style="padding:12px 14px;border-radius:16px;background:var(--tau-bg-hover);border:1px solid var(--tau-line-2);display:flex;flex-direction:column;gap:6px">
                <div style="display:flex;justify-content:space-between;align-items:center">
                  <span class="badge warn" style="font-size:10.5px">88% 相似 · 卡 #104</span>
                  <span style="font-size:11px;color:var(--tau-ink-3);font-weight:600">稳定度 19.4 天</span>
                </div>
                <div style="font-size:13px;font-weight:700;line-height:1.5">TLB 缺失的完整处理流程是什么？</div>
                <div style="font-size:11.5px;color:var(--tau-ink-2);line-height:1.55">新卡补齐了「有效位=0 陷入缺页异常」分支，推荐合并到原卡并保留已有复习进度。</div>
              </div>

              <div style="display:flex;flex-direction:column;gap:7px">
                ${[
                  ["merge", "合并补充到原卡（保留 FSRS 进度）", "推荐"],
                  ["skip", "跳过这张，保持原卡不变", ""],
                  ["add", "仍作为一张新卡加入卡组", ""],
                ]
                  .map(
                    ([k, lbl, tag]) => `
                    <button type="button" data-act="mob-dedup" data-val="${k}" style="padding:11px 13px;border-radius:14px;text-align:left;font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:space-between;background:${st.mobDedupMode === k ? "var(--tau-accent-soft)" : "var(--tau-bg-surface)"};border:1px solid ${st.mobDedupMode === k ? "transparent" : "var(--tau-line-1)"};color:${st.mobDedupMode === k ? "var(--tau-accent-text)" : "var(--tau-ink-1)"}">
                      <span>${lbl}</span>
                      ${tag ? `<span class="badge accent" style="font-size:10px">${tag}</span>` : st.mobDedupMode === k ? `<span>✓</span>` : ""}
                    </button>`
                  )
                  .join("")}
              </div>

              <button type="button" class="m-cta" style="margin-top:4px" data-act="toast" data-msg="移动端已按「${st.mobDedupMode === "merge" ? "合并保进度" : st.mobDedupMode === "skip" ? "跳过" : "新增"}」写入卡组">确认写入（新增 2 · ${st.mobDedupMode === "merge" ? "合并 1" : st.mobDedupMode === "skip" ? "跳过 1" : "新增 1"}）</button>
            </div>
          </div>
        </div>

        <!-- Phone 3: 真实 FlashcardStatsPage（无硬边框暖纸卡片 + AI 诊断联动） -->
        <div class="phone">
          <div class="phone-status">
            <span>9:41</span><span class="phone-notch"></span><span>5G 98%</span>
          </div>
          <div class="m-top">
            <span class="m-round-btn">‹</span>
            <span style="font-size:14.5px;font-weight:800">复习统计</span>
            <span style="width:32px"></span>
          </div>
          <div style="flex:1;overflow-y:auto;padding:8px 16px 18px;display:flex;flex-direction:column;gap:12px">
            <div class="m-card">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <span style="font-size:13px;font-weight:800">真实保留率</span>
                <span class="badge warn" style="font-weight:800">低于目标 -14%</span>
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px">
                <div style="padding:12px;border-radius:16px;background:var(--tau-bg-hover)">
                  <div style="font-size:11px;color:var(--tau-ink-3);font-weight:700">幼年卡 &lt;21d</div>
                  <div style="font-size:23px;font-weight:800;margin-top:2px" class="tnum">85%</div>
                </div>
                <div style="padding:12px;border-radius:16px;background:var(--tau-bg-hover)">
                  <div style="font-size:11px;color:var(--tau-ink-3);font-weight:700">成熟卡 ≥21d</div>
                  <div style="font-size:23px;font-weight:800;color:var(--tau-warn);margin-top:2px" class="tnum">76%</div>
                </div>
              </div>
            </div>

            <div class="m-card" style="display:flex;flex-direction:column;gap:10px">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <span style="font-size:13px;font-weight:800">🔥 易忘卡诊断（水蛭）</span>
                <span class="badge danger" style="font-weight:800">4 张</span>
              </div>
              <div style="display:flex;flex-direction:column;gap:7px">
                <div style="padding:10px 12px;border-radius:14px;background:var(--tau-bg-hover);display:flex;justify-content:space-between;align-items:center;gap:8px">
                  <span class="trunc" style="font-size:12.5px;font-weight:700">TLB 缺失与缺页中断完整流程</span>
                  <span style="font-size:11px;color:var(--tau-danger);font-weight:800;flex:none">忘 11 次</span>
                </div>
                <div style="padding:10px 12px;border-radius:14px;background:var(--tau-bg-hover);display:flex;justify-content:space-between;align-items:center;gap:8px">
                  <span class="trunc" style="font-size:12.5px;font-weight:700">自旋锁在单核与多核下的开销差异</span>
                  <span style="font-size:11px;color:var(--tau-warn);font-weight:800;flex:none">忘 9 次</span>
                </div>
              </div>
              <div style="display:flex;gap:8px;margin-top:2px">
                <button type="button" style="flex:1;padding:11px 10px;border-radius:14px;background:var(--tau-accent);color:var(--tau-ink-inverse);font-size:12.5px;font-weight:800" data-act="toast" data-msg="已唤起移动端 AI 助手并调 flashcard_query(diagnosis)">✦ AI 薄弱诊断</button>
                <button type="button" style="padding:11px 12px;border-radius:14px;background:var(--tau-accent-soft);color:var(--tau-accent-text);font-size:12.5px;font-weight:800" data-act="toast" data-msg="已发起 4 张水蛭卡专练">专攻 4 张</button>
              </div>
            </div>

            <div class="m-card" style="padding:12px 14px">
              <div style="font-size:11.5px;color:var(--tau-ink-2);line-height:1.6">
                <strong>平台分层：</strong>移动端专注分组 Cloze / 双向卡复习、TTS 朗读、PDF 标注回跳、AI 去重与薄弱诊断；编辑器与伴读划词仅在桌面端渲染。
              </div>
            </div>
          </div>
        </div>
      </div>`;
  };
})();
