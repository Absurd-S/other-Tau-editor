// 第二批确认卡专用预览视图：正文 Diff 预览盒 + 全量 Diff 抽屉（下划线 Tab + 固定高度防抖） + HTTP 请求预览盒。

import { useState } from "react";
import { Globe, Maximize2 } from "lucide-react";
import { cn } from "@tau/ui";
import { BottomSheet } from "../../../components/BottomSheet";
import type {
  ContentEditDiffSegment,
  ContentEditHunk,
} from "../../../services/aiChat/contentEditEngine";
import { referenceKindOf, FALLBACK_REFERENCE_KIND } from "../referenceKinds";
import { useToolsI18n } from "../tools.i18n";
import { GROUP } from "./results";

export interface ContentDiffPreviewData {
  contentId: number;
  title: string;
  entityType?: string;
  hunks: ContentEditHunk[];
  fullSegments: ContentEditDiffSegment[];
  addedChars: number;
  removedChars: number;
  baseHashDrifted: boolean;
  changeRatio: number;
}

export interface HttpRequestPreviewData {
  method: string;
  host: string;
  path: string;
  protocol: string;
  timeoutSec: number;
  headers: Array<{ name: string; value: string }>;
  body?: string;
  bodyBytes: number;
  isWriteMethod: boolean;
}

