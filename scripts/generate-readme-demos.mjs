/**
 * 从 apps/website 的真实界面示意录制 README 展示图（默认输出 WebP，动图可选 --gif）。
 * 用法：
 *   node scripts/generate-readme-demos.mjs
 *   node scripts/generate-readme-demos.mjs --only=writing,kmap --gif
 *   node scripts/generate-readme-demos.mjs --only=ai,daily,plugins
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_DIR = path.join(ROOT, ".github", "assets");
const WEBSITE_DIR = path.join(ROOT, "apps", "website");

const requireFromDesktop = createRequire(path.join(ROOT, "apps", "desktop", "package.json"));
const { chromium } = requireFromDesktop("@playwright/test");

const WRITING_STEPS = [
  { syntax: "# ", text: "一张安静的纸", render: t => `<h1>${t}</h1>` },
  {
    syntax: "> ",
    text: "环境不是背景，它参与思考。",
    render: t => `<blockquote>${t}</blockquote>`,
  },
  {
    syntax: "- [ ] ",
    text: "把手机放到另一个房间",
    render: t => `<div class="task"><i></i>${t}</div>`,
  },
  {
    syntax: "- [ ] ",
    text: "关掉所有通知",
    render: t => `<div class="task"><i></i>${t}</div>`,
  },
  {
    syntax: "```js",
    text: "",
    render: () =>
      `<div class="code"><header>JavaScript<svg class="i"><use href="#i-chev"/></svg></header><pre><em>1</em><span class="k">const</span> desk = <span class="f">clear</span>(<span class="s">"phone"</span>);\n<em>2</em><span class="k">await</span> <span class="f">focus</span>(desk, { minutes: <span class="s">25</span> });</pre></div>`,
  },
];

function parseArgs(argv) {
  let only = null;
  let alsoGif = false;
  for (const arg of argv) {
    if (arg.startsWith("--only=")) {
      only = new Set(
        arg
          .slice("--only=".length)
          .split(",")
          .map(s => s.trim())
          .filter(Boolean)
      );
    } else if (arg === "--gif") {
      alsoGif = true;
    }
  }
  return { only, alsoGif };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // 等待 Vite 启动
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`等待官网开发服务器超时：${url}`);
}

function startWebsiteServer(port) {
  const child = spawn(
    "pnpm",
    ["exec", "vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: WEBSITE_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: { ...process.env, FORCE_COLOR: "0" },
    }
  );
  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += String(chunk);
  });
  return {
    child,
    getStderr: () => stderr,
    stop() {
      if (child.pid && !child.killed) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      }
    },
  };
}

/** 用 Python Pillow 将 PNG 帧序列编码为可变帧率动画 WebP（及可选 GIF） */
function encodeAnimatedImages({ frameDir, manifestPath, webpPath }) {
  const py = `
import json, sys
from pathlib import Path
from PIL import Image

cfg = json.loads(Path(sys.argv[1]).read_text())
frames = []
durations = []
target_w = cfg["targetWidth"]

for item in cfg["frames"]:
    im = Image.open(item["path"]).convert("RGB")
    if target_w and im.width != target_w:
        target_h = round(im.height * (target_w / im.width))
        im = im.resize((target_w, target_h), Image.Resampling.LANCZOS)
    frames.append(im)
    durations.append(int(item["duration"]))

frames[0].save(
    cfg["webpPath"],
    format="WEBP",
    save_all=True,
    append_images=frames[1:],
    duration=durations,
    loop=0,
    quality=cfg["quality"],
    method=6,
    minimize_size=True,
)

if cfg.get("gifPath"):
    pal_frames = [f.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.FLOYDSTEINBERG) for f in frames]
    pal_frames[0].save(
        cfg["gifPath"],
        format="GIF",
        save_all=True,
        append_images=pal_frames[1:],
        duration=durations,
        loop=0,
        optimize=True,
    )
`;
  const result = spawnSync("python3", ["-c", py, manifestPath], {
    cwd: frameDir,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`编码动图失败 (${path.basename(webpPath)}):\n${result.stderr}`);
  }
}

async function createRecorder(page, tmpDir, name) {
  const dir = path.join(tmpDir, name);
  await fs.mkdir(dir, { recursive: true });
  const frames = [];
  let index = 0;
  return {
    dir,
    frames,
    async snap(duration) {
      const file = path.join(dir, `f-${String(index++).padStart(4, "0")}.png`);
      await page.screenshot({ path: file, type: "png" });
      frames.push({ path: file, duration });
    },
    async save({ targetWidth, quality = 86, alsoGif = false }) {
      const webpPath = path.join(OUT_DIR, `demo-${name}.webp`);
      const gifPath = alsoGif ? path.join(OUT_DIR, `demo-${name}.gif`) : null;
      const manifestPath = path.join(dir, "manifest.json");
      await fs.writeFile(
        manifestPath,
        JSON.stringify({ frames, webpPath, gifPath, targetWidth, quality })
      );
      encodeAnimatedImages({ frameDir: dir, manifestPath, webpPath });
      const stat = await fs.stat(webpPath);
      const totalMs = frames.reduce((sum, f) => sum + f.duration, 0);
      console.log(
        `✓ demo-${name}.webp  ${(stat.size / 1024).toFixed(1)} KB  (${frames.length} 帧, ${(totalMs / 1000).toFixed(1)}s)`
      );
      if (gifPath) {
        const gstat = await fs.stat(gifPath);
        console.log(`  └ demo-${name}.gif   ${(gstat.size / 1024).toFixed(1)} KB`);
      }
    },
  };
}

/** 加载官网首页并关闭滚动渐入和定时动画干扰 */
async function openPreparedPage(browser, url, width, height) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  await page.evaluate(async () => {
    document.documentElement.dataset.theme = "paper";
    document.documentElement.dataset.mode = "light";
    await document.fonts.ready;
    const style = document.createElement("style");
    style.textContent = `
      .topbar { display: none !important; }
      .reveal { opacity: 1 !important; transform: none !important; transition: none !important; }
      #demo-stage {
        position: fixed;
        inset: 0;
        z-index: 99999;
        background: var(--tau-bg-page);
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
      }
      #demo-stage * {
        transition: none !important;
      }
    `;
    document.head.appendChild(style);
  });
  return { context, page };
}

