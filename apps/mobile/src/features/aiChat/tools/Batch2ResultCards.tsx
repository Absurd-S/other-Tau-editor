// 第二批结果卡组件：正文 Diff 改写结果卡（含查看 Diff 与冲突校验撤销）、待办/日程补全结果卡、非视觉模型友好降级卡。

import { useState } from "react";
import {
  ChevronRight,
  CircleCheck,
  Eye,
  FileDiff,
  FolderPlus,
  Link2,
  ListTodo,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Undo2,
  Unlink2,
} from "lucide-react";
import { cn } from "@tau/ui";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { toast } from "../../../components/toast";
import { getNavigator } from "../../../router";
import {
  getContentEditCheckpoint,
  undoContentEdit,
  type ContentEditDiffSegment,
  type ContentEditHunk,
} from "../../../services/aiChat/contentEditEngine";
import { taskOperationSummary } from "../../../services/aiChat/taskLabels";
import { useConversationI18n } from "../conversation.i18n";
import { FALLBACK_REFERENCE_KIND, referenceKindOf } from "../referenceKinds";
import { useToolsI18n } from "../tools.i18n";
import { useChatToolHost } from "./context";
import { taskNoteTarget, taskRecurrence } from "./taskPresentation";
import { formatCount, num, str } from "./format";
import { ContentDiffFullSheet, type ContentDiffPreviewData } from "./Batch2ApprovalViews";
import { DIVIDED, GROUP } from "./results";

type Data = Record<string, unknown>;