function HunkBlock(props: { hunk: ContentEditHunk; numbered?: boolean }) {
  const { t } = useToolsI18n();
  const { hunk } = props;
  const opLabel =
    hunk.op === "replace"
      ? t("diff.opReplace")
      : hunk.op === "insert"
        ? t("diff.opInsert")
        : t("diff.opDelete");
  const opTone =
    hunk.op === "replace"
      ? "bg-info-soft text-info"
      : hunk.op === "insert"
        ? "bg-ok-soft text-ok"
        : "bg-danger-soft text-danger";

  return (
    <div className="px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5">
        <span
          className={cn(
            "shrink-0 rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[1.3] font-bold",
            opTone
          )}
        >
          {props.numbered ? `${opLabel} #${hunk.index}` : opLabel}
        </span>
        {hunk.reason ? (
          <span className="text-ink-3 text-tau-micro min-w-0 flex-1 truncate">{hunk.reason}</span>
        ) : null}
      </div>
      <div className="space-y-1 text-[13px] leading-[1.55]">
        {hunk.before ? (
          <div className="bg-danger-soft text-danger flex items-start gap-1.5 rounded-[8px] px-2 py-1 break-words">
            <span className="w-2.5 shrink-0 text-center font-mono text-[12px] font-bold">-</span>
            <span className="min-w-0 flex-1 line-through opacity-90">{hunk.before}</span>
          </div>
        ) : null}
        {hunk.after ? (
          <div className="bg-ok-soft text-ok flex items-start gap-1.5 rounded-[8px] px-2 py-1 break-words">
            <span className="w-2.5 shrink-0 text-center font-mono text-[12px] font-bold">+</span>
            <span className="text-ink-1 min-w-0 flex-1">{hunk.after}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function ContentDiffPreviewBox(props: { data: ContentDiffPreviewData; onOpenFull(): void }) {
  const { t } = useToolsI18n();
  const { data } = props;
  const kind = referenceKindOf(data.entityType ?? "") ?? FALLBACK_REFERENCE_KIND;
  const KindIcon = kind.icon;
  const visibleHunks = data.hunks.slice(0, 2);
  const hiddenCount = Math.max(0, data.hunks.length - visibleHunks.length);

  return (
    <div className={cn(GROUP, "bg-surface mb-3 overflow-hidden")}>
      <div className="border-line-1 flex items-center gap-2 border-b px-3 py-2.5">
        <KindIcon size={15} aria-hidden className={cn("shrink-0", kind.text)} />
        <span className="text-ink-1 text-tau-meta min-w-0 flex-1 truncate font-semibold">
          {data.title}
        </span>
        <span className="flex shrink-0 items-center gap-1 font-mono text-[11.5px] font-semibold">
          {data.addedChars > 0 ? <span className="text-ok">+{data.addedChars}</span> : null}
          {data.removedChars > 0 ? <span className="text-danger">-{data.removedChars}</span> : null}
        </span>
      </div>
      <div className="divide-line-1 divide-y">
        {visibleHunks.map(hunk => (
          <HunkBlock key={hunk.index} hunk={hunk} />
        ))}
      </div>
      {hiddenCount > 0 ? (
        <div className="border-line-1 bg-surface-hover text-ink-3 text-tau-micro border-t px-3 py-1.5">
          {t("diff.moreHunks", { number: String(hiddenCount), total: String(data.hunks.length) })}
        </div>
      ) : null}
      <div className="border-line-1 flex items-center justify-between border-t px-3 py-1.5">
        <span
          className={cn(
            "text-tau-micro",
            data.baseHashDrifted ? "text-danger font-medium" : "text-ink-3"
          )}
        >
          {t(data.baseHashDrifted ? "diff.snapshotDrifted" : "diff.snapshotVerified")}
        </span>
        <button
          type="button"
          onClick={props.onOpenFull}
          className="text-accent-text text-tau-sm inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold active:opacity-70"
        >
          <Maximize2 size={13} aria-hidden />
          {t("diff.viewAll")}
        </button>
      </div>
    </div>
  );
}

/** 全量 Diff 底部抽屉：透明下划线 Tab（对齐 DetailTabs.tsx）+ 固定高度内容区，切换零抖动 */
export function ContentDiffFullSheet(props: {
  open: boolean;
  data: ContentDiffPreviewData;
  onClose(): void;
  onRevise?(): void;
  onApply?(): void;
  allowDisabled?: boolean;
}) {
  const { t } = useToolsI18n();
  const [tab, setTab] = useState<"hunks" | "full">("hunks");
  const { data } = props;

  return (
    <BottomSheet open={props.open} title={t("diff.sheetTitle")} onClose={props.onClose}>
      <div className="text-ink-3 text-tau-micro mb-2 flex items-center justify-between">
        <span className="min-w-0 truncate">{data.title}</span>
        <span className="ml-2 shrink-0 font-mono">
          +{data.addedChars} / -{data.removedChars}
        </span>
      </div>
      <div role="tablist" className="border-line-1 mb-3 flex gap-5 border-b">
        {(
          [
            ["hunks", t("diff.tabHunks", { count: String(data.hunks.length) })],
            ["full", t("diff.tabFull")],
          ] as const
        ).map(([key, label]) => {
          const active = tab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(key)}
              className={cn(
                "relative inline-flex h-9 items-center text-[13.5px] transition-colors",
                active ? "text-ink-1 font-bold" : "text-ink-3 font-medium"
              )}
            >
              {label}
              {active ? (
                <span
                  aria-hidden
                  className="bg-accent absolute inset-x-0 -bottom-px h-[2.5px] rounded-full"
                />
              ) : null}
            </button>
          );
        })}
      </div>

      <div data-allow-touchmove="true" className="h-[46vh] overflow-y-auto [scrollbar-width:none]">
        {tab === "hunks" ? (
          <div className={cn(GROUP, "bg-surface divide-line-1 divide-y overflow-hidden")}>
            {data.hunks.map(hunk => (
              <HunkBlock key={hunk.index} hunk={hunk} numbered />
            ))}
          </div>
        ) : (
          <div
            className={cn(
              GROUP,
              "bg-surface text-ink-2 space-y-2 px-3.5 py-3 text-[13.5px] leading-[1.68] whitespace-pre-wrap break-words"
            )}
          >
            {data.fullSegments.map((seg, idx) =>
              seg.kind === "same" ? (
                <span key={idx}>{seg.text}</span>
              ) : seg.kind === "del" ? (
                <mark
                  key={idx}
                  className="bg-danger-soft text-danger rounded px-1 py-0.5 line-through"
                >
                  {seg.text}
                </mark>
              ) : (
                <mark
                  key={idx}
                  className="bg-ok-soft text-ink-1 rounded px-1 py-0.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-ok)_35%,transparent)]"
                >
                  {seg.text}
                </mark>
              )
            )}
          </div>
        )}
      </div>

      {props.onApply ? (
        <div className="mt-3.5 flex gap-2">
          {props.onRevise ? (
            <button
              type="button"
              onClick={props.onRevise}
              className="bg-accent-soft text-accent-text text-tau-body h-[46px] flex-1 rounded-[14px] font-semibold active:opacity-80"
            >
              {t("approval.revise")}
            </button>
          ) : null}
          <button
            type="button"
            disabled={props.allowDisabled}
            onClick={props.onApply}
            className="bg-accent text-tau-body text-ink-inverse h-[46px] flex-1 rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50"
          >
            {t("approval.allow")}
          </button>
        </div>
      ) : null}
    </BottomSheet>
  );
}

function formatByteLabel(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

export function HttpRequestPreviewBox(props: { data: HttpRequestPreviewData }) {
  const { t } = useToolsI18n();
  const [expanded, setExpanded] = useState(false);
  const { data } = props;
  const methodTone =
    data.method === "GET" || data.method === "HEAD"
      ? "bg-info-soft text-info"
      : data.method === "DELETE"
        ? "bg-danger-soft text-danger"
        : "bg-warn-soft text-warn";

  return (
    <div className={cn(GROUP, "bg-surface mb-3 overflow-hidden")}>
      <div className="border-line-1 flex items-start gap-2 border-b px-3 py-2.5">
        <span
          className={cn(
            "mt-0.5 shrink-0 rounded-[6px] px-1.5 py-0.5 font-mono text-[11px] font-bold tracking-wide",
            methodTone
          )}
        >
          {data.method}
        </span>
        <div className="min-w-0 flex-1 font-mono text-[12.5px] leading-[1.5] break-all">
          <span className="text-ink-1 font-bold">{data.host}</span>
          <span className="text-ink-3">{data.path}</span>
        </div>
      </div>

      <div className="divide-line-1 divide-y px-3">
        <div className="flex items-start gap-2.5 py-2 text-[13px]">
          <span className="text-ink-3 w-14 shrink-0">{t("http.protocol")}</span>
          <span className="text-ink-1 min-w-0 flex-1 font-mono text-[12px]">
            {data.protocol} · {data.timeoutSec}s
          </span>
        </div>
        {data.headers.length > 0 ? (
          <div className="flex items-start gap-2.5 py-2 text-[13px]">
            <span className="text-ink-3 w-14 shrink-0">{t("http.headers")}</span>
            <div className="text-ink-1 min-w-0 flex-1 space-y-0.5 font-mono text-[12px] break-all">
              {data.headers.map(h => (
                <div key={h.name}>
                  {h.name}: {h.value}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {data.body ? (
        <div className="border-line-1 bg-surface-hover border-t px-3 py-2">
          <div className="text-ink-3 mb-1 flex items-center justify-between text-[12px]">
            <span>{t("http.body", { size: formatByteLabel(data.bodyBytes) })}</span>
            <button
              type="button"
              onClick={() => setExpanded(v => !v)}
              className="text-accent-text font-semibold"
            >
              {t(expanded ? "http.collapseBody" : "http.expandBody")}
            </button>
          </div>
          <pre
            className={cn(
              "text-ink-1 m-0 font-mono text-[11.5px] leading-[1.55] break-all whitespace-pre-wrap",
              expanded ? "max-h-56 overflow-y-auto" : "max-h-[72px] overflow-hidden"
            )}
          >
            {data.body}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export { Globe };