/** 1. 所见即所得写作 */
async function recordWriting(browser, url, tmpDir, alsoGif) {
  const { context, page } = await openPreparedPage(browser, url, 820, 520);
  try {
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      const src = document.querySelector("#feel .md-stage");
      const clone = src.cloneNode(true);
      clone.style.width = "760px";
      clone.style.height = "460px";
      clone.style.flex = "none";
      const doc = clone.querySelector("#md-doc");
      doc.id = "demo-md-doc";
      doc.innerHTML = "";
      const hint = clone.querySelector("#md-key");
      hint.id = "demo-md-key";
      hint.textContent = "#";
      stage.appendChild(clone);
      document.body.appendChild(stage);

      const s = document.createElement("style");
      s.textContent = `
        #demo-md-doc h1, #demo-md-doc blockquote, #demo-md-doc .task, #demo-md-doc .code {
          animation: none !important;
        }
        #demo-md-doc .caret { animation: none !important; }
      `;
      document.head.appendChild(s);
    });

    const rec = await createRecorder(page, tmpDir, "writing");

    const setCaretVisible = async visible => {
      await page.evaluate(v => {
        const c = document.querySelector("#demo-md-doc .caret");
        if (c) c.style.opacity = v ? "1" : "0";
      }, visible);
    };

    // 初始空白页闪烁光标
    await page.evaluate(() => {
      const doc = document.querySelector("#demo-md-doc");
      doc.innerHTML = '<div class="raw"><span></span><span class="caret"></span></div>';
    });
    await rec.snap(320);

    for (let sIdx = 0; sIdx < WRITING_STEPS.length; sIdx++) {
      const step = WRITING_STEPS[sIdx];
      await page.evaluate(isFirst => {
        const doc = document.querySelector("#demo-md-doc");
        if (isFirst) doc.innerHTML = "";
        const line = document.createElement("div");
        line.className = "raw";
        line.innerHTML = '<span></span><span class="caret"></span>';
        doc.appendChild(line);
      }, sIdx === 0);

      for (const ch of step.syntax) {
        await page.evaluate(c => {
          const line = document.querySelector("#demo-md-doc .raw:last-child span");
          line.append(c);
          document.querySelector("#demo-md-key").textContent = c === " " ? "空格" : c;
        }, ch);
        await rec.snap(115);
      }

      // 语法敲完短暂停顿，再瞬时成型
      await rec.snap(210);
      const renderedHtml = step.render("");
      await page.evaluate(
        ({ html, hasText }) => {
          const doc = document.querySelector("#demo-md-doc");
          const raw = doc.querySelector(".raw:last-child");
          raw.outerHTML = html;
          if (hasText) {
            const block = doc.lastElementChild;
            const holder = document.createElement("span");
            const caret = document.createElement("span");
            caret.className = "caret";
            block.append(holder, caret);
          }
        },
        { html: renderedHtml, hasText: Boolean(step.text) }
      );
      await rec.snap(step.text ? 120 : 280);

      if (step.text) {
        for (const ch of step.text) {
          await page.evaluate(c => {
            const block = document.querySelector("#demo-md-doc").lastElementChild;
            const spans = block.querySelectorAll("span");
            spans[0].append(c);
            document.querySelector("#demo-md-key").textContent = c;
          }, ch);
          await rec.snap(72);
        }
        await page.evaluate(() => {
          document.querySelector("#demo-md-doc .caret")?.remove();
        });
        await rec.snap(260);
      }
    }

    // 最终成稿定格 + ⌘ S 提示
    await page.evaluate(() => {
      document.querySelector("#demo-md-key").textContent = "⌘ S";
    });
    await setCaretVisible(false);
    await rec.snap(2400);

    await rec.save({ targetWidth: 1080, quality: 88, alsoGif });
  } finally {
    await context.close();
  }
}

