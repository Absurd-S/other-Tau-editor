/* ── Scene 4: AI 制卡可控化与去重 & Scene 5: 停靠式 AI 薄弱点诊断（三工具单一职责） ── */
(function () {
  window.renderSceneAiGen = function (st) {
    const addCount = st.aiCandidates.filter(c => c.resolution === "add").length;
    const mergeCount = st.aiCandidates.filter(c => c.resolution === "merge").length;
    const skipCount = st.aiCandidates.filter(c => c.resolution === "skip").length;

    const cardsHtml = st.aiCandidates
      .map(c => {
        const isDup = st.aiDedupOn && (c.status === "similar" || c.status === "duplicate");
        const statusBadge = !st.aiDedupOn
          ? `<span class="badge">去重已关闭</span>`
          : c.status === "new"
            ? `<span class="badge ok">✓ 全新知识点 · 相似度 ${c.similarity}%</span>`
            : c.status === "similar"
              ? `<span class="badge warn">⚠ 高度相似 ${c.similarity}% · 撞题卡 #${c.existingCard.id}</span>`
              : `<span class="badge danger">🔁 高度重复 ${c.similarity}% · 撞题卡 #${c.existingCard.id}</span>`;

        const diffHtml =
          isDup && c.expanded && c.existingCard
            ? `<div class="dup-diff">
                 <div>
                   <h5>已有卡 #${c.existingCard.id}（${c.existingCard.stability}）</h5>
                   <div style="font-weight:600;margin-bottom:4px">${c.existingCard.prompt}</div>
                   <div style="color:var(--tau-ink-2)">${c.existingCard.answer}</div>
                 </div>
                 <div>
                   <h5>本次 AI 新生成候选</h5>
                   <div style="font-weight:600;margin-bottom:4px">${c.prompt}</div>
                   <div style="color:var(--tau-ink-2)">${c.answer || ""}</div>
                 </div>
               </div>`
            : "";

        const actionBar = isDup
          ? `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
               <button type="button" class="chip ${c.resolution === "skip" ? "on" : ""}" data-act="ai-res" data-id="${c.id}" data-val="skip">跳过（保持原卡）</button>
               <button type="button" class="chip ${c.resolution === "merge" ? "on" : ""}" data-act="ai-res" data-id="${c.id}" data-val="merge">合并补充到原卡（保 FSRS 进度）</button>
               <button type="button" class="chip ${c.resolution === "add" ? "on" : ""}" data-act="ai-res" data-id="${c.id}" data-val="add">仍作新卡加入</button>
               <button type="button" class="btn btn-sm btn-ghost" style="margin-left:auto" data-act="ai-toggle-diff" data-id="${c.id}">${c.expanded ? "收起对比" : "展开对比原卡"}</button>
             </div>`
          : `<div style="display:flex;align-items:center;justify-content:space-between">
               <span style="font-size:11.5px;color:var(--tau-ink-3)">原文依据：${c.source}</span>
               <button type="button" class="chip ${c.resolution === "add" ? "on" : ""}" data-act="ai-res" data-id="${c.id}" data-val="${c.resolution === "add" ? "skip" : "add"}">
                 ${c.resolution === "add" ? "✓ 已选中入库" : "已取消"}
               </button>
             </div>`;

        return `
          <div class="cand-row ${isDup ? "is-dup" : ""} ${c.resolution === "skip" ? "skipped" : ""}">
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
              <span class="badge info">${c.type}</span>
              ${statusBadge}
              ${c.resolution === "merge" ? `<span class="badge ok">已选：合并并保留记忆进度</span>` : ""}
              <span style="margin-left:auto;font-size:11px;color:var(--tau-ink-3)">${c.source}</span>
            </div>
            <div style="font-size:13.5px;font-weight:600;line-height:1.6">${c.prompt}</div>
            ${c.answer ? `<div style="font-size:12.5px;color:var(--tau-ink-2);line-height:1.6">答：${c.answer}</div>` : ""}
            ${diffHtml}
            ${actionBar}
          </div>`;
      })
      .join("");

    return `
      <div class="win">
        ${window.P2_RAIL("cards")}
        <div class="dialog-stage">
          <div class="tau-dialog" role="dialog" aria-label="AI 制卡可控与去重弹窗">
            <div class="tau-dialog-head">
              <div>
                <div style="font-size:15px;font-weight:600;display:flex;align-items:center;gap:7px">
                  <span style="color:var(--tau-accent)">✦</span> AI 生成闪卡 · 可控与去重
                  <span class="badge">来源：《虚拟内存核心笔记》</span>
                </div>
                <div style="font-size:11.5px;color:var(--tau-ink-3);margin-top:2px">自动比对目标卡组及子树已有闪卡，防重复且支持合并更新保留 FSRS 进度</div>
              </div>
              <div style="width:230px">${window.P2_DECK_SELECT("aiDeck", st.aiDeckId)}</div>
            </div>

            <div class="tau-dialog-controls">
              <div class="seg">
                <button type="button" class="${st.aiGranularity === "concise" ? "on" : ""}" data-act="ai-gran" data-val="concise">精简 3–5</button>
                <button type="button" class="${st.aiGranularity === "standard" ? "on" : ""}" data-act="ai-gran" data-val="standard">标准 6–10</button>
                <button type="button" class="${st.aiGranularity === "deep" ? "on" : ""}" data-act="ai-gran" data-val="deep">深度 10+</button>
              </div>
              <div style="display:flex;gap:5px;flex-wrap:wrap">
                ${[
                  ["qa", "问答"],
                  ["cloze", "分组填空"],
                  ["reversible", "双向"],
                  ["boolean", "判断"],
                ]
                  .map(
                    ([k, lbl]) =>
                      `<button type="button" class="chip ${st.aiTypes.includes(k) ? "on" : ""}" data-act="ai-type-toggle" data-val="${k}">${lbl}</button>`
                  )
                  .join("")}
              </div>
              <div style="display:flex;gap:5px;margin-left:auto">
                <button type="button" class="chip ${st.aiDedupOn ? "on" : ""}" data-act="ai-dedup-toggle">${st.aiDedupOn ? "✓ " : ""}智能去重</button>
                <button type="button" class="btn btn-sm btn-secondary" data-act="ai-keep-new">一键只留全新</button>
                <button type="button" class="btn btn-sm btn-soft" data-act="toast" data-msg="已按新参数重新生成">重新生成</button>
              </div>
            </div>

            <div class="tau-dialog-body">${cardsHtml}</div>

            <div class="tau-dialog-foot">
              <span style="font-size:12px;color:var(--tau-ink-2)">
                本次变更：<strong>新增 ${addCount} 张</strong> · <strong>合并更新 ${mergeCount} 张（保 FSRS）</strong> · 跳过 ${skipCount} 张
              </span>
              <div style="display:flex;gap:8px">
                <button type="button" class="btn btn-secondary" data-act="toast" data-msg="已取消">取消</button>
                <button type="button" class="btn btn-primary" data-act="toast" data-msg="已写入：新增 ${addCount} 张，合并补充 ${mergeCount} 张（原卡记忆进度完好）">确认写入卡组</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;
  };

  window.renderSceneAiDiag = function (st) {
    const splitApplied = st.diagManageStatus === "applied";
    const totalDue = splitApplied ? 44 : 42;
    const csDue = splitApplied ? 30 : 28;
    const memDue = splitApplied ? 20 : 18;
    const leechCount = splitApplied ? 3 : 4;
    return `
      <div class="win">
        ${window.P2_RAIL("flashcards")}
        <div class="workspace">
          <div class="topbar">
            <span class="topbar-title">闪卡复习</span>
            <span class="sp"></span>
            <button type="button" class="btn btn-sm btn-ghost">概况</button>
            <button type="button" class="btn btn-sm btn-ghost">复习计划</button>
            <button type="button" class="btn btn-sm btn-soft">✦ 让 AI 诊断薄弱点</button>
            <button type="button" class="btn btn-sm btn-primary">＋ 新建闪卡</button>
          </div>
          <div class="pills">
            <button type="button" class="pill on">今日总览 <span class="cnt tnum">${totalDue}</span></button>
            <button type="button" class="pill">💻 计算机基础 <span class="cnt tnum">${csDue}</span></button>
            <button type="button" class="pill">📖 语言学习 <span class="cnt tnum">14</span></button>
          </div>

          <div style="flex:1;min-height:0;display:flex">
            <div class="paper" style="padding:20px 22px;overflow-y:auto;gap:14px">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
                <div>
                  <div style="font-size:21px;font-weight:700;letter-spacing:-0.015em" class="tnum">今天计划复习 ${totalDue} 张</div>
                  <div style="font-size:12px;color:var(--tau-ink-2);margin-top:2px">近 30 天成熟卡真实保留率 76%（低于目标 90% -14%）· ${leechCount} 张水蛭卡</div>
                </div>
                <div style="display:flex;gap:8px">
                  <button type="button" class="btn btn-secondary" data-act="diag-drill">自定义学习</button>
                  <button type="button" class="btn btn-primary" data-act="toast" data-msg="开始今日计划复习（${totalDue} 张）">开始复习</button>
                </div>
              </div>

              <div>
                <div style="font-size:11.5px;color:var(--tau-ink-3);padding:4px 10px 6px">卡组树 · 今日计划与掌握构成</div>
                <div class="tree-row">
                  <div><strong style="font-size:13.5px">▾ 💻 计算机基础</strong> <span style="font-size:11.5px;color:var(--tau-ink-3);margin-left:6px">2 个子组 · ${leechCount} 张水蛭</span></div>
                  <div class="mix-bar"><i style="width:52%;background:var(--tau-ok)"></i><i style="width:26%;background:var(--tau-warn)"></i><i style="width:22%;background:var(--tau-info)"></i></div>
                  <div class="tnum" style="text-align:right;font-weight:600;color:var(--tau-accent-text)">${csDue} 张</div>
                </div>
                <div class="tree-row" style="padding-left:30px">
                  <div><span style="font-size:13px;font-weight:500">操作系统 / 内存管理</span> <span class="badge danger" style="margin-left:6px">保留率 64%</span></div>
                  <div class="mix-bar"><i style="width:40%;background:var(--tau-ok)"></i><i style="width:38%;background:var(--tau-warn)"></i><i style="width:22%;background:var(--tau-info)"></i></div>
                  <div class="tnum" style="text-align:right;font-weight:600">${memDue} 张</div>
                </div>
                <div class="tree-row" style="padding-left:30px">
                  <div><span style="font-size:13px;font-weight:500">操作系统 / 进程同步</span> <span class="badge warn" style="margin-left:6px">保留率 78%</span></div>
                  <div class="mix-bar"><i style="width:62%;background:var(--tau-ok)"></i><i style="width:20%;background:var(--tau-warn)"></i><i style="width:18%;background:var(--tau-info)"></i></div>
                  <div class="tnum" style="text-align:right;font-weight:600">10 张</div>
                </div>
                <div class="tree-row">
                  <div><strong style="font-size:13.5px">📖 语言学习 / 英语学术表达</strong></div>
                  <div class="mix-bar"><i style="width:74%;background:var(--tau-ok)"></i><i style="width:12%;background:var(--tau-warn)"></i><i style="width:14%;background:var(--tau-info)"></i></div>
                  <div class="tnum" style="text-align:right;font-weight:600">14 张</div>
                </div>
              </div>
            </div>

            <aside class="dock-chat">
              <div class="chat-head">
                <span style="font-size:13px;font-weight:600;color:var(--tau-ink-1)">计算机基础薄弱点诊断 <span style="color:var(--tau-ink-3);font-size:10px">▾</span></span>
                <button type="button" class="btn btn-sm btn-ghost" title="新建对话">✎</button>
              </div>
              <div class="chat-body">
                <div style="align-self:flex-end;background:var(--tau-bg-hover);color:var(--tau-ink-1);padding:8px 12px;border-radius:12px;font-size:12.5px">
                  诊断「计算机基础」近 30 天的薄弱点，给出巩固建议。
                </div>

                <!-- 1. 真实 FoldRow：无底无框淡墨折叠行 -->
                <div>
                  <button type="button" class="fold-row ${st.diagToolsExpanded ? "open" : ""}" data-act="diag-toggle-tools">
                    <span class="ok">✓</span>
                    <span>查询闪卡诊断数据</span>
                    <span class="meta">· 0.3 秒</span>
                    <span class="chev">›</span>
                  </button>
                  ${
                    st.diagToolsExpanded
                      ? `<div class="fold-body">
                           <div>近 30 天成熟保留率 76%（目标 90%），共 4 张易忘卡、8 张近期错题</div>
                           <div>检索笔记命中：《虚拟内存核心笔记》块 #4</div>
                         </div>`
                      : ""
                  }
                </div>

                <!-- 2. 正文 Markdown 诊断（主角）+ 可点击文档引用 -->
                <div style="font-size:13px;line-height:1.75;color:var(--tau-ink-1)">
                  主要失分集中在<strong>虚拟内存</strong>（成熟保留率 64%，占近 14 天错题 58%）：
                  <div style="margin-top:5px;color:var(--tau-ink-2)">
                    • <strong>TLB 缺失与缺页中断流程</strong>累计遗忘 11 次，单卡塞了 4 个考点，建议拆成 3 张小卡；对应原文在
                    <button type="button" class="doc-ref-pill" data-act="toast" data-msg="已直达《虚拟内存核心笔记》块 #4">虚拟内存核心笔记 · #4</button>
                  </div>
                </div>

                <!-- 3. 对齐 ProductCard：极简横向行动卡（图标 + 标题/一行副标题 + 次级按钮） -->
                <div class="tool-card">
                  <div class="tool-product">
                    <span class="tool-icon-box">⚡</span>
                    <div style="min-width:0;flex:1">
                      <div class="trunc" style="font-size:13px;font-weight:600;color:var(--tau-ink-1)">虚拟内存高频错题专练</div>
                      <div class="trunc" style="font-size:11.5px;color:var(--tau-ink-3);margin-top:1px">专项练习 · 8 张 · 不改排期</div>
                    </div>
                    <button type="button" class="btn btn-sm btn-secondary" data-act="diag-drill">开始练习</button>
                  </div>
                </div>

                <!-- 4. 对齐 TodoOperationRenderer：跟进拆卡后的干净操作卡 -->
                ${
                  st.diagManageStatus === "idle"
                    ? `<div style="display:flex;justify-content:flex-end;margin-top:2px">
                         <button type="button" class="btn btn-sm btn-ghost" style="color:var(--tau-accent-text)" data-act="diag-ask-split">按建议帮我拆成 3 张小卡 →</button>
                       </div>`
                    : `<div style="align-self:flex-end;background:var(--tau-bg-hover);color:var(--tau-ink-1);padding:8px 12px;border-radius:12px;font-size:12.5px">
                         按建议帮我把这张卡拆成 3 张小卡，并暂停原卡。
                       </div>
                       <div class="tool-card">
                         <div class="tool-op-head">
                           <span style="font-size:13px;font-weight:500;color:var(--tau-ink-1)">
                             ${st.diagManageStatus === "applied" ? "已拆分为 3 张原子闪卡" : "即将拆分为 3 张原子闪卡"}
                           </span>
                           <span class="tool-pill-badge">内存管理</span>
                         </div>
                         <div class="tool-op-body">
                           <div style="font-size:11.5px;color:var(--tau-ink-3)">同时暂停原易忘卡：TLB 缺失与缺页中断完整流程</div>
                           <div class="tool-val-pill">1. 问答 · TLB 命中与未命中时的访存次数对比</div>
                           <div class="tool-val-pill">2. 分组填空 · 二级页表下 32 位虚拟地址拆分</div>
                           <div class="tool-val-pill">3. 判断 · 页表项有效但 TLB 未命中是否读盘</div>
                           ${
                             st.diagManageStatus === "pending"
                               ? `<div style="display:flex;gap:8px;justify-content:flex-end;padding-top:2px">
                                    <button type="button" class="btn btn-sm btn-ghost" data-act="diag-manage-reset">拒绝</button>
                                    <button type="button" class="btn btn-sm btn-primary" data-act="diag-manage-approve">允许</button>
                                  </div>`
                               : `<div style="display:flex;align-items:center;justify-content:space-between;padding-top:2px;font-size:11.5px">
                                    <span style="color:var(--tau-ok);font-weight:500">✓ 已写入卡组，原卡已暂停</span>
                                    <button type="button" class="btn btn-sm btn-ghost" style="height:22px;padding:0 6px" data-act="toast" data-msg="已跳转至「内存管理」查看新拆出的 3 张闪卡">查看卡组</button>
                                  </div>`
                           }
                         </div>
                       </div>`
                }
              </div>
              <div class="chat-composer">
                <span>继续追问…</span>
                <span style="font-size:11px;color:var(--tau-ink-3)">⌘↵</span>
              </div>
            </aside>
          </div>
        </div>
      </div>`;
  };
})();
