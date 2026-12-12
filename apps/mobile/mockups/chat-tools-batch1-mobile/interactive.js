// 轻量级交互演示：番茄实时倒计时暂停/继续、open_app_target 点击反馈、MCP JSON 实时解析。
(function () {
  // 1. 实时番茄卡演示（帧 1-2）
  const pomoClock = document.getElementById("demo-pomo-clock");
  const pomoDot = document.getElementById("demo-pomo-dot");
  const pomoState = document.getElementById("demo-pomo-state");
  const pomoToggle = document.getElementById("demo-pomo-toggle");
  const pomoToggleTxt = document.getElementById("demo-pomo-toggle-txt");
  const pomoEnter = document.getElementById("demo-pomo-enter");

  if (pomoClock && pomoToggle && pomoToggleTxt && pomoDot && pomoState) {
    let running = true;
    let seconds = 24 * 60 + 58;
    const fmt = value =>
      `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;

    setInterval(() => {
      if (!running || seconds <= 0) return;
      seconds -= 1;
      pomoClock.textContent = fmt(seconds);
    }, 1000);

    pomoToggle.addEventListener("click", () => {
      running = !running;
      pomoDot.classList.toggle("paused", !running);
      pomoState.textContent = running ? "番茄专注进行中" : "番茄专注已暂停";
      pomoState.style.color = running ? "var(--brand-text)" : "var(--warn)";
      pomoToggleTxt.textContent = running ? "暂停" : "继续";
    });

    if (pomoEnter) {
      pomoEnter.addEventListener("click", () => {
        const original = pomoEnter.innerHTML;
        pomoEnter.textContent = "已打开 FocusImmersivePage";
        setTimeout(() => {
          pomoEnter.innerHTML = original;
        }, 1200);
      });
    }
  }

  // 2. open_app_target 方案 A 点击反馈（帧 4-1）
  const openBtn = document.getElementById("demo-open-target");
  const openToast = document.getElementById("demo-open-toast");
  if (openBtn && openToast) {
    let timer = null;
    openBtn.addEventListener("click", () => {
      openToast.style.display = "flex";
      clearTimeout(timer);
      timer = setTimeout(() => {
        openToast.style.display = "none";
      }, 1500);
    });
  }

  // 3. 远程 MCP JSON 导入实时解析（帧 5-2）
  const input = document.getElementById("demo-mcp-input");
  const listEl = document.getElementById("demo-mcp-list");
  const summaryEl = document.getElementById("demo-mcp-summary");
  const submitEl = document.getElementById("demo-mcp-submit");
  const sampleBtn = document.getElementById("demo-mcp-sample");
  const toastEl = document.getElementById("demo-mcp-toast");
  const toastTxt = document.getElementById("demo-mcp-toast-txt");

  if (!input || !listEl || !summaryEl || !submitEl) return;

  const EXISTING = new Set(["Notion"]);
  const SAMPLE = JSON.stringify(
    {
      mcpServers: {
        Notion: {
          type: "http",
          url: "https://mcp.notion.com/mcp",
          headers: { Authorization: "Bearer ntn_secret_987654321" },
        },
        Context7: {
          url: "https://mcp.context7.com/mcp",
          headers: { "X-API-Key": "ctx_live_abc12345" },
        },
        LocalFiles: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        },
      },
    },
    null,
    2
  );

  let items = [];

  const escapeHtml = value =>
    String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const maskValue = (key, value) =>
    /key|token|secret|auth|pass|cookie/i.test(key)
      ? value.length > 8
        ? `${value.slice(0, 6)}••••${value.slice(-3)}`
        : "••••••"
      : value;

  function parseJson(raw) {
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return { error: "JSON 顶层需要是对象" };
      }
      const map =
        data.mcpServers && typeof data.mcpServers === "object"
          ? data.mcpServers
          : data.servers && typeof data.servers === "object"
            ? data.servers
            : typeof data.url === "string" || typeof data.command === "string"
              ? { 自定义服务器: data }
              : data;
      const entries = Object.entries(map).map(([name, cfg]) => {
        if (!cfg || typeof cfg !== "object") {
          return { name, ok: false, reason: "配置项必须是对象" };
        }
        if (cfg.type === "sse") {
          return { name, ok: false, reason: "暂不支持 SSE 传输协议" };
        }
        if (typeof cfg.command === "string") {
          return { name, ok: false, reason: "移动端不支持本地 stdio 命令" };
        }
        if (typeof cfg.url !== "string" || !/^https?:\/\//i.test(cfg.url.trim())) {
          return { name, ok: false, reason: "缺少合法的 http(s) 地址" };
        }
        const headers =
          cfg.headers && typeof cfg.headers === "object"
            ? Object.entries(cfg.headers).map(([k, v]) => `${k}: ${maskValue(k, String(v))}`)
            : [];
        return {
          name,
          ok: true,
          selected: true,
          overwrite: EXISTING.has(name),
          url: cfg.url.trim(),
          headers,
        };
      });
      if (!entries.length) return { error: "未识别到任何服务器配置" };
      return { entries };
    } catch {
      return { error: "JSON 语法有误，请检查括号与引号" };
    }
  }

  function updateSubmit() {
    const count = items.filter(item => item.ok && item.selected).length;
    submitEl.textContent = count > 0 ? `导入(${count})` : "导入";
    submitEl.style.opacity = count > 0 ? "1" : "0.4";
  }

  function render() {
    const res = parseJson(input.value);
    if (res.error) {
      items = [];
      summaryEl.textContent = "解析失败";
      listEl.innerHTML = `<div class="row noicon plain"><span class="mid"><b style="color:var(--danger)">${res.error}</b></span></div>`;
      updateSubmit();
      return;
    }
    items = res.entries;
    const valid = items.filter(item => item.ok).length;
    summaryEl.textContent = `识别结果 · ${items.length} 项（可导入 ${valid} 项）`;
    listEl.innerHTML = items
      .map((item, index) => {
        const badge = item.ok
          ? item.overwrite
            ? `<em class="imp-badge over">覆盖同名</em>`
            : `<em class="imp-badge new">新建</em>`
          : `<em class="imp-badge skip">已跳过</em>`;
        const lead = item.ok
          ? `<span class="imp-chk ${item.selected ? "on" : ""}">${item.selected ? "✓" : ""}</span>`
          : `<span class="imp-skip-mark">—</span>`;
        const details = item.ok
          ? `<div class="imp-url">${escapeHtml(item.url)}</div>` +
            (item.headers.length
              ? `<div class="imp-meta">${escapeHtml(item.headers.join(" · "))}</div>`
              : "")
          : `<div class="imp-err">${escapeHtml(item.reason)}</div>`;
        return (
          `<div class="imp-item ${item.ok ? "" : "skip"}" data-imp-idx="${index}">` +
          lead +
          `<div class="imp-body">` +
          `<div class="imp-head"><span class="imp-name">${escapeHtml(item.name)}</span>${badge}</div>` +
          details +
          `</div>` +
          `</div>`
        );
      })
      .join("");

    listEl.querySelectorAll("[data-imp-idx]").forEach(row => {
      const idx = Number(row.dataset.impIdx);
      if (!items[idx]?.ok) return;
      row.style.cursor = "pointer";
      row.addEventListener("click", () => {
        items[idx].selected = !items[idx].selected;
        render();
      });
    });
    updateSubmit();
  }

  input.value = SAMPLE;
  input.addEventListener("input", render);
  if (sampleBtn) {
    sampleBtn.addEventListener("click", () => {
      input.value = SAMPLE;
      render();
    });
  }
  submitEl.addEventListener("click", () => {
    const count = items.filter(item => item.ok && item.selected).length;
    if (!count || !toastEl || !toastTxt) return;
    const skipped = items.filter(item => !item.ok).length;
    toastTxt.textContent = skipped
      ? `已导入 ${count} 个服务器，已跳过 ${skipped} 项`
      : `已导入 ${count} 个服务器`;
    toastEl.style.display = "flex";
    setTimeout(() => {
      toastEl.style.display = "none";
    }, 1800);
  });

  render();
})();
