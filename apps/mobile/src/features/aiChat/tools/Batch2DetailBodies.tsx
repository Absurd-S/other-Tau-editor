// 第二批工具详情面板：正文定位/查找/Diff、任务目录/详情/周期记录/操作回执、网络请求响应/错误、视觉读图预览与全屏看图。

import { useEffect, useState, type ReactNode } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  FileText,
  Folder,
  Maximize2,
  Repeat,
  RotateCcw,
} from "lucide-react";
import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import { cn } from "@tau/ui";
import { toast } from "../../../components/toast";
import { getNavigator } from "../../../router";
import type { ContentEditHunk } from "../../../services/aiChat/contentEditEngine";
import { taskOperationSummary } from "../../../services/aiChat/taskLabels";
import { useConversationI18n } from "../conversation.i18n";
import { canResolveChatReference } from "../references";
import { FALLBACK_REFERENCE_KIND, referenceKindOf } from "../referenceKinds";
import { useToolsI18n } from "../tools.i18n";
import { useChatToolHost } from "./context";
import { formatCount, formatDue, formatEventRange, list, num, str } from "./format";
import { formatTime } from "../../calendar/utils";
import { taskNoteTarget, taskReminder, taskRecurrence } from "./taskPresentation";
import { ImageViewer } from "./ImageResult";
import { useReadImagePreviewSrc, type ReadImagePreviewMeta } from "./useReadImagePreviewSrc";
import { FieldList, SectionLabel } from "./parts";
import { DIVIDED, GROUP } from "./results";

type Data = Record<string, unknown>;

const ROW = "flex w-full min-w-0 items-center gap-3 px-3 text-left";

function Empty(props: { children: ReactNode }) {
  return (
    <div className={cn(GROUP, "text-tau-meta text-ink-3 px-3.5 py-5 text-center")}>
      {props.children}
    </div>
  );
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10_240 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatBodyPreview(raw: string, contentType?: string) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const looksJson =
    contentType?.toLowerCase().includes("json") ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
  if (looksJson && trimmed.length <= 200_000) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function ResolveEntityContentBody(props: { output: Data; close(): void }) {
  const { t } = useToolsI18n();
  const { t: referenceT } = useConversationI18n();
  const host = useChatToolHost();
  const entityType = str(props.output.entityType) ?? "";
  const entityId = num(props.output.entityId);
  const contentId = num(props.output.contentId);
  const title = str(props.output.title)?.trim() || `#${entityId ?? contentId ?? ""}`;
  const kind = referenceKindOf(entityType) ?? FALLBACK_REFERENCE_KIND;
  const openable = entityId !== undefined && canResolveChatReference(entityType);

  return (
    <div className="space-y-3">
      <FieldList
        fields={[
          { id: "title", label: t("field.target"), value: title },
          ...(entityType
            ? [{ id: "type", label: t("field.mode"), value: referenceT(kind.labelKey) }]
            : []),
          ...(contentId !== undefined
            ? [{ id: "cid", label: "contentId", value: String(contentId) }]
            : []),
        ]}
      />
      {openable ? (
        <button
          type="button"
          onClick={() => {
            props.close();
            host.openReference(entityId, entityType, title);
          }}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t("detail.openNote")}
        </button>
      ) : null}
    </div>
  );
}

export function FindContentRangesBody(props: { output: Data; close(): void }) {
  const { t } = useToolsI18n();
  const host = useChatToolHost();
  const candidates = list(props.output.candidates);
  const entity = props.output.entity as Data | undefined;
  const entityId = num(entity?.id);
  const entityType = str(entity?.type) ?? "";
  const openable = entityId !== undefined && canResolveChatReference(entityType);

  if (!candidates.length) {
    return <Empty>{t("diff.noMatches")}</Empty>;
  }

  return (
    <div className="space-y-3">
      <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
        {candidates.map((item, idx) => {
          const line = num(item.line);
          const lineLabel = line !== undefined ? `L${line}` : `#${idx + 1}`;
          const confidence = num(item.confidence);
          const before = str(item.before) ?? "";
          const matched = str(item.excerpt) ?? "";
          const after = str(item.after) ?? "";
          return (
            <div key={str(item.matchId) ?? idx} className="space-y-1.5 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="bg-info-soft text-info text-tau-micro rounded-full px-2 py-0.5 font-mono font-semibold">
                  {lineLabel}
                </span>
                {confidence !== undefined && confidence < 1 ? (
                  <span className="text-ink-3 text-tau-micro tabular-nums">
                    {Math.round(confidence * 100)}%
                  </span>
                ) : null}
              </div>
              <div className="text-tau-sm text-ink-2 leading-[1.6] break-words">
                {before ? <span className="text-ink-3">{before}</span> : null}
                <mark className="bg-accent-soft text-accent-text rounded-[4px] px-1 py-0.5 font-semibold">
                  {matched}
                </mark>
                {after ? <span className="text-ink-3">{after}</span> : null}
              </div>
            </div>
          );
        })}
      </div>
      {openable ? (
        <button
          type="button"
          onClick={() => {
            props.close();
            host.openReference(entityId, entityType, str(entity?.title) ?? "");
          }}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t("detail.openNote")}
        </button>
      ) : null}
    </div>
  );
}

