/** 公开分享界面的小件：用量条、提示块、状态徽标、类型图标、资源分组、链接行。块与按钮同底色 + 细描边，不铺深色底。 */
import type { ReactNode } from "react";
import { Copy, ExternalLink, FileText, FolderKanban, Layers, type LucideIcon } from "lucide-react";
import { IconButton, cn, toast } from "@tau/ui";
import { openExternal } from "@/commands/extra";
import type { ShareContentType, SpaceUsage } from "@/types/public-share";
import { displayShareUrl, formatShareBytes } from "../format";
import { usePublicShareI18n, type PublicShareT } from "../i18n";
import type { ShareRowState } from "../model";

const TYPE_ICON: Record<ShareContentType, LucideIcon> = {
  card: Layers,
  article: FileText,
  doc: FolderKanban,
};

export function ContentTypeIcon({
  type,
  active = false,
  title,
  className,
}: {
  type: ShareContentType;
  active?: boolean;
  title?: string;
  className?: string;
}) {
  const Icon = TYPE_ICON[type];
  return (
    <span
      title={title}
      aria-hidden
      className={cn(
        "grid size-[34px] shrink-0 place-items-center rounded-[9px] transition-colors duration-150",
        active ? "bg-surface text-accent-text" : "bg-hover text-ink-2",
        className
      )}
    >
      <Icon className="size-4" strokeWidth={1.75} />
    </span>
  );
}

const STATUS_STYLE: Record<
  ShareRowState,
  { wrap: string; dot: string; key: Parameters<PublicShareT>[0] }
> = {
  public: { wrap: "bg-ok-soft text-ok", dot: "bg-ok", key: "state.public" },
  disabled: { wrap: "bg-danger-soft text-danger", dot: "bg-danger", key: "state.disabled" },
  reclaiming: { wrap: "bg-warn-soft text-warn", dot: "bg-warn", key: "state.reclaimingShort" },
  cancelled: { wrap: "bg-hover text-ink-3", dot: "bg-ink-3 opacity-60", key: "state.cancelled" },
};

export function StatusPill({
  state,
  fullReclaiming = false,
}: {
  state: ShareRowState;
  fullReclaiming?: boolean;
}) {
  const { t } = usePublicShareI18n();
  const cfg = STATUS_STYLE[state];
  const label = fullReclaiming && state === "reclaiming" ? t("state.reclaiming") : t(cfg.key);
  return (
    <span
      className={cn(
        "inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] font-medium whitespace-nowrap",
        cfg.wrap
      )}
    >
      <i className={cn("block size-1.5 shrink-0 rounded-full", cfg.dot)} aria-hidden />
      {label}
    </span>
  );
}

export async function copyShareUrl(url: string, message: string) {
  await navigator.clipboard.writeText(url);
  toast.show("success", message);
}

