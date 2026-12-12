window.BATCH2_SCENES = window.BATCH2_SCENES || [];
window.BATCH2_SCENES.push(`
<!-- ═════════ 3 网络请求 http_fetch ═════════ -->
<section class="scene" data-scene="http-fetch">
  <p class="scene-intro">
    <code>http_fetch</code> 属于外部网络执行（<code>risk: "execute"</code>），核心诉求是<b>让用户一眼看清“发给谁、用什么方法、带了什么数据”</b>。确认卡把<b>方法徽章 + 加粗域名</b>放在视觉第一层级，自动脱敏敏感请求头，折叠展示请求体，并在原生层拦截内网/环回地址、强制超时与响应体上限。
  </p>
  <div class="frames">
    <!-- 帧 1：GET 请求审批卡 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="查询最新发版"></div>
        <div class="v-thread">
          <div class="v-u">帮我拉一下 GitHub 上最新 release 的版本号和更新摘要</div>
          <div class="ap">
            <div class="hd"><span data-i="globe" data-s="20"></span>允许发起网络请求？</div>
            <div class="sub">将向外部地址发送请求，确认后才会执行</div>
            <div class="http-box">
              <div class="http-url-head">
                <span class="http-method get">GET</span>
                <div class="http-url-txt">
                  <span class="http-host">api.github.com</span><span class="http-path">/repos/tau/editor/releases/latest</span>
                </div>
              </div>
              <div class="http-meta-rows">
                <div class="http-meta-row"><span class="k">协议</span><span class="v">HTTPS · 超时 30s</span></div>
                <div class="http-meta-row"><span class="k">请求头</span><span class="v">Accept: application/vnd.github+json<br/>Authorization: Bearer ghp_••••9a2</span></div>
              </div>
            </div>
            <div class="bts"><span>拒绝</span><span class="p">允许请求</span></div>
            <div class="alw">本次对话不再询问 <b>GET api.github.com</b></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>GET 请求审批卡（按域名收敛免询问）<small>加粗高亮目标域名防钓鱼伪装；敏感 Header 值自动遮蔽；只读 GET/HEAD 的「不再询问」按域名生效，而非全局放行。</small></div>
    </div>

    <!-- 帧 2：POST 带请求体审批卡（可点击展开/收起请求体） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="推送周报摘要"></div>
        <div class="v-thread">
          <div class="v-u">把今天整理的同步进展发到我的个人 Webhook 接口</div>
          <div class="ap">
            <div class="hd"><span data-i="globe" data-s="20"></span>允许外发数据请求？</div>
            <div class="sub">此请求将携带请求体发送至外部服务器</div>
            <div class="http-box">
              <div class="http-url-head">
                <span class="http-method post">POST</span>
                <div class="http-url-txt">
                  <span class="http-host">hooks.example.com</span><span class="http-path">/v1/weekly-digest</span>
                </div>
              </div>
              <div class="http-meta-rows">
                <div class="http-meta-row"><span class="k">请求头</span><span class="v">Content-Type: application/json<br/>X-Webhook-Token: whs_••••4f1</span></div>
              </div>
              <div class="http-body-wrap">
                <div class="http-body-head">
                  <span>请求体 · 248 B</span>
                  <button type="button" class="http-body-toggle" id="demo-http-body-toggle">展开全部</button>
                </div>
                <pre class="http-pre" id="demo-http-body-pre">{
  "title": "Tau 移动端 AI 第二批进度",
  "date": "2026-12-12",
  "highlights": [
    "完成正文 Diff 审批卡与一键撤销设计",
    "补齐待办清单、周期任务与操作回滚",
    "新增原生受控 http_fetch 与视觉读图"
  ]
}</pre>
              </div>
            </div>
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span>非只读请求可能向外部写入数据，请核对域名与请求体内容</div>
            <div class="bts"><span>拒绝</span><span class="p">允许发送</span></div>
          </div>
        </div>
        <div data-cmp="A-run"></div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>POST / 写请求审批卡<span class="rec-badge">可展开试玩</span><small>点「展开全部」可查看完整外发 JSON；<code>POST / PUT / PATCH / DELETE</code> 默认不提供「不再询问」，每次均须显式确认。</small></div>
    </div>

    <!-- 帧 3：请求成功轻行 + 底部响应详情抽屉 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="查询最新发版"></div>
        <div class="v-thread">
          <div class="v-u">帮我拉一下 GitHub 上最新 release 的版本号和更新摘要</div>
          <div class="tl">
            <div data-tr="ok press|globe|GET api.github.com/repos/tau/...|200 · 14 KB"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k sky" data-i="globe" data-s="18"></span>
            <span><b>网络请求详情</b><small>GET api.github.com/repos/tau/editor/releases/latest</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="http-status-bar">
              <span class="http-code ok">200 OK</span>
              <span style="font-size:12.5px;color:var(--ink-3)">412 ms · 14.2 KB</span>
              <button type="button" class="http-copy-btn" id="demo-http-copy" data-i="copy" data-s="12">复制响应</button>
            </div>
            <div class="kv" style="margin-bottom:10px">
              <div class="r"><span>类型</span><span style="font-family:var(--mono);font-size:12px">application/json; charset=utf-8</span></div>
              <div class="r"><span>缓存</span><span style="font-family:var(--mono);font-size:12px">etag: W/"8f4c...19"</span></div>
            </div>
            <div class="http-box" style="margin:0">
              <div class="http-body-wrap" style="border-top:0">
                <div class="http-body-head">
                  <span>响应体预览（已截断前 8 KB 供展示）</span>
                </div>
                <pre class="http-pre expanded" style="max-height:145px">{
  "tag_name": "v2.4.0",
  "name": "Mobile AI Tools Batch 1",
  "published_at": "2026-12-11T10:20:00Z",
  "body": "### Highlights\\n- 新增番茄专注、文章、项目与双向连接工具\\n- 支持粘贴 JSON 批量导入远程 MCP"
}</pre>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>响应成功轻行与详情抽屉<span class="rec-badge">可点复制</span><small>完成后收束为 40px 轻行（显示状态码与响应大小），点开抽屉查看响应头与格式化 JSON 预览。</small></div>
    </div>

    <!-- 帧 4：安全拦截与失败态 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="诊断接口连通性"></div>
        <div class="v-thread">
          <div class="v-u">帮我测一下 http://127.0.0.1:8080/health 和外部状态页</div>
          <div class="tl">
            <div data-tr="fail|shield-ban|GET 127.0.0.1:8080/health|已拦截"></div>
            <div data-tr="fail|globe|GET status.example.com/api|超时 30s"></div>
          </div>
          <div class="v-a tight">
            <p>已拦截对本机环回地址 <code>127.0.0.1</code> 的访问（移动端原生请求禁止访问内网与本机端口）；外部地址 <code>status.example.com</code> 超过 30 秒未响应。</p>
          </div>

          <div class="ap danger" style="margin-top:12px;padding:12px 13px">
            <div class="hd" style="font-size:14.5px"><span data-i="shield-ban" data-s="18"></span>原生层安全护栏（不走用户猜错）</div>
            <div class="kv" style="margin-top:8px;margin-bottom:0">
              <div class="r"><span>协议限制</span><span>仅允许 <code>http://</code> 与 <code>https://</code></span></div>
              <div class="r"><span>地址拦截</span><span>默认拒绝 <code>localhost</code> / 私网 IP / 链路本地地址</span></div>
              <div class="r"><span>体积上限</span><span>单次响应上限 2 MB，防止撑爆移动内存</span></div>
            </div>
          </div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>原生安全拦截与失败态<small>非法协议与本机/内网地址在发包前直接返回 <code>BLOCKED_HOST</code>，超限与超时给出明确错误摘要。</small></div>
    </div>
  </div>
</section>
`);
