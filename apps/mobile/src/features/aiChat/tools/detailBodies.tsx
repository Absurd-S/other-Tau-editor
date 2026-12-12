import { useToolsI18n } from "../tools.i18n";
import { useConversationI18n } from "../conversation.i18n";
// 详情面板里各内置工具的结果：按手机端对应页面的样子画（搜索结果、待办列表、日程列表、查询表格）。
// 结果行点按打开预览或跳到详情页；没有专门展示的工具只给原始数据。

import type { ReactNode } from "react";
import { Calendar, ChevronRight, FolderGit2, NotebookPen, Timer } from "lucide-react";
import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import { MarkdownRenderer } from "@tau/chat-ui/conversation";
import { cn } from "@tau/ui";
import { normalizeTagName, tagToneVars } from "../../../components/tagTone";
import { toast } from "../../../components/toast";
import { formatFocusDuration } from "../../pomodoro/timer";
import { useNoteWriteState } from "./useNoteWriteState";
import { getNavigator } from "../../../router";
import { canResolveChatReference } from "../references";
import { FALLBACK_REFERENCE_KIND, referenceKindOf } from "../referenceKinds";
import { useChatToolHost } from "./context";
import { taskNoteTarget } from "./taskPresentation";
import {
  dayLabel,
  startOfDay,
  formatCount,
  formatDue,
  formatEventRange,
  isOverdue,
  list,
  num,
  parseLocalText,
  str,
} from "./format";
import { FieldList, SectionLabel, TodoMark } from "./parts";
import { ImageGrid } from "./ImageResult";
import {
  ContentEditDetailBody,
  FindContentRangesBody,
  HttpFetchDetailBody,
  ReadImageDetailBody,
  ResolveEntityContentBody,
  TaskDirectoriesBody,
  TaskObjectDetailBody,
  TaskOperationsBody,
  TodoOccurrenceStatesBody,
} from "./Batch2DetailBodies";
import { DIVIDED, GROUP, parseImagePayload } from "./results";

type Data = Record<string, unknown>;

const ROW = "flex w-full min-w-0 items-center gap-3 px-3 text-left";

function Empty(props: { children: ReactNode }) {
  return (
    <div className={cn(GROUP, "text-tau-meta text-ink-3 px-3.5 py-5 text-center")}>
      {props.children}
    </div>
  );
}

function Footer(props: { children: ReactNode }) {
  return <div className="text-tau-sm text-ink-3 mt-2 text-center">{props.children}</div>;
}

function SearchBody(props: { output: Data; close(): void }) {
  const context = useToolsI18n();
  const { t, locale } = context;
  const { t: referenceT } = useConversationI18n();
  const host = useChatToolHost();
  const results = list(props.output.results);
  if (!results.length) return <Empty>{t("detail.noSearch")}</Empty>;
  const total = num(props.output.total);
  return (
    <div>
      <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
        {results.map((item, index) => {
          const type = str(item.type) ?? "";
          const kind = referenceKindOf(type) ?? FALLBACK_REFERENCE_KIND;
          const Icon = kind.icon;
          const id = num(item.id);
          const title = str(item.title)?.trim() || t("detail.untitled");
          const excerpt = str(item.excerpt)?.trim();
          const container = str(item.container)?.trim();
          const openable = id !== undefined && canResolveChatReference(type);
          const body = (
            <>
              <Icon size={18} aria-hidden className={cn("shrink-0", kind.text)} />
              <span className="min-w-0 flex-1 py-2.5">
                <span className="text-tau-body text-ink-1 block truncate font-semibold">
                  {title}
                </span>
                <span className="text-tau-sm text-ink-3 mt-px block truncate">
                  {[referenceT(kind.labelKey), container, excerpt].filter(Boolean).join(" · ")}
                </span>
              </span>
              {openable && <ChevronRight size={16} aria-hidden className="text-ink-3 shrink-0" />}
            </>
          );
          return openable ? (
            <button
              key={index}
              type="button"
              className={cn(ROW, "active:bg-surface-hover")}
              onClick={() => {
                props.close();
                host.openReference(id, type, title);
              }}
            >
              {body}
            </button>
          ) : (
            <div key={index} className={ROW}>
              {body}
            </div>
          );
        })}
      </div>
      {total !== undefined && total > results.length && (
        <Footer>
          {t("detail.searchTotal", {
            count: total,
            total: formatCount(total, locale),
            shown: formatCount(results.length, locale),
          })}
        </Footer>
      )}
    </div>
  );
}

