window.BATCH1_SCENES = window.BATCH1_SCENES || [];
window.BATCH1_SCENES.push(`
<!-- ═════════ 5 远程 MCP 粘贴 JSON 导入 ═════════ -->
<section class="scene" data-scene="mcp">
  <p class="scene-intro">
    完全沿用 <code>ai-capabilities-mobile</code> 与真实 <code>McpPage.tsx</code> / <code>McpServerPage.tsx</code> 的设置页视觉：<code>McpPage</code> 顶栏 <b>「＋」</b> 改为弹出两项菜单（手动添加 / 粘贴 JSON 导入），兼容 Claude Desktop / Cursor（<code>mcpServers</code>）与 VS Code（<code>servers</code>）格式，自动过滤移动端不支持的 <code>stdio</code> / <code>sse</code>，并对敏感请求头值脱敏展示、仅写入原生侧。
  </p>
  <div class="frames">
    <!-- 帧 1：MCP 列表页点「＋」弹出 ActionSheet -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div class="nav"><span class="ib" data-i="chevron-left" data-s="22"></span><span class="t">MCP 服务器</span><span class="ib" data-i="plus" data-s="20"></span></div>
        <div class="scr">
          <div class="gl">我添加的</div>
          <div class="grp">
            <div class="row"><span class="tile t-rose" data-i="server" data-s="16"></span><span class="mid"><b>Notion</b><span class="st ok">远程 · 12 个工具</span></span><span class="sw on"></span></div>
          </div>
          <div class="gl">Tau 自带<span>开关对下一轮生效</span></div>
          <div class="grp">
            <div class="row"><span class="tile t-acc" data-i="book-open" data-s="16"></span><span class="mid"><b>笔记与搜索</b><span class="st ok">4 个工具</span></span><span class="sw on"></span></div>
            <div class="row"><span class="tile t-acc" data-i="timer" data-s="16"></span><span class="mid"><b>番茄专注</b><span class="st ok">2 个工具</span></span><span class="sw on"></span></div>
            <div class="row"><span class="tile t-acc" data-i="list-checks" data-s="16"></span><span class="mid"><b>待办与日程</b><span class="st ok">9 个工具</span></span><span class="sw on"></span></div>
          </div>
        </div>
        <div class="mask"></div>
        <div class="sheet">
          <div class="grab"></div>
          <div class="sh-t"><span>添加远程 MCP</span><span class="x-btn" data-i="x" data-s="16"></span></div>
          <div class="grp" style="margin:0">
            <div class="row"><span class="tile t-rose" data-i="server" data-s="16"></span><span class="mid"><b>手动添加服务器</b><span>填写名称、URL 与请求头</span></span><span class="chev" data-i="chevron-right"></span></div>
            <div class="row"><span class="tile t-acc" data-i="file-code-2" data-s="16"></span><span class="mid"><b>粘贴 JSON 导入</b><span>兼容 Claude / Cursor / VS Code 配置</span></span><span class="chev" data-i="chevron-right"></span></div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>入口：顶栏「＋」弹出菜单<small>不增加页面常驻按钮；同时「Tau 自带」分组顺带展示了第一批新增的「番茄专注」等组。</small></div>
    </div>

    <!-- 帧 2：粘贴 JSON 导入页（可真实编辑与勾选） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div class="nav">
          <span class="ib" data-i="chevron-left" data-s="22"></span>
          <span class="t">导入 MCP 配置</span>
          <span class="txt brand" id="demo-mcp-submit">导入(2)</span>
        </div>
        <div class="scr" style="overflow-y:auto">
          <div class="gl">配置 JSON<a id="demo-mcp-sample" style="cursor:pointer">填入示例</a></div>
          <div class="json-card">
            <textarea id="demo-mcp-input" class="json-ta" rows="6" spellcheck="false"></textarea>
          </div>
          <div class="gl" id="demo-mcp-summary">识别结果 · 3 项（可导入 2 项）</div>
          <div class="grp" id="demo-mcp-list"></div>
          <div class="gn" style="padding:10px 20px 18px">请求头凭据仅提交给原生保存，不留存 WebView；同名服务器默认覆盖原配置，可取消勾选跳过。</div>
        </div>
        <div class="toast" id="demo-mcp-toast" style="bottom:28px;display:none"><span data-i="circle-check" data-s="14"></span><span id="demo-mcp-toast-txt">已导入 2 个服务器</span></div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>粘贴 JSON 与实时预览<span class="rec-badge">可编辑试玩</span><small>复用桌面 <code>parseServersJson</code> 规则：识别 <code>Notion</code> 同名覆盖、<code>Context7</code> 新建（请求头打码）、跳过 <code>stdio</code> 并逐行解释。</small></div>
      <details class="note" open><summary>安全与容错</summary><ul>
        <li>敏感键（<code>Authorization / Token / Key / Secret</code>）在预览行自动遮蔽中间字符。</li>
        <li>JSON 语法错误时，识别结果区显示红色 <code>banner err</code> 提示，右上角「导入」置灰。</li>
      </ul></details>
    </div>

    <!-- 帧 3：导入完成回到 MCP 列表页 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div class="nav"><span class="ib" data-i="chevron-left" data-s="22"></span><span class="t">MCP 服务器</span><span class="ib" data-i="plus" data-s="20"></span></div>
        <div class="scr">
          <div class="gl">我添加的</div>
          <div class="grp">
            <div class="row"><span class="tile t-rose" data-i="server" data-s="16"></span><span class="mid"><b>Notion</b><span class="st ok">已更新 · 12 个工具</span></span><span class="sw on"></span></div>
            <div class="row"><span class="tile t-rose" data-i="server" data-s="16"></span><span class="mid"><b>Context7</b><span class="st wait">正在连接…</span></span><span class="sw on"></span></div>
          </div>
          <div class="gl">Tau 自带<span>开关对下一轮生效</span></div>
          <div class="grp">
            <div class="row"><span class="tile t-acc" data-i="book-open" data-s="16"></span><span class="mid"><b>笔记与搜索</b><span class="st ok">4 个工具</span></span><span class="sw on"></span></div>
            <div class="row"><span class="tile t-acc" data-i="sticky-note" data-s="16"></span><span class="mid"><b>卡片、文章与日记</b><span class="st ok">12 个工具</span></span><span class="sw on"></span></div>
            <div class="row"><span class="tile t-acc" data-i="folder-kanban" data-s="16"></span><span class="mid"><b>项目与连接</b><span class="st ok">9 个工具</span></span><span class="sw on"></span></div>
            <div class="row"><span class="tile t-acc" data-i="timer" data-s="16"></span><span class="mid"><b>番茄专注</b><span class="st ok">2 个工具</span></span><span class="sw on"></span></div>
          </div>
        </div>
        <div class="toast" style="bottom:34px"><span data-i="circle-check" data-s="14"></span>已导入 2 个服务器，已跳过 1 个 stdio 配置</div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>导入完成回到列表<small>原生串行写入 <code>mcpServers</code> 后自动触发后台连接，列表实时显示连接中 → 已连接状态。</small></div>
    </div>
  </div>
</section>
`);
