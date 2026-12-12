window.BATCH1_SCENES = window.BATCH1_SCENES || [];
window.BATCH1_SCENES.push(`
<!-- ═════════ 0 架构与总表 ═════════ -->
<section class="scene" data-scene="overview">
  <p class="scene-intro">
    <b>结论：不需要注册到 <code>toolCallRendererRegistry</code></b>（那是给外部插件工具兜底用的）。所有内置宿主工具统一走移动端 <code>features/aiChat/tools/</code> 的 4 个槽位：<b>ToolRow（40px 轻行）</b>、<b>ApprovalCard（统一写入确认）</b>、<b>ResultCard（写入回执与互动卡）</b>、<b>ToolDetailSheet（只读详情抽屉）</b>。第一批 23 个工具里，只有 <b>2 个</b>（<code>pomodoro_control</code>、<code>open_app_target</code>）需要在 <code>ResultCard</code> 里新增互动卡片模板，其余全部复用既有卡片。
  </p>
  <div class="cards wide">
    <div class="card" style="flex:1;min-width:100%">
      <h3>第一批 23 个工具 × 移动端 4 层渲染落点</h3>
      <div style="overflow-x:auto">
        <table class="spec-table">
          <thead>
            <tr>
              <th>模块</th>
              <th>工具名</th>
              <th>风险</th>
              <th>确认卡（ApprovalCard）</th>
              <th>完成态（ToolRow / ResultCard）</th>
              <th>卡内用户交互</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>番茄专注</td>
              <td class="mono-col">pomodoro_query</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批</td>
              <td>40px 轻行 + 底部详情面板（状态/预设/统计/记录）</td>
              <td>点行看抽屉</td>
            </tr>
            <tr>
              <td>番茄专注</td>
              <td class="mono-col">pomodoro_control</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>字段预览（有进行中番茄时附冲突提醒；删预设标红）</td>
              <td><b>新增：实时番茄互动卡</b>（结束后固化为静态回执）</td>
              <td>行内暂停/继续 + 进入专注</td>
            </tr>
            <tr>
              <td>文章管理</td>
              <td class="mono-col">create_article</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>复用 <code>noteDraft</code> 富文本草稿（标题+标签+提意见重写）</td>
              <td>复用 <code>NoteWriteResultCard</code></td>
              <td>查看 / 详情 / 改标签 / 撤销</td>
            </tr>
            <tr>
              <td>文章管理</td>
              <td class="mono-col">update_article_title / set_article_pinned / update_article_tags</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>查库回填旧值，字段 Diff（旧值划掉 → 新值）</td>
              <td>复用 <code>Card</code>（变了的字段高亮）</td>
              <td>查看 ›</td>
            </tr>
            <tr>
              <td>文章管理</td>
              <td class="mono-col">delete_article</td>
              <td><span class="pill-risk d">危险</span></td>
              <td>红框危险卡（回填真实标题与摘要）</td>
              <td>复用 <code>Card</code>（整条划掉，无查看）</td>
              <td>无</td>
            </tr>
            <tr>
              <td>卡片补全</td>
              <td class="mono-col">set_card_pinned / update_card_tags / delete_card</td>
              <td><span class="pill-risk d">修改/危险</span></td>
              <td>查库回填卡片首行摘录；标签 Diff / 删卡红框</td>
              <td>复用 <code>Card</code>（标签 Diff 胶囊 / 删除划掉）</td>
              <td>查看 ›（非删除）</td>
            </tr>
            <tr>
              <td>日记补全</td>
              <td class="mono-col">manage_diary_segment</td>
              <td><span class="pill-risk d">修改/危险</span></td>
              <td><code>set_tags</code> 走标签 Diff；<code>delete</code>/<code>delete_tag</code> 红框并报影响条数</td>
              <td>复用 <code>Card</code></td>
              <td>查看 ›（非删除）</td>
            </tr>
            <tr>
              <td>内容连接</td>
              <td class="mono-col">add_content_link / remove_content_link</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>反查两端实体类型与标题，展示 <code>A ⇄ B</code></td>
              <td>双端节点连接结果卡 / 划线解除卡</td>
              <td>两端均可点击跳对应笔记</td>
            </tr>
            <tr>
              <td>项目文档</td>
              <td class="mono-col">create_project_document</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>复用 <code>noteDraft</code> 富文本草稿（附项目/目录路径）</td>
              <td>复用 <code>NoteWriteResultCard</code></td>
              <td>查看 / 详情 / 改标签 / 撤销</td>
            </tr>
            <tr>
              <td>项目文档</td>
              <td class="mono-col">manage_project / update_project_document_* / link_to_project / move_project_document / delete_project_document</td>
              <td><span class="pill-risk d">修改/危险</span></td>
              <td>翻译为「项目名 / 父文档名」路径 Diff；删除说明剩余挂载与子树清理</td>
              <td>复用 <code>Card</code></td>
              <td>查看项目/文档 ›（非删除）</td>
            </tr>
            <tr>
              <td>上下文导航</td>
              <td class="mono-col">get_current_context / get_app_info</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批</td>
              <td>40px 轻行 + 底部详情面板</td>
              <td>抽屉内可点关联笔记</td>
            </tr>
            <tr>
              <td>上下文导航</td>
              <td class="mono-col">open_app_target</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批（不强行抢跳）</td>
              <td><b>新增：直达入口卡</b>（同 <code>FlashcardPracticeCard</code>）</td>
              <td>点按「打开」推入目标页</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h3>实现侧顺手修正</h3>
      <ul>
        <li><code>interactions.ts</code> 目前硬编码了 <code>WRITE_TOOLS</code> 集合决定确认卡风险文案，导致新写入工具（甚至已有 <code>flashcard_manage</code>）会落成「执行操作」；实现时改为统一读 <code>isWriteTool(toolName)</code>。</li>
        <li><code>tool.ts</code> 的 <code>HOST_TOOL_GROUPS</code> 同步扩充「番茄专注」「项目与文档」「文章与连接」「上下文导航」分组，供「我的 › AI › MCP 服务器」整组或逐个工具启停。</li>
        <li>移动端番茄暂无白噪音，<code>pomodoro_control</code> 不暴露 <code>set_sound</code>。</li>
      </ul>
    </div>

    <div class="card">
      <h3>动工前待你确认（4 项）</h3>
      <ol>
        <li><b><code>open_app_target</code></b>：选方案 A（出直达入口卡，点一下再跳，见第 4 页）还是方案 B（自动抢跳）？</li>
        <li><b><code>pomodoro_control</code></b>：活动态是否做实时倒计时 + 行内暂停/继续 + 进入专注（见第 1 页）？</li>
        <li><b><code>create_article</code> / <code>create_project_document</code></b>：是否复用 <code>create_card</code> 的富文本草稿 + 「提意见重写」+ 底部「详情 / 改标签 / 撤销」（见第 2、3 页）？</li>
        <li><b>远程 MCP 导入</b>：<code>McpPage</code> 右上角「＋」改为弹出两项菜单（手动添加 / 粘贴 JSON 导入，见第 5 页），是否认可？</li>
      </ol>
    </div>
  </div>
</section>
`);