function MarkdownBody(props: { output: Data; close(): void }) {
  const context = useToolsI18n();
  const { t } = context;
  const host = useChatToolHost();
  const markdown = str(props.output.markdown) ?? "";
  const entity = props.output.entity as Data | undefined;
  const id = num(entity?.id);
  const type = str(entity?.type) ?? "";
  const openable = id !== undefined && canResolveChatReference(type);
  return (
    <div className="space-y-3">
      {markdown.trim() ? (
        <div
          className={cn(
            GROUP,
            "text-ink-2 max-h-[220px] overflow-hidden px-3.5 py-2.5 [mask-image:linear-gradient(to_bottom,black_70%,transparent)]"
          )}
        >
          <MarkdownRenderer content={markdown.slice(0, 1500)} isDark={host.isDark} />
        </div>
      ) : (
        <Empty>{t("detail.noContent")}</Empty>
      )}
      {openable && (
        <button
          type="button"
          onClick={() => {
            props.close();
            host.openReference(id, type, str(entity?.title) ?? "");
          }}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t("detail.openNote")}
        </button>
      )}
    </div>
  );
}

const SQL_KEYWORDS =
  /\b(SELECT|FROM|WHERE|AND|OR|NOT|IN|IS|NULL|AS|ON|JOIN|LEFT|INNER|GROUP|BY|ORDER|LIMIT|OFFSET|HAVING|WITH|COUNT|SUM|AVG|MIN|MAX|DISTINCT|CASE|WHEN|THEN|ELSE|END|DESC|ASC|LIKE|UNION|EXPLAIN|PRAGMA)\b/gi;

function SqlText(props: { sql: string }) {
  const parts = props.sql.split(SQL_KEYWORDS);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 ? (
          <span key={index} className="text-accent-text font-semibold">
            {part}
          </span>
        ) : (
          part
        )
      )}
    </>
  );
}

const MAX_TABLE_ROWS = 50;

