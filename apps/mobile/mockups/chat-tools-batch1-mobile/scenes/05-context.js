window.BATCH1_SCENES = window.BATCH1_SCENES || [];
window.BATCH1_SCENES.push(`
<!-- ═════════ 4 上下文与页面跳转 ═════════ -->
<section class="scene" data-scene="context">
  <p class="scene-intro">
    桌面端有常驻聊天侧栏，<code>open_app_target</code> 切主窗口时用户仍能看见对话；但<b>手机端对话是全屏栈页</b>。因此重点对比 <code>open_app_target</code> 的两种方案：<b>推荐方案 A（直达入口卡，同闪卡专项练习卡）</b>，避免在流式回答过程中突然把用户拉离对话页。另外两项只读工具 <code>get_current_context</code>、<code>get_app_info</code> 维持 40px 轻行 + 底部详情面板。
  </p>
  <div class="frames">
    <!-- 帧 1：open_app_target 方案 A（推荐：直达入口卡） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="找一篇旧笔记"></div>
        <div class="v-thread">
          <div class="v-u">帮我找到上次写的「同步冲突策略」并打开它</div>
          <div class="tl">
            <div data-tr="ok|search|搜索笔记 <q>同步冲突策略</q>|2 篇"></div>
          </div>
          <div class="rc cta">
            <div class="bd" style="margin-top:0">
              <span class="nbadge sage" data-i="layers" data-s="15"></span>
              <span class="tt">
                <b>同步冲突策略</b>
                <div class="excerpt">周二把冲突处理改成按字段合并：标题、标签、正文块分别比较版本，比整篇覆盖少丢数据…</div>
                <div class="meta-line">卡片 · #同步 · #架构</div>
              </span>
            </div>
            <button type="button" class="full-cta" id="demo-open-target" data-i="arrow-up-right" data-s="15">打开卡片</button>
          </div>
          <div class="v-a tight"><p>找到了这篇卡片（上次修改于昨天）。点上方按钮即可直接进入阅读或编辑。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
        <div class="toast" id="demo-open-toast" style="bottom:86px;display:none"><span data-i="circle-check" data-s="14"></span>已推入页面：卡片详情 #182</div>
      </div></div>
      <div class="frame-cap"><span class="no">A</span><code>open_app_target</code> 直达入口卡<span class="rec-badge">推荐</span><small>样式与现有 <code>FlashcardPracticeCard</code> 完全同源，点「打开卡片」可试；不打断回答流，历史会话里也可反复点开。</small></div>
      <details class="note" open><summary>为什么推荐方案 A</summary><ul>
        <li><b>零打断</b>：AI 在工具调用后往往还会补一段总结或继续执行下一步，不抢全屏焦点。</li>
        <li><b>历史可复用</b>：第二天翻聊天记录，卡片按钮依然有效；跳去移动端暂不支持的目标（如白板/PDF）时，工具直接返回说明，不造死链。</li>
        <li><b>免审批低摩擦</b>：<code>risk: "read"</code>，真正跳转由用户手指点按触发。</li>
      </ul></details>
    </div>

    <!-- 帧 2：open_app_target 方案 B（备选：自动跳走） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="找一篇旧笔记"></div>
        <div class="v-thread">
          <div class="v-u">帮我找到上次写的「同步冲突策略」并打开它</div>
          <div class="tl">
            <div data-tr="ok|search|搜索笔记 <q>同步冲突策略</q>|2 篇"></div>
            <div data-tr="ok|external-link|打开卡片 <q>同步冲突策略</q>|已跳转"></div>
          </div>
          <div class="v-a tight"><p>已经为你打开「同步冲突策略」。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">B</span>备选：工具执行时自动推页<span class="alt-badge">不推荐</span><small>仅在对话留一条 40px 轻行，执行瞬间 <code>navigator.push</code> 切离聊天页。</small></div>
      <details class="note" open><summary>体验风险</summary><ul>
        <li>AI 若中途触发或后续还有多步总结，用户会被突然拉走，且底部「回返条」会频繁冒出。</li>
        <li>如果在后台生成时触发，还必须加一堆「仅前台活动对话才允许跳」的例外规则。</li>
      </ul></details>
    </div>

    <!-- 帧 3：get_current_context / get_app_info 详情面板 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="关于「同步冲突策略」"></div>
        <div class="v-thread">
          <div class="v-u">我刚才看的那篇笔记里还有哪些没理清的问题？</div>
          <div class="tl">
            <div data-tr="ok press|compass|查看当前上下文 <q>同步冲突策略</q>|卡片"></div>
            <div data-tr="ok|smartphone|查看应用信息|iOS · v0.3.4"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k sky" data-i="compass" data-s="19"></span>
            <span><b>当前上下文</b><small>AI 读取的页面栈与来源信息</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="kv">
              <div class="r"><span>当前页</span><span>就近对话（源自卡片详情）</span></div>
              <div class="r"><span>关联笔记</span><span style="color:var(--brand-text);font-weight:600">同步冲突策略 ›</span></div>
              <div class="r"><span>上一页</span><span>卡片库 · 标签「同步」</span></div>
              <div class="r"><span>活动番茄</span><span>深度工作 · 剩余 18:40</span></div>
            </div>
            <div class="raw"><span data-i="code" data-s="15"></span>原始数据<span class="sp"></span><span style="color:var(--ink-3)" data-i="chevron-down" data-s="15"></span></div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span><code>get_current_context</code> 详情面板<small>反映移动端真实页面栈（就近对话来源 / 栈底上一页 / 活动番茄），不伪造桌面光标选区。</small></div>
    </div>
  </div>
</section>
`);
