window.BATCH1_SCENES = window.BATCH1_SCENES || [];
window.BATCH1_SCENES.push(`
<!-- ═════════ 3 项目与双向连接 ═════════ -->
<section class="scene" data-scene="projects">
  <p class="scene-intro">
    项目工具把底层的 <code>projectId</code> / <code>parentId</code> 统一翻译为人类可读的<b>「项目名 / 父文档名」</b>路径；新建项目文档复用 <code>noteDraft</code> 与 <code>NoteWriteResultCard</code>；内容双向连接（<code>add/remove_content_link</code>）反查两端实体类型与标题，结果卡两端都可直接点击进入对应笔记。
  </p>
  <div class="frames">
    <!-- 帧 1：move_project_document 确认卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="调整项目目录"></div>
        <div class="v-thread">
          <div class="v-u">把「移动端 AI 调研」移到「Tau 2.0」的「方案设计」下面</div>
          <div class="tl"><div data-tr="ok|folder-kanban|查询项目目录|2 个项目"></div></div>
          <div class="ap">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>移动这篇项目文档？</div>
            <div class="sub">AI 想修改你的数据，确认后才会执行</div>
            <div class="kv">
              <div class="r"><span>文档</span><span>移动端 AI 调研</span></div>
              <div class="r"><span>原位置</span><span><s>临时想法 / 根目录</s></span></div>
              <div class="r"><span>移至</span><span style="font-weight:600;color:var(--brand-text)">Tau 2.0 / 方案设计（末尾）</span></div>
            </div>
            <div class="bts"><span>拒绝</span><span class="p">允许</span></div>
            <div class="alw">本次对话不再询问 <b>移动项目条目</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>移动项目文档 · 确认卡<small>长路径拆成「原位置 / 移至」两行，不再把新旧路径挤在同一行折断；正式实现中长文本 Diff 统一分行展示。</small></div>
    </div>

    <!-- 帧 2：移动 & 关联结果卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="调整项目目录"></div>
        <div class="v-thread">
          <div class="v-u">把「移动端 AI 调研」移到「Tau 2.0」的「方案设计」下面</div>
          <div class="tl"><div data-tr="ok|folder-kanban|查询项目目录|2 个项目"></div></div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已移动项目文档<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge" data-i="folder-input" data-s="14"></span>
              <span class="tt">
                <b>移动端 AI 调研</b>
                <span class="chips">
                  <span class="chip"><s>临时想法 / 根目录</s></span>
                  <span class="chip warn">Tau 2.0 / 方案设计</span>
                </span>
              </span>
            </div>
          </div>
          <div class="v-a tight"><p>已将「移动端 AI 调研」移到 <b>Tau 2.0 / 方案设计</b> 末尾。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>移动项目文档 · 结果卡<small>确认后原地变成结果卡，胶囊清晰区分原路径与新路径；<code>link_to_project</code> 与 <code>manage_project</code> 沿用同一结构。</small></div>
    </div>

    <!-- 帧 3：create_project_document 草稿确认 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="新建项目文档"></div>
        <div class="v-thread">
          <div class="v-u">在「Tau 2.0 / 方案设计」下建一篇「第一批工具清单」</div>
          <div class="ap">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>新建这篇项目文档？</div>
            <div class="sub">AI 想修改你的数据，确认后才会执行</div>
            <div class="nd">
              <div class="nd-head">
                <div class="nd-title">第一批工具清单</div>
                <span class="nd-path" data-i="folder-kanban" data-s="12">Tau 2.0 / 方案设计</span>
                <span class="tag-pill t4"><i></i>规划</span>
              </div>
              <div class="nd-body">
                <b>覆盖范围（23 个工具）</b>
                番茄专注、文章管理、卡片与日记补全、项目与文档、内容双向连接以及页面导航……
              </div>
              <div class="nd-foot">
                <span class="nd-more" data-i="maximize-2" data-s="13">查看全文</span>
              </div>
            </div>
            <div class="bts-note">
              <div class="row2">
                <span>拒绝</span>
                <span class="soft" data-i="message-square-text" data-s="15">提意见</span>
              </div>
              <div class="go">允许</div>
            </div>
            <div class="alw">本次对话不再询问 <b>新建项目文档</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>新建项目文档（草稿确认）<small>复用 <code>noteDraft</code>，头部增加所属项目目录路径胶囊；允许后原地变成 <code>NoteWriteResultCard</code>。</small></div>
    </div>

    <!-- 帧 3：delete_project_document 危险确认（说明挂载与子树影响） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="清理项目文档"></div>
        <div class="v-thread">
          <div class="v-u">把「旧版同步草稿」从「Tau 2.0」项目里删掉</div>
          <div class="ap danger">
            <div class="hd"><span data-i="trash-2" data-s="20"></span>移除这篇项目文档？</div>
            <div class="sub">删除后无法恢复</div>
            <div class="kv">
              <div class="r"><span>文档</span><span>旧版同步草稿</span></div>
              <div class="r"><span>位置</span><span>Tau 2.0 / 方案设计</span></div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span>这是该文档的最后一处挂载，移除后将同时清理下属 2 篇子文档</div>
            <div class="bts"><span>拒绝</span><span class="p">删除</span></div>
            <div class="alw">本次对话不再询问 <b>删除项目文档</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>删除项目文档 · 挂载影响<small>若仍有其他挂载则提示「仅从当前目录移除，其他项目中的挂载保留」；若为最后一处则明确告知子树清理。</small></div>
    </div>

    <!-- 帧 4：add_content_link 双向连接确认卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="建立内容连接"></div>
        <div class="v-thread">
          <div class="v-u">把「离线优先的取舍」和「同步冲突策略」连起来</div>
          <div class="tl"><div data-tr="ok|search|搜索笔记 <q>离线优先</q>|2 篇"></div></div>
          <div class="ap">
            <div class="hd"><span data-i="link-2" data-s="20"></span>建立双向内容连接？</div>
            <div class="sub">两份笔记的「脉络 › 连接」将互相显示</div>
            <div class="link-box">
              <div class="link-end"><span class="k sage" data-i="layers" data-s="16"></span><span class="tt">离线优先的取舍</span><span class="kind">卡片</span></div>
              <div class="link-mid" data-i="arrow-left-right" data-s="13">双向显式连接</div>
              <div class="link-end"><span class="k sky" data-i="newspaper" data-s="16"></span><span class="tt">同步冲突策略</span><span class="kind">文章</span></div>
            </div>
            <div class="bts"><span>拒绝</span><span class="p">允许</span></div>
            <div class="alw">本次对话不再询问 <b>添加内容连接</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">5</span>双向连接 · 确认卡<small>通过 <code>OWNER_SQL</code> 反查两端实体类型与标题，不向用户暴露原始 <code>contentId</code>。</small></div>
    </div>

    <!-- 帧 5：add_content_link / remove_content_link 结果卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="建立内容连接"></div>
        <div class="v-thread">
          <div class="v-u">把「离线优先的取舍」和「同步冲突策略」连起来，断开「旧草稿」</div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已建立双向连接</div>
            <div class="link-box">
              <div class="link-end"><span class="k sage" data-i="layers" data-s="16"></span><span class="tt">离线优先的取舍</span><span class="kind">卡片</span><span class="cv" data-i="chevron-right" data-s="15"></span></div>
              <div class="link-end"><span class="k sky" data-i="newspaper" data-s="16"></span><span class="tt">同步冲突策略</span><span class="kind">文章</span><span class="cv" data-i="chevron-right" data-s="15"></span></div>
            </div>
          </div>
          <div class="rc">
            <div class="hd"><span class="del" data-i="unlink-2" data-s="15"></span>已解除双向连接</div>
            <div class="chg"><s>离线优先的取舍 ⇄ 旧草稿</s></div>
          </div>
          <div class="v-a tight"><p>已把两篇连上，并解除了和「旧草稿」的连接。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">6</span>双向连接 · 结果卡（建立与解除）<small>建立后的结果卡两端均带箭头，点哪端就进入哪篇笔记；解除连接则划线展示。</small></div>
    </div>
  </div>
</section>
`);
