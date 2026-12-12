window.BATCH2_SCENES = window.BATCH2_SCENES || [];
window.BATCH2_SCENES.push(`
<!-- ═════════ 1 正文定位与 Diff 改写 ═════════ -->
<section class="scene" data-scene="content-edit">
  <p class="scene-intro">
    移动端没有桌面端常驻分栏的编辑器行内审阅态，因此 <code>apply_content_edit_operations</code> 改为<b>聊天内 Diff 审批卡 + 全文对比抽屉</b>：卡片内直接展示红删绿增的关键改动与修改理由，用户可「提意见修改」打回重写或「应用全部修改」直接落库；完成后原地转为带<b>冲突校验一键撤销</b>的改写结果卡。
  </p>
  <div class="frames">
    <!-- 帧 1：Diff 审批卡（可点击演示：看全量 Diff / 应用 / 撤销） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="润色文章段落"></div>
        <div class="v-thread">
          <div class="v-u">把「离线优先的同步冲突策略」里关于整篇覆盖的描述改严谨一点，顺便补一条冲突兜底原则</div>
          <div class="tl">
            <div data-tr="ok|file-search|定位正文 · 离线优先的同步冲突策略|ID 2001"></div>
            <div data-tr="ok|book-open|读取正文 · 离线优先的同步冲突策略|1,240 字"></div>
            <div data-tr="ok|search|查找原文 <q>整篇覆盖</q>|命中 2 处"></div>
          </div>

          <!-- 可交互态 A：待审批 Diff 确认卡 -->
          <div class="ap" id="demo-diff-approval">
            <div class="hd"><span data-i="file-diff" data-s="20"></span>修改这篇正文？</div>
            <div class="sub">AI 想修改你的正文内容，确认后才会写入</div>
            <div class="df-box">
              <div class="df-head">
                <span class="nbadge sky" style="width:22px;height:22px;border-radius:7px;margin:0" data-i="file-text" data-s="13"></span>
                <span class="df-title">离线优先的同步冲突策略</span>
                <span class="df-stats"><span class="add">+48</span><span class="del">-19</span></span>
              </div>
              <div class="df-hunk">
                <div class="df-hunk-head">
                  <span class="df-op rep">替换</span>
                  <span class="df-reason">明确字段级与块级合并边界</span>
                </div>
                <div class="df-lines">
                  <div class="df-line del"><span class="sign">-</span><span class="txt">整篇覆盖会直接丢掉另一台设备的全部修改。</span></div>
                  <div class="df-line add"><span class="sign">+</span><span class="txt">整篇覆盖会抹去另一端对非冲突段落与元信息的合法修改，应改按字段与块级修订合并。</span></div>
                </div>
              </div>
              <div class="df-hunk">
                <div class="df-hunk-head">
                  <span class="df-op ins">插入</span>
                  <span class="df-reason">补充同块双端修改的兜底裁决原则</span>
                </div>
                <div class="df-lines">
                  <div class="df-line add"><span class="sign">+</span><span class="txt">同一块被双端同时改写时，保留冲突副本并交给用户裁决，绝不静默丢弃。</span></div>
                </div>
              </div>
              <div class="df-more-hint">还有 1 处改动未展开（共 3 处）</div>
              <div class="df-foot">
                <span class="df-foot-meta">文章 · 快照已校验</span>
                <span class="nd-more interactive-btn" id="demo-open-diff-sheet"><span data-i="maximize-2" data-s="13"></span>查看全部 Diff</span>
              </div>
            </div>
            <div class="bts-note">
              <div class="row2">
                <span class="interactive-btn" id="demo-diff-deny">拒绝</span>
                <span class="soft interactive-btn" id="demo-diff-revise" data-i="message-square-text" data-s="15">提意见修改</span>
              </div>
              <span class="go interactive-btn" id="demo-diff-apply">应用全部修改（3 处）</span>
            </div>
            <div class="alw">本次对话不再询问 <b>编辑正文</b></div>
          </div>

          <!-- 可交互态 B：应用后的结果卡（默认隐藏，点击「应用全部修改」切换） -->
          <div class="rc note" id="demo-diff-result" style="display:none">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span><span id="demo-diff-res-title">已修改正文</span><span class="sp"></span><a id="demo-diff-view">查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge sky" data-i="file-diff" data-s="14"></span>
              <span class="tt">
                <b>离线优先的同步冲突策略</b>
                <span class="chips">
                  <span class="chip">文章</span>
                  <span class="chip ok">3 处改动</span>
                  <span class="chip">+48 / -19 字</span>
                </span>
              </span>
            </div>
            <div class="rc-actions">
              <span class="rc-act interactive-btn" id="demo-res-open-diff" data-i="eye" data-s="13">查看 Diff</span>
              <span class="rc-act del interactive-btn" id="demo-diff-undo" data-i="undo-2" data-s="13">撤销修改</span>
            </div>
          </div>
          <div class="v-a tight" id="demo-diff-reply" style="display:none"><p>已按你的要求完成 <b>3 处改写</b>，如不满意可随时点上方「撤销修改」一键还原。</p></div>
        </div>
        <div data-cmp="A-run"></div>

        <!-- 帧内可交互的全量 Diff 底部抽屉 -->
        <div class="sh-scrim" id="demo-diff-scrim" style="display:none"></div>
        <div class="sh" id="demo-diff-sheet" style="display:none">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k sky" data-i="file-diff" data-s="18"></span>
            <span><b>全部修改对比</b><small>离线优先的同步冲突策略 · 3 处改动</small></span>
            <span class="x interactive-btn" id="demo-close-diff-sheet" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="seg-tabs">
              <button type="button" class="seg-tab on" data-diff-mode="hunks">按改动块 (3)</button>
              <button type="button" class="seg-tab" data-diff-mode="full">全文对比</button>
            </div>
            <div class="diff-sheet-panel">
              <div id="demo-diff-mode-hunks">
                <div class="df-box" style="margin:0">
                  <div class="df-hunk">
                    <div class="df-hunk-head"><span class="df-op rep">替换 #1</span><span class="df-reason">明确字段级与块级合并边界</span></div>
                    <div class="df-lines">
                      <div class="df-line del"><span class="sign">-</span><span class="txt">整篇覆盖会直接丢掉另一台设备的全部修改。</span></div>
                      <div class="df-line add"><span class="sign">+</span><span class="txt">整篇覆盖会抹去另一端对非冲突段落与元信息的合法修改，应改按字段与块级修订合并。</span></div>
                    </div>
                  </div>
                  <div class="df-hunk">
                    <div class="df-hunk-head"><span class="df-op ins">插入 #2</span><span class="df-reason">补充同块冲突兜底原则</span></div>
                    <div class="df-lines">
                      <div class="df-line add"><span class="sign">+</span><span class="txt">同一块被双端同时改写时，保留冲突副本并交给用户裁决，绝不静默丢弃。</span></div>
                    </div>
                  </div>
                  <div class="df-hunk">
                    <div class="df-hunk-head"><span class="df-op del">删除 #3</span><span class="df-reason">移除过时的临时备注</span></div>
                    <div class="df-lines">
                      <div class="df-line del"><span class="sign">-</span><span class="txt">TODO：后续再评估是否需要时间戳兜底。</span></div>
                    </div>
                  </div>
                </div>
              </div>
              <div id="demo-diff-mode-full" style="display:none">
                <div class="full-diff-doc">
                  <div class="h-line">一、为什么放弃整篇覆盖</div>
                  <div>两台设备交替编辑同一篇笔记时，<mark class="del">整篇覆盖会直接丢掉另一台设备的全部修改。</mark><mark class="add">整篇覆盖会抹去另一端对非冲突段落与元信息的合法修改，应改按字段与块级修订合并。</mark></div>
                  <div><mark class="add">同一块被双端同时改写时，保留冲突副本并交给用户裁决，绝不静默丢弃。</mark></div>
                  <div class="h-line">二、实现清单</div>
                  <div>保留现有节点 <code>collabId</code> 映射，<mark class="del">TODO：后续再评估是否需要时间戳兜底。</mark>并在提交前比对 <code>baseHash</code>。</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>Diff 审批卡与完整流转<span class="rec-badge">可点演示</span><small>点「查看全部 Diff」可切块/全文视图；点「应用全部修改」原地变为结果卡，再点「撤销修改」体验还原。</small></div>
    </div>

    <!-- 帧 2：全文 Diff 抽屉（全文对比视图静态定格） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="润色文章段落"></div>
        <div class="v-thread">
          <div class="v-u">把「离线优先的同步冲突策略」里关于整篇覆盖的描述改严谨一点</div>
          <div class="tl">
            <div data-tr="ok|file-search|定位正文 · 离线优先的同步冲突策略|ID 2001"></div>
            <div data-tr="ok|search|查找原文 <q>整篇覆盖</q>|命中 2 处"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k sky" data-i="file-diff" data-s="18"></span>
            <span><b>全部修改对比</b><small>离线优先的同步冲突策略 · +48 / -19 字</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="seg-tabs">
              <span class="seg-tab">按改动块 (3)</span>
              <span class="seg-tab on">全文对比</span>
            </div>
            <div class="diff-sheet-panel" style="height:260px">
              <div class="full-diff-doc">
                <div class="h-line">一、为什么放弃整篇覆盖</div>
                <div>两台设备交替编辑同一篇笔记时，<mark class="del">整篇覆盖会直接丢掉另一台设备的全部修改。</mark><mark class="add">整篇覆盖会抹去另一端对非冲突段落与元信息的合法修改，应改按字段与块级修订合并。</mark></div>
                <div><mark class="add">同一块被双端同时改写时，保留冲突副本并交给用户裁决，绝不静默丢弃。</mark></div>
                <div class="h-line">二、实现清单</div>
                <div>保留现有节点 <code>collabId</code> 映射，<mark class="del">TODO：后续再评估是否需要时间戳兜底。</mark>并在提交前比对 <code>baseHash</code>。</div>
              </div>
            </div>
            <div class="rc-cta-row" style="margin-top:12px">
              <span class="rc-cta-btn out">返回卡片</span>
              <span class="rc-cta-btn pri">应用全部修改</span>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>全文 Diff 底部抽屉<small>改动超过 2 处或涉及长段落时，在底部抽屉中提供「按改动块 / 全文对比」双视图，底栏可直接确认应用。</small></div>
    </div>

    <!-- 帧 3：修改完成结果卡 & 已撤销态 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="润色文章段落"></div>
        <div class="v-thread">
          <div class="v-u">把关于整篇覆盖的描述改严谨一点</div>
          <div class="tl">
            <div data-tr="ok|file-search|定位正文 · 离线优先的同步冲突策略|ID 2001"></div>
            <div data-tr="ok|search|查找原文 <q>整篇覆盖</q>|命中 2 处"></div>
          </div>
          <div class="rc note">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已修改正文<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge sky" data-i="file-diff" data-s="14"></span>
              <span class="tt">
                <b>离线优先的同步冲突策略</b>
                <div class="excerpt">替换 1 处 · 插入 1 处 · 删除 1 处 — 明确字段与块级合并边界并补充冲突兜底</div>
                <span class="chips">
                  <span class="chip">文章</span>
                  <span class="chip ok">+48 / -19 字</span>
                </span>
              </span>
            </div>
            <div class="rc-actions">
              <span class="rc-act" data-i="eye" data-s="13">查看 Diff</span>
              <span class="rc-act del" data-i="undo-2" data-s="13">撤销修改</span>
            </div>
          </div>
          <div class="v-a tight"><p>已完成 3 处修改并写入文章正文，保留了全部原生块与 <code>collabId</code>。</p></div>

          <!-- 撤销后的回执态示例 -->
          <div class="rc" style="margin-top:14px">
            <div class="hd"><span class="ok" data-i="undo-2" data-s="15" style="color:var(--ink-3)"></span>已撤销正文修改<span class="sp"></span><a>查看<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="bd">
              <span class="nbadge mute" data-i="file-diff" data-s="14"></span>
              <span class="tt">
                <b style="color:var(--ink-3)">离线优先的同步冲突策略</b>
                <span class="chips">
                  <span class="chip">已还原至改前版本</span>
                </span>
              </span>
            </div>
          </div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>正文改写结果卡与已撤销态<small>点击「撤销修改」前先校验当前正文哈希；若期间用户自己改过正文，弹确认框防覆盖人工编辑。</small></div>
    </div>

    <!-- 帧 4：baseHash 过期冲突预警确认卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="修改卡片正文"></div>
        <div class="v-thread">
          <div class="v-u">把卡片里的上线日期改成下周五</div>
          <div class="tl">
            <div data-tr="ok|book-open|读取正文 · 发版检查清单|380 字"></div>
          </div>
          <div class="ap danger">
            <div class="hd"><span data-i="triangle-alert" data-s="20"></span>正文已有新改动</div>
            <div class="sub">自 AI 读取快照后，这篇内容已被其他编辑或同步更新</div>
            <div class="df-box">
              <div class="df-head">
                <span class="nbadge" style="width:22px;height:22px;border-radius:7px;margin:0" data-i="sticky-note" data-s="13"></span>
                <span class="df-title">发版检查清单</span>
                <span class="df-stats"><span class="add">+6</span><span class="del">-6</span></span>
              </div>
              <div class="df-hunk">
                <div class="df-hunk-head"><span class="df-op rep">替换</span><span class="df-reason">更新上线时间</span></div>
                <div class="df-lines">
                  <div class="df-line del"><span class="sign">-</span><span class="txt">计划上线：12 月 14 日</span></div>
                  <div class="df-line add"><span class="sign">+</span><span class="txt">计划上线：12 月 19 日</span></div>
                </div>
              </div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span><span>快照已过期（<code>baseHash</code> 变化），建议拒绝让 AI 重读最新版本后再改，避免覆盖刚同步的改动</span></div>
            <div class="bts"><span class="p" style="background:var(--brand);color:var(--ink-inv)">拒绝并重读</span><span style="color:var(--danger);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--danger) 40%,transparent)">仍要覆盖</span></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>并发冲突保护（baseHash 漂移）<small>在审阅阶段重新比对快照哈希；一旦正文在等待期间被同步或手动改过，主动切换警告态并推荐「拒绝并重读」。</small></div>
    </div>

    <!-- 帧 5：find_content_ranges 命中详情抽屉 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="查找正文片段"></div>
        <div class="v-thread">
          <div class="v-u">帮我看看这篇文章里哪些地方提到了「整篇覆盖」</div>
          <div class="tl">
            <div data-tr="ok|file-search|定位正文 · 离线优先的同步冲突策略|ID 2001"></div>
            <div data-tr="ok press|search|查找原文 <q>整篇覆盖</q>|命中 2 处"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k brand" data-i="search" data-s="18"></span>
            <span><b>查找正文片段</b><small>精确匹配 · 离线优先的同步冲突策略</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="match-item">
              <div class="match-head"><span>第 1 处 · 段落 #2</span><span class="mini-badge ok">100% 精确</span></div>
              <div class="match-snippet">一、为什么放弃<mark>整篇覆盖</mark>：两台设备交替编辑同一篇笔记时……</div>
            </div>
            <div class="match-item">
              <div class="match-head"><span>第 2 处 · 段落 #3</span><span class="mini-badge ok">100% 精确</span></div>
              <div class="match-snippet">……<mark>整篇覆盖</mark>会直接丢掉另一台设备的全部修改，需按块合并。</div>
            </div>
            <div class="rc-cta-row" style="margin-top:12px">
              <span class="rc-cta-btn out" data-i="external-link" data-s="13">打开原文「离线优先的同步冲突策略」</span>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">5</span>定位命中抽屉（find_content_ranges）<small>点击 40px 轻行展开每处命中句及上下文，方便核对 AI 即将修改的是哪一段。</small></div>
    </div>
  </div>
</section>
`);