export function ShareIcon({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return <Icon className={cn("size-[15px] shrink-0", className)} strokeWidth={1.75} aria-hidden />;
}

type Tone = "info" | "warn" | "danger" | "accent";
const TONE_ICON: Record<Tone, string> = {
  info: "text-ink-2",
  warn: "text-warn",
  danger: "text-danger",
  accent: "text-accent-text",
};

const STRIP_BAR: Record<Tone, string> = {
  info: "before:bg-ink-3",
  warn: "before:bg-warn",
  danger: "before:bg-danger",
  accent: "before:bg-accent",
};

const STRIP_BADGE: Record<Tone, string> = {
  info: "bg-hover text-ink-2",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  accent: "bg-accent-soft text-accent-text",
};

/** 纸面内联通知条：同纸底 + 细描边 + 左侧 3px 语义色线，不铺深色底。 */
export function NoticeStrip({
  tone = "info",
  icon: Icon,
  title,
  children,
  actions,
}: {
  tone?: Tone;
  icon: LucideIcon;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      role={tone === "info" || tone === "accent" ? "status" : "alert"}
      className={cn(
        "border-line-1 bg-surface rounded-tau-md relative flex flex-wrap items-center gap-3 overflow-hidden border px-3.5 py-2.5 pl-4",
        "before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:content-['']",
        STRIP_BAR[tone]
      )}
    >
      <span
        className={cn("grid size-7 shrink-0 place-items-center rounded-[8px]", STRIP_BADGE[tone])}
        aria-hidden
      >
        <Icon className="size-[15px]" strokeWidth={1.75} />
      </span>
      <div className="min-w-0 flex-1">
        {title && (
          <div className="text-tau-body text-ink-1 flex flex-wrap items-center gap-2 font-semibold">
            {title}
          </div>
        )}
        {children && (
          <div className={cn("text-tau-sm text-ink-2 leading-[1.55]", title && "mt-0.5")}>
            {children}
          </div>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}

export function Notice({
  tone = "info",
  icon,
  title,
  children,
  actions,
}: {
  tone?: Exclude<Tone, "accent">;
  icon: LucideIcon;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      role={tone === "info" ? "status" : "alert"}
      className="border-line-1 rounded-tau-md text-tau-meta text-ink-2 flex gap-2.5 border px-3 py-2.5"
    >
      <ShareIcon icon={icon} className={cn("mt-px", TONE_ICON[tone])} />
      <div className="min-w-0 flex-1">
        {title && <div className="text-ink-1 font-medium">{title}</div>}
        {children && <div className={cn(title && "mt-0.5")}>{children}</div>}
        {actions && <div className="mt-2 flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}

export function Box({
  title,
  aside,
  children,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-line-1 rounded-tau-md border">
      <header className="text-tau-meta text-ink-1 flex items-center gap-2 px-3 pt-2.5 pb-1 font-medium">
        {title}
        {aside && <span className="text-ink-3 ml-auto font-normal">{aside}</span>}
      </header>
      {children}
    </section>
  );
}

export function Rows({ children }: { children: ReactNode }) {
  return <ul className="px-1.5 pb-1.5">{children}</ul>;
}

export function Row({
  icon,
  name,
  chip,
  size,
  bad,
  action,
}: {
  icon?: LucideIcon;
  name: ReactNode;
  chip?: ReactNode;
  size?: ReactNode;
  bad?: boolean;
  action?: ReactNode;
}) {
  return (
    <li className="text-tau-meta flex min-h-[30px] items-center gap-2 px-1.5 py-1">
      {icon && <ShareIcon icon={icon} className={bad ? "text-warn" : "text-ink-3"} />}
      <span className="text-ink-1 min-w-0 flex-1 truncate">{name}</span>
      {chip}
      {size !== undefined && (
        <span className="text-ink-3 min-w-[72px] shrink-0 text-right whitespace-nowrap tabular-nums">
          {size}
        </span>
      )}
      {action}
    </li>
  );
}

export function Chip({
  children,
  tone = "plain",
}: {
  children: ReactNode;
  tone?: "plain" | "mute" | "ok" | "danger" | "warn";
}) {
  return (
    <span
      className={cn(
        "border-line-1 inline-flex h-[20px] shrink-0 items-center rounded-full border px-2 text-[11px] whitespace-nowrap",
        tone === "plain" && "text-ink-2",
        tone === "mute" && "text-ink-3",
        tone === "ok" && "text-ok",
        tone === "danger" && "text-danger",
        tone === "warn" && "text-warn"
      )}
    >
      {children}
    </span>
  );
}

export function UrlRow({ url }: { url: string }) {
  const { t } = usePublicShareI18n();
  return (
    <div className="border-line-1 rounded-tau-md flex items-center gap-1 border py-1 pr-1 pl-3">
      <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate font-mono select-all">
        {displayShareUrl(url)}
      </span>
      <IconButton
        title={t("action.copyLink")}
        aria-label={t("action.copyLink")}
        onClick={() => void copyShareUrl(url, t("toast.copied"))}
      >
        <ShareIcon icon={Copy} />
      </IconButton>
      <IconButton
        title={t("action.openInBrowser")}
        aria-label={t("action.openInBrowser")}
        onClick={() => void openExternal(url)}
      >
        <ShareIcon icon={ExternalLink} />
      </IconButton>
    </div>
  );
}

/** 共享轨道：非零段保留最小可见宽度，避免 KB 级用量在 10 MB 刻度下完全不可见。 */
export function UsageTrack({
  usage,
  adding = 0,
  currentReservedBytes = 0,
  ariaLabel,
}: {
  usage: SpaceUsage;
  adding?: number;
  currentReservedBytes?: number;
  ariaLabel: string;
}) {
  // 服务端用量已含本次预占，改以「本次新增」展示时不能再计入预占。
  const reservedBytes = Math.max(0, usage.reservedBytes - currentReservedBytes);
  const occupied = usage.usedBytes + reservedBytes + usage.reclaimingBytes;
  const total = Math.max(usage.quotaBytes, occupied + adding);
  const width = (value: number) => `${Math.min(100, (value / total) * 100)}%`;
  return (
    <div
      className="bg-track flex h-1.5 gap-px overflow-hidden rounded-full"
      role="meter"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={usage.quotaBytes}
      aria-valuenow={occupied + adding}
    >
      {usage.usedBytes > 0 && (
        <i
          className={cn(
            "block h-full min-w-[4px] transition-[width] duration-200",
            usage.overQuota ? "bg-danger" : "bg-accent"
          )}
          style={{ width: width(usage.usedBytes) }}
        />
      )}
      {adding > 0 && (
        <i
          className="bg-accent block h-full min-w-[4px] opacity-50 transition-[width] duration-200"
          style={{ width: width(adding) }}
        />
      )}
      {reservedBytes > 0 && (
        <i
          className="bg-warn block h-full min-w-[4px] transition-[width] duration-200"
          style={{ width: width(reservedBytes) }}
        />
      )}
      {usage.reclaimingBytes > 0 && (
        <i
          className="bg-ink-3 block h-full min-w-[4px] opacity-60 transition-[width] duration-200"
          style={{ width: width(usage.reclaimingBytes) }}
        />
      )}
    </div>
  );
}

/** 用量条：已用、本次新增、进行中的预占、待回收分段，按 10 MB 口径。 */
export function UsageMeter({
  usage,
  adding = 0,
  currentReservedBytes = 0,
  compact = false,
  extra,
}: {
  usage: SpaceUsage;
  adding?: number;
  currentReservedBytes?: number;
  compact?: boolean;
  extra?: ReactNode;
}) {
  const { t, locale } = usePublicShareI18n();
  const bytes = (value: number) => formatShareBytes(value, locale);
  const reservedBytes = Math.max(0, usage.reservedBytes - currentReservedBytes);
  const occupied = usage.usedBytes + reservedBytes + usage.reclaimingBytes;
  return (
    <div>
      <div className="text-tau-meta text-ink-2 mb-1.5 flex justify-between gap-3">
        <span>{t("usage.title")}</span>
        <span className="tabular-nums">
          {adding > 0
            ? t("usage.withAdding", {
                used: bytes(occupied),
                adding: bytes(adding),
                quota: bytes(usage.quotaBytes),
              })
            : t("usage.ratio", { used: bytes(occupied), quota: bytes(usage.quotaBytes) })}
        </span>
      </div>
      <UsageTrack
        usage={usage}
        adding={adding}
        currentReservedBytes={currentReservedBytes}
        ariaLabel={t("usage.title")}
      />
      {!compact && (
        <div className="text-tau-meta text-ink-3 mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
          <span>{t("usage.used", { size: bytes(usage.usedBytes) })}</span>
          {adding > 0 && <span>{t("usage.adding", { size: bytes(adding) })}</span>}
          {reservedBytes > 0 && <span>{t("usage.reserved", { size: bytes(reservedBytes) })}</span>}
          {usage.reclaimingBytes > 0 && (
            <span>{t("usage.reclaiming", { size: bytes(usage.reclaimingBytes) })}</span>
          )}
          {extra}
        </div>
      )}
    </div>
  );
}
