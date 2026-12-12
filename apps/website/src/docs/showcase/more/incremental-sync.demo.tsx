/**
 * 增量与实时同步交互示意：
 * 可切换「实时同步服务（Tau Sync Server）」或「WebDAV 存储（原有插件无痛切换）」，
 * 体验一键启用增量同步（自动本地备份）、查看实时推送/定时轮询状态、切换自动同步与附件按需加载，
 * 以及展开配对码并模拟手机扫码加入。
 */
import { useEffect, useState } from "react";
import {
  Check,
  Cloud,
  Copy,
  HardDrive,
  Laptop,
  Pause,
  Play,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { cn } from "@tau/ui";

type ProviderKind = "sync-server" | "webdav";
type Phase = "idle" | "backing-up" | "uploading" | "active";
type Frequency = "1" | "5" | "10";
type DownloadMode = "on-demand" | "idle-prefetch";

export default function IncrementalSyncDemo() {
  const [provider, setProvider] = useState<ProviderKind>("sync-server");
  const [phase, setPhase] = useState<Phase>("idle");
  const [paused, setPaused] = useState(false);
  const [autoSync, setAutoSync] = useState(true);
  const [frequency, setFrequency] = useState<Frequency>("5");
  const [downloadMode, setDownloadMode] = useState<DownloadMode>("on-demand");
  const [showPairing, setShowPairing] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [phoneJoined, setPhoneJoined] = useState(false);
  const [syncingNow, setSyncingNow] = useState(false);
  const [lastSyncText, setLastSyncText] = useState("刚刚");

  useEffect(() => {
    if (phase === "backing-up") {
      const t = window.setTimeout(() => setPhase("uploading"), 550);
      return () => window.clearTimeout(t);
    }
    if (phase === "uploading") {
      const t = window.setTimeout(() => {
        setPhase("active");
        setLastSyncText("刚刚");
      }, 650);
      return () => window.clearTimeout(t);
    }
  }, [phase]);

  const handleSwitchProvider = (next: ProviderKind) => {
    setProvider(next);
    setShowPairing(false);
    setCopiedCode(false);
  };

  const handleEnable = () => {
    setPaused(false);
    setPhase("backing-up");
  };

  const handleCopyCode = () => {
    setCopiedCode(true);
    window.setTimeout(() => setCopiedCode(false), 1800);
  };

  const handleSyncNow = () => {
    if (syncingNow || paused) return;
    setSyncingNow(true);
    window.setTimeout(() => {
      setSyncingNow(false);
      setLastSyncText("刚刚（已同步最新改动）");
    }, 500);
  };

  const isRealtime = provider === "sync-server";
  const deviceCount = phoneJoined ? 2 : 1;

  return (
    <div className="bg-page font-tau text-tau-body text-ink-1 border-line-1 shadow-float overflow-hidden rounded-[14px] border select-none">
      {/* 顶栏：切换体验两种同步服务 */}
      <div className="bg-surface border-line-2 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Cloud className="text-accent size-4" strokeWidth={1.85} />
          <span className="text-[13px] font-semibold">设置 › 同步 › 增量同步</span>
          <span className="bg-accent-soft text-accent-text rounded-full px-2 py-0.5 text-[10.5px] font-medium">
            Beta
          </span>
        </div>

        <div className="bg-page border-line-1 inline-flex rounded-full border p-0.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => handleSwitchProvider("sync-server")}
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2.5 py-1 transition-colors",
              isRealtime
                ? "bg-selected text-accent-text font-medium"
                : "text-ink-2 hover:text-ink-1"
            )}
          >
            <Radio className="size-3" strokeWidth={2} />
            实时同步服务（自部署）
          </button>
          <button
            type="button"
            onClick={() => handleSwitchProvider("webdav")}
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2.5 py-1 transition-colors",
              !isRealtime
                ? "bg-selected text-accent-text font-medium"
                : "text-ink-2 hover:text-ink-1"
            )}
          >
            <HardDrive className="size-3" strokeWidth={1.9} />
            WebDAV / S3（原有插件）
          </button>
        </div>
      </div>

      <div className="grid gap-3.5 p-4 md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        {/* 左列：开启与运行状态 */}
        <div className="flex flex-col gap-3">
          {phase !== "active" ? (
            <section className="bg-surface border-line-1 rounded-[12px] border p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h4 className="text-ink-1 text-[14px] font-semibold">在本机开启增量同步</h4>
                  <p className="text-ink-3 mt-1 text-[12px] leading-relaxed">
                    只需在第一台主设备开启一次，其他设备扫码配对加入。首次开启前会自动在{" "}
                    <code className="bg-page rounded px-1 py-0.5 text-[11px]">backup/</code>{" "}
                    保留本地完整备份。
                  </p>
                </div>
              </div>

              <div className="bg-page mt-3 grid grid-cols-2 gap-2 rounded-[9px] p-2.5 text-[11.5px]">
                <div>
                  <div className="text-ink-3">当前同步服务</div>
                  <div className="text-ink-1 mt-0.5 font-medium">
                    {isRealtime
                      ? "实时同步服务（https://sync.example.com）"
                      : "WebDAV 存储（已配置）"}
                  </div>
                </div>
                <div>
                  <div className="text-ink-3">同步触发方式</div>
                  <div className="text-ink-1 mt-0.5 font-medium">
                    {isRealtime ? "WebSocket 秒级实时推送" : "后台定时增量轮询"}
                  </div>
                </div>
              </div>

              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-ink-3 inline-flex items-center gap-1 text-[11.5px]">
                  <ShieldCheck className="text-ok size-3.5" />
                  旧插件检查：全部兼容
                </span>
                <button
                  type="button"
                  disabled={phase !== "idle"}
                  onClick={handleEnable}
                  className="bg-accent text-ink-inverse hover:bg-accent-hover inline-flex h-8 items-center gap-1.5 rounded-[8px] px-3.5 text-[12.5px] font-medium disabled:opacity-60"
                >
                  {phase === "backing-up" ? (
                    <>
                      <RefreshCw className="size-3.5 animate-spin" />
                      正在本地备份原数据库…
                    </>
                  ) : phase === "uploading" ? (
                    <>
                      <RefreshCw className="size-3.5 animate-spin" />
                      正在上传初始资料…
                    </>
                  ) : (
                    <>
                      <Sparkles className="size-3.5" />
                      启用增量同步
                    </>
                  )}
                </button>
              </div>
            </section>
          ) : (
            <section className="bg-surface border-line-1 rounded-[12px] border p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        paused ? "bg-warn" : isRealtime && autoSync ? "bg-ok" : "bg-accent"
                      )}
                    />
                    <span className="text-ink-1 text-[13.5px] font-semibold">
                      {paused
                        ? "已暂停同步"
                        : !autoSync
                          ? "自动同步已关闭"
                          : isRealtime
                            ? "实时同步已连接"
                            : `增量同步运行中（每 ${frequency} 分钟）`}
                    </span>
                  </div>
                  <p className="text-ink-3 mt-0.5 text-[11.5px]">
                    {paused
                      ? "本机修改已安全保留，恢复后自动合并"
                      : !autoSync
                        ? "本机改动已安全保留，可随时点右侧「立即同步」"
                        : isRealtime
                          ? "本机修改约 1 秒自动推送，其他设备改动秒级送达"
                          : "无需更换原有网盘插件，后台按设定频率自动合并多端改动"}
                  </p>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={paused || syncingNow}
                    onClick={handleSyncNow}
                    className="border-line-1 bg-page hover:bg-hover text-ink-1 inline-flex h-7 items-center gap-1 rounded-[7px] border px-2.5 text-[11.5px] font-medium disabled:opacity-45"
                  >
                    <RefreshCw className={cn("size-3", syncingNow && "animate-spin")} />
                    {syncingNow ? "同步中…" : "立即同步"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaused(p => !p)}
                    className="border-line-1 bg-page hover:bg-hover text-ink-2 inline-flex h-7 items-center gap-1 rounded-[7px] border px-2.5 text-[11.5px]"
                  >
                    {paused ? <Play className="size-3" /> : <Pause className="size-3" />}
                    {paused ? "恢复" : "暂停"}
                  </button>
                </div>
              </div>

              <div className="bg-page mt-3 grid grid-cols-3 gap-2 rounded-[9px] p-2.5 text-[11.5px]">
                <div>
                  <div className="text-ink-3">待同步改动</div>
                  <div className="text-ok mt-0.5 font-medium">已全部同步</div>
                </div>
                <div>
                  <div className="text-ink-3">参与设备</div>
                  <div className="text-ink-1 mt-0.5 font-medium">{deviceCount} 台</div>
                </div>
                <div>
                  <div className="text-ink-3">上次同步</div>
                  <div className="text-ink-1 mt-0.5 truncate font-medium">{lastSyncText}</div>
                </div>
              </div>

              {/* 添加其他设备 / 配对区 */}
              <div className="border-line-2 mt-3 border-t pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-ink-2 text-[12px] font-medium">
                    要在手机或另一台电脑同步这份资料库？
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowPairing(v => !v)}
                    className="bg-accent-soft text-accent-text hover:bg-selected inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-[11.5px] font-medium"
                  >
                    <QrCode className="size-3.5" />
                    {showPairing ? "收起配对码" : "添加其他设备"}
                  </button>
                </div>

                {showPairing && (
                  <div className="bg-page border-line-1 mt-2.5 rounded-[10px] border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <code className="text-ink-2 text-[11px]">
                        tau-sync://pair?lib=work-notes&amp;id=9f2a…7c1e
                      </code>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleCopyCode}
                          className="border-line-1 bg-surface hover:bg-hover text-ink-1 inline-flex h-6 items-center gap-1 rounded-[6px] border px-2 text-[11px]"
                        >
                          {copiedCode ? (
                            <>
                              <Check className="text-ok size-3" />
                              已复制
                            </>
                          ) : (
                            <>
                              <Copy className="size-3" />
                              复制配对码
                            </>
                          )}
                        </button>
                        {!phoneJoined && (
                          <button
                            type="button"
                            onClick={() => setPhoneJoined(true)}
                            className="bg-accent text-ink-inverse hover:bg-accent-hover inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium"
                          >
                            <Smartphone className="size-3" />
                            模拟手机扫码加入
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* 已同步设备 */}
          <section className="bg-surface border-line-1 rounded-[12px] border p-3.5">
            <div className="text-ink-2 mb-2 text-[12px] font-semibold">
              已同步设备（{deviceCount} 台）
            </div>
            <div className="flex flex-col gap-1.5 text-[12px]">
              <div className="bg-page flex items-center justify-between rounded-[8px] px-2.5 py-1.5">
                <span className="inline-flex items-center gap-2">
                  <Laptop className="text-ink-2 size-3.5" />
                  <span className="text-ink-1 font-medium">MacBook Pro（本机）</span>
                </span>
                <span className="bg-ok-soft text-ok rounded-full px-2 py-0.5 text-[10.5px] font-medium">
                  参与同步
                </span>
              </div>
              {phoneJoined ? (
                <div className="bg-page flex items-center justify-between rounded-[8px] px-2.5 py-1.5">
                  <span className="inline-flex items-center gap-2">
                    <Smartphone className="text-accent size-3.5" />
                    <span className="text-ink-1 font-medium">我的手机（扫码已加入）</span>
                  </span>
                  <span className="bg-ok-soft text-ok rounded-full px-2 py-0.5 text-[10.5px] font-medium">
                    {isRealtime ? "实时已连" : "参与同步"}
                  </span>
                </div>
              ) : (
                <p className="text-ink-3 px-1 text-[11.5px]">
                  启用增量同步后，点「添加其他设备」可扫码让手机或另一台电脑加入。
                </p>
              )}
            </div>
          </section>
        </div>

        {/* 右列：自动同步频率与附件下载方式 */}
        <div className="flex flex-col gap-3">
          <section className="bg-surface border-line-1 rounded-[12px] border p-3.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-ink-1 text-[13px] font-semibold">自动同步</div>
                <div className="text-ink-3 text-[11.5px]">
                  {isRealtime ? "实时推送在线，断网自动降级轮询" : "按设定间隔在后台自动同步"}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={autoSync}
                onClick={() => setAutoSync(v => !v)}
                className={cn(
                  "relative h-5 w-9 rounded-full transition-colors",
                  autoSync ? "bg-accent" : "bg-line-1"
                )}
              >
                <span
                  className={cn(
                    "bg-surface absolute top-0.5 left-0.5 size-4 rounded-full transition-transform",
                    autoSync && "translate-x-4"
                  )}
                />
              </button>
            </div>

            {!isRealtime && autoSync && (
              <div className="border-line-2 mt-2.5 border-t pt-2.5">
                <div className="text-ink-3 mb-1.5 text-[11.5px]">同步频率</div>
                <div className="flex gap-1.5">
                  {(
                    [
                      { k: "1", label: "1 分钟" },
                      { k: "5", label: "5 分钟（推荐）" },
                      { k: "10", label: "10 分钟" },
                    ] as const
                  ).map(opt => (
                    <button
                      key={opt.k}
                      type="button"
                      onClick={() => setFrequency(opt.k)}
                      className={cn(
                        "rounded-full px-2.5 py-1 text-[11px] transition-colors",
                        frequency === opt.k
                          ? "bg-selected text-accent-text font-medium"
                          : "bg-page text-ink-2 hover:bg-hover"
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>

          <section className="bg-surface border-line-1 rounded-[12px] border p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-ink-1 text-[13px] font-semibold">附件下载方式</span>
              <span className="text-ink-3 text-[11px]">仅对本机生效</span>
            </div>
            <div className="mt-2 flex flex-col gap-1.5">
              {(
                [
                  {
                    key: "on-demand",
                    title: "按需加载（推荐）",
                    desc: "打开笔记查看图片、音频、PDF 时再下载，最省流量与空间",
                  },
                  {
                    key: "idle-prefetch",
                    title: "闲时预同步",
                    desc: "空闲时提前下载最近看过的附件，离线也能直接打开",
                  },
                ] as const
              ).map(item => {
                const selected = downloadMode === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setDownloadMode(item.key)}
                    className={cn(
                      "rounded-[9px] border p-2.5 text-left transition-colors",
                      selected
                        ? "border-accent bg-accent-soft/50"
                        : "border-line-1 bg-page hover:bg-hover"
                    )}
                  >
                    <div className="text-ink-1 text-[12px] font-medium">{item.title}</div>
                    <div className="text-ink-3 mt-0.5 text-[11px] leading-snug">{item.desc}</div>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