/** 2. 白板：手绘框图 + 思维导图分支 + 嵌入文章逐步呈现 */
async function recordWhiteboard(browser, url, tmpDir, alsoGif) {
  const { context, page } = await openPreparedPage(browser, url, 1216, 656);
  try {
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      const shot = document.querySelector("#board .wb-shot");
      shot.style.position = "relative";
      shot.style.transform = "none";
      stage.appendChild(shot);
      document.body.appendChild(stage);

      // 给 SVG 路径做分组标记，便于按阶段逐笔显现
      const svg = shot.querySelector("#wb-ink");
      const children = [...svg.children];
      // 按 board.ts 的绘制顺序归组：
      // 0..2: 矩形 clipPath/fill-a/stroke -> shape-1
      // 3..5: 椭圆 clipPath/fill-b/stroke -> shape-2
      // 6..9: 菱形 fill-c/stroke 及两条连向菱形的箭头 -> shape-3
      // 10: accent 箭头 (画框 -> 导图中心) -> bridge
      // 11..18: 8 条导图连线 (.mm-edge)
      // 19: 虚线引用 (.link)
      children.forEach((el, idx) => {
        if (el.tagName === "clipPath") return;
        if (el.classList.contains("accent")) {
          el.dataset.stage = "bridge";
        } else if (el.classList.contains("mm-edge")) {
          if (el.classList.contains("b1")) el.dataset.stage = "mm-b1";
          else if (el.classList.contains("b2")) el.dataset.stage = "mm-b2";
          else el.dataset.stage = "mm-b3";
        } else if (el.classList.contains("link")) {
          el.dataset.stage = "doc-link";
        } else if (idx <= 2) {
          el.dataset.stage = "shape-1";
        } else if (idx <= 5) {
          el.dataset.stage = "shape-2";
        } else {
          el.dataset.stage = "shape-3";
        }
        if (typeof el.getTotalLength === "function" && !el.classList.contains("link")) {
          const len = Math.ceil(el.getTotalLength());
          el.dataset.len = String(len);
        }
      });
    });

    const rec = await createRecorder(page, tmpDir, "whiteboard");

    const applyPhase = async state => {
      await page.evaluate(st => {
        const shot = document.querySelector("#demo-stage .wb-shot");
        const setEl = (sel, vis, dy = 0) => {
          shot.querySelectorAll(sel).forEach(el => {
            el.style.opacity = String(vis);
            el.style.transform = dy ? `translateY(${dy}px)` : "none";
          });
        };
        const setPaths = (stageName, progress) => {
          shot.querySelectorAll(`#wb-ink [data-stage="${stageName}"]`).forEach(el => {
            if (progress <= 0) {
              el.style.opacity = "0";
              return;
            }
            el.style.opacity =
              el.classList.contains("fill-a") || el.classList.contains("fill-b")
                ? String(0.55 * progress)
                : String(Math.min(1, progress * 1.4));
            const len = Number(el.dataset.len || 0);
            if (len > 0) {
              el.style.strokeDasharray = `${len}`;
              el.style.strokeDashoffset = `${Math.max(0, len * (1 - progress))}`;
            }
          });
        };

        setEl(".wb-frame", st.frame, (1 - st.frame) * 6);
        setEl('[data-shape="rect"]', st.s1);
        setEl('[data-shape="ellipse"]', st.s2);
        setEl('[data-shape="diamond"]', st.s3);
        setPaths("shape-1", st.s1);
        setPaths("shape-2", st.s2);
        setPaths("shape-3", st.s3);
        setPaths("bridge", st.bridge);
        setEl(".mm-root", st.root, (1 - st.root) * 5);
        setPaths("mm-b1", st.b1);
        setEl(".mm-n.b1, .mm-l.b1", st.b1);
        setPaths("mm-b2", st.b2);
        setEl(".mm-n.b2, .mm-l.b2", st.b2);
        setPaths("mm-b3", st.b3);
        setEl(".mm-n.b3, .mm-l.b3", st.b3);
        setPaths("doc-link", st.doc);
        setEl(".wb-doc", st.doc, (1 - st.doc) * 14);
      }, state);
    };

    const base = {
      frame: 0,
      s1: 0,
      s2: 0,
      s3: 0,
      bridge: 0,
      root: 0,
      b1: 0,
      b2: 0,
      b3: 0,
      doc: 0,
    };

    // 空白点阵画布起手
    await applyPhase(base);
    await rec.snap(380);

    // 逐段绘制
    const steps = [
      { key: "frame", count: 3, ms: 75 },
      { key: "s1", count: 4, ms: 70 },
      { key: "s2", count: 4, ms: 70 },
      { key: "s3", count: 4, ms: 75 },
      { key: "bridge", count: 3, ms: 70 },
      { key: "root", count: 3, ms: 75 },
      { key: "b1", count: 4, ms: 70 },
      { key: "b2", count: 4, ms: 70 },
      { key: "b3", count: 4, ms: 70 },
      { key: "doc", count: 5, ms: 75 },
    ];

    const current = { ...base };
    for (const seg of steps) {
      for (let i = 1; i <= seg.count; i++) {
        const t = i / seg.count;
        current[seg.key] = 1 - Math.pow(1 - t, 2);
        await applyPhase(current);
        await rec.snap(seg.ms);
      }
      await rec.snap(110);
    }

    // 完整白板定格
    await rec.snap(2500);
    await rec.save({ targetWidth: 1200, quality: 86, alsoGif });
  } finally {
    await context.close();
  }
}

