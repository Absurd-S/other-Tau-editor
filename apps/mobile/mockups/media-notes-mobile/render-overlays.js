/* 渲染器：自适应浮层 + 插件 Picker 统一宿主容器（md 走 BottomSheet/500px，lg 走高 Sheet/660px）
 * 演示宿主如何直接挂载 Bilibili (md)、小宇宙 (md)、OpenList 网盘目录 (lg) 的现有 React Picker 组件。
 */
window.MediaMockOverlays = (function () {
  const { icon } = window.MediaMockIcons;
  const { buildTagTree, statusLabel, countItemNotes } = window.MediaMockData;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderTagNodes(nodes, selectedTag, depth = 0) {
    return nodes
      .map(
        n => `
      <button class="tree-row ${selectedTag === n.path ? "on" : ""}" style="padding-left:${10 + depth * 18}px"
              data-act="pick-tag" data-tag="${esc(n.path)}">
        ${icon("tag", 14)}
        <span>${esc(n.name)}</span>
        <span class="tree-count">${n.count}</span>
      </button>
      ${n.children.length ? renderTagNodes(n.children, selectedTag, depth + 1) : ""}
    `
      )
      .join("");
  }

  function renderMetaMenuBody(state) {
    const item = state.items.find(i => i.key === state.activeKey) || state.items[0];
    if (!item) return "";
    return `
      <div class="field-group">
        <span class="field-label">观看 / 收听状态</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${["done", "watching", "unwatched", "archived"]
            .map(
              st => `
            <button class="chip ${item.watchStatus === st ? "on" : ""}" data-act="set-item-status" data-key="${
              item.key
            }" data-status="${st}">
              <span class="st-dot ${st}"></span>
              <span>${statusLabel(st, item.kind)}</span>
            </button>`
            )
            .join("")}
        </div>
      </div>

      <div class="field-group">
        <span class="field-label">标签与关联项目</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${
            item.tags.length
              ? item.tags
                  .map(t => `<span class="chip">${icon("tag", 12)}#${esc(t)}</span>`)
                  .join("")
              : `<span style="font-size:12.5px;color:var(--tau-ink-3)">暂无标签</span>`
          }
        </div>
        ${
          item.linkedProjects.length
            ? `<div style="font-size:12.5px;color:var(--tau-ink-2);margin-top:2px">
                所属项目：${item.linkedProjects.map(p => `<b>${esc(p.title)}</b>`).join("、")}
              </div>`
            : ""
        }
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;padding-top:4px;border-top:1px solid var(--tau-line-2)">
        <button class="option-row" data-act="open-overlay" data-overlay="item-info">
          <span class="option-icon" style="background:var(--tau-bg-hover);color:var(--tau-ink-1)">${icon("info", 18)}</span>
          <div style="flex:1">
            <div style="font-size:14px;font-weight:600">编辑条目信息</div>
            <div style="font-size:12px;color:var(--tau-ink-2)">修改标题、讲者、层级标签与一句话备注</div>
          </div>
          ${icon("chevron-right", 17)}
        </button>

        <button class="option-row" data-act="open-overlay" data-overlay="delete-confirm">
          <span class="option-icon" style="background:var(--tau-danger-soft);color:var(--tau-danger)">${icon("trash", 18)}</span>
          <div style="flex:1">
            <div style="font-size:14px;font-weight:600;color:var(--tau-danger)">从音视频库彻底删除</div>
            <div style="font-size:12px;color:var(--tau-ink-2)">删除前展示关联项目与笔记影响评估</div>
          </div>
          ${icon("chevron-right", 17)}
        </button>
      </div>
    `;
  }

  function renderBilibiliPickerMock() {
    return `
      <form data-form="add-bilibili" style="display:flex;flex-direction:column;gap:12px">
        <div class="field-group">
          <label class="field-label">Bilibili 链接（单集 / 分 P / 合集）</label>
          <input class="field-input" name="url" value="https://www.bilibili.com/video/BV1mT421k7zM" />
        </div>
        <div class="picker-list-box">
          <div class="picker-list-head">
            <span>合集「MP4 容器与 Rust 封装实战」</span>
            <span>已选 2 / 3</span>
          </div>
          <div class="picker-list-row on">
            <span class="chk-circle on" style="width:18px;height:18px">${icon("check", 11)}</span>
            <span style="flex:1">P1 · MP4 与 fMP4 Box 结构剖析</span>
            <span style="font-family:var(--mono);font-size:11.5px;color:var(--tau-ink-3)">28:40</span>
          </div>
          <div class="picker-list-row on">
            <span class="chk-circle on" style="width:18px;height:18px">${icon("check", 11)}</span>
            <span style="flex:1">P2 · shiguredo_mp4 无损合并音视频流</span>
            <span style="font-family:var(--mono);font-size:11.5px;color:var(--tau-ink-3)">21:15</span>
          </div>
          <div class="picker-list-row">
            <span class="chk-circle" style="width:18px;height:18px"></span>
            <span style="flex:1">P3 · iOS/Android 播放缓存与 Range 代理</span>
            <span style="font-family:var(--mono);font-size:11.5px;color:var(--tau-ink-3)">19:05</span>
          </div>
        </div>
        <div class="field-group">
          <label class="field-label">清晰度</label>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <span class="chip on">1080P 高清</span>
            <span class="chip">720P 流畅</span>
            <span class="chip">仅添加为音频</span>
          </div>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button type="button" class="secondary-btn" data-act="set-add-sub" data-sub="menu">返回</button>
          <button type="submit" class="primary-btn">${icon("plus", 16)}确认添加选中 (2)</button>
        </div>
      </form>
    `;
  }

  function renderOpenListPickerMock() {
    return `
      <div style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--tau-ink-2);flex-wrap:wrap">
        <span class="chip">NAS-Home</span>
        <span>/</span>
        <span class="chip">技术课程</span>
        <span>/</span>
        <span class="chip on">MIT 6.824</span>
      </div>
      <div class="picker-list-box">
        <div class="picker-list-head">
          <span>MIT 6.824</span>
          <span>已选 1 项</span>
        </div>
        <div class="picker-list-row">
          ${icon("folder", 16)}
          <span style="flex:1;font-weight:600">Slides &amp; Papers</span>
          ${icon("chevron-right", 15)}
        </div>
        <div class="picker-list-row on">
          <span class="chk-circle on" style="width:18px;height:18px">${icon("check", 11)}</span>
          ${icon("video", 16)}
          <span style="flex:1">Lec06_Raft_Consensus_Part1.mp4</span>
          <span class="tiny-tag">含 .srt</span>
        </div>
        <div class="picker-list-row">
          <span class="chk-circle" style="width:18px;height:18px"></span>
          ${icon("video", 16)}
          <span style="flex:1">Lec07_Raft_Consensus_Part2.mp4</span>
          <span class="tiny-tag">含 .srt</span>
        </div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button type="button" class="secondary-btn" data-act="set-add-sub" data-sub="menu">返回</button>
        <button type="button" class="primary-btn" data-act="add-openlist-demo">${icon("plus", 16)}添加选中视频</button>
      </div>
    `;
  }

  function renderXiaoyuzhouPickerMock() {
    return `
      <form data-form="add-xiaoyuzhou" style="display:flex;flex-direction:column;gap:12px">
        <div class="field-group">
          <label class="field-label">小宇宙单集链接</label>
          <input class="field-input" name="url" value="https://www.xiaoyuzhoufm.com/episode/6741f9a2" />
        </div>
        <div style="padding:11px 12px;border-radius:12px;border:1px solid var(--tau-line-1);display:flex;align-items:center;gap:10px">
          <span class="option-icon" style="background:var(--tau-tag-1-soft);color:var(--tau-tag-1)">${icon("audio", 19)}</span>
          <div style="flex:1;min-width:0">
            <div style="font-size:13.5px;font-weight:700;color:var(--tau-ink-1)">Vol.91 · 本地优先应用的多端架构实践</div>
            <div style="font-size:12px;color:var(--tau-ink-2)">产品沉思录 · 46:18</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button type="button" class="secondary-btn" data-act="set-add-sub" data-sub="menu">返回</button>
          <button type="submit" class="primary-btn">${icon("plus", 16)}添加到音视频库</button>
        </div>
      </form>
    `;
  }

  function renderAddBody(state) {
    if (state.addSubView === "bilibili") return renderBilibiliPickerMock();
    if (state.addSubView === "openlist") return renderOpenListPickerMock();
    if (state.addSubView === "xiaoyuzhou") return renderXiaoyuzhouPickerMock();

    return `
      <div class="field-label">内置来源</div>
      <button class="option-row" data-act="start-recording">
        <span class="option-icon" style="background:var(--tau-danger-soft);color:var(--tau-danger)">${icon("mic", 20)}</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:14px;font-weight:700;color:var(--tau-ink-1)">立即录音</div>
          <div style="font-size:12px;color:var(--tau-ink-2);margin-top:1px">单段直录 M4A，边录边在富文本编辑器里打点记笔记</div>
        </div>
        ${icon("chevron-right", 18)}
      </button>

      <button class="option-row" data-act="import-local-demo">
        <span class="option-icon" style="background:var(--tau-accent-soft);color:var(--tau-accent-text)">${icon("folder", 20)}</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:14px;font-weight:700;color:var(--tau-ink-1)">从本机文件导入</div>
          <div style="font-size:12px;color:var(--tau-ink-2);margin-top:1px">系统文件选择器多选 MP4 / MOV / M4A / MP3</div>
        </div>
        ${icon("chevron-right", 18)}
      </button>

      <div class="field-label" style="margin-top:4px">在线插件</div>
      <button class="option-row" data-act="set-add-sub" data-sub="bilibili">
        <span class="option-icon" style="background:var(--tau-info-soft);color:var(--tau-info)">${icon("video", 19)}</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:14px;font-weight:700;color:var(--tau-ink-1)">Bilibili</div>
          <div style="font-size:12px;color:var(--tau-ink-2);margin-top:1px">粘贴单集或合集链接，选择清晰度添加</div>
        </div>
        ${icon("chevron-right", 18)}
      </button>

      <button class="option-row" data-act="set-add-sub" data-sub="xiaoyuzhou">
        <span class="option-icon" style="background:var(--tau-tag-1-soft);color:var(--tau-tag-1)">${icon("audio", 19)}</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:14px;font-weight:700;color:var(--tau-ink-1)">小宇宙</div>
          <div style="font-size:12px;color:var(--tau-ink-2);margin-top:1px">粘贴单集链接，在线收听播客</div>
        </div>
        ${icon("chevron-right", 18)}
      </button>

      <button class="option-row" data-act="set-add-sub" data-sub="openlist">
        <span class="option-icon" style="background:var(--tau-tag-3-soft);color:var(--tau-tag-3)">${icon("cloud", 19)}</span>
        <div style="flex:1;min-width:0">
          <div style="font-size:14px;font-weight:700;color:var(--tau-ink-1)">OpenList</div>
          <div style="font-size:12px;color:var(--tau-ink-2);margin-top:1px">浏览网盘与 NAS 目录中的视频和音频</div>
        </div>
        ${icon("chevron-right", 18)}
      </button>
    `;
  }

  function renderTagsBody(state) {
    const tree = buildTagTree(state.items);
    const total = state.items.filter(i => i.watchStatus !== "archived").length;
    return `
      <div style="display:flex;flex-direction:column;gap:2px">
        <button class="tree-row ${!state.filter.tag ? "on" : ""}" data-act="pick-tag" data-tag="">
          ${icon("film-media", 15)}
          <span>全部未归档</span>
          <span class="tree-count">${total}</span>
        </button>
        ${renderTagNodes(tree, state.filter.tag)}
      </div>
      <div style="font-size:12px;color:var(--tau-ink-3);line-height:1.55;padding-top:6px;border-top:1px solid var(--tau-line-2)">
        层级标签（如 <code>技术/Rust</code>）与桌面端双向同步；选父级自动聚合全部子标签条目。
      </div>
    `;
  }

  function renderItemInfoBody(state) {
    const item = state.items.find(i => i.key === state.activeKey) || state.items[0];
    if (!item) return "";
    return `
      <form data-form="save-info" data-key="${item.key}" style="display:flex;flex-direction:column;gap:12px">
        <div class="field-group">
          <label class="field-label">标题</label>
          <input class="field-input" name="title" value="${esc(item.title)}" />
        </div>
        <div class="field-group">
          <label class="field-label">讲者 / 作者</label>
          <input class="field-input" name="author" value="${esc(item.author)}" />
        </div>
        <div class="field-group">
          <label class="field-label">层级标签（逗号分隔）</label>
          <input class="field-input" name="tags" value="${esc(item.tags.join(", "))}" placeholder="例如：技术/Rust, 系统/异步" />
        </div>
        <div class="field-group">
          <label class="field-label">一句话备注</label>
          <textarea class="field-textarea" name="memo" rows="3" placeholder="记录核心收获或观看目的…">${esc(item.memo)}</textarea>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button type="button" class="secondary-btn" data-act="close-overlay">取消</button>
          <button type="submit" class="primary-btn">保存修改</button>
        </div>
      </form>
    `;
  }

  function renderBatchTagBody(state) {
    const presets = ["技术/Rust", "技术/移动端", "产品/设计", "工作/会议", "待精读"];
    return `
      <div style="font-size:13px;color:var(--tau-ink-2)">
        为已选中的 <b>${state.batch.selected.length}</b> 条音视频追加层级标签：
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        ${presets
          .map(
            t =>
              `<button class="chip" data-act="apply-batch-tag" data-tag="${esc(t)}">#${esc(t)}</button>`
          )
          .join("")}
      </div>
    `;
  }

  function renderDeleteConfirmBody(state) {
    const keys =
      state.batch.active && state.batch.selected.length ? state.batch.selected : [state.activeKey];
    const targets = state.items.filter(i => keys.includes(i.key));
    const projCount = targets.reduce((s, i) => s + i.linkedProjects.length, 0);
    const noteCount = targets.reduce((s, i) => s + countItemNotes(i), 0);
    return `
      <div style="padding:12px 13px;border-radius:13px;background:var(--tau-danger-soft);color:var(--tau-danger);font-size:13px;line-height:1.6">
        <b>删除影响评估：</b>将彻底移除 <b>${targets.length}</b> 条音视频资产，同时影响 <b>${projCount}</b> 处项目引用与 <b>${noteCount}</b> 篇关联笔记文档。
      </div>
      <p style="font-size:12.5px;color:var(--tau-ink-2);line-height:1.6">
        注：在「项目」内移除音视频仅解除引用、保留库内资产；此处为音视频库内彻底删除。
      </p>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button class="secondary-btn" data-act="close-overlay">取消</button>
        <button class="danger-btn" data-act="confirm-delete">确认彻底删除</button>
      </div>
    `;
  }

  function renderOverlay(state) {
    const type = state.overlay;
    if (!type) return `<div class="overlay-root"></div>`;

    const addTitleMap = {
      menu: "添加音视频",
      bilibili: "Bilibili · 选择视频",
      xiaoyuzhou: "小宇宙 · 选择单集",
      openlist: "OpenList · 浏览网盘媒体",
    };

    const isLgPicker = type === "add" && state.addSubView === "openlist";
    const metaMap = {
      "meta-menu": { title: "状态与条目选项", mode: "mode-right" },
      add: {
        title: addTitleMap[state.addSubView] || "添加音视频",
        mode: isLgPicker ? "mode-lg" : "mode-center",
      },
      tags: { title: "层级标签筛选", mode: "mode-right" },
      "item-info": { title: "编辑音视频信息", mode: "mode-right" },
      "batch-tag": { title: "批量添加标签", mode: "mode-center" },
      "delete-confirm": { title: "彻底删除确认", mode: "mode-center" },
    };

    const meta = metaMap[type] || { title: "操作", mode: "mode-center" };
    let body = "";
    if (type === "meta-menu") body = renderMetaMenuBody(state);
    else if (type === "add") body = renderAddBody(state);
    else if (type === "tags") body = renderTagsBody(state);
    else if (type === "item-info") body = renderItemInfoBody(state);
    else if (type === "batch-tag") body = renderBatchTagBody(state);
    else if (type === "delete-confirm") body = renderDeleteConfirmBody(state);

    return `
      <div class="overlay-root open" role="dialog" aria-modal="true" aria-label="${esc(meta.title)}">
        <div class="overlay-scrim" data-act="close-overlay"></div>
        <div class="sheet-panel ${meta.mode}">
          <div class="sheet-handle"></div>
          <div class="sheet-head">
            <h3>${esc(meta.title)}</h3>
            <button class="icon-btn" style="width:32px;height:32px" data-act="close-overlay" title="关闭">
              ${icon("x", 18)}
            </button>
          </div>
          <div class="sheet-body">${body}</div>
        </div>
      </div>
    `;
  }

  return { renderOverlay };
})();
