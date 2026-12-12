window.BATCH1_SCENES = window.BATCH1_SCENES || [];
window.BATCH1_SCENES.push(`
<!-- ═════════ 1 番茄专注 ═════════ -->
<section class="scene" data-scene="pomodoro">
  <p class="scene-intro">
    番茄专注有 2 个工具：只读 <code>pomodoro_query</code> 走 40px 轻行 + 底部详情面板（今日/累计摘要、预设清单、历史记录）；写入 <code>pomodoro_control</code> 走确认卡，启动后原地变成<b>实时联动的番茄专注卡</b>（仅当卡片会话仍是当前活动会话时显示倒计时与暂停/继续，结束后自动固化为静态回执卡，避免误操作新番茄）。
  </p>
  <div class="frames">
    <!-- 帧 1：启动确认（含进行中冲突警告） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="开始番茄专注"></div>
        <div class="v-thread">
          <div class="v-u">帮我开一个 25 分钟深度工作，绑到「复盘同步方案」上</div>
          <div class="tl">
            <div data-tr="ok|timer|查询番茄预设|4 个"></div>
            <div data-tr="ok|list-todo|查询待办 <q>复盘同步方案</q>|1 项"></div>
          </div>
          <div class="ap">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>开始番茄专注？</div>
            <div class="sub">AI 想操作计时器，确认后才会执行</div>
            <div class="kv">
              <div class="r"><span>预设</span><span>深度工作 · 25 分钟（2 轮）</span></div>
              <div class="r"><span>绑定</span><span>待办 · 复盘同步方案</span></div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span>当前正在专注「快速阅读」（剩余 11:20），确认将先结束它</div>
            <div class="bts"><span>拒绝</span><span class="p">允许</span></div>
            <div class="alw">本次对话不再询问 <b>控制番茄专注</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>启动确认（含冲突提示）<small><code>approvalPreview.ts</code> 查一次 <code>pomodoroGetLiveSnapshot</code>，若本机已有进行中番茄，明确提示会被替换。</small></div>
    </div>

    <!-- 帧 2：实时联动番茄结果卡（可点击演示） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="开始番茄专注"></div>
        <div class="v-thread">
          <div class="v-u">帮我开一个 25 分钟深度工作，绑到「复盘同步方案」上</div>
          <div class="tl">
            <div data-tr="ok|timer|查询番茄预设|4 个"></div>
            <div data-tr="ok|list-todo|查询待办 <q>复盘同步方案</q>|1 项"></div>
          </div>
          <div class="rc pomo-live" id="demo-pomo-live">
            <div class="hd">
              <span class="pomo-dot" id="demo-pomo-dot"></span>
              <span id="demo-pomo-state" style="color:var(--brand-text);font-weight:600">番茄专注进行中</span>
              <span class="sp"></span>
              <span class="pomo-clock" id="demo-pomo-clock">24:58</span>
            </div>
            <div class="bd">
              <span class="nbadge" data-i="timer" data-s="14"></span>
              <span class="tt">
                <b>深度工作</b>
                <span class="chips">
                  <span class="chip">第 1 / 2 轮</span>
                  <span class="chip" data-i="list-todo" data-s="13">复盘同步方案</span>
                </span>
              </span>
            </div>
            <div class="rc-cta-row">
              <button type="button" class="rc-cta-btn out" id="demo-pomo-toggle" data-i="pause" data-s="14"><span id="demo-pomo-toggle-txt">暂停</span></button>
              <button type="button" class="rc-cta-btn pri" id="demo-pomo-enter" data-i="play" data-s="13">进入专注</button>
            </div>
          </div>
          <div class="v-a tight"><p>已开始 <b>深度工作（25 分钟）</b> 并关联「复盘同步方案」，点上方按钮可直接进入沉浸计时页。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>实时番茄结果卡<span class="rec-badge">可点演示</span><small>订阅 <code>usePomodoroController</code>：点「暂停」可体验状态切换；进入沉浸页不丢当前对话。</small></div>
      <details class="note" open><summary>历史防误触</summary><ul>
        <li>仅当 <code>controller.session.id === output.session.id</code> 时显示倒计时与控制按钮。</li>
        <li>会话结束或被新番茄取代后，自动退化为右侧第 3 帧的静态回执卡。</li>
      </ul></details>
    </div>

    <!-- 帧 3：结束后固化态（静态回执） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="开始番茄专注"></div>
        <div class="v-thread">
          <div class="v-u">帮我开一个 25 分钟深度工作，绑到「复盘同步方案」上</div>
          <div class="tl">
            <div data-tr="ok|timer|查询番茄预设|4 个"></div>
            <div data-tr="ok|list-todo|查询待办 <q>复盘同步方案</q>|1 项"></div>
          </div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已结束番茄专注<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge ok" data-i="timer" data-s="14"></span>
              <span class="tt">
                <b>深度工作</b>
                <span class="chips">
                  <span class="chip">本次 25 分钟</span>
                  <span class="chip">已完成</span>
                  <span class="chip" data-i="list-todo" data-s="13">复盘同步方案</span>
                </span>
              </span>
            </div>
          </div>
          <div class="v-a tight"><p>已开始 <b>深度工作（25 分钟）</b> 并关联「复盘同步方案」。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>结束后自动固化为静态卡<small>该番茄结束或被新会话取代后，自动移除倒计时与暂停按钮，仅保留「查看 ›」跳历史记录。</small></div>
    </div>

    <!-- 帧 4：删预设危险确认 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="整理番茄预设"></div>
        <div class="v-thread">
          <div class="v-u">把「临时测试」这个番茄预设删掉</div>
          <div class="tl"><div data-tr="ok|timer|查询番茄预设|4 个"></div></div>
          <div class="ap danger">
            <div class="hd"><span data-i="trash-2" data-s="20"></span>删除这个番茄预设？</div>
            <div class="sub">删除后无法恢复</div>
            <div class="kv">
              <div class="r"><span>名称</span><span>临时测试</span></div>
              <div class="r"><span>计时</span><span>倒计时 · 10 分钟 · 1 轮</span></div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span>历史专注记录会保留，仅删除该预设</div>
            <div class="bts"><span>拒绝</span><span class="p">删除</span></div>
            <div class="alw">本次对话不再询问 <b>控制番茄专注</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>删除预设 · 危险确认<small>红色描边，主按钮写「删除」，并说明历史专注记录不受影响。</small></div>
    </div>

    <!-- 帧 5：pomodoro_query 详情抽屉 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="本周专注统计"></div>
        <div class="v-thread">
          <div class="v-u">今天和累计专注了多久？顺便看看预设</div>
          <div class="tl">
            <div data-tr="ok press|timer|查询番茄状态|今日 1h 15m"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k brand" data-i="timer" data-s="19"></span>
            <span><b>查询番茄专注</b><small>状态、今日摘要与 3 个可用预设</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="pomo-stats">
              <div class="pomo-stat">
                <small>今日专注</small>
                <b>1h 15m</b>
                <span>3 次专注</span>
              </div>
              <div class="pomo-stat">
                <small>累计专注</small>
                <b>42.5h</b>
                <span>106 次专注</span>
              </div>
            </div>
            <div>
              <div class="sh-lab">活跃预设</div>
              <div class="kv" style="padding:4px 14px">
                <div class="rc-list" style="margin:0">
                  <div class="li"><span class="tt">深度工作</span><em>25 分钟 · 2 轮</em></div>
                  <div class="li"><span class="tt">快速阅读</span><em>15 分钟 · 1 轮</em></div>
                  <div class="li"><span class="tt">自由编码</span><em>正计时</em></div>
                </div>
              </div>
            </div>
            <div class="raw"><span data-i="code" data-s="15"></span>原始数据<span class="sp"></span><span style="color:var(--ink-3)" data-i="chevron-down" data-s="15"></span></div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">5</span><code>pomodoro_query</code> 详情面板<small>按 <code>scope</code> 画对应视图（状态摘要 / 预设列表 / 历史记录），结构与待办日程抽屉一致。</small></div>
    </div>
  </div>
</section>
`);