export function ContentEditResultCard(props: { output: Data; metadata?: Record<string, unknown> }) {
  const { t, locale } = useToolsI18n();
  const toolHost = useChatToolHost();
  const { output, metadata } = props;
  const metaEdit = (metadata?.contentEdit as Data | undefined) ?? {};
  const contentId = num(output.contentId) ?? num(metaEdit.contentId) ?? 0;
  const entity = (output.entity ?? metaEdit.entity) as
    | { type?: string; id?: number; title?: string }
    | undefined;
  const undoToken = str(output.undoToken) ?? str(metaEdit.undoToken);
  const checkpoint = undoToken ? getContentEditCheckpoint(undoToken) : undefined;
  const hunks = (
    Array.isArray(metaEdit.hunks)
      ? metaEdit.hunks
      : Array.isArray(output.hunks)
        ? output.hunks
        : (checkpoint?.hunks ?? [])
  ) as ContentEditHunk[];
  const fullSegments = (
    Array.isArray(metaEdit.fullSegments) ? metaEdit.fullSegments : (checkpoint?.fullSegments ?? [])
  ) as ContentEditDiffSegment[];
  const addedChars = num(output.addedChars) ?? num(metaEdit.addedChars) ?? 0;
  const removedChars = num(output.removedChars) ?? num(metaEdit.removedChars) ?? 0;
  const title = entity?.title?.trim() || `#${contentId}`;
  const summary = str(output.summary)?.trim();
  const kind = referenceKindOf(entity?.type ?? "") ?? FALLBACK_REFERENCE_KIND;

  const [undone, setUndone] = useState(Boolean(checkpoint?.undone));
  const [undoing, setUndoing] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);

  const openEntity = () => {
    if (!entity?.type || !entity.id) return;
    toolHost.openReference(entity.id, entity.type, title);
  };

  const runUndo = async (force = false) => {
    if (!undoToken || undoing) return;
    setUndoing(true);
    try {
      const res = await undoContentEdit(undoToken, force);
      if (res.ok) {
        setUndone(true);
        setConflictMsg(null);
        toast.success(t("diff.undone"));
      } else if (res.conflict) {
        setConflictMsg(res.message);
      } else {
        toast.error(res.message || t("diff.undoFailed"));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("diff.undoFailed"));
    } finally {
      setUndoing(false);
    }
  };

  const diffData: ContentDiffPreviewData = {
    contentId,
    title,
    entityType: entity?.type,
    hunks,
    fullSegments,
    addedChars,
    removedChars,
    baseHashDrifted: false,
    changeRatio: 0,
  };

  return (
    <>
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          {undone ? (
            <Undo2 size={15} aria-hidden className="text-ink-3" />
          ) : (
            <CircleCheck size={15} aria-hidden className="text-ok" />
          )}
          <span className="flex-1">
            {t(undone ? "done.editContentUndone" : "done.editContent")}
          </span>
          {entity?.id ? (
            <button
              type="button"
              onClick={openEntity}
              className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
            >
              {t("action.view")}
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : null}
        </div>

        <div className="mt-2 flex items-start gap-2.5">
          <span
            className={cn(
              "mt-0.5 grid size-6 shrink-0 place-items-center rounded-[8px]",
              undone ? "bg-page text-ink-3" : "bg-info-soft text-info"
            )}
          >
            <FileDiff size={14} aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                "text-tau-body leading-[1.4] font-semibold break-words",
                undone ? "text-ink-3" : "text-ink-1"
              )}
            >
              {title}
            </div>
            {summary && !undone ? (
              <div className="text-ink-2 text-tau-sm mt-1 line-clamp-2 leading-[1.5]">
                {summary}
              </div>
            ) : null}
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {undone ? (
                <span className="bg-page text-ink-3 text-tau-micro rounded-full px-2 py-0.5 font-medium">
                  {t("diff.undone")}
                </span>
              ) : (
                <>
                  <span className="bg-ok-soft text-ok text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                    {t("count.hunks", {
                      count: hunks.length,
                      number: formatCount(hunks.length, locale),
                    })}
                  </span>
                  <span className="bg-page text-ink-2 text-tau-micro rounded-full px-2 py-0.5 font-mono font-medium">
                    +{addedChars} / -{removedChars}
                  </span>
                </>
              )}
              {entity?.type ? (
                <span className={cn("text-tau-micro font-medium", kind.text)}>
                  {title === `#${contentId}` ? entity.type : ""}
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {!undone && (hunks.length > 0 || (undoToken && checkpoint)) ? (
          <div className="border-line-1 mt-2.5 flex items-center gap-2 border-t pt-2">
            {hunks.length > 0 ? (
              <button
                type="button"
                onClick={() => setDiffOpen(true)}
                className="text-ink-2 text-tau-sm inline-flex h-8 items-center gap-1 rounded-[10px] px-2.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)] active:opacity-70"
              >
                <Eye size={13} aria-hidden />
                {t("diff.viewDiff")}
              </button>
            ) : null}
            {undoToken && checkpoint ? (
              <button
                type="button"
                disabled={undoing}
                onClick={() => void runUndo(false)}
                className="text-danger text-tau-sm ml-auto inline-flex h-8 items-center gap-1 rounded-[10px] px-2 font-medium active:opacity-70 disabled:opacity-50"
              >
                <Undo2 size={13} aria-hidden />
                {t("diff.undo")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <ContentDiffFullSheet open={diffOpen} data={diffData} onClose={() => setDiffOpen(false)} />

      <MobileConfirmDialog
        open={Boolean(conflictMsg)}
        title={t("diff.undoConflictTitle")}
        description={conflictMsg ?? undefined}
        confirmText={t("diff.undoForce")}
        danger
        onCancel={() => setConflictMsg(null)}
        onConfirm={() => void runUndo(true)}
      />
    </>
  );
}

export function Batch2TaskResultCard(props: { toolName: string; output: Data; before?: Data }) {
  const context = useToolsI18n();
  const { t } = context;
  const { t: referenceT } = useConversationI18n();
  const toolHost = useChatToolHost();
  const { toolName, output, before } = props;

  if (toolName === "manage_task_relation") {
    const action = str(output.action);
    if (action === "attach_note" || action === "detach_note") {
      const todo = (output.todo as Data | undefined) ?? {};
      const note = (output.note as Data | undefined) ?? {};
      const todoId = num(todo.id);
      const todoTitle = str(todo.title) || t("detail.untitledTodo");
      const target = taskNoteTarget(note, toolHost);
      const noteTitle = target.title || (note.contentId ? "#" + note.contentId : "");
      const noteKind = referenceKindOf(target.type ?? "") ?? FALLBACK_REFERENCE_KIND;
      const NoteIcon = noteKind.icon;
      const removing = action === "detach_note";
      return (
        <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3">
          <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
            {removing ? (
              <Unlink2 size={15} aria-hidden className="text-ink-3" />
            ) : (
              <CircleCheck size={15} aria-hidden className="text-ok" />
            )}
            <span className="flex-1">{t(removing ? "done.detachNote" : "done.attachNote")}</span>
          </div>
          <div className={cn(GROUP, DIVIDED, "mt-2 overflow-hidden")}>
            <button
              type="button"
              disabled={!todoId}
              onClick={() => todoId && getNavigator().push("todoDetail", { todoId })}
              className="active:bg-surface-hover flex w-full items-center gap-2.5 px-3 py-2.5 text-left"
            >
              <ListTodo size={15} aria-hidden className="text-accent-text shrink-0" />
              <span className="text-ink-1 text-tau-body min-w-0 flex-1 truncate font-medium">
                {todoTitle}
              </span>
              <span className="text-ink-3 text-tau-micro shrink-0">{t("task.dirList")}</span>
              {todoId ? (
                <ChevronRight size={14} aria-hidden className="text-ink-3 shrink-0" />
              ) : null}
            </button>
            {noteTitle ? (
              <button
                type="button"
                disabled={!target.open}
                onClick={target.open}
                className="active:bg-surface-hover flex w-full items-center gap-2.5 px-3 py-2.5 text-left"
              >
                <NoteIcon size={15} aria-hidden className={cn("shrink-0", noteKind.text)} />
                <span className="text-ink-1 text-tau-body min-w-0 flex-1 truncate font-medium">
                  {noteTitle}
                </span>
                <span className="text-ink-3 text-tau-micro shrink-0">
                  {referenceT(noteKind.labelKey)}
                </span>
                {target.open ? (
                  <ChevronRight size={14} aria-hidden className="text-ink-3 shrink-0" />
                ) : null}
              </button>
            ) : null}
          </div>
        </div>
      );
    }

    const convertedItem = output.item as Data | undefined;
    const unlinkedEvent = output.event as Data | undefined;
    const isConvert = action === "convert_event_to_todo";
    const targetId = isConvert
      ? Number(str(convertedItem?.taskRef))
      : Number(str(unlinkedEvent?.eventId));
    const title = isConvert
      ? str(convertedItem?.title) || t("detail.untitledTodo")
      : str(unlinkedEvent?.title) || t("detail.untitledEvent");
    return (
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          <CircleCheck size={15} aria-hidden className="text-ok" />
          <span className="flex-1">
            {t(isConvert ? "done.convertEventToTodo" : "done.unlinkSchedule")}
          </span>
          {Number.isSafeInteger(targetId) && targetId > 0 ? (
            <button
              type="button"
              onClick={() =>
                getNavigator().push(
                  isConvert ? "todoDetail" : "calendarEventDetail",
                  isConvert ? { todoId: targetId } : { eventId: targetId }
                )
              }
              className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
            >
              {t("action.view")}
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex items-start gap-2.5">
          <Link2 size={16} aria-hidden className="text-accent-text mt-1 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-tau-body font-semibold break-words">{title}</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {str(convertedItem?.group) ? (
                <span className="bg-page text-ink-2 text-tau-micro rounded-full px-2 py-0.5 font-medium">
                  {str(convertedItem?.group)}
                </span>
              ) : null}
              {str(unlinkedEvent?.calendar) ? (
                <span className="bg-page text-ink-2 text-tau-micro rounded-full px-2 py-0.5 font-medium">
                  {str(unlinkedEvent?.calendar)}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (toolName === "manage_task_directory") {
    const kind = str(output.kind);
    const action = str(output.action);
    const isCal = kind === "calendar";
    const gone = action === "delete";
    const dir = (output.directory as Data | undefined) ?? {};
    const title = str(dir.title) || str(dir.id) || "";
    const doneKey =
      action === "create"
        ? isCal
          ? "done.dirCreateCal"
          : "done.dirCreateList"
        : action === "update"
          ? isCal
            ? "done.dirUpdateCal"
            : "done.dirUpdateList"
          : action === "archive"
            ? dir.archived === false
              ? isCal
                ? "done.dirRestoreCal"
                : "done.dirRestoreList"
              : isCal
                ? "done.dirArchiveCal"
                : "done.dirArchiveList"
            : isCal
              ? "done.dirDeleteCal"
              : "done.dirDeleteList";
    const dirColor = str(dir.color);
    return (
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          {gone ? (
            <Trash2 size={15} aria-hidden className="text-danger" />
          ) : (
            <CircleCheck size={15} aria-hidden className="text-ok" />
          )}
          <span className="flex-1">{t(doneKey)}</span>
          {!gone ? (
            <button
              type="button"
              onClick={() => getNavigator().push(isCal ? "calendarHome" : "todo", {})}
              className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
            >
              {t("action.view")}
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex items-start gap-2.5">
          <FolderPlus
            size={16}
            aria-hidden
            className={cn("mt-1 shrink-0", gone ? "text-ink-3" : "text-accent-text")}
          />
          <div className="min-w-0 flex-1">
            {str(before?.title) && str(before?.title) !== title ? (
              <div className="text-ink-3 text-tau-sm line-through">{str(before?.title)}</div>
            ) : null}
            <div
              className={cn(
                "text-tau-body flex items-center gap-1.5 font-semibold break-words",
                gone ? "text-ink-3 line-through" : "text-ink-1"
              )}
            >
              {dirColor ? (
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: dirColor }}
                />
              ) : null}
              <span className="min-w-0 break-words">{title}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              <span className="bg-page text-ink-2 text-tau-micro rounded-full px-2 py-0.5 font-medium">
                {t(isCal ? "task.dirCalendar" : "task.dirList")}
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (toolName === "set_todo_recurrence" || toolName === "update_todo_occurrence") {
    const todoId = Number(str(output.taskRef));
    const title = str(output.title) || t("detail.untitledTodo");
    const isRecurrence = toolName === "set_todo_recurrence";
    const stopped = output.stopped === true;
    const summary = isRecurrence
      ? taskRecurrence(output, context)
      : [str(output.occurrenceDate), str((output.state as Data | undefined)?.scheduledAt)]
          .filter(Boolean)
          .join(" → ");
    return (
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          <CircleCheck size={15} aria-hidden className="text-ok" />
          <span className="flex-1">
            {t(
              isRecurrence
                ? stopped
                  ? "done.stopRecurrence"
                  : "done.setRecurrence"
                : "done.occurrenceUpdated"
            )}
          </span>
          {Number.isSafeInteger(todoId) && todoId > 0 ? (
            <button
              type="button"
              onClick={() => getNavigator().push("todoDetail", { todoId })}
              className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
            >
              {t("action.view")}
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex items-start gap-2.5">
          <Repeat size={16} aria-hidden className="text-accent-text mt-1 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-tau-body font-semibold break-words">{title}</div>
            {summary ? (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <span className="bg-accent-soft text-accent-text text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                  {summary}
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (toolName === "undo_task_operation") {
    const title = str(output.title) || str(output.operationId) || "";
    const restoredKind = str(output.restoredKind);
    const action = taskOperationSummary({ toolName: output.toolName, kind: restoredKind }, context);
    const restoredSummary =
      output.deleted === true
        ? t("task.removed")
        : action
          ? t("task.undoneAction", { action })
          : undefined;
    const entityId = Number(output.entityId);
    const canView =
      (restoredKind === "todo" || restoredKind === "recurrence" || restoredKind === "event") &&
      Number.isSafeInteger(entityId) &&
      entityId > 0
        ? true
        : restoredKind === "todo-list" || restoredKind === "calendar";
    const openRestored = () => {
      if (restoredKind === "todo" || restoredKind === "recurrence") {
        getNavigator().push("todoDetail", { todoId: entityId });
      } else if (restoredKind === "event") {
        getNavigator().push("calendarEventDetail", { eventId: entityId });
      } else if (restoredKind === "todo-list") {
        getNavigator().push("todo", {});
      } else if (restoredKind === "calendar") {
        getNavigator().push("calendarHome", {});
      }
    };
    return (
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          <CircleCheck size={15} aria-hidden className="text-ok" />
          <span className="flex-1">{t("done.undoTaskOp")}</span>
          {canView && output.deleted !== true ? (
            <button
              type="button"
              onClick={openRestored}
              className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
            >
              {t("action.view")}
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex items-start gap-2.5">
          <RotateCcw size={16} aria-hidden className="text-ok mt-1 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-tau-body font-semibold break-words">{title}</div>
            {restoredSummary ? (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <span className="bg-ok-soft text-ok text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                  {restoredSummary}
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  return null;
}

/** 当前模型不支持视觉输入时的友好降级提示卡 */
export function VisionFallbackCard(props: { modelName: string }) {
  const { t } = useToolsI18n();
  const toolHost = useChatToolHost();
  return (
    <div className="bg-surface my-1.5 rounded-[16px] px-3.5 py-3 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-warn)_42%,transparent)]">
      <div className="text-ink-1 text-tau-meta flex items-center gap-1.5 font-semibold">
        <TriangleAlert size={16} aria-hidden className="text-warn shrink-0" />
        <span>{t("vision.noVisionTitle")}</span>
      </div>
      <p className="text-ink-2 text-tau-sm mt-1.5 mb-2.5 leading-relaxed">
        {t("vision.noVisionDesc", { model: props.modelName })}
      </p>
      <button
        type="button"
        onClick={() => toolHost.openModelPicker?.()}
        className="bg-accent-soft text-accent-text text-tau-sm inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1.5 font-semibold active:opacity-80"
      >
        <SlidersHorizontal size={13} aria-hidden />
        {t("vision.switchModel")}
      </button>
    </div>
  );
}