/** 3. 数据库：表格 / 看板 / 画廊 / 日历 / 时间轴 / 图表 六视图轮播 */
async function recordDatabase(browser, url, tmpDir, alsoGif) {
  const { context, page } = await openPreparedPage(browser, url, 840, 596);
  try {
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      const shot = document.querySelector("#database .db-shot");
      shot.style.position = "relative";
      shot.style.width = "784px";
      shot.style.transform = "none";
      stage.appendChild(shot);
      document.body.appendChild(stage);

      // 补充「时间轴」与「图表」两个视图标签与面板，完整展示全部 6 种视图
      const style = document.createElement("style");
      style.textContent = `
        #demo-stage .dbv-tabs { gap: 13px; padding: 0 12px 0 18px; }
        #demo-stage .dbv-tools { gap: 1px; }
        #demo-stage .dbv-tools span { padding: 0 6px; font-size: 11.5px; }
        /* 时间轴视图 */
        .tl-wrap { display: grid; grid-template-columns: 168px 1fr; height: 100%; font-size: 12px; }
        .tl-side { border-right: 1px solid var(--tau-line-1); display: flex; flex-direction: column; }
        .tl-hd { height: 34px; display: flex; align-items: center; padding: 0 14px; border-bottom: 1px solid var(--tau-line-1); color: var(--tau-ink-3); font-size: 11.5px; }
        .tl-row { height: 48px; display: flex; align-items: center; gap: 8px; padding: 0 14px; border-bottom: 1px solid var(--tau-line-2); color: var(--tau-ink-1); }
        .tl-row b { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .tl-row em { margin-left: auto; font-style: normal; font-size: 11px; color: var(--tau-ink-3); }
        .tl-main { position: relative; display: flex; flex-direction: column; overflow: hidden; }
        .tl-months { height: 34px; display: grid; grid-template-columns: repeat(3, 1fr); border-bottom: 1px solid var(--tau-line-1); }
        .tl-months span { display: flex; align-items: center; padding: 0 12px; font-size: 11.5px; color: var(--tau-ink-2); border-right: 1px solid var(--tau-line-2); }
        .tl-grid { position: relative; flex: 1; background: repeating-linear-gradient(90deg, transparent 0 33.2%, var(--tau-line-2) 33.2% 33.33%); }
        .tl-lane { position: relative; height: 48px; border-bottom: 1px solid var(--tau-line-2); }
        .tl-bar { position: absolute; top: 11px; height: 26px; border-radius: 8px; display: flex; align-items: center; padding: 0 10px; font-size: 11.5px; font-weight: 500; overflow: hidden; box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 22%, transparent); }
        .tl-bar i { position: absolute; left: 0; top: 0; bottom: 0; opacity: 0.16; background: currentColor; }
        .tl-bar span { position: relative; z-index: 1; white-space: nowrap; }
        .tl-bar.s1 { background: var(--tau-tag-1-soft); color: var(--tau-tag-1); }
        .tl-bar.s2 { background: var(--tau-tag-2-soft); color: var(--tau-tag-2); }
        .tl-bar.s3 { background: var(--tau-tag-3-soft); color: var(--tau-tag-3); }
        .tl-ms { position: absolute; top: 17px; width: 12px; height: 12px; transform: rotate(45deg); border-radius: 2px; background: var(--tau-accent); box-shadow: 0 0 0 2px var(--tau-bg-surface); }
        .tl-today { position: absolute; top: 0; bottom: 0; left: 57%; width: 1.5px; background: var(--tau-accent); z-index: 2; }
        .tl-today::before { content: "今天"; position: absolute; top: -24px; left: -14px; font-size: 10.5px; padding: 1px 5px; border-radius: 4px; background: var(--tau-accent); color: var(--tau-bg-surface); white-space: nowrap; }
        /* 图表视图 */
        .ch-wrap { display: grid; grid-template-columns: 1fr 196px; gap: 16px; padding: 18px 20px; height: 100%; }
        .ch-card { border-radius: 12px; border: 1px solid var(--tau-line-1); background: var(--tau-bg-surface); padding: 14px 16px; display: flex; flex-direction: column; }
        .ch-hd { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 12px; }
        .ch-hd b { font-size: 13.5px; font-weight: 600; color: var(--tau-ink-1); }
        .ch-hd small { font-size: 11px; color: var(--tau-ink-3); }
        .ch-bars { flex: 1; display: flex; flex-direction: column; justify-content: space-between; padding: 4px 0; }
        .ch-bar-row { display: grid; grid-template-columns: 88px 1fr 38px; align-items: center; gap: 10px; font-size: 12px; }
        .ch-bar-row span { color: var(--tau-ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ch-track { height: 14px; border-radius: 6px; background: var(--tau-bg-page); overflow: hidden; }
        .ch-fill { height: 100%; border-radius: 6px; }
        .ch-bar-row em { font-style: normal; text-align: right; color: var(--tau-ink-2); font-variant-numeric: tabular-nums; font-size: 11.5px; }
        .ch-side { display: flex; flex-direction: column; gap: 12px; }
        .ch-kpi { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        .ch-kpi > div { padding: 10px 12px; border-radius: 10px; border: 1px solid var(--tau-line-1); background: var(--tau-bg-surface); }
        .ch-kpi small { display: block; font-size: 11px; color: var(--tau-ink-3); }
        .ch-kpi b { display: block; margin-top: 2px; font-size: 18px; font-weight: 600; color: var(--tau-ink-1); font-variant-numeric: tabular-nums; }
        .ch-legend { display: flex; flex-direction: column; gap: 7px; margin-top: 10px; font-size: 11.5px; color: var(--tau-ink-2); }
        .ch-legend > div { display: flex; align-items: center; gap: 7px; }
        .ch-legend i { width: 8px; height: 8px; border-radius: 50%; flex: none; }
        .ch-legend em { margin-left: auto; font-style: normal; color: var(--tau-ink-1); font-weight: 500; }
      `;
      document.head.appendChild(style);

      const tabs = shot.querySelector(".dbv-tabs");
      const addBtn = tabs.querySelector(".add");

      const tlBtn = document.createElement("button");
      tlBtn.dataset.dbView = "timeline";
      tlBtn.innerHTML = `<svg class="i" viewBox="0 0 24 24"><path d="M3 6h9M9 12h12M6 18h10"/></svg>时间轴`;
      const chBtn = document.createElement("button");
      chBtn.dataset.dbView = "chart";
      chBtn.innerHTML = `<svg class="i" viewBox="0 0 24 24"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>图表`;
      tabs.insertBefore(tlBtn, addBtn);
      tabs.insertBefore(chBtn, addBtn);

      const body = shot.querySelector(".dbv-body");

      const tlPane = document.createElement("div");
      tlPane.className = "dbv-view";
      tlPane.dataset.dbPane = "timeline";
      tlPane.innerHTML = `
        <div class="tl-wrap">
          <div class="tl-side">
            <div class="tl-hd">书名 · 按排期</div>
            <div class="tl-row"><b>思考，快与慢</b><em>读完</em></div>
            <div class="tl-row"><b>认知天性</b><em>读完</em></div>
            <div class="tl-row"><b>深度工作</b><em>62%</em></div>
            <div class="tl-row"><b>心流</b><em>38%</em></div>
            <div class="tl-row"><b>注意力曲线</b><em>计划</em></div>
            <div class="tl-row"><b>原则</b><em>计划</em></div>
          </div>
          <div class="tl-main">
            <div class="tl-months"><span>2025 年 9 月</span><span>2025 年 10 月</span><span>2025 年 11 月</span></div>
            <div class="tl-grid">
              <div class="tl-today"></div>
              <div class="tl-lane"><div class="tl-bar s1" style="left:8%;width:34%"><i style="width:100%"></i><span>思考，快与慢 · 100%</span></div><span class="tl-ms" style="left:43%"></span></div>
              <div class="tl-lane"><div class="tl-bar s1" style="left:22%;width:30%"><i style="width:100%"></i><span>认知天性 · 100%</span></div><span class="tl-ms" style="left:53%"></span></div>
              <div class="tl-lane"><div class="tl-bar s2" style="left:40%;width:34%"><i style="width:62%"></i><span>深度工作 · 62%</span></div></div>
              <div class="tl-lane"><div class="tl-bar s2" style="left:48%;width:30%"><i style="width:38%"></i><span>心流 · 38%</span></div></div>
              <div class="tl-lane"><div class="tl-bar s3" style="left:68%;width:22%"><span>注意力曲线</span></div></div>
              <div class="tl-lane"><div class="tl-bar s3" style="left:75%;width:20%"><span>原则</span></div></div>
            </div>
          </div>
        </div>
      `;

      const chPane = document.createElement("div");
      chPane.className = "dbv-view";
      chPane.dataset.dbPane = "chart";
      chPane.innerHTML = `
        <div class="ch-wrap">
          <div class="ch-card">
            <div class="ch-hd"><b>阅读进度对比</b><small>条形图 · 按进度降序</small></div>
            <div class="ch-bars">
              <div class="ch-bar-row"><span>思考，快与慢</span><div class="ch-track"><div class="ch-fill" style="width:100%;background:var(--tau-tag-1)"></div></div><em>100%</em></div>
              <div class="ch-bar-row"><span>认知天性</span><div class="ch-track"><div class="ch-fill" style="width:100%;background:var(--tau-tag-1)"></div></div><em>100%</em></div>
              <div class="ch-bar-row"><span>深度工作</span><div class="ch-track"><div class="ch-fill" style="width:62%;background:var(--tau-accent)"></div></div><em>62%</em></div>
              <div class="ch-bar-row"><span>心流</span><div class="ch-track"><div class="ch-fill" style="width:38%;background:var(--tau-accent)"></div></div><em>38%</em></div>
              <div class="ch-bar-row"><span>注意力曲线</span><div class="ch-track"><div class="ch-fill" style="width:8%;background:var(--tau-tag-3)"></div></div><em>0%</em></div>
              <div class="ch-bar-row"><span>原则</span><div class="ch-track"><div class="ch-fill" style="width:8%;background:var(--tau-tag-3)"></div></div><em>0%</em></div>
            </div>
          </div>
          <div class="ch-side">
            <div class="ch-kpi">
              <div><small>总计</small><b>6 本</b></div>
              <div><small>平均评分</small><b>4.5 ★</b></div>
            </div>
            <div class="ch-card" style="flex:1;justify-content:center">
              <div class="ch-hd" style="margin-bottom:8px"><b>状态构成</b><small>环形图</small></div>
              <svg viewBox="0 0 120 120" width="94" height="94" style="margin:0 auto">
                <circle cx="60" cy="60" r="42" fill="none" stroke="var(--tau-tag-1)" stroke-width="16" stroke-dasharray="88 176" transform="rotate(-90 60 60)"/>
                <circle cx="60" cy="60" r="42" fill="none" stroke="var(--tau-accent)" stroke-width="16" stroke-dasharray="88 176" stroke-dashoffset="-88" transform="rotate(-90 60 60)"/>
                <circle cx="60" cy="60" r="42" fill="none" stroke="var(--tau-tag-3)" stroke-width="16" stroke-dasharray="88 176" stroke-dashoffset="-176" transform="rotate(-90 60 60)"/>
                <text x="60" y="58" text-anchor="middle" font-size="18" font-weight="600" fill="var(--tau-ink-1)">50%</text>
                <text x="60" y="74" text-anchor="middle" font-size="10" fill="var(--tau-ink-3)">平均进度</text>
              </svg>
              <div class="ch-legend">
                <div><i style="background:var(--tau-tag-1)"></i>读完<em>2 本</em></div>
                <div><i style="background:var(--tau-accent)"></i>在读<em>2 本</em></div>
                <div><i style="background:var(--tau-tag-3)"></i>想读<em>2 本</em></div>
              </div>
            </div>
          </div>
        </div>
      `;

      body.append(tlPane, chPane);
    });

    const rec = await createRecorder(page, tmpDir, "database");
    const views = ["table", "kanban", "gallery", "calendar", "timeline", "chart"];

    const showView = async (view, opacity = 1, dy = 0) => {
      await page.evaluate(
        ({ v, op, y }) => {
          const root = document.querySelector("#demo-stage .db-shot");
          root.querySelectorAll("[data-db-view]").forEach(btn => {
            btn.classList.toggle("on", btn.dataset.dbView === v);
          });
          root.querySelectorAll("[data-db-pane]").forEach(pane => {
            const active = pane.dataset.dbPane === v;
            pane.classList.toggle("on", active);
            pane.style.animation = "none";
            pane.style.opacity = active ? String(op) : "0";
            pane.style.visibility = active ? "visible" : "hidden";
            pane.style.transform = active && y ? `translateY(${y}px)` : "none";
          });
        },
        { v: view, op: opacity, y: dy }
      );
    };

    for (const view of views) {
      for (const [op, dy, ms] of [
        [0.35, 6, 55],
        [0.75, 2, 55],
        [1, 0, 1550],
      ]) {
        await showView(view, op, dy);
        await rec.snap(ms);
      }
    }

    await rec.save({ targetWidth: 1080, quality: 88, alsoGif });
  } finally {
    await context.close();
  }
}

