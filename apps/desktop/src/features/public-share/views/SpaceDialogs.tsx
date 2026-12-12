/** 空间级浮层：设备列表、占用明细与空间合并。 */
import { useState } from "react";
import { Laptop } from "lucide-react";
import { Button, ConfirmDialog, Dialog, DialogBody, Loading, toast } from "@tau/ui";
import type { PublicShareOverview, SpaceUsage } from "@/types/public-share";
import { formatShareBytes, formatShareDate } from "../format";
import { usePublicShareI18n } from "../i18n";
import {
  useInvalidatePublicShare,
  usePublicShareCommands,
  usePublicShareDevices,
} from "../queries";
import { Box, Row, Rows, UsageTrack } from "./parts";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function DevicesDialog({
  open,
  onOpenChange,
  spaceId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
}) {
  const { t, locale } = usePublicShareI18n();
  const { commands } = usePublicShareCommands();
  const devices = usePublicShareDevices(spaceId, open);
  const invalidate = useInvalidatePublicShare();
  const [revoking, setRevoking] = useState<{ deviceId: string; name: string } | null>(null);
  const list = [...(devices.data ?? [])].sort((a, b) => Number(b.current) - Number(a.current));
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange} title={t("devices.title")} width={440}>
        <DialogBody>
          {devices.isPending ? (
            <Loading minHeight={120} />
          ) : devices.error ? (
            <p className="text-tau-meta text-danger py-2">{errorText(devices.error)}</p>
          ) : (
            <ul className="mt-1.5 flex flex-col gap-1">
              {list.map(device => (
                <li
                  key={device.deviceId}
                  className="hover:bg-hover ease-tau-out rounded-tau-md -mx-2.5 flex items-center gap-3 px-2.5 py-2.5 transition-colors duration-[140ms]"
                >
                  <span
                    className="bg-hover text-ink-2 rounded-tau-sm flex size-9 shrink-0 items-center justify-center"
                    aria-hidden
                  >
                    <Laptop className="size-[16px]" strokeWidth={1.75} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className="text-tau-body text-ink-1 min-w-0 truncate font-medium"
                        title={device.name}
                      >
                        {device.name}
                      </span>
                      {device.current && (
                        <span className="bg-accent-soft text-accent-text text-tau-tiny inline-flex shrink-0 items-center rounded-full px-2 py-[1px] leading-[1.45] font-medium whitespace-nowrap">
                          {t("row.thisDevice")}
                        </span>
                      )}
                    </div>
                    <p className="text-tau-sm text-ink-3 mt-0.5 truncate tabular-nums">
                      {device.current || !device.lastUsedAt
                        ? t("devices.granted", { date: formatShareDate(device.grantedAt, locale) })
                        : t("devices.lastUsed", {
                            date: formatShareDate(device.lastUsedAt, locale),
                          })}
                    </p>
                  </div>
                  {!device.current && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-danger hover:bg-danger-soft hover:text-danger active:bg-danger/20 shrink-0"
                      onClick={() => setRevoking(device)}
                    >
                      {t("action.remove")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </DialogBody>
      </Dialog>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={next => !next && setRevoking(null)}
        danger
        title={t("devices.revokeTitle", { name: revoking?.name ?? "" })}
        description={t("devices.revokeDetail")}
        confirmText={t("action.remove")}
        onConfirm={async () => {
          if (!revoking) return;
          try {
            await commands.revokePublicShareDevice(spaceId, revoking.deviceId);
            setRevoking(null);
            void invalidate();
          } catch (error) {
            toast.show("error", errorText(error));
          }
        }}
      />
    </>
  );
}

/** 去重口径：同一张图片被多篇分享引用只算一次；外链与插件中心的插件不占空间。 */
export function UsageDetailDialog({
  open,
  onOpenChange,
  usage,
  snapshotCount,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  usage: SpaceUsage;
  snapshotCount: number;
}) {
  const { t, locale } = usePublicShareI18n();
  const bytes = (value: number) => formatShareBytes(value, locale);
  const total = usage.usedBytes + usage.reservedBytes + usage.reclaimingBytes;
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t("usageDetail.title")} width={440}>
      <DialogBody>
        <div className="mb-3">
          <UsageTrack usage={usage} ariaLabel={t("usage.title")} />
        </div>
        <Box title={t("usage.title")}>
          <Rows>
            <Row
              name={t("usageDetail.snapshots", { count: snapshotCount })}
              size={bytes(usage.breakdown.snapshots)}
            />
            <Row name={t("usageDetail.images")} size={bytes(usage.breakdown.images)} />
            <Row name={t("usageDetail.plugins")} size={bytes(usage.breakdown.customPlugins)} />
            <Row
              name={<span className="text-ink-3">{t("usageDetail.reserved")}</span>}
              size={bytes(usage.reservedBytes)}
            />
            <Row
              name={<span className="text-ink-3">{t("usageDetail.reclaiming")}</span>}
              size={bytes(usage.reclaimingBytes)}
            />
            <Row
              name={<span className="font-semibold">{t("usageDetail.total")}</span>}
              size={
                <span className="text-ink-1 whitespace-nowrap">
                  {t("usage.ratio", { used: bytes(total), quota: bytes(usage.quotaBytes) })}
                </span>
              }
            />
          </Rows>
        </Box>
        <p className="text-tau-meta text-ink-3 mt-2.5">{t("usageDetail.hint")}</p>
      </DialogBody>
    </Dialog>
  );
}

export function MergeDialog({
  open,
  onOpenChange,
  source,
  current,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: PublicShareOverview["otherSources"][number];
  current: { libraryName: string; count: number; usedBytes: number; quotaBytes: number };
}) {
  const { t, locale } = usePublicShareI18n();
  const { commands } = usePublicShareCommands();
  const invalidate = useInvalidatePublicShare();
  const [busy, setBusy] = useState(false);
  const bytes = (value: number) => formatShareBytes(value, locale);
  const known = source.shareCount !== null && source.usedBytes !== null;
  const merge = async () => {
    setBusy(true);
    try {
      await commands.mergePublicShareSpace(source.spaceId);
      toast.show("success", t("merge.done"));
      void invalidate();
      onOpenChange(false);
    } catch (error) {
      toast.show("error", errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("merge.title")}
      width={460}
      locked={busy}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("action.cancel")}
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void merge()}>
            {t("action.merge")}
          </Button>
        </>
      }
    >
      <DialogBody>
        <Box title={t("merge.spaces")}>
          <Rows>
            <Row
              name={t("merge.current", { name: current.libraryName })}
              size={
                <span className="whitespace-nowrap">
                  {t("merge.summary", { count: current.count, size: bytes(current.usedBytes) })}
                </span>
              }
            />
            <Row
              name={t("merge.previous", { name: source.libraryName })}
              size={
                <span className="whitespace-nowrap">
                  {known
                    ? t("merge.summary", {
                        count: source.shareCount ?? 0,
                        size: bytes(source.usedBytes ?? 0),
                      })
                    : "—"}
                </span>
              }
            />
            {known && (
              <Row
                name={<span className="font-semibold">{t("merge.after")}</span>}
                size={
                  <span className="text-ink-1 whitespace-nowrap">
                    {t("merge.afterSummary", {
                      count: current.count + (source.shareCount ?? 0),
                      size: bytes(current.usedBytes + (source.usedBytes ?? 0)),
                      quota: bytes(current.quotaBytes),
                    })}
                  </span>
                }
              />
            )}
          </Rows>
          <p className="text-tau-meta text-ink-3 px-3 pb-2.5">{t("merge.dedupe")}</p>
        </Box>
        <p className="text-tau-meta text-ink-2 mt-2.5">{t("merge.detail")}</p>
      </DialogBody>
    </Dialog>
  );
}
