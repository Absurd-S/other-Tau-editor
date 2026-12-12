window.BATCH2_SCENES = window.BATCH2_SCENES || [];
window.BATCH2_SCENES.push(`
<!-- ═════════ 4 视觉读图 read_image ═════════ -->
<section class="scene" data-scene="read-image">
  <p class="scene-intro">
    <code>read_image</code> 让具备视觉能力的模型读取 <code>generate_image</code> 产物、<code>data:image</code> 或远程 <code>http(s)</code> 图片（支持 PNG/JPEG/WebP/GIF）。移动端落地需先扩展 <code>@tau/ai</code> 的 <code>modelContent</code> 支持图片块，并在执行前核验当前模型是否具备视觉输入能力，避免纯文本模型静默报错。
  </p>
  <div class="frames">
    <!-- 帧 1：生图后视觉自检串联场景 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="画一张架构示意图"></div>
        <div class="v-thread">
          <div class="v-u">帮我画一张「离线优先同步三阶段」暖纸风极简示意图，画完帮我检查下文字有没有糊</div>
          <div class="rc note" style="padding:11px">
            <div class="hd"><span class="ok" data-i="circle-check" data-s="15"></span>已生成图片<span class="sp"></span><a>保存<span data-i="chevron-right" data-s="14"></span></a></div>
            <div class="img-preview-box" style="margin-top:8px" id="demo-thumb-card">
              <svg viewBox="0 0 300 132" xmlns="http://www.w3.org/2000/svg" aria-label="离线优先同步示意">
                <rect width="300" height="132" fill="#f6f1e7"/>
                <rect x="16" y="34" width="76" height="62" rx="12" fill="#fffdf9" stroke="#d8cfc0" stroke-width="1.5"/>
                <text x="54" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="#2d261e">本地草稿</text>
                <text x="54" y="77" text-anchor="middle" font-size="9" fill="#8b7d6b">即时落库</text>
                <path d="M97 65 L110 65" stroke="#b56134" stroke-width="2" stroke-linecap="round"/>
                <polygon points="110,61 116,65 110,69" fill="#b56134"/>
                <rect x="118" y="34" width="76" height="62" rx="12" fill="#faefe7" stroke="#c87b4e" stroke-width="1.5"/>
                <text x="156" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="#8e431c">块级合并</text>
                <text x="156" y="77" text-anchor="middle" font-size="9" fill="#9c5c39">按字段校验</text>
                <path d="M199 65 L212 65" stroke="#b56134" stroke-width="2" stroke-linecap="round"/>
                <polygon points="212,61 218,65 212,69" fill="#b56134"/>
                <rect x="220" y="34" width="66" height="62" rx="12" fill="#eef5ee" stroke="#7aa37d" stroke-width="1.5"/>
                <text x="253" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="#37623a">冲突裁决</text>
                <text x="253" y="77" text-anchor="middle" font-size="9" fill="#527b55">保留副本</text>
                <text x="150" y="20" text-anchor="middle" font-size="10.5" font-weight="700" fill="#5b5043">OFFLINE-FIRST SYNC FLOW</text>
              </svg>
            </div>
          </div>

          <div class="tl" style="margin-top:4px">
            <div class="tr ok">
              <span class="tr-thumb">
                <svg viewBox="0 0 24 24" width="22" height="22" xmlns="http://www.w3.org/2000/svg">
                  <rect width="24" height="24" fill="#f6f1e7"/>
                  <rect x="2" y="7" width="6" height="10" rx="2" fill="#d8cfc0"/>
                  <rect x="9" y="7" width="6" height="10" rx="2" fill="#c87b4e"/>
                  <rect x="16" y="7" width="6" height="10" rx="2" fill="#7aa37d"/>
                </svg>
              </span>
              <span class="t">读取图片做视觉检查</span>
              <span class="m">PNG · 418 KB</span>
              <span class="cv" data-i="chevron-right" data-s="15"></span>
            </div>
          </div>

          <div class="v-a tight">
            <p>已读图自检：三栏卡片文字清晰、无错别字，暖纸底与陶土箭头对比度良好；若需放大底部注释字号我可以再修一版。</p>
          </div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">1</span>生图 + 视觉自检串联<small><code>read_image</code> 完成后占一行 40px 轻行，左侧展示 22×22 真实微缩略图，避免在对话流里把刚生成的同一张图重复铺大两遍。</small></div>
    </div>

    <!-- 帧 2：read_image 底部详情抽屉（可点图全屏预览） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="画一张架构示意图"></div>
        <div class="v-thread">
          <div class="v-u">帮我检查下这张图里的文字有没有糊</div>
          <div class="tl">
            <div data-tr="ok press|scan-eye|读取图片做视觉检查|PNG · 418 KB"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k brand" data-i="scan-eye" data-s="18"></span>
            <span><b>读取图片</b><small>已作为视觉输入传给当前对话模型</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="img-preview-box" id="demo-open-lightbox">
              <svg viewBox="0 0 300 144" xmlns="http://www.w3.org/2000/svg" aria-label="图片详情预览">
                <rect width="300" height="144" fill="#f6f1e7"/>
                <rect x="16" y="38" width="76" height="66" rx="12" fill="#fffdf9" stroke="#d8cfc0" stroke-width="1.5"/>
                <text x="54" y="66" text-anchor="middle" font-size="11" font-weight="700" fill="#2d261e">本地草稿</text>
                <text x="54" y="84" text-anchor="middle" font-size="9" fill="#8b7d6b">即时落库</text>
                <path d="M97 71 L110 71" stroke="#b56134" stroke-width="2" stroke-linecap="round"/>
                <polygon points="110,67 116,71 110,75" fill="#b56134"/>
                <rect x="118" y="38" width="76" height="66" rx="12" fill="#faefe7" stroke="#c87b4e" stroke-width="1.5"/>
                <text x="156" y="66" text-anchor="middle" font-size="11" font-weight="700" fill="#8e431c">块级合并</text>
                <text x="156" y="84" text-anchor="middle" font-size="9" fill="#9c5c39">按字段校验</text>
                <path d="M199 71 L212 71" stroke="#b56134" stroke-width="2" stroke-linecap="round"/>
                <polygon points="212,67 218,71 212,75" fill="#b56134"/>
                <rect x="220" y="38" width="66" height="66" rx="12" fill="#eef5ee" stroke="#7aa37d" stroke-width="1.5"/>
                <text x="253" y="66" text-anchor="middle" font-size="11" font-weight="700" fill="#37623a">冲突裁决</text>
                <text x="253" y="84" text-anchor="middle" font-size="9" fill="#527b55">保留副本</text>
                <text x="150" y="22" text-anchor="middle" font-size="10.5" font-weight="700" fill="#5b5043">OFFLINE-FIRST SYNC FLOW</text>
              </svg>
              <span class="img-zoom-pill" data-i="maximize-2" data-s="12">查看大图</span>
            </div>

            <div class="kv" style="margin-top:12px;margin-bottom:0">
              <div class="r"><span>格式</span><span>PNG · 418 KB</span></div>
              <div class="r"><span>来源</span><span>generate_image</span></div>
              <div class="r"><span>模型</span><span>Claude Sonnet 4（视觉）</span></div>
            </div>
          </div>
        </div>

        <!-- 帧内可交互全屏看图浮层 -->
        <div class="img-lightbox" id="demo-img-lightbox">
          <div class="img-lb-top">
            <span>offline-sync-flow.png · 418 KB</span>
            <button type="button" class="img-lb-close" id="demo-close-lightbox" data-i="x" data-s="16"></button>
          </div>
          <div class="img-lb-stage">
            <svg viewBox="0 0 300 170" xmlns="http://www.w3.org/2000/svg">
              <rect width="300" height="170" fill="#f6f1e7"/>
              <rect x="16" y="48" width="76" height="72" rx="12" fill="#fffdf9" stroke="#d8cfc0" stroke-width="1.5"/>
              <text x="54" y="78" text-anchor="middle" font-size="11.5" font-weight="700" fill="#2d261e">本地草稿</text>
              <text x="54" y="97" text-anchor="middle" font-size="9.5" fill="#8b7d6b">即时落库</text>
              <path d="M97 84 L110 84" stroke="#b56134" stroke-width="2" stroke-linecap="round"/>
              <polygon points="110,80 116,84 110,88" fill="#b56134"/>
              <rect x="118" y="48" width="76" height="72" rx="12" fill="#faefe7" stroke="#c87b4e" stroke-width="1.5"/>
              <text x="156" y="78" text-anchor="middle" font-size="11.5" font-weight="700" fill="#8e431c">块级合并</text>
              <text x="156" y="97" text-anchor="middle" font-size="9.5" fill="#9c5c39">按字段校验</text>
              <path d="M199 84 L212 84" stroke="#b56134" stroke-width="2" stroke-linecap="round"/>
              <polygon points="212,80 218,84 212,88" fill="#b56134"/>
              <rect x="220" y="48" width="66" height="72" rx="12" fill="#eef5ee" stroke="#7aa37d" stroke-width="1.5"/>
              <text x="253" y="78" text-anchor="middle" font-size="11.5" font-weight="700" fill="#37623a">冲突裁决</text>
              <text x="253" y="97" text-anchor="middle" font-size="9.5" fill="#527b55">保留副本</text>
              <text x="150" y="28" text-anchor="middle" font-size="11" font-weight="700" fill="#5b5043">OFFLINE-FIRST SYNC FLOW</text>
            </svg>
          </div>
          <div class="img-lb-foot">复用移动端既有图片大图查看器 · 轻点右上角关闭</div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">2</span>图片详情抽屉与看大图<span class="rec-badge">点图试玩</span><small>点击抽屉中的预览图可体验全屏看图浮层；实际实现直接复用 <code>ImageResultCard</code> 的大图查看器。</small></div>
    </div>

    <!-- 帧 3：纯文本模型友好降级态 -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="解读架构图"></div>
        <div class="v-thread">
          <div class="v-u">帮我读一下这个链接里的架构图 https://docs.example.com/arch.png</div>
          <div class="tl">
            <div data-tr="fail|scan-eye|读取图片|当前模型不支持视觉"></div>
          </div>
          <div class="vision-fallback">
            <div class="vf-hd"><span data-i="triangle-alert" data-s="17"></span>当前对话模型不支持看图</div>
            <p>你正在使用 <b>DeepSeek-R1（仅文本）</b>，无法接收图片内容。切换到支持视觉输入的模型后，重新发送即可读取图片。</p>
            <span class="vf-btn" data-i="sliders-horizontal" data-s="13">切换视觉模型</span>
          </div>
          <div class="v-a tight"><p>当前会话模型未开启图片输入能力，我暂时看不到图片内容；点上方按钮切换支持视觉的模型后再试即可。</p></div>
        </div>
        <div data-cmp="A-idle"></div>
      </div></div>
      <div class="frame-cap"><span class="no">3</span>纯文本模型前置检测与降级<small>在下载大图与送入模型前先查 <code>modelCapabilities.image</code>，提前阻断并给出可一键切模型的引导，不浪费流量和 Token。</small></div>
    </div>

    <!-- 帧 4：远程图片读取失败态（格式/大小/404） -->
    <div class="frame">
      <div class="phone-box"><div class="phone">
        <div class="status" data-status></div>
        <div data-nav="读取远程图片"></div>
        <div class="v-thread">
          <div class="v-u">看看这个链接里的图 https://cdn.example.com/logo.svg</div>
          <div class="tl">
            <div data-tr="fail press|scan-eye|读取图片 · logo.svg|格式不支持"></div>
          </div>
        </div>
        <div class="sh-scrim"></div>
        <div class="sh">
          <div class="grab"></div>
          <div class="sh-h">
            <span class="k danger" data-i="triangle-alert" data-s="18"></span>
            <span><b>读取图片失败</b><small>https://cdn.example.com/logo.svg</small></span>
            <span class="x" data-i="x" data-s="16"></span>
          </div>
          <div class="sh-b">
            <div class="warnline"><span data-i="circle-alert" data-s="15"></span><span>不支持 <code>image/svg+xml</code> 格式，目前仅支持 PNG、JPEG、WebP 与 GIF（且单张不超过 10 MB）。</span></div>
            <div class="kv">
              <div class="r"><span>状态码</span><span>200 OK</span></div>
              <div class="r"><span>返回类型</span><span style="font-family:var(--mono);font-size:12px">image/svg+xml</span></div>
              <div class="r"><span>建议</span><span>可用 <code>http_fetch</code> 以文本方式读取 SVG 源码</span></div>
            </div>
          </div>
        </div>
      </div></div>
      <div class="frame-cap"><span class="no">4</span>远程读图失败详情<small>对不支持的 MIME、404、超时与超体积（>10 MB）返回结构化错误，抽屉直接给出可读原因与替代建议。</small></div>
    </div>
  </div>
</section>
`);