function cellText(value: unknown) {
  if (value === null || value === undefined) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function SqlBody(props: { input: Data; output: Data }) {
  const context = useToolsI18n();
  const { t, locale } = context;
  const sql = str(props.input.sql) ?? "";
  const columns = list(props.output.columns).map(column => str(column.name) ?? "");
  const rows = list(props.output.rows);
  const rowCount = num(props.output.rowCount) ?? rows.length;
  return (
    <div className="space-y-3">
      <pre
        data-allow-touchmove="true"
        className={cn(
          GROUP,
          "font-tau-mono text-tau-sm text-ink-1 m-0 overflow-x-auto px-3.5 py-2.5 leading-[1.6] whitespace-pre"
        )}
      >
        <SqlText sql={sql.trim()} />
      </pre>
      {rows.length ? (
        <div>
          <div data-allow-touchmove="true" className={cn(GROUP, "overflow-x-auto")}>
            <table className="text-tau-sm w-full border-collapse">
              <thead>
                <tr>
                  {columns.map(column => (
                    <th
                      key={column}
                      className="text-ink-3 px-3 py-2 text-left font-medium whitespace-nowrap"
                    >
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, MAX_TABLE_ROWS).map((row, index) => (
                  <tr key={index} className="border-line-1 border-t">
                    {columns.map(column => (
                      <td
                        key={column}
                        className="text-ink-1 max-w-[220px] truncate px-3 py-2 whitespace-nowrap"
                      >
                        {cellText(row[column])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Footer>
            {t("detail.rows", { count: rowCount, number: formatCount(rowCount, locale) })}
            {rows.length > MAX_TABLE_ROWS &&
              t("detail.firstRows", { number: formatCount(MAX_TABLE_ROWS, locale) })}
            {columns.length > 2 && t("detail.moreColumns")}
          </Footer>
        </div>
      ) : (
        <Empty>{t("detail.noRows")}</Empty>
      )}
    </div>
  );
}

function TodoListBody(props: { output: Data; close(): void }) {
  const context = useToolsI18n();
  const { t, locale } = context;
  const host = useChatToolHost();
  const items = list(props.output.items);
  if (!items.length) return <Empty>{t("detail.noTodos")}</Empty>;
  const total = num(props.output.total) ?? items.length;
  return (
    <div>
      <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
        {items.map((item, index) => {
          const isDoc = item.source === "document" || str(item.taskRef)?.startsWith("doc:");
          const id = Number(str(item.taskRef));
          const source = isDoc ? taskNoteTarget(item, host, props.close) : undefined;
          const sourceTitle = source?.title;
          const due = formatDue(item.dueAt, context);
          const completed = item.completed === true;

          return (
            <button
              key={index}
              type="button"
              className={cn(ROW, "active:bg-surface-hover min-h-12 py-1.5")}
              onClick={() => {
                if (isDoc) {
                  void source?.open?.();
                  return;
                }
                if (!Number.isSafeInteger(id)) return;
                props.close();
                getNavigator().push("todoDetail", { todoId: id });
              }}
            >
              <TodoMark completed={completed} />
              <span className="min-w-0 flex-1">
                <span
                  className={cn(
                    "text-tau-body block truncate",
                    completed ? "text-ink-3 line-through" : "text-ink-1"
                  )}
                >
                  {str(item.title) || t("detail.untitledTodo")}
                </span>
                {isDoc && sourceTitle ? (
                  <span className="text-tau-micro text-ink-3 mt-0.5 block truncate">
                    {t("task.docTasksTitle")} · {sourceTitle}
                  </span>
                ) : null}
              </span>
              <span
                className={cn(
                  "text-tau-sm shrink-0",
                  !completed && isOverdue(item.dueAt) ? "text-danger" : "text-ink-3"
                )}
              >
                {due ?? str(item.group) ?? ""}
              </span>
              {source?.open ? (
                <ChevronRight size={14} aria-hidden className="text-ink-3 shrink-0" />
              ) : null}
            </button>
          );
        })}
      </div>
      {total > items.length && (
        <Footer>
          {t("detail.moreTodos", {
            count: total - items.length,
            number: formatCount(total - items.length, locale),
          })}
        </Footer>
      )}
    </div>
  );
}

function EventListBody(props: { output: Data; close(): void }) {
  const context = useToolsI18n();
  const { t } = context;
  const events = list(props.output.events);
  if (!events.length) return <Empty>{t("detail.noEvents")}</Empty>;
  const days = new Map<number | "other", { label: string; events: Data[] }>();
  for (const event of events) {
    const start = parseLocalText(event.start);
    const key = start ? startOfDay(start.date) : "other";
    const day = days.get(key) ?? {
      label: start ? dayLabel(start.date, context) : t("detail.other"),
      events: [],
    };
    day.events.push(event);
    days.set(key, day);
  }
  return (
    <div className="space-y-3">
      {[...days].map(([key, { label: day, events: items }]) => (
        <div key={key}>
          <SectionLabel>{day}</SectionLabel>
          <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
            {items.map((event, index) => {
              const id = Number(str(event.eventId));
              const allDay = event.allDay === true;
              return (
                <button
                  key={index}
                  type="button"
                  className={cn(ROW, "active:bg-surface-hover min-h-12")}
                  onClick={() => {
                    if (!Number.isSafeInteger(id)) return;
                    props.close();
                    getNavigator().push("calendarEventDetail", { eventId: id });
                  }}
                >
                  <span className="text-tau-sm text-ink-3 w-11 shrink-0 tabular-nums">
                    {allDay ? t("date.allDay") : (parseLocalText(event.start)?.time ?? "")}
                  </span>
                  <span aria-hidden className="bg-tag-2 h-[22px] w-[3px] shrink-0 rounded-full" />
                  <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate">
                    {str(event.title) || t("detail.untitledEvent")}
                  </span>
                  <span className="text-tau-sm text-ink-3 shrink-0">
                    {str(event.calendar) ?? ""}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 写入类的详情：只列这条待办 / 日程的字段（结果卡已经显示，面板里给完整时间） */
function WriteBody(props: { output: Data }) {
  const context = useToolsI18n();
  const { t } = context;
  const item = props.output.item as Data | undefined;
  const event = props.output.event as Data | undefined;
  const fields = item
    ? [
        { id: "title", label: t("field.title"), value: str(item.title) },
        { id: "due", label: t("field.due"), value: formatDue(item.dueAt, context) },
        { id: "group", label: t("field.group"), value: str(item.group) },
      ]
    : event
      ? [
          { id: "title", label: t("field.title"), value: str(event.title) },
          {
            id: "time",
            label: t("field.time"),
            value: formatEventRange(event.start, event.end, event.allDay === true, context),
          },
          { id: "calendar", label: t("field.calendar"), value: str(event.calendar) },
        ]
      : [];
  const shown = fields.flatMap(field => (field.value ? [{ ...field, value: field.value }] : []));
  if (!shown.length) return null;
  return (
    <div className={cn(GROUP, DIVIDED, "px-3.5")}>
      {shown.map(({ id, label, value }) => (
        <div key={id} className="text-tau-body flex min-h-[42px] items-center gap-3 py-2">
          <span className="text-tau-meta text-ink-3 w-14 shrink-0">{label}</span>
          <span className="text-ink-1 min-w-0 flex-1">{value}</span>
        </div>
      ))}
    </div>
  );
}

function DiaryListBody(props: { output: Data; close(): void }) {
  const context = useToolsI18n();
  const { t, locale } = context;
  const moments = list(props.output.moments);
  if (!moments.length) return <Empty>{t("detail.noDiary")}</Empty>;
  const total = num(props.output.total) ?? moments.length;
  return (
    <div>
      <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
        {moments.map((moment, index) => {
          const contentId = num(moment.contentId);
          const date = str(moment.date) ?? "";
          const textBody = str(moment.text)?.trim() || t("detail.untitled");
          const tags = Array.isArray(moment.tags)
            ? moment.tags
                .filter((item): item is string => typeof item === "string")
                .map(normalizeTagName)
                .filter(Boolean)
            : [];
          return (
            <button
              key={index}
              type="button"
              className={cn(ROW, "active:bg-surface-hover py-2.5")}
              onClick={() => {
                if (!contentId) return;
                props.close();
                getNavigator().push("contentDetail", {
                  contentId,
                  fromDiary: true,
                  ...(date ? { diaryDate: { mode: "daily" as const, baseDate: date } } : {}),
                });
              }}
            >
              <NotebookPen size={17} aria-hidden className="text-tag-5 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="text-tau-body text-ink-1 line-clamp-2 block leading-[1.45] font-medium">
                  {textBody}
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-1.5">
                  {date ? (
                    <span className="text-tau-sm text-ink-3 tabular-nums">{date}</span>
                  ) : null}
                  {tags.slice(0, 3).map(tag => {
                    const tone = tagToneVars(tag);
                    return (
                      <span
                        key={tag}
                        className="text-tau-micro inline-flex items-center gap-1 rounded-full px-2 py-px font-semibold"
                        style={{ background: tone.soft, color: tone.color }}
                      >
                        <span
                          className="h-[4.5px] w-[4.5px] shrink-0 rounded-full"
                          style={{ background: tone.color }}
                          aria-hidden
                        />
                        {tag}
                      </span>
                    );
                  })}
                </span>
              </span>
              {contentId ? (
                <ChevronRight size={16} aria-hidden className="text-ink-3 shrink-0" />
              ) : null}
            </button>
          );
        })}
      </div>
      {total > moments.length && (
        <Footer>
          {t("detail.moreDiary", {
            count: total - moments.length,
            number: formatCount(total - moments.length, locale),
          })}
        </Footer>
      )}
    </div>
  );
}

function NoteWriteDetailBody(props: {
  toolName: "create_card" | "create_diary_moment" | "create_article" | "create_project_document";
  input: Data;
  output: Data;
  close(): void;
}) {
  const { t } = useToolsI18n();
  const host = useChatToolHost();
  const isCard = props.toolName === "create_card";
  const isArticle = props.toolName === "create_article";
  const isProjectDoc = props.toolName === "create_project_document";
  const record = (
    isCard
      ? props.output.card
      : isArticle
        ? props.output.article
        : isProjectDoc
          ? props.output.projectDocument
          : props.output.diaryMoment
  ) as Data | undefined;
  const cardId = num(record?.cardId) ?? num(props.output.cardId);
  const diaryId = num(record?.diaryId) ?? num(props.output.diaryId);
  const segmentId = num(record?.segmentId) ?? num(props.output.segmentId);
  const articleId = num(record?.articleId) ?? num(props.output.articleId);
  const projectItemId = num(record?.documentId) ?? num(props.output.documentId);
  const projectId = num(record?.projectId) ?? num(props.output.projectId);
  const parentId = num(record?.parentId) ?? num(props.output.parentId);
  const contentId = num(record?.contentId) ?? num(props.output.contentId);
  const date = str(record?.date) ?? str(props.output.date) ?? str(props.input.date);
  const path = str(record?.path);
  const projectTitle = str(record?.projectTitle) ?? "";
  const title = str(record?.title) ?? str(props.input.title);
  const markdown = str(record?.markdown) ?? str(props.input.markdown) ?? "";
  const rawTags = record?.tags ?? props.output.tags ?? props.input.tags;
  const note = useNoteWriteState({
    kind: isCard ? "card" : isArticle ? "article" : isProjectDoc ? "project-item" : "diary",
    cardId,
    diaryId,
    segmentId,
    articleId,
    projectItemId,
    projectId,
    parentId,
    contentId,
    date,
  });
  const tags =
    note.tags ??
    (Array.isArray(rawTags)
      ? rawTags
          .filter((item): item is string => typeof item === "string")
          .map(normalizeTagName)
          .filter(Boolean)
      : []);
  const openable =
    note.ready &&
    (isCard
      ? Boolean(cardId)
      : isArticle
        ? Boolean(articleId)
        : isProjectDoc
          ? Boolean(projectItemId)
          : Boolean(contentId));

  return (
    <div className="space-y-3">
      {(path || title || date || tags.length > 0) && (
        <div className="space-y-1.5">
          {path ? (
            <div className="text-ink-3 text-tau-sm flex items-center gap-1.5">
              <FolderGit2 size={13} aria-hidden className="shrink-0" />
              <span className="truncate">{path}</span>
            </div>
          ) : null}
          {(isArticle || isProjectDoc) && title ? (
            <div className="text-ink-1 text-tau-body font-semibold break-words">{title}</div>
          ) : null}
          {(date || tags.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {date ? (
                <span className="text-ink-2 text-tau-sm inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
                  <Calendar size={12} aria-hidden />
                  {date}
                </span>
              ) : null}
              {tags.map(tag => {
                const tone = tagToneVars(tag);
                return (
                  <span
                    key={tag}
                    className="text-tau-micro inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-semibold"
                    style={{ background: tone.soft, color: tone.color }}
                  >
                    <span
                      className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
                      style={{ background: tone.color }}
                      aria-hidden
                    />
                    {tag}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
      {markdown.trim() ? (
        <div
          data-allow-touchmove="true"
          className={cn(GROUP, "bg-surface text-ink-1 max-h-[42vh] overflow-y-auto px-3.5 py-3")}
        >
          <MarkdownRenderer content={markdown} isDark={host.isDark} />
        </div>
      ) : (
        <Empty>{t("detail.noContent")}</Empty>
      )}
      {openable ? (
        <button
          type="button"
          onClick={() =>
            void (async () => {
              try {
                if (!(await note.refresh())) return;
              } catch (error) {
                toast.error(error instanceof Error ? error.message : t("note.loadFailed"));
                return;
              }
              props.close();
              if (isCard && cardId) {
                getNavigator().push("contentDetail", { cardId });
              } else if (isArticle && articleId) {
                getNavigator().push("articleEditor", { articleId });
              } else if (isProjectDoc && projectItemId) {
                getNavigator().push("projectDocEditor", { itemId: projectItemId, projectTitle });
              } else if (contentId) {
                getNavigator().push("contentDetail", {
                  contentId,
                  fromDiary: true,
                  ...(date ? { diaryDate: { mode: "daily" as const, baseDate: date } } : {}),
                });
              }
            })()
          }
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80"
        >
          {t(
            isCard
              ? "detail.openCard"
              : isArticle
                ? "detail.openArticle"
                : isProjectDoc
                  ? "detail.openProjectDoc"
                  : "detail.openDiary"
          )}
        </button>
      ) : null}
    </div>
  );
}

function PomodoroQueryBody(props: { output: Data }) {
  const { t, locale } = useToolsI18n();
  const { output } = props;
  const today = output.today as Data | undefined;
  const total = output.total as Data | undefined;
  const summary = output.summary as Data | undefined;
  const active = output.activeSession as Data | null | undefined;
  const presets = list(output.presets ?? output.activePresets);
  const sessions = list(output.sessions);

  const statCard = (label: string, data: Data) => {
    const focusMs = num(data.focusMs) ?? 0;
    const count = num(data.count) ?? 0;
    return (
      <div className={cn(GROUP, "bg-surface px-3.5 py-3")}>
        <div className="text-tau-sm text-ink-3">{label}</div>
        <div className="text-ink-1 mt-1 text-[20px] font-bold tabular-nums">
          {formatFocusDuration(focusMs)}
        </div>
        <div className="text-tau-sm text-ink-3 mt-0.5 tabular-nums">
          {t("pomodoro.sessionCount", { count, number: formatCount(count, locale) })}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {(today || total) && (
        <div className={cn("grid gap-2.5", today && total ? "grid-cols-2" : "grid-cols-1")}>
          {today ? statCard(t("pomodoro.todayFocus"), today) : null}
          {total ? statCard(t("pomodoro.totalFocus"), total) : null}
        </div>
      )}
      {summary ? statCard(t("pomodoro.scopeByTodo"), summary) : null}

      {active ? (
        <FieldList
          fields={[
            {
              id: "preset",
              label: t("field.preset"),
              value: str(output.activePresetName) ?? `#${num(active.presetId) ?? ""}`,
            },
            {
              id: "status",
              label: t("field.status"),
              value: t(
                active.status === "paused"
                  ? "pomodoro.paused"
                  : active.status === "running"
                    ? "pomodoro.running"
                    : "pomodoro.idle"
              ),
            },
            ...(str(active.boundTitle)
              ? [{ id: "bind", label: t("field.bind"), value: str(active.boundTitle) }]
              : []),
          ]}
        />
      ) : null}

      {presets.length > 0 ? (
        <div>
          <SectionLabel>{t("pomodoro.scopePresets")}</SectionLabel>
          <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
            {presets.map((preset, idx) => {
              const mode = str(preset.mode);
              const mins = num(preset.durationMin);
              return (
                <div key={num(preset.id) ?? idx} className={cn(ROW, "min-h-11 py-2")}>
                  <Timer size={15} aria-hidden className="text-accent-text shrink-0" />
                  <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate font-medium">
                    {str(preset.name) || `#${num(preset.id) ?? ""}`}
                  </span>
                  <span className="text-tau-sm text-ink-3 shrink-0 tabular-nums">
                    {mode === "countup"
                      ? t("pomodoro.modeCountup")
                      : mins
                        ? t("pomodoro.durationMin", { min: mins })
                        : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : str(output.scope) === "presets" ? (
        <Empty>{t("pomodoro.noPresets")}</Empty>
      ) : null}

      {sessions.length > 0 ? (
        <div>
          <SectionLabel>{t("pomodoro.scopeSessions")}</SectionLabel>
          <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
            {sessions.slice(0, 20).map((session, idx) => {
              const focusMs = num(session.focusMs) ?? 0;
              const startTime = num(session.startTime);
              const dateText = startTime
                ? new Date(startTime).toLocaleDateString(locale, {
                    month: "numeric",
                    day: "numeric",
                  })
                : "";
              return (
                <div key={num(session.id) ?? idx} className={cn(ROW, "min-h-11 py-2")}>
                  <span className="text-tau-body text-ink-1 min-w-0 flex-1 truncate">
                    {str(session.boundTitle) || `#${num(session.presetId) ?? ""}`}
                  </span>
                  <span className="text-tau-sm text-ink-2 shrink-0 font-semibold tabular-nums">
                    {formatFocusDuration(focusMs)}
                  </span>
                  {dateText ? (
                    <span className="text-tau-sm text-ink-3 shrink-0 tabular-nums">{dateText}</span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : str(output.scope) === "sessions" ? (
        <Empty>{t("pomodoro.noSessions")}</Empty>
      ) : null}
    </div>
  );
}

function ContextBody(props: { output: Data; close(): void }) {
  const { t } = useToolsI18n();
  const host = useChatToolHost();
  const page = props.output.page as Data | null | undefined;
  const previous = props.output.previousPage as Data | null | undefined;
  const content = props.output.contentChat as Data | null | undefined;
  const pomodoro = props.output.activePomodoro as Data | null | undefined;
  const db = str(props.output.databaseName);

  const entityId = num(content?.entityId);
  const entityType = str(content?.entityType) ?? "";
  const entityTitle = str(content?.title);
  const canOpenEntity = entityId !== undefined && canResolveChatReference(entityType);

  const fields = [
    ...(str(page?.label) ? [{ id: "page", label: t("field.page"), value: str(page?.label) }] : []),
    ...(str(previous?.label)
      ? [{ id: "prev", label: t("field.previousPage"), value: str(previous?.label) }]
      : []),
    ...(entityTitle
      ? [
          {
            id: "note",
            label: t("field.sourceNote"),
            value: canOpenEntity ? (
              <button
                type="button"
                onClick={() => {
                  props.close();
                  host.openReference(entityId, entityType, entityTitle);
                }}
                className="text-accent-text inline-flex items-center gap-1 font-medium"
              >
                <span className="truncate">{entityTitle}</span>
                <ChevronRight size={14} aria-hidden />
              </button>
            ) : (
              entityTitle
            ),
          },
        ]
      : []),
    ...(str(pomodoro?.presetName)
      ? [{ id: "pomo", label: t("field.pomodoro"), value: str(pomodoro?.presetName) }]
      : []),
    ...(db ? [{ id: "db", label: t("field.database"), value: db }] : []),
  ];

  if (!fields.length) return null;
  return <FieldList fields={fields} />;
}

function AppInfoBody(props: { output: Data }) {
  const { t } = useToolsI18n();
  const version = str(props.output.appVersion);
  const platform = str(props.output.platform);
  const locale = str(props.output.locale) ?? str(props.output.language);
  const db = str(props.output.databaseName);
  const fields = [
    ...(version ? [{ id: "ver", label: t("field.version"), value: `v${version}` }] : []),
    ...(platform ? [{ id: "platform", label: t("field.platform"), value: platform }] : []),
    ...(locale ? [{ id: "locale", label: t("field.locale"), value: locale }] : []),
    ...(db ? [{ id: "db", label: t("field.database"), value: db }] : []),
  ];
  if (!fields.length) return null;
  return <FieldList fields={fields} />;
}

/** 工具的专门展示（有没有由 results.ts 的 hasDetailBody 判断） */
export function DetailBody(props: {
  execution: ToolCallExecutionState;
  input: Data;
  output: Data;
  close(): void;
}) {
  const { execution, input, output, close } = props;
  switch (execution.toolName) {
    case "search_knowledge":
      return <SearchBody output={output} close={close} />;
    case "get_content_markdown":
      return <MarkdownBody output={output} close={close} />;
    case "sql_query":
      return <SqlBody input={input} output={output} />;
    case "query_diary":
      return <DiaryListBody output={output} close={close} />;
    case "pomodoro_query":
      return <PomodoroQueryBody output={output} />;
    case "get_current_context":
      return <ContextBody output={output} close={close} />;
    case "get_app_info":
      return <AppInfoBody output={output} />;
    case "create_card":
    case "create_diary_moment":
    case "create_article":
    case "create_project_document":
      return (
        <NoteWriteDetailBody
          toolName={execution.toolName}
          input={input}
          output={output}
          close={close}
        />
      );
    case "query_todos":
      return <TodoListBody output={output} close={close} />;
    case "query_calendar_events":
      return <EventListBody output={output} close={close} />;
    case "generate_image":
    case "edit_image": {
      const payload = parseImagePayload(execution);
      return payload ? <ImageGrid payload={payload} /> : null;
    }
    case "resolve_entity_content_id":
      return <ResolveEntityContentBody output={output} close={close} />;
    case "find_content_ranges":
      return <FindContentRangesBody output={output} close={close} />;
    case "apply_content_edit_operations":
      return (
        <ContentEditDetailBody
          output={output}
          metadata={execution.metadata as Record<string, unknown> | undefined}
          close={close}
        />
      );
    case "query_task_directories":
      return <TaskDirectoriesBody output={output} />;
    case "get_task_object":
      return <TaskObjectDetailBody output={output} close={close} />;
    case "query_todo_occurrence_states":
      return <TodoOccurrenceStatesBody output={output} />;
    case "query_task_operations":
      return <TaskOperationsBody output={output} />;
    case "http_fetch":
      return <HttpFetchDetailBody output={output} />;
    case "read_image":
      return <ReadImageDetailBody execution={execution} output={output} />;
    default:
      return <WriteBody output={output} />;
  }
}
