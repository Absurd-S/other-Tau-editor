// TXT AI 智能分章与 MOBI / AZW3 多格式扩展 · 交互控制器

(() => {
  const { PRESETS, TXT_SAMPLES, MIXED_IMPORT_ITEMS, LIBRARY_BOOKS, splitTxt } = window.TM_DATA;

  const esc = s =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const SCENE_BANNERS = {
    "txt-import":
      "<strong>场景 1 · TXT 导入与 AI 智能分章：</strong>切换右侧演示样本，试试「AI 自动识别」或输入白话分章要求；也可切换错误编码预览乱码提示。",
    "mixed-import":
      "<strong>场景 2 · 混合文件夹导入与 DRM 拦截：</strong>非 TXT 自动提取元数据与封面；TXT 支持一键批量 AI 识别或单独微调；Kindle DRM 加密自动标红跳过。",
    library:
      "<strong>场景 3 · 多格式统一「电子书」书库：</strong>顶部格式分段按库内实际格式动态展开，MOBI / AZW3 自动提取高清封面，TXT 以暖纸书脊文字封面整齐对齐。",
    resplit:
      "<strong>场景 4 · TXT 阅读态、AI 引用跳章与事后重分章：</strong>点击右侧 AI 回答里的章节引用原地跳章闪烁；点顶栏「调整分章规则…」体验已有标注时的安全提示。",
  };

  function initialState() {
    const first = TXT_SAMPLES[0];
    return {
      scene: "txt-import",
      mode: "light",
      sampleId: first.id,
      encoding: "auto",
      encMenuOpen: false,
      presetId: "smart",
      customPresets: [],
      pattern: PRESETS[0].pattern,
      maxHeadingLen: PRESETS[0].maxHeadingLen,
      maxChapterChars: PRESETS[0].maxChapterChars,
      skipLeadingToc: false,
      advOpen: false,
      selectedChapter: 0,
      aiPrompt: "",
      aiThinking: false,
      aiFeedback: null,
      skipNextSingleTxt: false,
      mixedItems: MIXED_IMPORT_ITEMS.map(item => ({ ...item })),
      libraryFormat: "all",
      readerChapter: 0,
      readerFlash: false,
      resplitOpen: false,
      resplitAppliedLabel: "AI · 按【年份】与 === 抬头分章",
    };
  }

  let state = initialState();
  let toastTimer = null;

  function showToast(msg) {
    const host = document.getElementById("toast");
    if (!host) return;
    host.innerHTML = `<div class="toast-msg">${esc(msg)}</div>`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      host.innerHTML = "";
    }, 2400);
  }

  function currentSample() {
    return TXT_SAMPLES.find(s => s.id === state.sampleId) || TXT_SAMPLES[0];
  }

  function inferAiRuleFromPrompt(sample, promptText) {
    const p = promptText.trim();
    if (!p) return sample.aiAuto;
    if (/卷|大章/.test(p)) {
      return {
        pattern: "^\\s*第[零一二三四五六七八九十百千万0-9]+卷.*$",
        maxHeadingLen: 48,
        maxChapterChars: 30000,
        skipLeadingToc: false,
        ruleLabel: "AI · 按「卷」合并大章",
        explanation: "已收紧为仅匹配「第X卷」大标题，小节归入所属大卷内。",
      };
    }
    if (/字数|段落|均分|没有标题|没有规律/.test(p)) {
      const m = p.match(/(\d+)\s*(万|千|百)?/);
      let chars = 240;
      if (m) {
        const num = Number(m[1]);
        if (m[2] === "万") chars = Math.min(20000, Math.max(160, num * 240));
        else chars = Math.max(140, num);
      }
      return {
        pattern: "",
        maxHeadingLen: 48,
        maxChapterChars: chars,
        skipLeadingToc: /跳过|目录/.test(p),
        ruleLabel: "AI · 按段落边界均分",
        explanation: "已关闭标题正则，按段落边界匀速切分虚拟章。",
      };
    }
    if (/只按.*【|年份/.test(p) && !/===/.test(p)) {
      return {
        pattern: "^\\s*【\\d{4}年[^】]{1,8}】.*$",
        maxHeadingLen: 48,
        maxChapterChars: 20000,
        skipLeadingToc: true,
        ruleLabel: "AI · 仅按【年份】分大章",
        explanation: "已按要求仅以「【年份】…」作为章标题，并跳过前 8 行前置目录。",
      };
    }
    if (/跳过|目录/.test(p)) {
      return {
        ...sample.aiAuto,
        skipLeadingToc: true,
        ruleLabel: `${sample.aiAuto.ruleLabel}（跳过目录）`,
        explanation: `${sample.aiAuto.explanation}`,
      };
    }
    return {
      ...sample.aiAuto,
      ruleLabel: `AI · ${p.slice(0, 14)}${p.length > 14 ? "…" : ""}`,
      explanation: `已结合指令「${p}」与全书短行样本生成逐行规则，请在下方确认目录效果。`,
    };
  }

  function runAiGenerate(promptOverride) {
    if (state.aiThinking) return;
    const sample = currentSample();
    const prompt = promptOverride !== undefined ? promptOverride : state.aiPrompt;
    state.aiThinking = true;
    state.aiFeedback = {
      thinking: true,
      text: `正在采样前 1,800 字与全书 50 条短行，分析《${sample.fileName}》…`,
    };
    render();

    setTimeout(() => {
      const rule = inferAiRuleFromPrompt(sample, prompt);
      state.aiThinking = false;
      state.presetId = "ai";
      state.pattern = rule.pattern;
      state.maxHeadingLen = rule.maxHeadingLen;
      state.maxChapterChars = rule.maxChapterChars;
      state.skipLeadingToc = Boolean(rule.skipLeadingToc);
      state.selectedChapter = 0;
      state.aiFeedback = {
        thinking: false,
        ruleLabel: rule.ruleLabel,
        text: rule.explanation,
      };
      render();
      showToast(`已生成规则：${rule.ruleLabel}`);
    }, 480);
  }

  function renderBackgroundLibrary() {
    return `
      <div class="paper-sheet" style="opacity:0.42; pointer-events:none; filter:blur(0.4px);">
        <div class="sheet-head">
          <div class="sheet-head-left">
            <h2>电子书</h2>
            <span class="sheet-sub">10 本 · 4 在读 · PDF / EPUB / MOBI / AZW3 / TXT</span>
          </div>
        </div>
        <div class="shelf-scroll">
          <div class="cover-grid">
            ${LIBRARY_BOOKS.slice(0, 5)
              .map(
                b => `
              <div class="book-card">
                <div class="book-cover" style="background:${b.bg}; color:${b.fg}">
                  <div class="book-cover-pub">${esc(b.pub)}</div>
                  <div class="book-cover-title">${esc(b.title)}</div>
                  <div class="book-cover-author">${esc(b.author)}</div>
                </div>
                <div class="book-meta-title">${esc(b.title)}</div>
              </div>
            `
              )
              .join("")}
          </div>
        </div>
      </div>
    `;
  }

  function renderSceneTxtImport() {
    const sample = currentSample();
    const wrongEncoding =
      state.encoding !== "auto" &&
      ((sample.detectedEncoding === "GB18030" && state.encoding === "UTF-8") ||
        (sample.detectedEncoding === "UTF-8" && state.encoding === "GB18030"));

    const split = splitTxt(sample.rawText, {
      pattern: state.pattern,
      maxHeadingLen: state.maxHeadingLen,
      maxChapterChars: state.maxChapterChars,
      skipLeadingToc: state.skipLeadingToc,
    });
    const chapters = split.chapters;
    const safeIdx = Math.min(state.selectedChapter, Math.max(0, chapters.length - 1));
    const activeChapter = chapters[safeIdx];
    const totalChars = chapters.reduce((acc, c) => acc + c.charCount, 0);
    const allPresets = [...PRESETS, ...state.customPresets];

    return `
      <div class="stage-backdrop">
        ${renderBackgroundLibrary()}
        <div class="modal-scrim">
          <div class="split-modal" role="dialog" aria-label="TXT 导入与分章设置">
            <div class="modal-header">
              <div class="modal-title-group">
                <span class="fmt-tag fmt-txt">TXT</span>
                <h3>${esc(sample.fileName)}</h3>
                <span class="sheet-sub">${esc(sample.sizeLabel)}</span>
              </div>
              <div class="controls-meta-right">
                <div class="custom-select" id="enc-dropdown">
                  <button
                    type="button"
                    class="custom-select-btn ${state.encMenuOpen ? "open" : ""}"
                    id="btn-enc-toggle"
                    aria-haspopup="listbox"
                    aria-expanded="${state.encMenuOpen ? "true" : "false"}"
                  >
                    <span>编码：${state.encoding === "auto" ? `自动 (${esc(sample.detectedEncoding)})` : esc(state.encoding)}</span>
                    <span style="opacity:0.65;">▾</span>
                  </button>
                  ${
                    state.encMenuOpen
                      ? `<div class="custom-select-menu" role="listbox">
                          ${[
                            { value: "auto", label: `自动识别（${sample.detectedEncoding}）` },
                            { value: "UTF-8", label: "UTF-8" },
                            { value: "GB18030", label: "GB18030 / GBK" },
                            { value: "UTF-16LE", label: "UTF-16LE" },
                          ]
                            .map(
                              opt => `
                            <button
                              type="button"
                              role="option"
                              class="custom-select-opt ${state.encoding === opt.value ? "on" : ""}"
                              data-enc-opt="${opt.value}"
                            >
                              <span>${esc(opt.label)}</span>
                              <span>${state.encoding === opt.value ? "✓" : ""}</span>
                            </button>
                          `
                            )
                            .join("")}
                        </div>`
                      : ""
                  }
                </div>
              </div>
            </div>

            <div class="split-controls">
              <div class="controls-top-row">
                <div class="preset-row">
                  ${allPresets
                    .map(
                      p =>
                        `<button type="button" class="preset-pill ${state.presetId === p.id ? "on" : ""}" data-preset="${esc(p.id)}">${esc(p.label)}</button>`
                    )
                    .join("")}
                  ${
                    state.presetId === "ai"
                      ? `<button type="button" class="preset-pill on">✦ AI 规则</button>`
                      : ""
                  }
                </div>
                <span class="sheet-sub">${
                  state.presetId === "ai"
                    ? "规则已由 AI 生成，可直接查看或修改"
                    : "选择预设或让 AI 生成分章规则"
                }</span>
              </div>

              <div class="ai-bar">
                <div class="ai-input-wrap">
                  <span class="ai-spark">✦</span>
                  <input
                    type="text"
                    class="ai-input"
                    id="ai-prompt-input"
                    value="${esc(state.aiPrompt)}"
                    placeholder="用白话告诉 AI 分章风格，如「按【年份】分、跳过开头目录」…"
                  />
                  <button type="button" class="ai-send-btn" id="btn-ai-send" ${state.aiThinking ? "disabled" : ""}>生成</button>
                </div>
                <button type="button" class="ai-auto-btn" id="btn-ai-auto" ${state.aiThinking ? "disabled" : ""}>
                  ${state.aiThinking ? "分析中…" : "✦ AI 自动识别"}
                </button>
              </div>

              ${
                state.aiFeedback
                  ? `<div class="ai-result-line ${state.aiFeedback.thinking ? "thinking" : ""}">
                      <span>✦ ${esc(state.aiFeedback.text)}</span>
                    </div>`
                  : `<div class="ai-subline">
                      <div class="ai-hints-inline">
                        <span>试试：</span>
                        ${sample.defaultPromptHints
                          .map(
                            hint =>
                              `<button type="button" class="hint-link" data-ai-hint="${esc(hint)}">${esc(hint)}</button>`
                          )
                          .join("<span>·</span>")}
                      </div>
                    </div>`
              }

              <div class="rule-strip ${state.presetId === "ai" ? "from-ai" : ""}">
                <div class="rule-strip-main">
                  <span class="rule-tag">${state.presetId === "ai" ? "✦ 识别规则" : "当前规则"}</span>
                  <code class="rule-code" title="${esc(state.pattern || "纯按段落字数切分")}">${esc(
                    state.pattern.trim()
                      ? `/${state.pattern.trim()}/i`
                      : `无正则 · 纯按段落边界切分（每 ${state.maxChapterChars} 字）`
                  )}</code>
                  ${state.skipLeadingToc ? `<span class="rule-param">跳过目录</span>` : ""}
                  <span class="rule-param">标题 ≤${state.maxHeadingLen}字</span>
                </div>
                <div class="rule-strip-actions">
                  ${
                    state.presetId === "ai" || state.presetId === "custom"
                      ? `<button type="button" class="link-btn" id="btn-save-preset">存为预设</button>`
                      : ""
                  }
                  <button type="button" class="ghost-toggle ${state.advOpen ? "on" : ""}" id="btn-adv-toggle">
                    ${state.advOpen ? "收起 ▴" : "编辑 ▾"}
                  </button>
                </div>
              </div>

              ${
                state.advOpen
                  ? `<div class="adv-drawer">
                      <div class="adv-row">
                        <label class="adv-mini">
                          <span>章标题正则（逐行匹配，留空按字数切）</span>
                          <input type="text" class="mono-input ${split.regexError ? "invalid" : ""}" id="regex-input" value="${esc(state.pattern)}" />
                        </label>
                        <label class="adv-mini">
                          <span>标题上限(字)</span>
                          <input type="number" class="mono-input" id="max-head-input" value="${state.maxHeadingLen}" min="10" max="120" />
                        </label>
                        <label class="adv-mini">
                          <span>兜底切分(字)</span>
                          <input type="number" class="mono-input" id="max-chars-input" value="${state.maxChapterChars}" min="120" max="50000" step="1000" />
                        </label>
                      </div>
                      <label class="check-inline">
                        <input type="checkbox" id="skip-toc-check" ${state.skipLeadingToc ? "checked" : ""} />
                        <span>跳过开头目录区（防止目录行被误切为空章）</span>
                      </label>
                    </div>`
                  : ""
              }
            </div>

            <div class="preview-pane">
              <div class="preview-stats">
                <span>实时目录预览：共识别 <strong class="stat-strong">${chapters.length} 章</strong> · 样本 ${totalChars} 字</span>
                <span>${split.matchedByRule ? "按规则切分" : "回退按字数切分"}</span>
              </div>
              ${
                wrongEncoding
                  ? `<div class="danger-bar">
                      <span>⚠ 当前手动编码（${esc(state.encoding)}）与文件实际编码（${esc(sample.detectedEncoding)}）不符，正文出现乱码。</span>
                      <button type="button" class="link-btn" id="btn-fix-enc">切回自动识别</button>
                    </div>`
                  : ""
              }
              ${
                split.regexError
                  ? `<div class="danger-bar"><span>正则表达式有误：${esc(split.regexError)}</span></div>`
                  : !split.matchedByRule && state.pattern.trim()
                    ? `<div class="warn-bar">
                        <span>当前规则未在正文识别到有效章节，已回退按字数切分。</span>
                        <button type="button" class="link-btn" id="btn-warn-ai">✦ AI 自动识别</button>
                      </div>`
                    : ""
              }

              <div class="preview-split">
                <div class="toc-list">
                  ${chapters
                    .map(
                      (ch, idx) => `
                    <button type="button" class="toc-item ${idx === safeIdx ? "on" : ""}" data-chapter="${idx}">
                      <span class="toc-name">${idx + 1}. ${esc(ch.title)}</span>
                      <span class="toc-chars">${ch.charCount}字</span>
                    </button>
                  `
                    )
                    .join("")}
                </div>
                <div class="excerpt-pane">
                  ${
                    wrongEncoding
                      ? `<div class="excerpt-head">
                          <span class="excerpt-title">乱码预览（编码不匹配）</span>
                        </div>
                        <div class="excerpt-body" style="color:var(--danger);">${esc(sample.garbledSample)}</div>`
                      : activeChapter
                        ? `<div class="excerpt-head">
                            <span class="excerpt-title">${esc(activeChapter.title)}</span>
                            <span class="excerpt-badge">${activeChapter.hitLine ? "标题命中" : "段落切分"}</span>
                          </div>
                          <div class="excerpt-body">${
                            activeChapter.hitLine
                              ? `<div class="excerpt-hit">${esc(activeChapter.hitLine)}</div>\n`
                              : ""
                          }${esc(activeChapter.text)}</div>`
                        : `<div class="sheet-sub">无预览内容</div>`
                  }
                </div>
              </div>
            </div>

            <div class="modal-footer">
              <label class="check-inline">
                <input type="checkbox" id="skip-next-check" ${state.skipNextSingleTxt ? "checked" : ""} />
                <span>下次单文件 TXT 直接用默认规则导入</span>
              </label>
              <div style="display:flex; gap:8px;">
                <button type="button" class="btn btn-secondary" id="btn-cancel-txt">取消</button>
                <button type="button" class="btn btn-primary" id="btn-confirm-txt">
                  确认导入（${chapters.length} 章）
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderSceneMixedImport() {
    const enabledCount = state.mixedItems.filter(i => i.checked && i.status !== "drm").length;
    const txtCount = state.mixedItems.filter(i => i.format === "txt" && i.checked).length;

    return `
      <div class="stage-backdrop">
        ${renderBackgroundLibrary()}
        <div class="modal-scrim">
          <div class="mixed-modal" role="dialog" aria-label="混合文件夹导入预览">
            <div class="modal-header">
              <div class="modal-title-group">
                <h3>导入文件夹 · 书单合集（6 个文件）</h3>
                <span class="sheet-sub">子目录映射层级标签 · SHA-256 去重</span>
              </div>
            </div>
            <div class="mixed-body">
              <div class="folder-summary">
                <div>
                  <div style="font-size:12.5px; font-weight:600;">PDF · EPUB · MOBI · AZW3 · TXT 混合导入</div>
                  <div class="sheet-sub" style="margin-top:2px;">非 TXT 自动提取封面与元数据；1 本 Kindle DRM 加密文件已自动跳过</div>
                </div>
                <span class="status-pill status-ok">可导入 ${enabledCount} 本</span>
              </div>

              ${
                txtCount > 0
                  ? `<div class="txt-batch-bar">
                      <span>含 <strong style="color:var(--ink1);">${txtCount} 本 TXT</strong>：默认按智能规则分章，也可一键批量 AI 识别或点单本微调</span>
                      <button type="button" class="link-btn" id="btn-batch-ai-txt">✦ 全部 AI 识别</button>
                    </div>`
                  : ""
              }

              <div class="import-list">
                ${state.mixedItems
                  .map(
                    item => `
                  <div class="import-row ${item.status === "drm" ? "blocked" : ""}">
                    <div class="import-row-left">
                      <input type="checkbox" ${item.checked ? "checked" : ""} ${item.status === "drm" ? "disabled" : ""} data-mix-check="${item.id}" style="accent-color:var(--accent);" />
                      <span class="fmt-tag fmt-${item.format}">${item.format.toUpperCase()}</span>
                      <div style="min-width:0;">
                        <div style="font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(item.name)}</div>
                        <div class="sheet-sub">${esc(item.tag)} · ${esc(item.meta)}</div>
                      </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                      ${
                        item.format === "txt"
                          ? `<button type="button" class="link-btn" data-open-txt-rule="${item.id}">${esc(item.txtRule)}（${item.txtChapters}章）· 调整</button>`
                          : item.status === "drm"
                            ? `<span class="status-pill status-err">含 DRM 加密</span>`
                            : item.status === "dup"
                              ? `<span class="status-pill status-dup">已存在 · 追加标签</span>`
                              : `<span class="status-pill status-ok">新增</span>`
                      }
                    </div>
                  </div>
                `
                  )
                  .join("")}
              </div>
            </div>
            <div class="modal-footer">
              <span class="sheet-sub">支持 PDF / EPUB / MOBI / AZW3 / TXT</span>
              <div style="display:flex; gap:8px;">
                <button type="button" class="btn btn-secondary" id="btn-mix-cancel">取消</button>
                <button type="button" class="btn btn-primary" id="btn-mix-confirm">导入 ${enabledCount} 本电子书</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderSceneLibrary() {
    const formats = ["all", "pdf", "epub", "mobi", "azw3", "txt"];
    const labels = {
      all: "全部",
      pdf: "PDF",
      epub: "EPUB",
      mobi: "MOBI",
      azw3: "AZW3",
      txt: "TXT",
    };
    const filtered =
      state.libraryFormat === "all"
        ? LIBRARY_BOOKS
        : LIBRARY_BOOKS.filter(b => b.format === state.libraryFormat);

    return `
      <div class="stage-backdrop">
        <div class="paper-sheet">
          <div class="sheet-head">
            <div class="sheet-head-left">
              <h2>电子书</h2>
              <span class="sheet-sub">${filtered.length} 本 · PDF / EPUB / MOBI / AZW3 / TXT</span>
            </div>
            <div class="sheet-actions">
              <button type="button" class="btn btn-secondary" id="btn-lib-goto-import">演示导入 TXT…</button>
              <button type="button" class="btn btn-primary" id="btn-lib-goto-mix">+ 混合文件夹导入</button>
            </div>
          </div>

          <div class="filter-strip">
            <div class="seg" role="tablist" aria-label="按格式筛选">
              ${formats
                .map(f => {
                  const cnt =
                    f === "all"
                      ? LIBRARY_BOOKS.length
                      : LIBRARY_BOOKS.filter(b => b.format === f).length;
                  return `<button type="button" class="${state.libraryFormat === f ? "on" : ""}" data-lib-fmt="${f}">${labels[f]} ${cnt}</button>`;
                })
                .join("")}
            </div>
            <span class="sheet-sub">封面墙等高对齐 · TXT 无原封面自动渲染暖纸书脊封面</span>
          </div>

          <div class="shelf-scroll">
            <div class="cover-grid">
              ${filtered
                .map(
                  b => `
                <div class="book-card" data-open-book="${b.format}">
                  <div class="book-cover" style="background:${b.bg}; color:${b.fg}">
                    <div class="book-cover-pub">${esc(b.pub)}</div>
                    <div class="book-cover-title">${esc(b.title)}</div>
                    <div class="book-cover-author">${esc(b.author)}</div>
                    <div class="book-progress-track">
                      <div class="book-progress-fill" style="width:${b.progress}%"></div>
                    </div>
                  </div>
                  <div class="book-meta-title">${esc(b.title)}</div>
                  <div class="book-meta-sub">
                    <span class="fmt-tag fmt-${b.format}">${b.format.toUpperCase()}</span>
                    <span>${esc(b.author)} · ${b.progress}% · ${b.anns} 标注</span>
                  </div>
                </div>
              `
                )
                .join("")}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderSceneResplit() {
    const sample = TXT_SAMPLES[0];
    const split = splitTxt(sample.rawText, sample.aiAuto);
    const chapters = split.chapters;
    const ch = chapters[state.readerChapter] || chapters[0];

    return `
      <div class="stage-backdrop">
        <div class="paper-sheet">
          <div class="reader-top-strip">
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="sheet-sub">电子书 /</span>
              <strong style="color:var(--ink1);">民国日记与书信选</strong>
              <span class="fmt-tag fmt-txt">TXT</span>
              <span class="sheet-sub">${esc(state.resplitAppliedLabel)}</span>
            </div>
            <button type="button" class="btn btn-secondary" style="height:26px; font-size:11.5px;" id="btn-open-resplit">调整分章规则…</button>
          </div>

          <div class="reader-shell">
            <aside class="reader-left">
              <div class="reader-left-head">
                <span>目录（${chapters.length} 章）</span>
                <span class="sheet-sub">6 标注</span>
              </div>
              <div class="toc-list" style="border-right:none;">
                ${chapters
                  .map(
                    (c, idx) => `
                  <button type="button" class="toc-item ${idx === state.readerChapter ? "on" : ""}" data-read-ch="${idx}">
                    <span class="toc-name">${esc(c.title)}</span>
                    <span class="toc-chars">${idx === 0 ? "● 2" : idx === 2 ? "● 3" : idx === 3 ? "● 1" : ""}</span>
                  </button>
                `
                  )
                  .join("")}
              </div>
            </aside>

            <section class="reader-center">
              <article class="reader-article">
                <h4>${esc(ch.title)}</h4>
                <p>
                  <span class="${state.readerFlash ? "reader-flash" : "reader-hl"}">${esc(ch.text.split("\n")[0])}</span>
                </p>
                ${ch.text
                  .split("\n")
                  .slice(1)
                  .filter(Boolean)
                  .map(p => `<p>${esc(p)}</p>`)
                  .join("")}
              </article>
            </section>

            <aside class="reader-right">
              <div class="reader-left-head">
                <span>AI 对话</span>
                <span class="status-pill status-ok">索引就绪</span>
              </div>
              <div class="chat-body">
                <div class="chat-bubble user">作者在上海和庐山分别记了什么读书心得？</div>
                <div class="chat-bubble">
                  <div>
                    1. <strong>上海期间</strong>：商议丛书编目，主张版式「疏朗耐读、不尚浮华」。
                    <div><button type="button" class="cite-pill" data-jump-ch="2">📖 第 3 章 · 1935年春 · 上海书简</button></div>
                  </div>
                  <div style="margin-top:8px;">
                    2. <strong>庐山期间</strong>：总结治学六字「不轻信、不武断」，凡引书必核原刻。
                    <div><button type="button" class="cite-pill" data-jump-ch="3">📖 第 4 章 · 1935年夏 · 庐山读书札记</button></div>
                  </div>
                </div>
              </div>
            </aside>
          </div>
        </div>

        ${
          state.resplitOpen
            ? `<div class="modal-scrim">
                <div class="mixed-modal" style="width:min(520px, 100%);">
                  <div class="modal-header">
                    <div class="modal-title-group">
                      <span class="fmt-tag fmt-txt">TXT</span>
                      <h3>调整分章规则 · 民国日记与书信选</h3>
                    </div>
                  </div>
                  <div class="warn-bar">
                    <span>⚠ 本书已有 <strong>6 条标注</strong>：重分章会重建 AI 索引，旧标注将按原文前后文自动尝试重定位。</span>
                  </div>
                  <div class="mixed-body">
                    <div class="ai-bar">
                      <div class="ai-input-wrap">
                        <span class="ai-spark">✦</span>
                        <input type="text" class="ai-input" id="resplit-prompt" value="只按【年份】分大章，把 === 合并进正文" />
                      </div>
                      <button type="button" class="btn btn-primary" style="height:34px;" id="btn-apply-resplit">应用并重建</button>
                    </div>
                    <div class="sheet-sub">当前规则：${esc(state.resplitAppliedLabel)}</div>
                  </div>
                  <div class="modal-footer">
                    <span class="sheet-sub">确认后会推进 update_time 重载阅读器</span>
                    <button type="button" class="btn btn-secondary" id="btn-close-resplit">取消</button>
                  </div>
                </div>
              </div>`
            : ""
        }
      </div>
    `;
  }

  function renderBanner() {
    const banner = document.getElementById("scene-banner");
    if (!banner) return;
    if (state.scene === "txt-import") {
      banner.innerHTML = `
        <div class="demo-bar">
          <span>${SCENE_BANNERS["txt-import"]}</span>
          <div class="sample-switcher" title="切换不同风格的 TXT 演示样本">
            ${TXT_SAMPLES.map(
              s =>
                `<button type="button" class="${s.id === state.sampleId ? "on" : ""}" data-sample="${s.id}">${esc(s.shortName)}</button>`
            ).join("")}
          </div>
        </div>
      `;
    } else {
      banner.innerHTML = SCENE_BANNERS[state.scene] || "";
    }
  }

  function render() {
    document.documentElement.setAttribute("data-mode", state.mode);
    const modeBtn = document.getElementById("btn-mode");
    if (modeBtn) modeBtn.textContent = state.mode === "light" ? "深色" : "浅色";

    document.querySelectorAll("#scenes button").forEach(btn => {
      btn.classList.toggle("on", btn.dataset.scene === state.scene);
    });

    renderBanner();

    const app = document.getElementById("app");
    if (!app) return;
    if (state.scene === "txt-import") app.innerHTML = renderSceneTxtImport();
    else if (state.scene === "mixed-import") app.innerHTML = renderSceneMixedImport();
    else if (state.scene === "library") app.innerHTML = renderSceneLibrary();
    else app.innerHTML = renderSceneResplit();

    bindEvents();
  }

  function bindEvents() {
    document.querySelectorAll("[data-sample]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.sampleId = btn.dataset.sample;
        state.encoding = "auto";
        state.presetId = "smart";
        state.pattern = PRESETS[0].pattern;
        state.maxHeadingLen = PRESETS[0].maxHeadingLen;
        state.maxChapterChars = PRESETS[0].maxChapterChars;
        state.skipLeadingToc = false;
        state.selectedChapter = 0;
        state.aiPrompt = "";
        state.aiFeedback = null;
        render();
      });
    });

    document.getElementById("btn-enc-toggle")?.addEventListener("click", e => {
      e.stopPropagation();
      state.encMenuOpen = !state.encMenuOpen;
      render();
    });

    document.querySelectorAll("[data-enc-opt]").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        state.encoding = btn.dataset.encOpt;
        state.encMenuOpen = false;
        render();
      });
    });

    const fixEnc = document.getElementById("btn-fix-enc");
    if (fixEnc) {
      fixEnc.addEventListener("click", () => {
        state.encoding = "auto";
        render();
      });
    }

    document.getElementById("btn-ai-auto")?.addEventListener("click", () => runAiGenerate(""));
    document.getElementById("btn-warn-ai")?.addEventListener("click", () => runAiGenerate(""));

    const aiInput = document.getElementById("ai-prompt-input");
    if (aiInput) {
      aiInput.addEventListener("input", e => {
        state.aiPrompt = e.target.value;
      });
      aiInput.addEventListener("keydown", e => {
        if (e.key === "Enter") runAiGenerate(state.aiPrompt);
      });
    }

    document
      .getElementById("btn-ai-send")
      ?.addEventListener("click", () => runAiGenerate(state.aiPrompt));

    document.querySelectorAll("[data-ai-hint]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.aiPrompt = btn.dataset.aiHint;
        runAiGenerate(state.aiPrompt);
      });
    });

    document.getElementById("btn-save-preset")?.addEventListener("click", () => {
      const label = (state.aiFeedback?.ruleLabel || "自定义规则").replace(/^AI · /, "");
      const id = `custom-${Date.now()}`;
      state.customPresets.push({
        id,
        label: `★ ${label.slice(0, 8)}`,
        pattern: state.pattern,
        maxHeadingLen: state.maxHeadingLen,
        maxChapterChars: state.maxChapterChars,
        skipLeadingToc: state.skipLeadingToc,
      });
      state.presetId = id;
      render();
      showToast("已保存为常用分章预设");
    });

    document.querySelectorAll("[data-preset]").forEach(btn => {
      btn.addEventListener("click", () => {
        const found = [...PRESETS, ...state.customPresets].find(p => p.id === btn.dataset.preset);
        if (!found) return;
        state.presetId = found.id;
        state.pattern = found.pattern;
        state.maxHeadingLen = found.maxHeadingLen;
        state.maxChapterChars = found.maxChapterChars;
        state.skipLeadingToc = Boolean(found.skipLeadingToc);
        state.selectedChapter = 0;
        render();
      });
    });

    document.getElementById("btn-adv-toggle")?.addEventListener("click", () => {
      state.advOpen = !state.advOpen;
      render();
    });

    const regexInput = document.getElementById("regex-input");
    if (regexInput) {
      regexInput.addEventListener("input", e => {
        state.pattern = e.target.value;
        state.presetId = "custom";
        state.selectedChapter = 0;
        render();
        const next = document.getElementById("regex-input");
        if (next) {
          next.focus();
          next.setSelectionRange(next.value.length, next.value.length);
        }
      });
    }

    document.getElementById("max-head-input")?.addEventListener("change", e => {
      state.maxHeadingLen = Number(e.target.value) || 48;
      render();
    });

    document.getElementById("max-chars-input")?.addEventListener("change", e => {
      state.maxChapterChars = Number(e.target.value) || 20000;
      render();
    });

    document.getElementById("skip-toc-check")?.addEventListener("change", e => {
      state.skipLeadingToc = e.target.checked;
      state.selectedChapter = 0;
      render();
    });

    document.getElementById("skip-next-check")?.addEventListener("change", e => {
      state.skipNextSingleTxt = e.target.checked;
    });

    document.querySelectorAll("[data-chapter]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.selectedChapter = Number(btn.dataset.chapter);
        render();
      });
    });

    document.getElementById("btn-confirm-txt")?.addEventListener("click", () => {
      showToast("已锁定分章规则并写入 ebooks.parse_options");
      state.scene = "resplit";
      render();
    });

    document.getElementById("btn-cancel-txt")?.addEventListener("click", () => {
      state.scene = "library";
      render();
    });

    // 场景 2
    document.querySelectorAll("[data-mix-check]").forEach(cb => {
      cb.addEventListener("change", e => {
        const target = state.mixedItems.find(i => i.id === cb.dataset.mixCheck);
        if (target) target.checked = e.target.checked;
        render();
      });
    });

    document.querySelectorAll("[data-open-txt-rule]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.sampleId = btn.dataset.openTxtRule === "m4" ? "scifi" : "diary";
        state.scene = "txt-import";
        render();
      });
    });

    document.getElementById("btn-batch-ai-txt")?.addEventListener("click", () => {
      state.mixedItems.forEach(item => {
        if (item.format === "txt") {
          item.txtRule = "✦ AI 已识别";
          item.txtChapters = item.id === "m4" ? 7 : 6;
        }
      });
      render();
      showToast("已为本批全部 TXT 自动生成分章规则");
    });

    document.getElementById("btn-mix-confirm")?.addEventListener("click", () => {
      state.scene = "library";
      render();
      showToast("已导入 5 本电子书（已跳过 1 本 DRM 加密文件）");
    });

    document.getElementById("btn-mix-cancel")?.addEventListener("click", () => {
      state.scene = "library";
      render();
    });

    // 场景 3
    document.querySelectorAll("[data-lib-fmt]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.libraryFormat = btn.dataset.libFmt;
        render();
      });
    });

    document.getElementById("btn-lib-goto-import")?.addEventListener("click", () => {
      state.scene = "txt-import";
      render();
    });

    document.getElementById("btn-lib-goto-mix")?.addEventListener("click", () => {
      state.scene = "mixed-import";
      render();
    });

    document.querySelectorAll("[data-open-book]").forEach(card => {
      card.addEventListener("click", () => {
        state.scene = "resplit";
        render();
      });
    });

    // 场景 4
    document.querySelectorAll("[data-read-ch]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.readerChapter = Number(btn.dataset.readCh);
        state.readerFlash = false;
        render();
      });
    });

    document.querySelectorAll("[data-jump-ch]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.readerChapter = Number(btn.dataset.jumpCh);
        state.readerFlash = true;
        render();
        showToast("已通过 :ebookref 精准回跳到对应章节并闪烁定位");
        setTimeout(() => {
          state.readerFlash = false;
          render();
        }, 1200);
      });
    });

    document.getElementById("btn-open-resplit")?.addEventListener("click", () => {
      state.resplitOpen = true;
      render();
    });

    document.getElementById("btn-close-resplit")?.addEventListener("click", () => {
      state.resplitOpen = false;
      render();
    });

    document.getElementById("btn-apply-resplit")?.addEventListener("click", () => {
      const val = document.getElementById("resplit-prompt")?.value?.trim() || "AI 自定义重分章";
      state.resplitAppliedLabel = `AI · ${val.slice(0, 14)}`;
      state.resplitOpen = false;
      render();
      showToast("已更新 parse_options 并重建 AI 索引（旧标注通过原文重定位）");
    });
  }

  document.querySelectorAll("#scenes button").forEach(btn => {
    btn.addEventListener("click", () => {
      state.scene = btn.dataset.scene;
      render();
    });
  });

  document.getElementById("btn-mode")?.addEventListener("click", () => {
    state.mode = state.mode === "light" ? "dark" : "light";
    render();
  });

  document.getElementById("btn-reset")?.addEventListener("click", () => {
    const keepMode = state.mode;
    state = initialState();
    state.mode = keepMode;
    render();
    showToast("已重置演示状态");
  });

  document.addEventListener("click", () => {
    if (state.encMenuOpen) {
      state.encMenuOpen = false;
      render();
    }
  });

  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && state.encMenuOpen) {
      state.encMenuOpen = false;
      render();
    }
  });

  render();
})();
