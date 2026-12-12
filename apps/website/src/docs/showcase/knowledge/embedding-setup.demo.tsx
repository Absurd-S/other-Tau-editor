/**
 * 嵌入模型设置示意：模拟「设置 › AI 服务 › 嵌入模型」的真实操作路径。
 * 可体验切换下载镜像（ModelScope / HuggingFace）、下载本地模型 BAAI/bge-m3、
 * 设为当前并查看索引覆盖进度，以及切换云端插件模型触发「清除索引并切换」确认框和手动「立即索引」。
 */
import { useEffect, useState } from "react";
import {
  AudioLines,
  Check,
  ChevronDown,
  Download,
  ImageIcon,
  Layers,
  Palette,
  Play,
  RefreshCw,
  Settings2,
  Sparkles,
} from "lucide-react";
import { cn } from "@tau/ui";

type ActiveModel =
  | null
  | { kind: "local"; label: string; subtitle: string }
  | { kind: "plugin"; label: string; subtitle: string };

const NAV = [
  { group: "通用", items: [{ label: "外观", icon: Palette }] },
  {
    group: "AI 服务",
    items: [
      { label: "大语言模型", icon: Sparkles },
      { label: "嵌入模型", icon: Layers },
      { label: "图片生成", icon: ImageIcon },
      { label: "语音", icon: AudioLines },
    ],
  },
];

const TOTAL_DOCS = 248;

const TYPE_STATS = [
  { label: "卡片", total: 126 },
  { label: "文章", total: 24 },
  { label: "项目文档", total: 42 },
  { label: "日记", total: 31 },
  { label: "划线与标注", total: 25 },
];

