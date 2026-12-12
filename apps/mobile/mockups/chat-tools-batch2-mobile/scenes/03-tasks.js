window.BATCH2_SCENES = window.BATCH2_SCENES || [];
window.BATCH2_SCENES.push(`
<!-- ═════════ 2 待办与日程补全 ═════════ -->
<section class="scene" data-scene="tasks">
  <p class="scene-intro">
    第二批把移动端待办与日程工具补齐到与桌面同构：新增 <b>清单/日历管理</b>、<b>待办关联笔记与日程转待办</b>、<b>周期规则与单次实例操作</b>、<b>正文待办查询</b>以及<b>操作回执与一键撤销</b>。所有写入均复用统一确认卡与结果卡语法，重点在确认卡把 RRULE、单次实例范围和目录删除影响翻译为人话。
  </p>
  <div class="frames">
    <!-- 帧 1：manage_task_directory 删除清单危险确认 + 改名/新建回执 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="整理待办清单"></div>
        <div class="v-thread">
          <div class="v-u">新建一个绿色的「Q4 发版」清单，再把旧的「临时草稿」清单删掉</div>
          <div class="tl">
            <div data-tr="ok|folder-open|查询待办清单|5 个清单"></div>
          </div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已新建待办清单<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge sage" data-i="folder-plus" data-s="14"></span>
              <span class="tt">
                <b>Q4 发版</b>
                <span class="chips">
                  <span class="chip"><i class="dir-dot c-sage" style="margin-right:4px"></i>青苔绿</span>
                  <span class="chip">待办清单</span>
                </span>
              </span>
            </div>
          </div>

          <div class="ap danger" style="margin-top:8px">
            <div class="hd"><span data-i="trash-2" data-s="20"></span>删除这个待办清单？</div>
            <div class="sub">删除后无法恢复</div>
            <div class="kv">
              <div class="r"><span>类型</span><span>待办清单</span></div>
              <div class="r"><span>清单</span><span class="dir-inline"><i class="dir-dot c-butter"></i>临时草稿</span></div>
              <div class="r"><span>影响</span><span>含 3 条未完成待办</span></div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span>删除清单会一并移除其下 3 条待办（系统收集箱与系统日历不可删除）</div>
            <div class="bts"><span>拒绝</span><span class="p">删除</span></div>
            <div class="alw">本次对话不再询问 <b>管理待办目录</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>清单/日历管理（manage_task_directory）<small>新建/修改/归档走标准确认与带色点结果卡；删除标红并查库报出内含未完成条目数。</small></div>
    </div>

    <!-- 帧 2：manage_task_relation（待办关联笔记 + 日程转待办） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="待办关联笔记"></div>
        <div class="v-thread">
          <div class="v-u">把「复盘同步方案」关联到同名文章，并把明天的评审日程转成高优待办</div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已关联笔记到待办</div>
            <div class="link-box">
              <div class="link-end">
                <span class="nbadge" style="margin:0" data-i="list-todo" data-s="14"></span>
                <span class="tt">复盘同步方案</span>
                <span class="kind">待办</span>
                <span data-i="chevron-right" data-s="14" style="color:var(--ink-3)"></span>
              </div>
              <div class="link-mid"><span data-i="link-2" data-s="12"></span>已关联参考笔记</div>
              <div class="link-end">
                <span class="nbadge sky" style="margin:0" data-i="file-text" data-s="14"></span>
                <span class="tt">离线优先的同步冲突策略</span>
                <span class="kind">文章</span>
                <span data-i="chevron-right" data-s="14" style="color:var(--ink-3)"></span>
              </div>
            </div>
          </div>

          <div class="ap" style="margin-top:8px">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>将日程转为待办？</div>
            <div class="sub">AI 想修改你的数据，确认后才会执行</div>
            <div class="kv">
              <div class="r"><span>原日程</span><span>同步方案评审会 · 明天 14:00</span></div>
              <div class="r"><span>目标清单</span><span class="dir-inline"><i class="dir-dot c-sage"></i>Q4 发版</span></div>
              <div class="r"><span>优先级</span><span><em class="mini-badge danger">高优先级</em></span></div>
            </div>
            <div class="bts"><span>拒绝</span><span class="p">允许</span></div>
            <div class="alw">本次对话不再询问 <b>管理任务关联</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>任务关联与流转（manage_task_relation）<small><code>attach_note</code>/<code>detach_note</code> 复用第一批双向连接卡（两端均可点击跳转）；<code>convert_event_to_todo</code> 与 <code>unlink_schedule</code> 走字段预览卡。</small></div>
    </div>

    <!-- 帧 3：set_todo_recurrence 周期规则确认 + 带提醒与重复的结果卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="设置周期待办"></div>
        <div class="v-thread">
          <div class="v-u">把「周度数据同步巡检」改成每周一、周四重复，下周一起生效，提前 15 分钟提醒</div>
          <div class="ap">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>设置待办重复规则？</div>
            <div class="sub">AI 想修改你的数据，确认后才会执行</div>
            <div class="kv">
              <div class="r"><span>待办</span><span>周度数据同步巡检</span></div>
              <div class="r"><span>原规律</span><span><s>不重复</s></span></div>
              <div class="r"><span>新规律</span><span style="font-weight:600;color:var(--brand-text)">每周一、周四</span></div>
              <div class="r"><span>生效日</span><span>2026-12-14 起（保留历史记录）</span></div>
            </div>
            <div class="bts"><span>拒绝</span><span class="p">允许</span></div>
            <div class="alw">本次对话不再询问 <b>设置重复规则</b></div>
          </div>

          <div class="rc" style="margin-top:8px">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已更新待办<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge" data-i="list-todo" data-s="14"></span>
              <span class="tt">
                <b>周度数据同步巡检</b>
                <span class="chips">
                  <span class="chip warn" data-i="repeat" data-s="12">每周一、四</span>
                  <span class="chip" data-i="bell" data-s="12">提前 15 分钟</span>
                  <span class="chip" data-i="hash" data-s="12">Q4 发版</span>
                </span>
              </span>
            </div>
          </div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>周期规则与提醒升级<small>RRULE 翻译成自然中文展示；既有 <code>TodoCard</code> 与 <code>EventCard</code> 同步升级展示重复规律和铃铛提醒胶囊。</small></div>
    </div>

    <!-- 帧 4：update_todo_occurrence 单次实例改期确认卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="调整单次周期任务"></div>
        <div class="v-thread">
          <div class="v-u">这周一的「周度数据同步巡检」挪到周二上午 10 点，后面的周一不变</div>
          <div class="tl">
            <div data-tr="ok|repeat|查询周期实例状态|近 4 次记录"></div>
          </div>
          <div class="ap">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>改期这一次周期待办？</div>
            <div class="sub">仅调整本次实例，不影响后续重复规律</div>
            <div class="kv">
              <div class="r"><span>待办</span><span>周度数据同步巡检</span></div>
              <div class="r"><span>本次</span><span>2026-12-14（周一）</span></div>
              <div class="r"><span>操作</span><span><em class="mini-badge brand">单次改期</em></span></div>
              <div class="r"><span>改至</span><span style="font-weight:600;color:var(--brand-text)">2026-12-15 10:00（周二）</span></div>
            </div>
            <div class="bts"><span>拒绝</span><span class="p">允许</span></div>
            <div class="alw">本次对话不再询问 <b>调整周期实例</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>单次周期实例操作（update_todo_occurrence）<small>确认卡明确标出「仅本次实例，不改后续规律」，支持跳过、恢复与单次改期，避免误解为修改整个周期系列。</small></div>
    </div>

    <!-- 帧 5：query_todo_occurrence_states 周期实例时间轴抽屉 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="查看周期执行记录"></div>
        <div class="v-thread">
          <div class="v-u">「周度数据同步巡检」最近几次都完成了吗？</div>
          <div class="tl">
            <div data-tr="ok press|repeat|查询周期实例状态|近 4 次记录"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k brand" data-i="repeat" data-s="18"></span>
            <span><b>周期实例记录</b><small>周度数据同步巡检 · 已持久化状态</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="occ-list">
              <div class="occ-row"><span class="occ-date">12-03</span><span class="occ-desc">周四常规实例</span><span class="mini-badge ok">已完成</span></div>
              <div class="occ-row"><span class="occ-date">12-07</span><span class="occ-desc">周一常规实例</span><span class="mini-badge ok">已完成</span></div>
              <div class="occ-row"><span class="occ-date">12-10</span><span class="occ-desc">周四常规实例</span><span class="mini-badge mute">已跳过</span></div>
              <div class="occ-row"><span class="occ-date">12-14</span><span class="occ-desc">改至 12-15 10:00</span><span class="mini-badge brand">已改期</span></div>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">5</span>周期实例时间轴（query_todo_occurrence_states）<small>分页读取已持久化的实例状态，不展开无限序列；按时间轴区分已完成、已跳过与已改期。</small></div>
    </div>

    <!-- 帧 6：query_todos(source: "document") 正文待办抽屉 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="查看笔记里的待办"></div>
        <div class="v-thread">
          <div class="v-u">我笔记正文里还有哪些没勾掉的待办？</div>
          <div class="tl">
            <div data-tr="ok press|file-check-2|查询正文待办|未完成 3 项"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k sky" data-i="file-check-2" data-s="18"></span>
            <span><b>正文待办</b><small>来自笔记与项目文档中的勾选框 · 3 项</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="occ-list">
              <div class="doc-task-item">
                <span class="doc-chk"></span>
                <div class="doc-task-body">
                  <div class="doc-task-title">补齐 iOS 离线冲突恢复边界用例</div>
                  <div class="doc-task-src"><span data-i="file-text" data-s="12"></span>离线优先的同步冲突策略</div>
                </div>
                <span data-i="chevron-right" data-s="15" style="color:var(--ink-3);margin-top:4px"></span>
              </div>
              <div class="doc-task-item">
                <span class="doc-chk"></span>
                <div class="doc-task-body">
                  <div class="doc-task-title">确认第二批工具权限审批文案</div>
                  <div class="doc-task-src"><span data-i="folder-kanban" data-s="12"></span>Tau 2.0 / 方案设计</div>
                </div>
                <span data-i="chevron-right" data-s="15" style="color:var(--ink-3);margin-top:4px"></span>
              </div>
              <div class="doc-task-item">
                <span class="doc-chk done" data-i="check" data-s="11"></span>
                <div class="doc-task-body">
                  <div class="doc-task-title" style="color:var(--ink-3);text-decoration:line-through">核对数据库 schema 索引约束</div>
                  <div class="doc-task-src"><span data-i="sticky-note" data-s="12"></span>发版检查清单</div>
                </div>
                <span data-i="chevron-right" data-s="15" style="color:var(--ink-3);margin-top:4px"></span>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">6</span>正文待办查询（query_todos 升级）<small>扩展 <code>source: "document"</code> 后，详情抽屉清晰区分独立待办与正文待办，点行直达来源笔记或项目文档。</small></div>
    </div>

    <!-- 帧 7：query_task_operations 与 undo_task_operation（可点击演示） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="撤销刚刚的修改"></div>
        <div class="v-thread">
          <div class="v-u">刚才批量改期搞错了，帮我撤回上一条待办操作</div>
          <div class="tl">
            <div data-tr="ok|history|查询近期任务操作|3 条记录"></div>
          </div>

          <div class="ap" id="demo-undo-approval">
            <div class="hd"><span data-i="rotate-ccw" data-s="20"></span>撤销这条待办操作？</div>
            <div class="sub">将把对象恢复到该次 AI 操作之前的状态</div>
            <div class="kv">
              <div class="r"><span>原操作</span><span>修改待办 · 复盘同步方案</span></div>
              <div class="r"><span>恢复</span><span>截止 <s>12-18</s> → <b>12-14</b></span></div>
              <div class="r"><span>回执</span><span class="op-id">op_9f3c2a · 2 分钟前</span></div>
            </div>
            <div class="bts">
              <span class="interactive-btn" id="demo-undo-deny">拒绝</span>
              <span class="p interactive-btn" id="demo-undo-confirm">允许撤销</span>
            </div>
          </div>

          <div class="rc" id="demo-undo-result" style="display:none">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已撤销待办操作<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge ok" data-i="rotate-ccw" data-s="14"></span>
              <span class="tt">
                <b>复盘同步方案</b>
                <span class="chips">
                  <span class="chip ok">截止已还原为 12-14</span>
                </span>
              </span>
            </div>
          </div>
          <div class="v-a tight" id="demo-undo-reply" style="display:none"><p>已回滚操作 <code>op_9f3c2a</code>，「复盘同步方案」的截止时间已还原为 <b>12 月 14 日</b>。</p></div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">7</span>操作回执与一键撤销<span class="rec-badge">可点演示</span><small>点击「允许撤销」体验回滚；若对象在操作后被用户手工修改过，确认卡将显示冲突提醒并拒绝盲目覆盖。</small></div>
    </div>
  </div>
</section>
`);
