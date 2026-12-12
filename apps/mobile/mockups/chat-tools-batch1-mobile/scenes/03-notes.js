window.BATCH1_SCENES = window.BATCH1_SCENES || [];
window.BATCH1_SCENES.push(`
<!-- ═════════ 2 文章 / 卡片 / 日记 ═════════ -->
<section class="scene" data-scene="notes">
  <p class="scene-intro">
    <b>完全沿用移动端真实 <code>ApprovalCard</code> 与 <code>NoteWriteResultCard</code></b>：新建文章（<code>create_article</code>）走富文本草稿确认（顶栏多一行文章标题，保留「查看全文」与「提意见重写」），成功后出带「详情 / 改标签 / 撤销」的结果卡；卡片与日记的改标签、置顶、删除则查库回填真实标题与旧值 Diff，危险删除给红框并标明影响范围。
  </p>
  <div class="frames">
    <!-- 帧 1：create_article 富文本草稿确认卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="整理成文章"></div>
        <div class="v-thread">
          <div class="v-u">把刚才聊的离线同步策略整理成一篇文章，打上「架构」和「同步」标签</div>
          <div class="ap">
            <div class="hd"><span data-i="shield-alert" data-s="20"></span>新建这篇文章？</div>
            <div class="sub">AI 想修改你的数据，确认后才会执行</div>
            <div class="nd">
              <div class="nd-head">
                <div class="nd-title">离线优先的同步冲突策略</div>
                <span class="tag-pill t2"><i></i>架构</span>
                <span class="tag-pill t1"><i></i>同步</span>
              </div>
              <div class="nd-body">
                <b>一、为什么放弃整篇覆盖</b>
                两台设备交替编辑同一篇笔记时，整篇覆盖容易丢失非冲突段落的修改，按字段与块级修订合并能保住两端成果……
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
            <div class="alw">本次对话不再询问 <b>新建文章</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>新建文章 · 草稿确认<span class="rec-badge">复用 noteDraft</span><small>与真实 <code>create_card</code> 同一套富文本预览与两排按钮，仅在头部补上文章标题行。</small></div>
    </div>

    <!-- 帧 2：点「提意见」抽屉 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="整理成文章"></div>
        <div class="v-thread">
          <div class="v-u">把刚才聊的离线同步策略整理成一篇文章</div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k brand" data-i="message-square-text" data-s="19"></span>
            <span><b>提意见让 AI 重写</b><small>发送后取消本次写入并按意见重新起草</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="rev-chips">
              <span class="on">再精简些</span>
              <span>多写点细节</span>
              <span>换个语气</span>
              <span>改一下标签</span>
            </div>
            <div class="rev-area">再精简些，开头加一段三句话摘要，再补个方案对比表</div>
            <div class="ap" style="box-shadow:none;padding:0;margin:0;background:none">
              <div class="bts"><span>取消</span><span class="p">发送意见</span></div>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>提意见重写抽屉<small>零新增组件，直接复用 <code>ApprovalCard.tsx</code> 现有 <code>requestToolApprovalRevision</code> 闭环。</small></div>
    </div>

    <!-- 帧 3：create_article 写入结果卡（NoteWriteResultCard） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="整理成文章"></div>
        <div class="v-thread">
          <div class="v-u">把刚才聊的离线同步策略整理成一篇文章，打上「架构」和「同步」标签</div>
          <div class="rc note">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已新建文章<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge sky" data-i="newspaper" data-s="14"></span>
              <span class="tt">
                <b>离线优先的同步冲突策略</b>
                <div class="excerpt">两台设备交替编辑同一篇笔记时，按字段与块级修订合并能保住两端成果，并把不可自动合并的冲突交给人来裁决…</div>
                <div class="chips" style="margin-top:8px">
                  <span class="tag-pill t2"><i></i>架构</span>
                  <span class="tag-pill t1"><i></i>同步</span>
                </div>
              </span>
            </div>
            <div class="rc-actions">
              <span class="rc-act" data-i="eye" data-s="13">详情</span>
              <span class="rc-act" data-i="tag" data-s="13">改标签</span>
              <span class="rc-act del" data-i="undo-2" data-s="13">撤销</span>
            </div>
          </div>
          <div class="v-a tight"><p>文章已建好，点右上角「查看」可直接进文章编辑器继续润色。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>新建文章 · 结果卡<small>复用 <code>NoteWriteResultCard</code> + 扩展 <code>useNoteWriteState</code> 支持 <code>article</code>：支持就地改标签与撤销删除。</small></div>
    </div>

    <!-- 帧 4：改标签 Diff + 置顶结果卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="整理卡片标签"></div>
        <div class="v-thread">
          <div class="v-u">给「同步冲突策略」去掉「草稿」、加上「架构」并置顶</div>
          <div class="tl"><div data-tr="ok|search|搜索笔记 <q>同步冲突策略</q>|1 篇"></div></div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已修改卡片标签<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge sage" data-i="sticky-note" data-s="14"></span>
              <span class="tt">
                <b>同步冲突策略</b>
                <span class="chips">
                  <span class="chip"><s>#草稿</s></span>
                  <span class="chip">#同步</span>
                  <span class="chip warn">+ #架构</span>
                </span>
              </span>
            </div>
          </div>
          <div class="rc">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已置顶卡片<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge" data-i="pin" data-s="14"></span>
              <span class="tt"><b>同步冲突策略</b><span class="chips"><span class="chip warn">已置顶</span></span></span>
            </div>
          </div>
          <div class="v-a tight"><p>标签已更新，卡片已置顶。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>标签 Diff 与置顶结果卡<small>执行前旧标签进 <code>metadata.before</code>，结果卡只突出删掉与新增的标签差异。</small></div>
    </div>

    <!-- 帧 5：日记删标签危险确认 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="清理废弃标签"></div>
        <div class="v-thread">
          <div class="v-u">把日记里废弃的「旧项目」标签全局清掉</div>
          <div class="tl"><div data-tr="ok|notebook-pen|查询日记 <q>旧项目</q>|12 条"></div></div>
          <div class="ap danger">
            <div class="hd"><span data-i="trash-2" data-s="20"></span>全局清理日记标签？</div>
            <div class="sub">删除后无法恢复</div>
            <div class="kv">
              <div class="r"><span>标签</span><span><em class="tag-pill t3"><i></i>旧项目</em></span></div>
              <div class="r"><span>影响</span><span>12 条日记片段</span></div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span>将从标签库删除，并从这 12 条日记中移除该标签（日记正文保留）</div>
            <div class="bts"><span>拒绝</span><span class="p">删除</span></div>
            <div class="alw">本次对话不再询问 <b>管理日记片段</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">5</span>危险删除确认（查库报影响）<small>红框 + 红色「删除」按钮 + 真实影响条数；<code>delete_card</code> / <code>delete_article</code> 同理先回填真实标题与摘录。</small></div>
    </div>
  </div>
</section>
`);