export default function EmbeddingSetupDemo() {
  const [mirror, setMirror] = useState<"ModelScope" | "HuggingFace">("ModelScope");
  const [device, setDevice] = useState<"自动" | "CPU" | "CUDA">("自动");
  const [paramsOpen, setParamsOpen] = useState(false);

  const [downloaded, setDownloaded] = useState(false);
  const [downloadingPct, setDownloadingPct] = useState<number | null>(null);
  const [active, setActive] = useState<ActiveModel>(null);
  const [indexed, setIndexed] = useState(0);
  const [indexing, setIndexing] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<ActiveModel>(null);

  // 下载进度动画
  useEffect(() => {
    if (downloadingPct === null) return;
    if (downloadingPct >= 100) {
      setDownloadingPct(null);
      setDownloaded(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setDownloadingPct(pct => (pct === null ? null : Math.min(100, pct + 25)));
    }, 260);
    return () => window.clearTimeout(timer);
  }, [downloadingPct]);

  // 索引进度动画
  useEffect(() => {
    if (!indexing) return;
    if (indexed >= TOTAL_DOCS) {
      setIndexing(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setIndexed(n => Math.min(TOTAL_DOCS, n + 62));
    }, 260);
    return () => window.clearTimeout(timer);
  }, [indexing, indexed]);

  const requestActivate = (target: Exclude<ActiveModel, null>) => {
    setPendingSwitch(target);
  };

  const confirmActivate = () => {
    if (!pendingSwitch) return;
    setActive(pendingSwitch);
    setPendingSwitch(null);
    if (pendingSwitch.kind === "local") {
      setIndexed(0);
      setIndexing(true);
    } else {
      setIndexed(0);
      setIndexing(false);
    }
  };

  const pendingDocs = Math.max(0, TOTAL_DOCS - indexed);

  return (
    <div className="bg-page font-tau text-tau-body text-ink-1 border-line-1 shadow-float relative grid h-[490px] grid-cols-[168px_minmax(0,1fr)] overflow-hidden rounded-[14px] border select-none max-sm:grid-cols-1">
      {/* 左侧设置导航 */}
      <nav className="border-line-2 flex flex-col border-r px-2.5 pt-3 pb-3 max-sm:hidden">
        {NAV.map(section => (
          <div key={section.group} className="mb-3">
            <div className="text-ink-3 px-2.5 pb-1 text-[11px] font-medium">{section.group}</div>
            {section.items.map(item => {
              const Icon = item.icon;
              const isCurrent = item.label === "嵌入模型";
              return (
                <div
                  key={item.label}
                  className={cn(
                    "flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-[12.5px]",
                    isCurrent ? "bg-selected text-accent-text font-medium" : "text-ink-2"
                  )}
                >
                  <Icon className="size-3.5 shrink-0" strokeWidth={1.8} />
                  <span>{item.label}</span>
                </div>
              );
            })}
          </div>
        ))}
      </nav>

      {/* 右侧主区 */}
      <div className="flex min-h-0 flex-col overflow-y-auto px-5 py-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h4 className="text-ink-1 text-[15px] font-semibold">嵌入模型</h4>
            <p className="text-ink-3 text-[12px]">
              浏览、下载和配置都不会改变当前模型；点「设为当前」并确认后才会重建索引
            </p>
          </div>
        </div>

        {/* 当前生效组 */}
        <section className="bg-surface border-line-1 mb-3.5 rounded-[12px] border p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-ink-3 text-[11.5px] font-medium">当前生效</span>
                {active ? (
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                      indexing
                        ? "bg-accent-soft text-accent-text"
                        : pendingDocs === 0
                          ? "bg-ok-soft text-ok"
                          : "bg-warn-soft text-warn"
                    )}
                  >
                    {indexing
                      ? "索引中"
                      : pendingDocs === 0
                        ? "生效中 · 已是最新"
                        : `${pendingDocs} 篇待处理`}
                  </span>
                ) : (
                  <span className="bg-hover text-ink-3 rounded-full px-2 py-0.5 text-[10.5px]">
                    未启用
                  </span>
                )}
              </div>
              {active ? (
                <div className="mt-1">
                  <div className="text-ink-1 text-[13.5px] font-semibold">{active.label}</div>
                  <div className="text-ink-3 text-[11.5px]">{active.subtitle}</div>
                </div>
              ) : (
                <p className="text-ink-3 mt-1 text-[12px]">
                  尚未启用嵌入模型。先在下方下载本地模型，或选用插件模型并点「设为当前」。
                </p>
              )}
            </div>

            {active && (
              <button
                type="button"
                disabled={indexing || pendingDocs === 0}
                onClick={() => setIndexing(true)}
                className="bg-accent text-ink-inverse hover:bg-accent-hover inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-[12px] font-medium disabled:opacity-45"
              >
                {indexing ? (
                  <RefreshCw className="size-3 animate-spin" />
                ) : (
                  <Play className="size-3" />
                )}
                {indexing ? "正在索引…" : "立即索引"}
              </button>
            )}
          </div>

          {active && (
            <div className="border-line-2 mt-3 border-t pt-2.5">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="text-ink-2">
                  索引覆盖：共 {TOTAL_DOCS} 篇 · 已索引 {indexed} · 未索引 {pendingDocs}
                </span>
                <span className="text-ink-3 tabular-nums">
                  {Math.round((indexed / TOTAL_DOCS) * 100)}%
                </span>
              </div>
              <div className="bg-page mt-1.5 h-1.5 overflow-hidden rounded-full">
                <div
                  className="bg-accent h-full rounded-full transition-all duration-300"
                  style={{ width: `${Math.round((indexed / TOTAL_DOCS) * 100)}%` }}
                />
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {TYPE_STATS.map(t => (
                  <span
                    key={t.label}
                    className="bg-page text-ink-2 rounded-[6px] px-2 py-0.5 text-[11px]"
                  >
                    {t.label}{" "}
                    {indexed >= TOTAL_DOCS ? t.total : Math.round((t.total * indexed) / TOTAL_DOCS)}
                    /{t.total}
                  </span>
                ))}
              </div>
              <p className="text-ink-3 mt-2 text-[11px]">
                {active.kind === "local"
                  ? "本地模型会在启动、同步后自动补齐；编辑内容后停手约 2 分钟自动更新。"
                  : "插件模型不会自动索引，新增或改动内容后请点「立即索引」（会产生调用费用）。"}
              </p>
            </div>
          )}
        </section>

        {/* 本地模型组 */}
        <section className="bg-surface border-line-1 mb-3.5 rounded-[12px] border p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-ink-1 text-[13px] font-semibold">本地模型</span>
                <span className="bg-ok-soft text-ok rounded-full px-1.5 py-0.5 text-[10px] font-medium">
                  内置 · 免费离线
                </span>
              </div>
              <p className="text-ink-3 text-[11.5px]">本机离线运行，不产生调用费用</p>
            </div>
            <button
              type="button"
              onClick={() => setParamsOpen(v => !v)}
              className="text-ink-2 hover:bg-hover inline-flex items-center gap-1 rounded-[7px] px-2 py-1 text-[11.5px]"
            >
              <Settings2 className="size-3.5" />
              本地运行参数
              <ChevronDown
                className={cn("size-3 transition-transform", paramsOpen && "rotate-180")}
              />
            </button>
          </div>

          {paramsOpen && (
            <div className="bg-page mt-2.5 flex flex-wrap items-center gap-3 rounded-[9px] px-3 py-2 text-[11.5px]">
              <div className="flex items-center gap-1.5">
                <span className="text-ink-3">下载源：</span>
                {(["ModelScope", "HuggingFace"] as const).map(src => (
                  <button
                    key={src}
                    type="button"
                    onClick={() => setMirror(src)}
                    className={cn(
                      "rounded-full px-2 py-0.5",
                      mirror === src
                        ? "bg-selected text-accent-text font-medium"
                        : "text-ink-2 hover:bg-hover"
                    )}
                  >
                    {src}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-ink-3">运行设备：</span>
                {(["自动", "CPU", "CUDA"] as const).map(dev => (
                  <button
                    key={dev}
                    type="button"
                    onClick={() => setDevice(dev)}
                    className={cn(
                      "rounded-full px-2 py-0.5",
                      device === dev
                        ? "bg-selected text-accent-text font-medium"
                        : "text-ink-2 hover:bg-hover"
                    )}
                  >
                    {dev}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="border-line-2 mt-3 flex items-center justify-between gap-2 border-t pt-2.5">
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-ink-1 text-[13px] font-medium">BAAI/bge-m3</span>
                <span className="bg-accent-soft text-accent-text rounded-full px-1.5 py-0.5 text-[10px] font-medium">
                  推荐
                </span>
              </div>
              <div className="text-ink-3 text-[11.5px]">
                ~635MB · 1024 维 ·{" "}
                {downloaded
                  ? "已下载"
                  : downloadingPct !== null
                    ? `下载中 ${downloadingPct}%（${mirror}）`
                    : "未下载"}
              </div>
            </div>

            {active?.kind === "local" ? (
              <span className="text-ok inline-flex items-center gap-1 text-[12px] font-medium">
                <Check className="size-3.5" strokeWidth={2.2} />
                当前使用
              </span>
            ) : downloaded ? (
              <button
                type="button"
                onClick={() =>
                  requestActivate({
                    kind: "local",
                    label: "BAAI/bge-m3",
                    subtitle: `内置 · 本地模型 · 1024 维 · 设备 ${device}`,
                  })
                }
                className="border-line-1 bg-page hover:bg-hover text-ink-1 h-7 rounded-[7px] border px-2.5 text-[12px] font-medium"
              >
                设为当前
              </button>
            ) : (
              <button
                type="button"
                disabled={downloadingPct !== null}
                onClick={() => setDownloadingPct(25)}
                className="bg-accent text-ink-inverse hover:bg-accent-hover inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-[12px] font-medium disabled:opacity-55"
              >
                <Download className="size-3" />
                {downloadingPct !== null ? `${downloadingPct}%` : "下载"}
              </button>
            )}
          </div>
        </section>

        {/* 云端插件模型组 */}
        <section className="bg-surface border-line-1 rounded-[12px] border p-3.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="flex items-center gap-1.5">
                <span className="text-ink-1 text-[13px] font-semibold">OpenAI 嵌入</span>
                <span className="bg-hover text-ink-2 rounded-full px-1.5 py-0.5 text-[10px]">
                  插件 · 已配置
                </span>
              </div>
              <div className="text-ink-3 text-[11.5px]">
                text-embedding-3-small · 1536 维 · 按用量计费
              </div>
            </div>

            {active?.kind === "plugin" ? (
              <span className="text-ok inline-flex items-center gap-1 text-[12px] font-medium">
                <Check className="size-3.5" strokeWidth={2.2} />
                当前使用
              </span>
            ) : (
              <button
                type="button"
                onClick={() =>
                  requestActivate({
                    kind: "plugin",
                    label: "text-embedding-3-small",
                    subtitle: "插件 · OpenAI 嵌入 · 1536 维",
                  })
                }
                className="border-line-1 bg-page hover:bg-hover text-ink-1 h-7 rounded-[7px] border px-2.5 text-[12px] font-medium"
              >
                设为当前
              </button>
            )}
          </div>
        </section>
      </div>

      {/* 切换/启用确认弹窗 */}
      {pendingSwitch && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/25 p-4">
          <div className="bg-surface border-line-1 shadow-float w-full max-w-[360px] rounded-[12px] border p-4">
            <h5 className="text-ink-1 text-[14px] font-semibold">
              {active ? "切换嵌入模型" : "启用嵌入模型"}
            </h5>
            <p className="text-ink-2 mt-1.5 text-[12.5px] leading-relaxed">
              {active
                ? `当前：${active.label} → 切换为：${pendingSwitch.label}。不同模型的索引不能混用，切换后将清除 ${indexed} 条已建立的索引。`
                : `确认启用 ${pendingSwitch.label}？`}
            </p>
            <p className="text-ink-3 mt-1 text-[11.5px]">
              {pendingSwitch.kind === "local"
                ? "确认后将在后台自动建立索引。"
                : "确认后会先验证连接，之后可在「当前生效」中点击「立即索引」。"}
            </p>
            <div className="mt-3.5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingSwitch(null)}
                className="border-line-1 bg-surface hover:bg-hover h-7 rounded-[7px] border px-3 text-[12px]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmActivate}
                className="bg-accent text-ink-inverse hover:bg-accent-hover h-7 rounded-[7px] px-3 text-[12px] font-medium"
              >
                {active ? "清除索引并切换" : "启用"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
