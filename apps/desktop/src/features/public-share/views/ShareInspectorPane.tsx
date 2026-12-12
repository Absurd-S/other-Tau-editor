/**
 * 纸内右缘「页边注」检视面板（非模态）：点选公开分享列表行后在纸右缘展开，
 * 呈现公开链接、待同步提醒、平台停用说明、关联原文、独占/共用占用与发布记录；
 * 滚动容器复用 FadeScroll，Esc 经 useOverlayDismiss 参与页面浮层仲裁。
 */
import { CloudUpload, FileQuestion, Link2Off, ShieldOff, X } from "lucide-react";
import { Button, FadeScroll, IconButton, cn } from "@tau/ui";
import { openFeedbackWindow } from "@/commands/feedback";
import { useOverlayDismiss } from "@/page/PageProvider";
import type { PublicShareRow } from "@/types/public-share";
import { formatShareBytes, formatShareTime } from "../format";
import { usePublicShareI18n } from "../i18n";
import { TYPE_LABEL_KEY, getShareRowState } from "../model";
import { ContentTypeIcon, ShareIcon, StatusPill, UrlRow } from "./parts";

export function ShareInspectorPane({
  row,
  offline,
  onClose,
  onOpenOriginal,
  onUpdate,
  onCancel,
}: {
  row: PublicShareRow | null;
  offline: boolean;
  onClose: () => void;
  onOpenOriginal: (row: PublicShareRow) => void;
  onUpdate: (row: PublicShareRow) => void;
  onCancel: (row: PublicShareRow) => void;
}) {
  const { t, locale } = usePublicShareI18n();
  useOverlayDismiss(onClose, row !== null);

  if (!row) return null;

  const state = getShareRowState(row);
  const active = row.authorState === "active";
  const canUpdate = active && state !== "disabled" && Boolean(row.local) && !offline;
  const typeLabel = t(TYPE_LABEL_KEY[row.contentType]);
  const bytes = (value: number) => formatShareBytes(value, locale);
  const deviceLabel = row.publishedHere ? t("row.thisDevice") : row.publishedByDevice.name;

  return (
    <aside
      aria-label={t("inspector.title")}
      className={cn(
        "border-line-1 bg-surface flex min-h-0 w-[332px] max-w-full shrink-0 flex-col border-l",
        "max-lg:shadow-float max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-10"
      )}
    >
      <header className="border-line-2 flex flex-none items-start gap-2.5 border-b px-[18px] pt-[15px] pb-3">
        <ContentTypeIcon type={row.contentType} title={typeLabel} />
        <div className="min-w-0 flex-1">
          <h2 className="text-ink-1 text-[14px] leading-[1.4] font-semibold break-words">
            {row.title}
          </h2>
          <div className="text-ink-3 mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px]">
            <StatusPill state={state} fullReclaiming />
            <span>{typeLabel}</span>
            <span className="tabular-nums">
              · {t("inspector.revision", { revision: row.revision })}
            </span>
          </div>
        </div>
        <IconButton
          className="size-[26px] rounded-[7px]"
          title={t("action.close")}
          aria-label={t("action.close")}
          onClick={onClose}
        >
          <X className="size-3.5" strokeWidth={1.75} />
        </IconButton>
      </header>

      <FadeScroll className="min-h-0 flex-1 pr-[12px] pl-[18px]">
        <div className="divide-line-2 divide-y">
          {active && row.modified && state !== "disabled" && (
            <section className="py-3.5">
              <div className="border-warn/35 text-ink-2 flex flex-col gap-2 rounded-[10px] border px-3 py-2.5 text-[12px] leading-[1.55]">
                <div className="text-warn flex items-center gap-1.5 font-semibold">
                  <ShareIcon icon={CloudUpload} className="size-3.5" />
                  <span>{t("inspector.modifiedTitle")}</span>
                </div>
                <p>
                  {t("inspector.modifiedDetail", {
                    time: formatShareTime(row.publishedAt, locale),
                  })}
                </p>
                <div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!canUpdate}
                    onClick={() => onUpdate(row)}
                  >
                    {t("inspector.updateNow")}
                  </Button>
                </div>
              </div>
            </section>
          )}

          {state === "disabled" && (
            <section className="py-3.5">
              <div className="border-danger/40 text-ink-2 flex flex-col gap-2 rounded-[10px] border px-3 py-2.5 text-[12px] leading-[1.55]">
                <div className="text-danger flex items-center gap-1.5 font-semibold">
                  <ShareIcon icon={ShieldOff} className="size-3.5" />
                  <span>{t("disabled.title")}</span>
                </div>
                <p>
                  {t("disabled.detail", {
                    reason: row.moderation.reason || t("disabled.noReason"),
                    date: row.moderation.at ? formatShareTime(row.moderation.at, locale) : "",
                  })}
                </p>
                <div>
                  <Button size="sm" onClick={() => void openFeedbackWindow()}>
                    {t("action.appeal")}
                  </Button>
                </div>
              </div>
            </section>
          )}

          <section className="flex flex-col gap-2.5 py-3.5">
            {active ? (
              <>
                <h3 className="text-ink-2 text-[12px] font-semibold">
                  {t("inspector.linkSection")}
                </h3>
                <UrlRow url={row.url} />
              </>
            ) : (
              <div className="border-line-1 text-ink-2 flex flex-col gap-1.5 rounded-[10px] border px-3 py-2.5 text-[12px] leading-[1.55]">
                <div className="text-ink-1 flex items-center gap-1.5 font-semibold">
                  <ShareIcon icon={Link2Off} className="text-ink-3 size-3.5" />
                  <span>{t("row.linkGone")}</span>
                </div>
                <p>
                  {state === "reclaiming"
                    ? t("inspector.reclaimingDetail", { size: bytes(row.exclusiveBytes) })
                    : t("inspector.cancelledDetail")}
                </p>
              </div>
            )}
          </section>

          <section className="flex flex-col gap-2.5 py-3.5">
            <h3 className="text-ink-2 text-[12px] font-semibold">
              {t("inspector.originalSection")}
            </h3>
            {row.local ? (
              <div className="border-line-1 flex items-center gap-2.5 rounded-[10px] border px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 text-[12.5px] font-medium">
                    {t("inspector.inCurrentLibrary", { type: typeLabel })}
                  </div>
                  <div className="text-ink-3 mt-0.5 text-[11.5px] tabular-nums">
                    {t("inspector.localUpdated", {
                      time: formatShareTime(row.local.updatedAt, locale),
                    })}
                  </div>
                </div>
                <Button size="sm" onClick={() => onOpenOriginal(row)}>
                  {t("action.openOriginal")}
                </Button>
              </div>
            ) : (
              <div className="border-warn/35 text-ink-2 flex flex-col gap-1.5 rounded-[10px] border px-3 py-2.5 text-[12px] leading-[1.55]">
                <div className="text-warn flex items-center gap-1.5 font-semibold">
                  <ShareIcon icon={FileQuestion} className="size-3.5" />
                  <span>{t("row.noLocal")}</span>
                </div>
                <p>{t("inspector.noLocalDetail")}</p>
              </div>
            )}
          </section>

          <section className="flex flex-col gap-2.5 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-ink-2 text-[12px] font-semibold">{t("shareUsage.title")}</h3>
              <span className="text-ink-2 text-[12px] tabular-nums">
                {bytes(row.exclusiveBytes)}
              </span>
            </div>
            <dl className="text-tau-meta flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-2">{t("shareUsage.exclusive")}</dt>
                <dd className="text-ink-1 tabular-nums">{bytes(row.exclusiveBytes)}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-3">{t("shareUsage.shared")}</dt>
                <dd className="text-ink-3 tabular-nums">
                  {t("inspector.sharedItems", { count: row.sharedResourceCount })}
                </dd>
              </div>
            </dl>
            <p className="text-ink-3 text-[11.5px] leading-[1.55]">{t("shareUsage.hint")}</p>
          </section>

          <section className="flex flex-col gap-2.5 py-3.5">
            <h3 className="text-ink-2 text-[12px] font-semibold">{t("inspector.recordSection")}</h3>
            <dl className="text-tau-meta flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-2">{t("inspector.publishedAt")}</dt>
                <dd className="text-ink-1 tabular-nums">
                  {formatShareTime(row.publishedAt, locale)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-2">{t("inspector.publishedDevice")}</dt>
                <dd className="text-ink-1 max-w-[180px] truncate" title={deviceLabel}>
                  {deviceLabel}
                </dd>
              </div>
            </dl>
          </section>
        </div>
      </FadeScroll>

      {active && (
        <footer className="border-line-2 flex flex-none items-center justify-between gap-2 border-t px-[18px] py-3">
          <Button
            size="sm"
            variant="ghost"
            icon={Link2Off}
            disabled={offline}
            className="text-danger hover:bg-danger-soft hover:text-danger"
            onClick={() => onCancel(row)}
          >
            {t("action.cancelShareEllipsis")}
          </Button>
          {state !== "disabled" && !row.modified && (
            <Button
              size="sm"
              icon={CloudUpload}
              disabled={!canUpdate}
              onClick={() => onUpdate(row)}
            >
              {t("inspector.republish")}
            </Button>
          )}
        </footer>
      )}
    </aside>
  );
}
