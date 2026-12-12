/* ── Scene 1: 划词制卡（编辑器 / PDF 划线 / 浏览器伴读） & Scene 2: 块级回跳 ── */
(function () {
  window.renderSceneCapture = function (st) {
    const surface = st.captureSurface;
    const railKey = surface === "pdf" ? "pdf" : "cards";

    let pageBody = "";
    let topTitle = "卡片笔记 / 虚拟内存核心笔记";
    let anchorBadge = "";
    let promptPreview = "";
    let answerPreview = "";

    if (surface === "editor") {
      anchorBadge = `📝 <strong>《虚拟内存核心笔记》</strong> · 块 #4`;
      promptPreview = `当 TLB 未命中但页表有效位为 1 时，硬件只需 <span class="cloze-slot">c1 · 遍历页表并回填 TLB</span>，而无需触发磁盘缺页中断。`;
      answerPreview = `遍历页表并回填 TLB（不触发缺页中断）`;
      pageBody = `
        <div class="reader-col">
          <div style="font-size:12px;color:var(--tau-ink-3);margin-bottom:8px">Slate 编辑器 · 实时保存</div>
          <h2 style="margin:0 0 18px;font-size:22px;font-weight:700;letter-spacing:-0.015em">虚拟内存核心笔记：TLB 与多级页表</h2>
          <div class="doc-p"><span class="blk-id">#3</span>现代处理器利用局部性原理，在 MMU 内部集成小型高速缓存 TLB，用于缓存近期访问过的虚拟页号到物理页帧号的映射关系。</div>
          <div class="float-pill" role="toolbar" aria-label="编辑器选区浮条">
            <button type="button"><b>B</b></button>
            <button type="button">高亮</button>
            <button type="button">批注</button>
            <span class="sep"></span>
            <button type="button" class="accent" data-act="capture-quick-cloze">✦ 划词制卡</button>
            <button type="button" data-act="capture-quick-ai">AI 提炼</button>
          </div>
          <div class="doc-p blk-hit"><span class="blk-id">#4</span>当 TLB 未命中但页表有效位为 1 时，硬件只需 <span class="sel-mark">遍历页表并回填 TLB</span>，而无需触发磁盘缺页中断；只有当有效位为 0 时才会陷入操作系统内核执行换页。</div>
          <div class="doc-p"><span class="blk-id">#5</span>为了避免进程上下文切换导致整个 TLB 失效，主流架构为每个条目附带 ASID / PCID 进程标识符。</div>
        </div>`;
    } else if (surface === "pdf") {
      topTitle = "PDF 精读 / OSTEP_VirtualMemory.pdf · 第 142 页";
      anchorBadge = `📄 <strong>OSTEP_VirtualMemory.pdf</strong> · P142 · 标注 #18`;
      promptPreview = `The TLB works because of <span class="cloze-slot">c1 · spatial and temporal locality</span>, allowing most translations to bypass memory.`;
      answerPreview = `空间局部性与时间局部性（spatial and temporal locality）`;
      pageBody = `
        <div class="reader-col" style="padding-top:20px">
          <div style="font-size:11.5px;color:var(--tau-ink-3);margin-bottom:12px">CHAPTER 19 · FASTER TRANSLATIONS (TLBS) · 第 142 页</div>
          <div class="float-pill">
            <span class="swatch" style="background:#ebc65c"></span>
            <span class="swatch" style="background:#d97757"></span>
            <span class="swatch" style="background:#7ca2c2"></span>
            <span class="swatch" style="background:#8cab87"></span>
            <span class="sep"></span>
            <button type="button">写笔记</button>
            <button type="button">问 AI</button>
            <button type="button" class="accent" data-act="capture-quick-cloze">✦ 划词制卡</button>
          </div>
          <p class="doc-p blk-hit">
            Because of <span class="sel-mark">spatial and temporal locality</span>, programs tend to access neighboring addresses and recently used pages repeatedly. Thus a tiny 64-entry TLB often achieves a hit rate above 99%.
          </p>
          <p class="doc-p" style="color:var(--tau-ink-2)">
            When a TLB miss occurs, the hardware (on x86) or the OS (on MIPS) walks the page table to find the translation and updates the TLB before retrying the instruction.
          </p>
        </div>`;
    } else {
      topTitle = "浏览器伴读 · MDN Event Loop";
      anchorBadge = `🌐 <strong>MDN · Event Loop</strong> · 伴读选区锚点`;
      promptPreview = `每轮事件循环执行完一个宏任务后，引擎会先清空整个 <span class="cloze-slot">c1 · 微任务队列（Microtask Queue）</span>，再进入渲染。`;
      answerPreview = `微任务队列（Promise.then / queueMicrotask）`;
      pageBody = `
        <div class="reader-col">
          <div style="display:flex;align-items:center;gap:8px;padding:7px 12px;border-radius:10px;background:var(--tau-bg-hover);font-size:11.5px;color:var(--tau-ink-2);margin-bottom:16px">
            <span class="badge accent">Tau 伴读</span>
            <span class="trunc">https://developer.mozilla.org/en-US/docs/Web/JavaScript/Event_loop</span>
            <span class="badge ok" style="margin-left:auto">已连接本地 Tau</span>
          </div>
          <h2 style="margin:0 0 14px;font-size:20px;font-weight:700">The Event Loop &amp; Microtasks</h2>
          <div class="float-pill">
            <button type="button">高亮划线</button>
            <button type="button">剪藏整页</button>
            <span class="sep"></span>
            <button type="button" class="accent" data-act="capture-quick-cloze">✦ 发往 Tau 闪卡</button>
          </div>
          <div class="doc-p blk-hit">
            After each macrotask completes, the JavaScript runtime drains the entire <span class="sel-mark">microtask queue</span> before yielding control back to layout and paint.
          </div>
          <div class="doc-p" style="color:var(--tau-ink-2);font-size:13px">
            无需离开浏览器：选中句子一键推送至本地 Tau 卡组，自动保留网页标题、片段与 URL（已剪藏时自动关联到 <code>web-clip</code> 条目）。
          </div>
        </div>`;
    }

    return `
      <div class="win">
        ${window.P2_RAIL(railKey)}
        <div class="workspace">
          <div class="topbar">
            <span class="topbar-title">${topTitle}</span>
            <span class="sp"></span>
            <div class="seg">
              <button type="button" class="${surface === "editor" ? "on" : ""}" data-act="capture-surface" data-val="editor">编辑器划词</button>
              <button type="button" class="${surface === "pdf" ? "on" : ""}" data-act="capture-surface" data-val="pdf">PDF 划线</button>
              <button type="button" class="${surface === "companion" ? "on" : ""}" data-act="capture-surface" data-val="companion">浏览器伴读</button>
            </div>
          </div>
          <div style="flex:1;min-height:0;display:flex">
            <div class="paper" style="overflow-y:auto">${pageBody}</div>
            <aside class="capture-popover">
              <div style="display:flex;align-items:center;justify-content:space-between">
                <strong style="font-size:13.5px">原地制卡浮层</strong>
                <span class="badge ok">${st.captureSavedCount > 0 ? `已入库 ${st.captureSavedCount} 张` : "自动记出处"}</span>
              </div>
              <div class="anchor-chip">${anchorBadge}</div>
              <div>
                <span class="field-lbl">目标卡组</span>
                ${window.P2_DECK_SELECT("captureDeck", st.captureDeckId)}
              </div>
              <div>
                <span class="field-lbl">题型</span>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <button type="button" class="chip ${st.captureType === "cloze" ? "on" : ""}" data-act="capture-type" data-val="cloze">挖空（选词即空）</button>
                  <button type="button" class="chip ${st.captureType === "qa" ? "on" : ""}" data-act="capture-type" data-val="qa">问答</button>
                  <button type="button" class="chip ${st.captureType === "reversible" ? "on" : ""}" data-act="capture-type" data-val="reversible">双向卡</button>
                </div>
              </div>
              <div>
                <span class="field-lbl">题干预览（自动带入上下文）</span>
                <div style="padding:10px 12px;border-radius:10px;background:var(--tau-bg-hover);border:1px solid var(--tau-line-2);font-size:13px;line-height:1.7">${promptPreview}</div>
              </div>
              <div>
                <span class="field-lbl">参考答案</span>
                <input class="input" value="${answerPreview}" readonly />
              </div>
              <div style="margin-top:auto;padding-top:10px;border-top:1px solid var(--tau-line-2);display:flex;align-items:center;justify-content:space-between;gap:8px">
                <span style="font-size:11.5px;color:var(--tau-ink-3)"><span class="kbd">⌘↵</span> 原地保存</span>
                <button type="button" class="btn btn-sm btn-primary" data-act="capture-save">保存到卡组</button>
              </div>
            </aside>
          </div>
        </div>
      </div>`;
  };

  window.renderSceneJumpback = function (st) {
    const metaMap = {
      note: {
        rail: "cards",
        badge: "📝 《虚拟内存核心笔记》 · 块 #4",
        protocol: "openEntity({ kind: 'card', id: 402 }, { at: { block: 4 } })",
        question: "当 TLB 未命中但页表项有效位为 1 时，系统会触发磁盘缺页中断吗？",
        answer:
          "不会。硬件或 OS 页表遍历器只需读取内存中的页表并将该项回填至 TLB，随后重新执行指令；只有有效位为 0 才触发缺页异常。",
        prev: "块 #3：现代处理器在 MMU 内集成 TLB 高速缓存，缓存近期虚拟页号到物理页帧号的映射。",
        hit: "块 #4：当 TLB 未命中但页表有效位为 1 时，硬件只需遍历页表并回填 TLB，而无需触发磁盘缺页中断；只有当有效位为 0 时才会陷入内核执行换页。",
        next: "块 #5：为避免上下文切换清空整个 TLB，现代 CPU 引入 ASID / PCID 标记进程。",
      },
      pdf: {
        rail: "pdf",
        badge: "📄 OSTEP_VirtualMemory.pdf · P142 · 标注 #18",
        protocol: "openMaterial({ kind: 'pdf-annotation', id: 18 }) → pdf-detail",
        question: "Why can a small 64-entry TLB achieve >99% hit rate in real workloads?",
        answer:
          "Because of spatial locality (neighboring addresses on the same page) and temporal locality (recently accessed pages reused soon).",
        prev: "P142 上段：If every memory access required a full page-table walk, performance would degrade drastically.",
        hit: "P142 高亮 #18：Because of spatial and temporal locality, programs tend to access neighboring addresses and recently used pages repeatedly.",
        next: "P142 下段：When a TLB miss occurs, hardware (x86) or OS (MIPS) walks the page table.",
      },
      web: {
        rail: "cards",
        badge: "🌐 MDN · Event Loop（已剪藏项目条目）",
        protocol: "openMaterial({ kind: 'web-clip', id: 77 }, { at: { block: 6 } })",
        question: "浏览器每轮事件循环中，微任务队列在何时被清空？",
        answer:
          "每个宏任务执行完毕后立即清空全部微任务（含执行期间新入队的微任务），随后才进行 UI 渲染或取下一个宏任务。",
        prev: "块 #5：Macrotasks include setTimeout callbacks, I/O, and UI events.",
        hit: "块 #6：After each macrotask completes, the runtime drains the entire microtask queue before yielding to layout and paint.",
        next: "块 #7：Infinite microtask recursion can starve rendering.",
      },
    };
    const item = metaMap[st.jumpSource];

    if (st.jumpedView) {
      return `
        <div class="win">
          ${window.P2_RAIL(item.rail)}
          <div class="workspace">
            <div class="topbar">
              <button type="button" class="btn btn-sm btn-soft" data-act="jump-return">← 返回闪卡复习（第 6 / 18 张已保活）</button>
              <span class="topbar-sub">${item.badge}</span>
              <span class="sp"></span>
              <span class="badge info">${item.protocol}</span>
            </div>
            <div class="paper" style="overflow-y:auto">
              <div class="reader-col">
                <div style="font-size:12px;color:var(--tau-ink-3);margin-bottom:14px">已自动滚动定位至原处块并高亮</div>
                <p class="doc-p" style="color:var(--tau-ink-2)">${item.prev}</p>
                <div style="background:var(--tau-hl-orange);border-left:3px solid var(--tau-accent);padding:12px 16px;border-radius:0 10px 10px 0;margin:10px 0 14px;font-size:14.5px;line-height:1.85">
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
                    <span class="badge accent">命中块 · 关联 2 张闪卡</span>
                    <button type="button" class="btn btn-sm btn-secondary" data-act="toast" data-msg="已就地修订笔记，返回复习后抽屉同步更新">就地补充笔记</button>
                  </div>
                  ${item.hit}
                </div>
                <p class="doc-p" style="color:var(--tau-ink-2)">${item.next}</p>
              </div>
            </div>
          </div>
        </div>`;
    }

    return `
      <div class="win">
        ${window.P2_RAIL("flashcards")}
        <div class="workspace">
          <div class="topbar">
            <span class="topbar-title">闪卡复习 <span class="topbar-sub">/ 计算机基础 · 内存管理</span></span>
            <span class="sp"></span>
            <div class="seg">
              <button type="button" class="${st.jumpSource === "note" ? "on" : ""}" data-act="jump-src" data-val="note">笔记块</button>
              <button type="button" class="${st.jumpSource === "pdf" ? "on" : ""}" data-act="jump-src" data-val="pdf">PDF 标注</button>
              <button type="button" class="${st.jumpSource === "web" ? "on" : ""}" data-act="jump-src" data-val="web">伴读网页</button>
            </div>
          </div>
          <div style="flex:1;min-height:0;display:flex">
            <div class="paper">
              <div class="rev-progress"><i style="width:34%"></i></div>
              <div class="rev-head">
                <button type="button" class="btn btn-sm btn-ghost">✕ 结束</button>
                <span style="font-size:12.5px;color:var(--tau-ink-2);font-weight:500">💻 计算机基础 / 内存管理</span>
                <span style="flex:1"></span>
                <span class="rev-queue-pill tnum">
                  <span style="color:var(--tau-info)">新 4</span>
                  <span style="color:var(--tau-warn)">学 2</span>
                  <span style="color:var(--tau-ok)">复 12</span>
                </span>
                <span class="tnum" style="font-size:12px;color:var(--tau-ink-3)">6 / 18</span>
              </div>

              <div class="rev-stage">
                <div class="rev-meta">
                  <span class="badge info">问答</span>
                  <span>·</span>
                  <span>间隔 5 天</span>
                  <span style="flex:1"></span>
                  <button type="button" class="btn btn-sm btn-ghost" data-act="jump-toggle-drawer">${st.jumpDrawerOpen ? "收起上下文" : "原处语境"}</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-act="toast" data-msg="已搁置至明日 04:00（B）">搁置</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-act="toast" data-msg="打开编辑窗（E）">编辑</button>
                </div>

                <div class="rev-question">${item.question}</div>

                ${
                  st.jumpFlipped
                    ? `<div class="rev-answer">
                         <div style="font-size:11.5px;color:var(--tau-ink-3);margin-bottom:6px;font-weight:600">参考答案</div>
                         <div>${item.answer}</div>
                         <div style="display:flex;align-items:center;gap:8px;margin-top:16px;flex-wrap:wrap">
                           <button type="button" class="anchor-chip" data-act="jump-toggle-drawer">${item.badge}</button>
                           <button type="button" class="btn btn-sm btn-soft" data-act="jump-open">跳回原处 ↗</button>
                         </div>
                       </div>`
                    : `<div style="margin-top:24px"><button type="button" class="btn btn-primary" data-act="jump-flip">显示答案（空格）</button></div>`
                }
              </div>

              ${
                st.jumpFlipped
                  ? `<div class="rev-dock">
                       <div class="rating-grid">
                         <button type="button" class="rate-btn" data-act="toast" data-msg="评分：忘记 · 10 分钟后本轮重学"><kbd>1</kbd><b style="color:var(--tau-danger)">忘记</b><span>10 分钟后 · 本轮</span></button>
                         <button type="button" class="rate-btn" data-act="toast" data-msg="评分：模糊 · 2 天后"><kbd>2</kbd><b style="color:var(--tau-warn)">模糊</b><span>2 天后</span></button>
                         <button type="button" class="rate-btn rec" data-act="toast" data-msg="评分：记得 · 11 天后"><kbd>3</kbd><b style="color:var(--tau-info)">记得</b><span>11 天后</span></button>
                         <button type="button" class="rate-btn" data-act="toast" data-msg="评分：轻松 · 24 天后"><kbd>4</kbd><b style="color:var(--tau-ok)">轻松</b><span>24 天后</span></button>
                       </div>
                       <div class="key-hints">
                         <span><span class="kbd">Space</span> 采用推荐</span>
                         <span><span class="kbd">E</span> 编辑</span>
                         <span><span class="kbd">B</span> 今日搁置</span>
                         <span><span class="kbd">R</span> 朗读</span>
                         <span><span class="kbd">⌘Z</span> 撤销</span>
                       </div>
                     </div>`
                  : ""
              }
            </div>

            ${
              st.jumpDrawerOpen
                ? `<aside class="side-drawer">
                     <div class="side-drawer-head">
                       <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
                         <span style="font-size:11px;color:var(--tau-ink-3);font-weight:600">参考出处 · 原处语境</span>
                         <button type="button" class="btn btn-sm btn-primary" data-act="jump-open">跳回原处 ↗</button>
                       </div>
                       <div class="trunc" style="font-size:13px;font-weight:600">${item.badge}</div>
                     </div>
                     <div class="side-drawer-body">
                       <div class="ctx-para">${item.prev}</div>
                       <div class="ctx-para hit">
                         <div style="margin-bottom:4px"><span class="badge accent">命中块</span></div>
                         ${item.hit}
                       </div>
                       <div class="ctx-para">${item.next}</div>
                       <div style="margin-top:auto;padding-top:10px;border-top:1px solid var(--tau-line-2);font-size:11px;color:var(--tau-ink-3)">
                         复用 KL-031：<code>${item.protocol}</code>
                       </div>
                     </div>
                   </aside>`
                : ""
            }
          </div>
        </div>
      </div>`;
  };
})();