export function ContentEditDetailBody(props: {
  output: Data;
  metadata?: Record<string, unknown>;
  close(): void;
}) {
  const { t } = useToolsI18n();
  const host = useChatToolHost();
  const metaEdit = (props.metadata?.contentEdit as Data | undefined) ?? {};
  const hunks = (
    Array.isArray(props.output.hunks)
      ? props.output.hunks
      : Array.isArray(metaEdit.hunks)
        ? metaEdit.hunks
        : []
  ) as ContentEditHunk[];
  const entity = (props.output.entity ?? metaEdit.entity) as Data | undefined;
  const entityId = num(entity?.id);
  const entityType = str(entity?.type) ?? "";
  const openable = entityId !== undefined && canResolveChatReference(entityType);

  if (!hunks.length) {
    return <Empty>{t("detail.noContent")}</Empty>;
  }

  return (
    <div className="space-y-3">
      <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
        {hunks.map((hunk, idx) => {
          const opLabel =
            hunk.op === "replace"
              ? t("diff.opReplace")
              : hunk.op === "insert"
                ? t("diff.opInsert")
                : t("diff.opDelete");
          const badgeCls =
            hunk.op === "delete"
              ? "bg-danger-soft text-danger"
              : hunk.op === "insert"
                ? "bg-ok-soft text-ok"
                : "bg-info-soft text-info";
          return (
            <div key={idx} className="space-y-1.5 px-3 py-2.5">
              <div className="flex items-center gap-1.5">
                <span
                  className={cn(
                    "text-tau-micro inline-flex shrink-0 rounded-full px-2 py-0.5 font-semibold",
                    badgeCls
                  )}
                >
                  {opLabel} #{hunk.index}
                </span>
                {hunk.reason ? (
                  <span className="text-ink-3 text-tau-sm truncate">{hunk.reason}</span>
                ) : null}
              </div>
              {hunk.before ? (
                <div className="bg-danger-soft text-danger text-tau-sm flex gap-1.5 rounded-[10px] px-2.5 py-1.5 leading-[1.55] break-words">
                  <span className="shrink-0 font-mono font-bold">−</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap line-through">
                    {hunk.before}
                  </span>
                </div>
              ) : null}
              {hunk.after ? (
                <div className="bg-ok-soft text-ok text-tau-sm flex gap-1.5 rounded-[10px] px-2.5 py-1.5 leading-[1.55] break-words">
                  <span className="shrink-0 font-mono font-bold">+</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap">{hunk.after}</span>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {openable ? (
        <button
          type="button"
          onClick={() => {
            props.close();
            host.openReference(entityId, entityType, str(entity?.title) ?? "");
          }}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t("detail.openNote")}
        </button>
      ) : null}
    </div>
  );
}

export function TaskDirectoriesBody(props: { output: Data }) {
  const { t, locale } = useToolsI18n();
  const items = list(props.output.items);
  const isCal = str(props.output.kind) === "calendar";
  if (!items.length) return <Empty>{t("detail.noTodos")}</Empty>;

  return (
    <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
      {items.map((dir, idx) => {
        const title = str(dir.title) || `#${str(dir.id) ?? idx}`;
        const color = str(dir.color);
        const uncompleted = num(dir.uncompletedCount);
        const total = num(dir.totalCount);
        const archived = dir.archived === true;
        return (
          <div key={str(dir.id) ?? idx} className={cn(ROW, "min-h-11 py-2.5")}>
            {color ? (
              <span
                aria-hidden
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
            ) : (
              <Folder size={15} aria-hidden className="text-ink-3 shrink-0" />
            )}
            <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate font-medium">
              {title}
            </span>
            {archived ? (
              <span className="bg-page text-ink-3 text-tau-micro shrink-0 rounded-full px-2 py-0.5 font-medium">
                {t("preview.archived")}
              </span>
            ) : null}
            {!isCal && total !== undefined ? (
              <span className="text-tau-sm text-ink-3 shrink-0 tabular-nums">
                {uncompleted !== undefined && uncompleted !== total
                  ? `${formatCount(uncompleted, locale)}/${formatCount(total, locale)}`
                  : formatCount(total, locale)}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function localTaskDate(value: unknown, minutes?: number | null) {
  if (typeof value !== "number") return str(value);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return;
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, "0"))
    .join("-");
  const time = minutes === undefined ? date.getHours() * 60 + date.getMinutes() || null : minutes;
  return time === null ? day : day + "T" + formatTime(time);
}

export function TaskObjectDetailBody(props: { output: Data; close(): void }) {
  const context = useToolsI18n();
  const { t } = context;
  const host = useChatToolHost();
  const kind = str(props.output.kind);
  const obj = (props.output.object as Data | undefined) ?? {};
  const recurrence = taskRecurrence(obj, context);
  const reminder = taskReminder(obj, context);
  const due = formatDue(localTaskDate(obj.dueAt), context);
  const eventRange =
    kind === "event"
      ? formatEventRange(
          str(obj.start) ?? localTaskDate(obj.startDate, num(obj.startTime) ?? null),
          str(obj.end) ??
            localTaskDate(
              obj.endDate ?? obj.startDate,
              num(obj.endTime) ?? num(obj.startTime) ?? null
            ),
          obj.allDay === true,
          context
        )
      : null;
  const noteLinks = list(obj.noteLinks);
  const todoId = Number(obj.taskRef);
  const eventId = Number(obj.eventId);

  const fields = [
    { id: "title", label: t("field.target"), value: str(obj.title) },
    { id: "group", label: t("field.group"), value: str(obj.group) },
    { id: "cal", label: t("field.calendar"), value: str(obj.calendar) },
    { id: "due", label: t("field.due"), value: due },
    { id: "time", label: t("field.time"), value: eventRange },
    { id: "loc", label: t("field.location"), value: str(obj.location) },
    { id: "rec", label: t("task.recurrence"), value: recurrence },
    { id: "rem", label: t("task.reminder"), value: reminder },
  ].filter(f => Boolean(f.value));

  return (
    <div className="space-y-3">
      {fields.length > 0 ? <FieldList fields={fields} /> : null}
      {noteLinks.length > 0 ? (
        <div>
          <SectionLabel>{t("field.sourceNote")}</SectionLabel>
          <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
            {noteLinks.map((link, idx) => {
              const target = taskNoteTarget(link, host, props.close);
              const title = target.title || "#" + (num(link.contentId) ?? idx);
              return (
                <div key={num(link.linkId) ?? idx} className={cn(ROW, "min-h-11 py-2")}>
                  <FileText size={15} aria-hidden className="text-ink-3 shrink-0" />
                  <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate">{title}</span>
                  {target.open ? (
                    <button
                      type="button"
                      onClick={target.open}
                      className="text-accent-text text-tau-sm inline-flex shrink-0 items-center font-semibold"
                    >
                      {t("action.view")}
                      <ChevronRight size={14} aria-hidden />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      {kind === "todo" && Number.isSafeInteger(todoId) && todoId > 0 ? (
        <button
          type="button"
          onClick={() => {
            props.close();
            getNavigator().push("todoDetail", { todoId });
          }}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t("action.view")}
        </button>
      ) : kind === "event" && Number.isSafeInteger(eventId) && eventId > 0 ? (
        <button
          type="button"
          onClick={() => {
            props.close();
            getNavigator().push("calendarEventDetail", { eventId });
          }}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t("action.view")}
        </button>
      ) : null}
    </div>
  );
}

export function TodoOccurrenceStatesBody(props: { output: Data }) {
  const { t } = useToolsI18n();
  const items = list(props.output.items);
  if (!items.length) return <Empty>{t("task.occEmpty")}</Empty>;

  return (
    <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
      {items.map((occ, idx) => {
        const status = str(occ.status) ?? "active";
        const date = str(occ.occurrenceDate) ?? "";
        const scheduledAt = str(occ.scheduledAt);
        const badge =
          status === "completed"
            ? { text: t("task.occCompleted"), cls: "bg-ok-soft text-ok" }
            : status === "skipped"
              ? { text: t("task.occSkipped"), cls: "bg-page text-ink-3" }
              : status === "rescheduled"
                ? { text: t("task.occRescheduled"), cls: "bg-warn-soft text-warn" }
                : { text: t("task.occActive"), cls: "bg-info-soft text-info" };
        return (
          <div key={`${date}-${idx}`} className={cn(ROW, "min-h-11 py-2.5")}>
            <Repeat size={14} aria-hidden className="text-ink-3 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-tau-body text-ink-1 font-mono font-medium">{date}</div>
              {scheduledAt ? (
                <div className="text-tau-sm text-ink-3 truncate">→ {scheduledAt}</div>
              ) : null}
            </div>
            <span
              className={cn(
                "text-tau-micro inline-flex shrink-0 rounded-full px-2 py-0.5 font-semibold",
                badge.cls
              )}
            >
              {badge.text}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function TaskOperationsBody(props: { output: Data }) {
  const context = useToolsI18n();
  const { t } = context;
  const items = list(props.output.items);
  if (!items.length) return <Empty>{t("task.opsEmpty")}</Empty>;

  return (
    <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
      {items.map((op, idx) => {
        const opId = str(op.operationId) ?? `#${idx}`;
        const summary = taskOperationSummary(op, context) || opId;
        const undone = op.undone === true;
        const canUndo = op.canUndo === true;
        return (
          <div key={opId} className={cn(ROW, "min-h-12 py-2.5")}>
            <RotateCcw size={14} aria-hidden className="text-ink-3 shrink-0" />
            <div className="min-w-0 flex-1">
              <div
                className={cn(
                  "text-tau-body truncate font-medium",
                  undone ? "text-ink-3 line-through" : "text-ink-1"
                )}
              >
                {summary}
              </div>
              <div className="text-tau-micro text-ink-3 font-mono">{opId}</div>
            </div>
            {undone ? (
              <span className="bg-page text-ink-3 text-tau-micro shrink-0 rounded-full px-2 py-0.5 font-medium">
                {t("task.opUndone")}
              </span>
            ) : canUndo ? (
              <span className="bg-accent-soft text-accent-text text-tau-micro shrink-0 rounded-full px-2 py-0.5 font-semibold">
                {t("task.opCanUndo")}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function HttpFetchDetailBody(props: { output: Data }) {
  const { t } = useToolsI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const { output } = props;
  const status = num(output.status);
  const statusText = str(output.statusText) ?? "";
  const elapsedMs = num(output.elapsedMs);
  const byteLength = num(output.byteLength);
  const truncated = output.truncated === true;
  const url = str(output.finalUrl) || str(output.url) || "";
  const body = str(output.body) ?? "";
  const errorCode = str(output.errorCode);
  const headersObj =
    output.headers && typeof output.headers === "object" && !Array.isArray(output.headers)
      ? (output.headers as Record<string, unknown>)
      : {};
  const headerEntries = Object.entries(headersObj)
    .filter(([, v]) => typeof v === "string" && v.trim())
    .slice(0, 8);
  const contentType = Object.entries(headersObj).find(
    ([k]) => k.toLowerCase() === "content-type"
  )?.[1];

  // 无 HTTP 状态码的拦截/传输错误（如 BLOCKED_HOST / TIMEOUT）只展示简洁字段表
  if (status === undefined) {
    const errFields = [
      ...(errorCode ? [{ id: "code", label: t("field.status"), value: errorCode }] : []),
      ...(url ? [{ id: "url", label: t("field.target"), value: url }] : []),
    ];
    return errFields.length ? <FieldList fields={errFields} /> : null;
  }

  const okStatus = status >= 200 && status < 300;
  const statusCls = okStatus
    ? "bg-ok-soft text-ok"
    : status >= 500
      ? "bg-danger-soft text-danger"
      : "bg-warn-soft text-warn";
  const formattedBody = formatBodyPreview(body, typeof contentType === "string" ? contentType : "");

  const copyBody = async () => {
    if (!body) return;
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      toast.success(t("http.copied"));
    } catch {
      toast.error(t("copy.failed"));
    }
  };

  return (
    <div className="space-y-3">
      <div className={cn(GROUP, "bg-surface flex items-center gap-2 px-3 py-2.5")}>
        <span
          className={cn(
            "text-tau-micro inline-flex shrink-0 rounded-full px-2 py-0.5 font-mono font-bold",
            statusCls
          )}
        >
          {status}
          {statusText ? ` ${statusText}` : ""}
        </span>
        <span className="text-tau-sm text-ink-3 min-w-0 flex-1 truncate tabular-nums">
          {[
            elapsedMs !== undefined ? `${elapsedMs} ms` : undefined,
            byteLength !== undefined ? formatBytes(byteLength) : undefined,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {body ? (
          <button
            type="button"
            onClick={copyBody}
            className="text-accent-text text-tau-sm inline-flex shrink-0 items-center gap-1 font-semibold active:opacity-70"
          >
            {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            {t(copied ? "http.copied" : "http.copyResponse")}
          </button>
        ) : null}
      </div>

      {headerEntries.length > 0 ? (
        <FieldList
          fields={headerEntries.map(([k, v]) => ({
            id: k,
            label: k,
            value: <span className="font-mono text-[12px] break-all">{String(v)}</span>,
          }))}
        />
      ) : null}

      {formattedBody ? (
        <div>
          <SectionLabel>
            {t("http.responseBody")}
            {truncated ? ` · ${t("http.truncatedHint")}` : ""}
          </SectionLabel>
          <pre
            data-allow-touchmove="true"
            className={cn(
              GROUP,
              "bg-surface font-tau-mono text-tau-sm text-ink-1 m-0 max-h-[36vh] overflow-auto px-3 py-2.5 leading-[1.55] whitespace-pre-wrap break-all"
            )}
          >
            {formattedBody.slice(0, 20_000)}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function ReadImageDetailBody(props: { execution: ToolCallExecutionState; output: Data }) {
  const { t } = useToolsI18n();
  const [viewerOpen, setViewerOpen] = useState(false);
  const { execution, output } = props;
  const preview = execution.metadata?.imagePreview as ReadImagePreviewMeta | undefined;
  const resolvedPreviewSrc = useReadImagePreviewSrc(output.success === false ? undefined : preview);

  if (output.success === false) {
    const status = num(output.status);
    const statusText = str(output.statusText);
    const contentType = str(output.contentType);
    const suggestion = str(output.suggestion);
    const fields = [
      ...(status !== undefined
        ? [
            {
              id: "status",
              label: t("vision.status"),
              value: statusText ? `${status} ${statusText}` : String(status),
            },
          ]
        : []),
      ...(contentType
        ? [
            {
              id: "ct",
              label: t("vision.contentType"),
              value: <span className="font-mono text-[12px]">{contentType}</span>,
            },
          ]
        : []),
      ...(suggestion
        ? [{ id: "suggestion", label: t("vision.suggestion"), value: suggestion }]
        : []),
    ];
    return fields.length ? <FieldList fields={fields} /> : null;
  }

  const mimeType = str(output.mimeType) ?? preview?.mimeType ?? "";
  const byteLength = num(output.byteLength) ?? preview?.byteLength;
  const formatText = [mimeType, byteLength !== undefined ? formatBytes(byteLength) : undefined]
    .filter(Boolean)
    .join(" · ");
  const sourcePath = str(output.path) ?? preview?.path ?? "";
  const modelName = str(output.modelName) ?? preview?.modelName ?? "";

  return (
    <div className="space-y-3">
      {resolvedPreviewSrc ? (
        <button
          type="button"
          onClick={() => setViewerOpen(true)}
          className={cn(
            GROUP,
            "bg-page relative flex w-full items-center justify-center overflow-hidden p-3 active:opacity-90"
          )}
        >
          <img
            src={resolvedPreviewSrc}
            alt={sourcePath || t("tool.read_image")}
            className="max-h-[220px] max-w-full rounded-[8px] object-contain"
          />
          <span className="absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-xs">
            <Maximize2 size={12} aria-hidden className="shrink-0" />
            {t("vision.viewLarge")}
          </span>
        </button>
      ) : null}

      <FieldList
        fields={[
          ...(formatText ? [{ id: "fmt", label: t("vision.format"), value: formatText }] : []),
          ...(sourcePath
            ? [
                {
                  id: "src",
                  label: t("vision.source"),
                  value: <span className="break-all">{sourcePath}</span>,
                },
              ]
            : []),
          ...(modelName ? [{ id: "model", label: t("vision.model"), value: modelName }] : []),
        ]}
      />

      {viewerOpen && resolvedPreviewSrc ? (
        <ImageViewer
          payload={{
            prompt: sourcePath || t("vision.readMeta"),
            images: [{ url: resolvedPreviewSrc, fileName: sourcePath || "image" }],
          }}
          index={0}
          onClose={() => setViewerOpen(false)}
        />
      ) : null}
    </div>
  );
}