/** 4. 知识地图：按时间线生长回放 + 关联浮层浮现 */
async function recordKnowledgeMap(browser, url, tmpDir, alsoGif) {
  const { context, page } = await openPreparedPage(browser, url, 1000, 620);
  try {
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      const scene = document.querySelector('#loop .scene[data-title="总览"]');
      scene.classList.add("on");
      scene.style.position = "relative";
      scene.style.inset = "auto";
      scene.style.width = "944px";
      scene.style.height = "564px";
      scene.style.opacity = "1";
      scene.style.transform = "none";
      scene.style.transition = "none";
      stage.appendChild(scene);
      document.body.appendChild(stage);

      // 给知识地图 SVG 的边、点、标签分配时间线序号，实现从无到有生长回放
      const svg = scene.querySelector("#kmap-svg");
      const lines = [...svg.querySelectorAll("line")];
      const circles = [...svg.querySelectorAll("circle")];
      const texts = [...svg.querySelectorAll("text")];

      // 11 个簇按时间顺序依次长出
      const clusterOrder = [0, 1, 2, 3, 5, 4, 9, 6, 10, 7, 8];
      const clusterCounts = [320, 140, 200, 110, 120, 170, 60, 60, 40, 90, 70];
      const clusterRank = new Map(clusterOrder.map((cIdx, rank) => [cIdx, rank]));

      let cursor = 0;
      const circleBirth = new Array(circles.length);
      for (let cIdx = 0; cIdx < clusterCounts.length; cIdx++) {
        const rank = clusterRank.get(cIdx) ?? 0;
        const startT = rank * 0.065;
        const count = clusterCounts[cIdx];
        for (let i = 0; i < count; i++) {
          const idx = cursor++;
          if (idx < circles.length) {
            circleBirth[idx] = Math.min(0.98, startT + (i / count) * 0.32);
          }
        }
        if (texts[cIdx]) {
          texts[cIdx].dataset.birth = String(Math.min(0.95, startT + 0.08));
        }
      }
      circles.forEach((c, i) => {
        c.dataset.birth = String(circleBirth[i] ?? 0.5);
      });
      lines.forEach((l, i) => {
        l.dataset.birth = String(0.18 + (i / Math.max(1, lines.length)) * 0.65);
      });
    });

    const rec = await createRecorder(page, tmpDir, "kmap");

    const setProgress = async (p, relOpacity, relDy) => {
      await page.evaluate(
        ({ prog, rOp, rDy }) => {
          const scene = document.querySelector('#demo-stage .scene[data-title="总览"]');
          const svg = scene.querySelector("#kmap-svg");
          svg.querySelectorAll("circle").forEach(el => {
            const b = Number(el.dataset.birth);
            el.style.opacity = prog >= b ? "" : "0";
          });
          svg.querySelectorAll("line").forEach(el => {
            const b = Number(el.dataset.birth);
            if (prog < b) {
              el.style.opacity = "0";
            } else {
              const t = Math.min(1, (prog - b) / 0.12);
              el.style.opacity = String((0.38 * t).toFixed(2));
            }
          });
          svg.querySelectorAll("text").forEach(el => {
            const b = Number(el.dataset.birth);
            if (prog < b) {
              el.style.opacity = "0";
            } else {
              el.style.opacity = String(Math.min(1, (prog - b) / 0.1).toFixed(2));
            }
          });

          const ease = 1 - Math.pow(1 - prog, 1.4);
          const cards = Math.round(412 * ease);
          const articles = Math.round(58 * ease);
          const docs = Math.round(236 * ease);
          const total = cards + articles + docs;
          const monthsTotal = 79; // 2019-03 -> 2025-10
          const curMonth = Math.round(monthsTotal * prog);
          const year = 2019 + Math.floor((2 + curMonth) / 12);
          const month = ((2 + curMonth) % 12) + 1;

          const stat = scene.querySelector(".kmap .t span");
          if (stat) stat.textContent = `卡片 ${cards} · 文章 ${articles} · 项目文档 ${docs}`;
          const chips = scene.querySelectorAll(".kchips span");
          if (chips[1]) chips[1].textContent = `卡片 ${cards}`;
          if (chips[2]) chips[2].textContent = `文章 ${articles}`;
          if (chips[3]) chips[3].textContent = `项目文档 ${docs}`;
          const foot = scene.querySelector(".kmap-foot");
          if (foot) {
            foot.textContent =
              prog >= 0.99
                ? "706 条笔记 · 始于 2019 年 3 月"
                : `${total} 条笔记 · 生长回放 ${year} 年 ${month} 月`;
          }
          const rel = scene.querySelector(".rel");
          if (rel) {
            rel.style.opacity = String(rOp);
            rel.style.transform = rDy ? `translateY(${rDy}px)` : "none";
          }
        },
        { prog: p, rOp: relOpacity, rDy: relDy }
      );
    };

    // 初始种子状态
    await setProgress(0.02, 0, 14);
    await rec.snap(350);

    // 生长回放阶段（24 帧平滑生长）
    const growFrames = 24;
    for (let i = 1; i <= growFrames; i++) {
      await setProgress(i / growFrames, 0, 14);
      await rec.snap(95);
    }

    // 停顿一下让用户看清完整星图，再滑出右侧关联面板
    await rec.snap(420);
    for (const [op, dy, ms] of [
      [0.35, 10, 65],
      [0.75, 4, 65],
      [1, 0, 2600],
    ]) {
      await setProgress(1, op, dy);
      await rec.snap(ms);
    }

    await rec.save({ targetWidth: 1160, quality: 86, alsoGif });
  } finally {
    await context.close();
  }
}

