window.BATCH2_SCENES = window.BATCH2_SCENES || [];
window.BATCH2_SCENES.push(`
<!-- ═════════ 0 架构与总表 ═════════ -->
<section class="scene" data-scene="overview">
  <p class="scene-intro">
    第二批共补齐 <b>14 个新工具 + 既有待办/日程工具升级</b>，继续沿用移动端 4 槽位渲染体系（<code>ToolRow</code> / <code>ApprovalCard</code> / <code>ResultCard</code> / <code>ToolDetailSheet</code>），不向 <code>toolCallRendererRegistry</code> 写特例。核心新增 <b>2 种审批预览体</b>（正文 Diff、HTTP 外发请求）与 <b>1 种回执卡</b>（正文改写回执 + 冲突保护一键撤销），其余全部复用既有卡片语言。
  </p>

  <div class="cards wide">
    <div class="card" style="flex:1;min-width:100%">
      <h3>第二批 14 个新工具 × 移动端 4 层渲染落点</h3>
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
              <td>正文编辑</td>
              <td class="mono-col">resolve_entity_content_id</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批</td>
              <td>40px 轻行（显示实体名与 <code>contentId</code>）+ 详情抽屉</td>
              <td>抽屉内点击直达原笔记</td>
            </tr>
            <tr>
              <td>正文编辑</td>
              <td class="mono-col">find_content_ranges</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批</td>
              <td>40px 轻行（命中数）+ 命中片段候选抽屉</td>
              <td>查看每处命中句与上下文</td>
            </tr>
            <tr>
              <td>正文编辑</td>
              <td class="mono-col">apply_content_edit_operations</td>
              <td><span class="pill-risk w">修改</span></td>
              <td><b>新增：正文 Diff 审批卡</b>（前 2 块红删绿增 + 理由 + 提意见重写 + 全文 Diff 抽屉；<code>dryRun</code> 走轻行）</td>
              <td><b>新增：正文改写结果卡</b>（改动统计 + 摘录 + 冲突校验撤销）</td>
              <td>查看 › / 查看 Diff / 一键撤销</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">query_task_directories / get_task_object</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批</td>
              <td>40px 轻行 + 目录/对象属性详情抽屉</td>
              <td>点行查看色点、规则与关联笔记</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">manage_task_directory</td>
              <td><span class="pill-risk d">修改/危险</span></td>
              <td>色点 + 名称 Diff；删除清单/日历走红框并报内含条目数</td>
              <td>复用 <code>Card</code>（带目录色点与操作回执）</td>
              <td>查看清单/日历 ›（非删除）</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">manage_task_relation</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>关联笔记复用 <code>A ⇄ B</code> 双端卡；日程转待办/解绑排期走字段对比</td>
              <td>关联笔记复用双端连接卡；流转操作复用 <code>Card</code></td>
              <td>两端均可直达对应待办/笔记</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">query_todo_occurrence_states</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批</td>
              <td>40px 轻行 + 周期实例时间轴抽屉（完成 / 跳过 / 改期）</td>
              <td>点行查看各次历史状态</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">set_todo_recurrence</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>把 RRULE 翻译为自然语言中文 + 生效日期（<code>rule=null</code> 提示保留历史）</td>
              <td>复用 <code>Card</code>（高亮重复规则胶囊）</td>
              <td>查看待办 ›</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">update_todo_occurrence</td>
              <td><span class="pill-risk w">修改</span></td>
              <td>字段预览 + 明确提示「仅影响该次实例，不改后续周期」</td>
              <td>复用 <code>Card</code>（高亮单次跳过 / 改期时间）</td>
              <td>查看待办 ›</td>
            </tr>
            <tr>
              <td>待办日程</td>
              <td class="mono-col">query_task_operations / undo_task_operation</td>
              <td><span class="pill-risk w">只读/修改</span></td>
              <td>查询免审批；撤销反查原操作快照，若后续被手工改过标冲突警告</td>
              <td>查询走操作流水抽屉；撤销复用 <code>Card</code>（回滚回执）</td>
              <td>查看还原后的对象 ›</td>
            </tr>
            <tr>
              <td>既有升级</td>
              <td class="mono-col">query_todos / create_todo / update_todo / *_calendar_event</td>
              <td><span class="pill-risk w">只读/修改</span></td>
              <td>补齐提醒时间与周期字段预览</td>
              <td><code>query_todos(document)</code> 展示正文待办与来源笔记；卡片新增铃铛与重复胶囊</td>
              <td>正文待办点击直达来源笔记</td>
            </tr>
            <tr>
              <td>网络请求</td>
              <td class="mono-col">http_fetch</td>
              <td><span class="pill-risk e">外部执行</span></td>
              <td><b>新增：HTTP 请求审批卡</b>（方法徽章 + 加粗域名 + 路径 + 脱敏头 + 折叠请求体）</td>
              <td>40px 轻行（<code>200 OK · 14.2 KB</code>）+ 响应头/体详情抽屉</td>
              <td>展开请求头 / 复制响应体</td>
            </tr>
            <tr>
              <td>视觉读图</td>
              <td class="mono-col">read_image</td>
              <td><span class="pill-risk r">只读</span></td>
              <td>免审批（非视觉模型提前阻断并友好提示切换模型）</td>
              <td>40px 轻行（带 22px 微缩略图）+ 图片元信息预览抽屉</td>
              <td>点图进入全屏大图查看器</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <h3>底座前置改造清单（实现前需同步）</h3>
      <ul class="issue-list">
        <li><b>@tau/ai 多模态工具结果</b>：扩展 <code>AiToolResult.modelContent</code> 支持 <code>{ type: "image", image }</code> 块（供 <code>read_image</code>），并在调用前检查当前模型 <code>image</code> 输入能力。</li>
        <li><b>移动端原生命令补口</b>：新增带超时、响应上限与内网地址防护的原生 <code>ai_http_fetch</code>；待办层补 <code>todo_delete_group</code>、日程转待办及 AI 操作回执表/回滚器。</li>
        <li><b>桌面差异取舍</b>：桌面 <code>ask_about_content</code> 强依赖分栏编辑器批注锚点，移动端直接复用已有 <code>ask-question</code>，不重复造轮子。</li>
      </ul>
    </div>

    <div class="card">
      <h3>需你拍板的 3 个交互边界</h3>
      <ul>
        <li><b>正文 Diff「本次对话不再询问」</b>：是否对 <code>apply_content_edit_operations</code> 保留「本次对话不再询问」？（建议保留，但若 <code>baseHash</code> 冲突或单次改动超过整篇 50% 仍强制弹出确认）。</li>
        <li><b><code>http_fetch</code> 免确认粒度</b>：建议仅对 <b>同域名 GET/HEAD</b> 提供「本次对话不再询问 <code>api.github.com</code>」，对 <code>POST/PUT/DELETE</code> 始终逐次确认，防止外发数据绕过。</li>
        <li><b><code>read_image</code> 外链策略</b>：允许免审批读取 <code>generate_image</code> 产物与 <code>data:image</code>；若为外部 <code>http(s)</code> 图片 URL，按只读直通还是同样走一次域名确认？当前稿按只读直通（仅限图片 MIME）呈现。</li>
      </ul>
    </div>
  </div>
</section>
`);