/** 用 Python Pillow 将单张 PNG 编码为高清静态 WebP 或 JPEG */
function encodeStaticImage({
  pngPath,
  outPath,
  format = "WEBP",
  targetWidth,
  quality = 90,
  transparent = false,
}) {
  const py = `
import sys
from PIL import Image

fmt = sys.argv[6].upper()
transparent = sys.argv[5] == "1" and fmt != "JPEG"
im = Image.open(sys.argv[1]).convert("RGBA" if transparent else "RGB")
target_w = int(sys.argv[3])
if target_w and im.width != target_w:
    target_h = round(im.height * (target_w / im.width))
    im = im.resize((target_w, target_h), Image.Resampling.LANCZOS)
kwargs = {"quality": int(sys.argv[4])}
if fmt == "WEBP":
    kwargs["method"] = 6
elif fmt == "JPEG":
    kwargs["optimize"] = True
    kwargs["progressive"] = True
im.save(sys.argv[2], format=fmt, **kwargs)
`;
  const result = spawnSync(
    "python3",
    [
      "-c",
      py,
      pngPath,
      outPath,
      String(targetWidth),
      String(quality),
      transparent ? "1" : "0",
      format,
    ],
    { encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(`编码静态图失败 (${path.basename(outPath)}):\n${result.stderr}`);
  }
}

async function saveShowcase(
  page,
  tmpDir,
  name,
  { targetWidth, quality = 88, filename, format = "WEBP", transparent = false }
) {
  const outName = filename ?? `showcase-${name}.webp`;
  const pngPath = path.join(tmpDir, `${outName}.png`);
  const outPath = path.join(OUT_DIR, outName);
  await page.screenshot({ path: pngPath, type: "png", omitBackground: transparent });
  encodeStaticImage({ pngPath, outPath, format, targetWidth, quality, transparent });
  const stat = await fs.stat(outPath);
  console.log(`✓ ${outName}  ${(stat.size / 1024).toFixed(1)} KB`);
}

/** 0a. README 顶部透明底品牌头图（亮色 + 暗色双版本，配合 <picture> 适配 GitHub 亮暗模式） */
async function captureHeaderBanners(browser, _url, tmpDir) {
  const iconBuf = await fs.readFile(path.join(WEBSITE_DIR, "public", "tau-icon.png"));
  const iconDataUri = `data:image/png;base64,${iconBuf.toString("base64")}`;

  const palettes = [
    {
      name: "header-light",
      ink1: "#1f1a15",
      ink2: "#5f5549",
      ink3: "#8f8375",
      line: "rgba(31, 26, 21, 0.14)",
      pillBg: "rgba(184, 92, 56, 0.08)",
      pillBorder: "rgba(184, 92, 56, 0.22)",
      pillText: "#a24a28",
      grad: "linear-gradient(115deg, #a84925 0%, #c46838 50%, #c79046 100%)",
      rule: "linear-gradient(90deg, transparent 0%, rgba(196,104,56,0.45) 50%, transparent 100%)",
      iconShadow: "0 10px 26px -8px rgba(31, 26, 21, 0.22), 0 0 0 1px rgba(31, 26, 21, 0.07)",
    },
    {
      name: "header-dark",
      ink1: "#f3eee4",
      ink2: "#b8aea2",
      ink3: "#8f8579",
      line: "rgba(243, 238, 228, 0.16)",
      pillBg: "rgba(224, 134, 90, 0.12)",
      pillBorder: "rgba(224, 134, 90, 0.28)",
      pillText: "#e6a07a",
      grad: "linear-gradient(115deg, #e07b4f 0%, #e49c5d 52%, #ecc078 100%)",
      rule: "linear-gradient(90deg, transparent 0%, rgba(228,156,93,0.5) 50%, transparent 100%)",
      iconShadow: "0 10px 28px -6px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.12)",
    },
  ];

  for (const p of palettes) {
    const context = await browser.newContext({
      viewport: { width: 880, height: 248 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    try {
      await page.setContent(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 880px;
    height: 248px;
    background: transparent;
    -webkit-font-smoothing: antialiased;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
  }
  .hero {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 8px 24px 6px;
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 14px;
  }
  .icon {
    width: 48px;
    height: 48px;
    border-radius: 13px;
    box-shadow: ${p.iconShadow};
    display: block;
  }
  .wordmark {
    font-family: "Songti SC", "STSong", Georgia, serif;
    font-size: 34px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: ${p.ink1};
    line-height: 1;
  }
  .sep {
    width: 1px;
    height: 18px;
    background: ${p.line};
    margin: 0 2px;
  }
  .tag {
    font-size: 13px;
    font-weight: 500;
    letter-spacing: 0.16em;
    color: ${p.pillText};
    background: ${p.pillBg};
    border: 1px solid ${p.pillBorder};
    padding: 4px 11px 4px 13px;
    border-radius: 999px;
    line-height: 1.2;
  }
  .slogan {
    margin-top: 22px;
    font-family: "Songti SC", "STSong", "Noto Serif SC", Georgia, serif;
    font-size: 52px;
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1.18;
    color: ${p.ink1};
  }
  .slogan .accent {
    background: ${p.grad};
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .rule {
    width: 140px;
    height: 1.5px;
    margin: 16px auto 14px;
    background: ${p.rule};
    border-radius: 1px;
  }
  .desc {
    font-size: 15px;
    font-weight: 400;
    color: ${p.ink2};
    letter-spacing: 0.02em;
    line-height: 1.6;
  }
  .desc b {
    font-weight: 500;
    color: ${p.ink1};
  }
  .desc span {
    margin: 0 7px;
    color: ${p.ink3};
  }
</style>
</head>
<body>
  <div class="hero">
    <div class="brand">
      <img class="icon" src="${iconDataUri}" alt="" />
      <span class="wordmark">Tau</span>
      <span class="sep"></span>
      <span class="tag">个人知识工作台</span>
    </div>
    <div class="slogan">让想法，长成<span class="accent">体系</span>。</div>
    <div class="rule"></div>
    <div class="desc"><b>本地优先</b><span>·</span>写作、白板、数据库、知识地图与 AI，都在一个软件里</div>
  </div>
</body>
</html>`);
      await page.evaluate(() => document.fonts.ready);
      await saveShowcase(page, tmpDir, p.name, {
        filename: `${p.name}.webp`,
        targetWidth: 1520,
        quality: 94,
        transparent: true,
      });
    } finally {
      await context.close();
    }
  }
}

/** 0b. README 暖纸主题封面图（cover.jpg，与官网 paper 主题和下方动图视觉统一） */
async function captureCover(browser, url, tmpDir) {
  const iconBuf = await fs.readFile(path.join(WEBSITE_DIR, "public", "tau-icon.png"));
  const iconDataUri = `data:image/png;base64,${iconBuf.toString("base64")}`;

  const { context, page } = await openPreparedPage(browser, url, 1600, 900);
  try {
    await page.evaluate(iconSrc => {
      const wbApp = document.querySelector("#board .wb-shot .app");
      const artApp = document.querySelector(".hero .app");
      const kmapScene = document.querySelector('#loop .scene[data-title="总览"]');
      const kmapApp = kmapScene.querySelector(".app");

      const style = document.createElement("style");
      style.textContent = `
        #cover-stage {
          position: fixed;
          inset: 0;
          z-index: 99999;
          width: 1600px;
          height: 900px;
          overflow: hidden;
          background:
            radial-gradient(900px 680px at 16% 18%, rgba(255, 252, 245, 0.92), transparent 65%),
            radial-gradient(860px 680px at 88% 84%, rgba(196, 114, 68, 0.14), transparent 62%),
            radial-gradient(760px 560px at 56% 10%, rgba(198, 152, 92, 0.1), transparent 60%),
            linear-gradient(135deg, #f8f4ea 0%, #f2ebdc 55%, #ece2cf 100%);
          font-family: var(--sans);
          color: #251f19;
        }
        .cv-dots {
          position: absolute;
          inset: 0;
          background-image: radial-gradient(rgba(45, 36, 28, 0.065) 1px, transparent 1.2px);
          background-size: 24px 24px;
          mask-image: linear-gradient(110deg, black 0%, rgba(0,0,0,0.25) 55%, transparent 90%);
          -webkit-mask-image: linear-gradient(110deg, black 0%, rgba(0,0,0,0.25) 55%, transparent 90%);
          pointer-events: none;
        }
        .cv-copy {
          position: absolute;
          left: 84px;
          top: 50%;
          transform: translateY(-50%);
          z-index: 10;
          width: 610px;
        }
        .cv-brand {
          display: inline-flex;
          align-items: center;
          gap: 18px;
        }
        .cv-icon {
          width: 68px;
          height: 68px;
          border-radius: 18px;
          box-shadow: 0 12px 28px -8px rgba(42, 32, 22, 0.2), 0 0 0 1px rgba(42, 32, 22, 0.07);
          display: block;
        }
        .cv-brand span {
          font-size: 31px;
          font-weight: 500;
          color: #5b4f43;
          letter-spacing: 0.06em;
        }
        .cv-title {
          margin-top: 34px;
          font-family: "Songti SC", "STSong", "Noto Serif SC", Georgia, serif;
          font-size: 112px;
          font-weight: 700;
          line-height: 1.15;
          letter-spacing: 0.01em;
          color: #1f1a15;
        }
        .cv-title .acc {
          background: linear-gradient(115deg, #a84925 0%, #c46838 52%, #c79046 100%);
          -webkit-background-clip: text;
          background-clip: text;
          color: transparent;
        }
        .cv-pills {
          margin-top: 38px;
          display: flex;
          flex-wrap: wrap;
          gap: 12px;
        }
        .cv-pills span {
          padding: 9px 19px;
          border-radius: 999px;
          font-size: 21px;
          font-weight: 500;
          color: #463c32;
          background: rgba(252, 249, 242, 0.88);
          border: 1px solid rgba(72, 58, 44, 0.14);
          box-shadow: 0 3px 10px -4px rgba(42, 32, 22, 0.1);
        }
        .cv-cta {
          margin-top: 22px;
          display: inline-flex;
          align-items: center;
          gap: 12px;
          padding: 15px 30px;
          border-radius: 15px;
          font-size: 23px;
          font-weight: 500;
          letter-spacing: 0.04em;
          color: #fbf7ef;
          background: linear-gradient(108deg, #3c2f27 0%, #8f482b 58%, #bc753a 100%);
          box-shadow: 0 14px 32px -10px rgba(143, 72, 43, 0.45);
        }
        .cv-win {
          position: absolute;
          transform-origin: top left;
          border-radius: 16px;
          box-shadow:
            0 28px 64px -18px rgba(46, 36, 26, 0.24),
            0 8px 22px -8px rgba(46, 36, 26, 0.12),
            0 0 0 1px rgba(72, 58, 44, 0.14);
        }
        .cv-win > .app {
          width: 100% !important;
          height: 100% !important;
          box-shadow: none !important;
        }
        .cv-win.w-wb {
          left: 842px;
          top: 38px;
          width: 1120px;
          height: 580px;
          transform: scale(0.64) rotate(2.6deg);
          z-index: 2;
        }
        .cv-win.w-art {
          left: 726px;
          top: 238px;
          width: 1060px;
          height: 610px;
          transform: scale(0.71) rotate(-2.2deg);
          z-index: 3;
        }
        .cv-win.w-kmap {
          left: 882px;
          top: 446px;
          width: 980px;
          height: 580px;
          transform: scale(0.72) rotate(1.3deg);
          z-index: 4;
        }
      `;
      document.head.appendChild(style);

      const stage = document.createElement("div");
      stage.id = "cover-stage";
      stage.innerHTML = `
        <div class="cv-dots"></div>
        <div class="cv-copy">
          <div class="cv-brand">
            <img class="cv-icon" src="${iconSrc}" alt="" />
            <span>Tau · 个人知识工作台</span>
          </div>
          <div class="cv-title">让想法，<br />长成<span class="acc">体系</span>。</div>
          <div class="cv-pills">
            <span>所见即所得</span>
            <span>白板</span>
            <span>数据库</span>
            <span>知识地图</span>
            <span>AI</span>
          </div>
          <div class="cv-cta">免费 · 数据存在本地</div>
        </div>
      `;

      const wrapWin = (el, cls) => {
        const w = document.createElement("div");
        w.className = `cv-win ${cls}`;
        w.appendChild(el);
        stage.appendChild(w);
      };

      wrapWin(wbApp, "w-wb");
      wrapWin(artApp, "w-art");
      wrapWin(kmapApp, "w-kmap");

      document.body.appendChild(stage);
    }, iconDataUri);

    await page.evaluate(() => document.fonts.ready);
    await saveShowcase(page, tmpDir, "cover", {
      filename: "cover.jpg",
      format: "JPEG",
      targetWidth: 1920,
      quality: 92,
    });
  } finally {
    await context.close();
  }
}

/** 5. AI 创作模式静态高清图 */
async function captureAiShowcase(browser, url, tmpDir) {
  const { context, page } = await openPreparedPage(browser, url, 1150, 656);
  try {
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      const cm = document.querySelector("#ai .cm");
      cm.style.position = "relative";
      cm.style.transform = "none";
      stage.appendChild(cm);
      document.body.appendChild(stage);
    });
    await saveShowcase(page, tmpDir, "ai", { targetWidth: 1200 });
  } finally {
    await context.close();
  }
}

/** 6. 写作之外（番茄专注 / 待办 / 日程 / 日记）静态高清图 */
async function captureDailyShowcase(browser, url, tmpDir) {
  const { context, page } = await openPreparedPage(browser, url, 1220, 480);
  try {
    const height = await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      stage.style.padding = "28px";
      const daily = document.querySelector("#daily .daily");
      daily.style.width = "1160px";
      daily.style.marginTop = "0";
      stage.appendChild(daily);
      document.body.appendChild(stage);
      return Math.ceil(daily.getBoundingClientRect().height) + 56;
    });
    await page.setViewportSize({ width: 1220, height });
    await saveShowcase(page, tmpDir, "daily", { targetWidth: 1200 });
  } finally {
    await context.close();
  }
}

/** 7. 插件生态（微信读书书架 + 插件中心卡片）静态高清图 */
async function capturePluginsShowcase(browser, url, tmpDir) {
  const { context, page } = await openPreparedPage(browser, url, 940, 560);
  try {
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "demo-stage";
      stage.style.padding = "28px 36px 56px 76px";
      const plug = document.querySelector("#plugins .plug-stage");
      plug.style.width = "820px";
      plug.style.height = "470px";
      plug.style.flex = "none";
      stage.appendChild(plug);
      document.body.appendChild(stage);
    });
    await saveShowcase(page, tmpDir, "plugins", { targetWidth: 1120 });
  } finally {
    await context.close();
  }
}

async function main() {
  const { only, alsoGif } = parseArgs(process.argv.slice(2));
  await fs.mkdir(OUT_DIR, { recursive: true });

  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}/`;
  const server = startWebsiteServer(port);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "tau-readme-demos-"));

  try {
    await waitForServer(url);
    const browser = await chromium.launch({ headless: true });
    try {
      const tasks = [
        ["header", captureHeaderBanners],
        ["cover", captureCover],
        ["writing", recordWriting],
        ["whiteboard", recordWhiteboard],
        ["database", recordDatabase],
        ["kmap", recordKnowledgeMap],
        ["ai", captureAiShowcase],
        ["daily", captureDailyShowcase],
        ["plugins", capturePluginsShowcase],
      ];
      for (const [name, fn] of tasks) {
        if (only && !only.has(name)) continue;
        await fn(browser, url, tmpDir, alsoGif);
      }
    } finally {
      await browser.close();
    }
  } catch (err) {
    const serverErr = server.getStderr();
    if (serverErr) console.error(serverErr);
    throw err;
  } finally {
    server.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
