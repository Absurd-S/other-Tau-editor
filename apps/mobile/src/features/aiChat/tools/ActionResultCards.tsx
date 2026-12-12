// 工具动作结果卡：实时番茄卡、打开页面入口卡、双链结果卡与实体元数据变更卡。

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  ArrowRight,
  ArrowRightLeft,
  ChevronRight,
  CircleCheck,
  ExternalLink,
  FileText,
  FolderGit2,
  FolderPlus,
  Link2,
  Maximize2,
  NotebookPen,
  Pause,
  Pin,
  Play,
  StickyNote,
  Tag,
  Timer,
  Trash2,
  Unlink2,
} from "lucide-react";
import { cn } from "@tau/ui";
import { useQueryClient } from "@tanstack/react-query";
import type { PomodoroSession } from "../../../types";
import * as tauri from "../../../services/tauri";
import { activeDatabase } from "../../../services/database-runtime";
import { captureContentWriteContext } from "../../../services/content-write-context";
import { toast } from "../../../components/toast";
import { getNavigator } from "../../../router";
import {
  invalidatePomodoroQueries,
  usePomodoroActiveSession,
  usePomodoroPresets,
} from "../../pomodoro/queries";
import {
  computeElapsedMs,
  computeRemainMs,
  formatClock,
  formatFocusDuration,
} from "../../pomodoro/timer";
import { syncPomodoroLive } from "../../reminders/pomodoroLive";
import { useConversationI18n } from "../conversation.i18n";
import { useToolsI18n } from "../tools.i18n";
import { canResolveChatReference } from "../references";
import { FALLBACK_REFERENCE_KIND, referenceKindOf } from "../referenceKinds";
import { useChatToolHost } from "./context";
import { formatCount, num, str } from "./format";
import { Chip } from "./parts";
import { DIVIDED, GROUP } from "./results";

type Data = Record<string, unknown>;

function ReceiptShell(props: {
  done: string;
  danger?: boolean;
  onView?: () => void;
  mark: ReactNode;
  title: string;
  gone?: boolean;
  oldTitle?: string;
  chips?: ReactNode;
}) {
  const { t } = useToolsI18n();
  return (
    <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
      <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
        {props.danger ? (
          <Trash2 size={15} aria-hidden className="text-danger" />
        ) : (
          <CircleCheck size={15} aria-hidden className="text-ok" />
        )}
        <span className="flex-1">{props.done}</span>
        {props.onView ? (
          <button
            type="button"
            onClick={props.onView}
            className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
          >
            {t("action.view")}
            <ChevronRight size={14} aria-hidden />
          </button>
        ) : null}
      </div>
      <div className="mt-2 flex items-start gap-2.5">
        <span className="mt-[3px] flex shrink-0">{props.mark}</span>
        <div className="min-w-0 flex-1">
          {props.oldTitle ? (
            <div className="text-tau-sm text-ink-3 truncate line-through">{props.oldTitle}</div>
          ) : null}
          <div
            className={cn(
              "text-tau-body leading-[1.45] break-words",
              props.gone ? "text-ink-3 font-medium line-through" : "text-ink-1 font-semibold"
            )}
          >
            {props.title}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
            {props.chips}
          </div>
        </div>
      </div>
    </div>
  );
}

function TagDiffChips(props: { before?: string[]; after: string[] }) {
  const { t } = useToolsI18n();
  const before = props.before ?? [];
  const beforeSet = new Set(before);
  const afterSet = new Set(props.after);
  const removed = before.filter(tag => !afterSet.has(tag));
  if (removed.length === 0 && props.after.length === 0) {
    return <Chip>{t("field.noTags")}</Chip>;
  }
  return (
    <>
      {removed.map(tag => (
        <Chip key={`old-${tag}`} old>
          #{tag}
        </Chip>
      ))}
      {props.after.map(tag => (
        <Chip key={`new-${tag}`} changed={props.before !== undefined && !beforeSet.has(tag)}>
          #{tag}
        </Chip>
      ))}
    </>
  );
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

const pendingSettlements = new Map<string, Promise<PomodoroSession | null>>();

function settleDueSession(session: PomodoroSession, database: string) {
  const key = `${database}:${session.id}`;
  const pending = pendingSettlements.get(key);
  if (pending) return pending;
  const task = (async () => {
    const context = await captureContentWriteContext(database);
    let completed: PomodoroSession | null = null;
    if (session.cycle) {
      await tauri.pomodoroGetActiveSession(context);
    } else {
      completed = await tauri.pomodoroStopSession(true, context, session.id);
    }
    invalidatePomodoroQueries();
    void syncPomodoroLive().catch(() => undefined);
    return completed;
  })().finally(() => pendingSettlements.delete(key));
  pendingSettlements.set(key, task);
  return task;
}

/** 番茄专注结果卡：目标会话仍在进行时实时倒计时并可内联暂停/继续、进入沉浸专注；结束后自然降级为静态回执 */
export function PomodoroResultCard(props: { output: Data }) {
  const { t } = useToolsI18n();
  const client = useQueryClient();
  const database = activeDatabase();
  const { output } = props;
  const action = str(output.action) ?? "";
  const outputSession = output.session as Data | null | undefined;
  const outputSessionId = num(outputSession?.id);
  const outputCycle = outputSession?.cycle as Data | undefined;
  const cycleId = num(outputCycle?.cycleId);
  const outputPreset = output.preset as Data | undefined;

  const isTimerAction =
    action === "start" ||
    action === "pause" ||
    action === "resume" ||
    action === "skip_break" ||
    action === "advance" ||
    action === "bind";

  const activeQuery = usePomodoroActiveSession(isTimerAction && Boolean(outputSessionId));
  const presetsQuery = usePomodoroPresets(isTimerAction);
  const active = activeQuery.data ?? null;
  const isLive =
    isTimerAction &&
    Boolean(outputSessionId) &&
    active !== null &&
    (active.id === outputSessionId ||
      (cycleId !== undefined && active.cycle?.cycleId === cycleId)) &&
    (active.status === "running" || active.status === "paused");

  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const settledRef = useRef<number | null>(null);
  const settlingRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  const identity = `${database}:${outputSessionId}`;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const [failedSettlement, setFailedSettlement] = useState<number | null>(null);
  const [completedSession, setCompletedSession] = useState<PomodoroSession | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    settledRef.current = null;
    setFailedSettlement(null);
    setCompletedSession(null);
  }, [identity]);

  useEffect(() => {
    if (!isLive || active?.status !== "running") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isLive, active?.status]);

  const liveRemain = isLive && active ? computeRemainMs(active, now) : null;
  useEffect(() => {
    if (!isLive || !active || active.status !== "running" || active.cycle?.waiting) return;
    if (liveRemain !== 0) return;
    const key = `${identity}:${active.id}`;
    if (
      settledRef.current === active.id ||
      settlingRef.current === key ||
      failedSettlement === active.id
    )
      return;
    settlingRef.current = key;
    const isCurrent = () => mountedRef.current && identityRef.current === identity;
    void settleDueSession(active, database)
      .then(completed => {
        if (!isCurrent()) return;
        settledRef.current = active.id;
        if (completed) setCompletedSession(completed);
      })
      .catch(error => {
        if (!isCurrent()) return;
        setFailedSettlement(active.id);
        // 其他卡片或原生提醒可能已结束此会话，重新读取权威状态即可。
        if (!/POMODORO_(SESSION_CHANGED|NO_ACTIVE)/.test(String(error))) {
          toast.error(error instanceof Error ? error.message : t("pomodoro.actionFailed"));
        }
        void client.invalidateQueries({ queryKey: ["pomodoro", "active"] });
      })
      .finally(() => {
        if (settlingRef.current === key) settlingRef.current = null;
      });
  }, [isLive, active, liveRemain, database, client, t, identity, failedSettlement]);

  if (isLive && active) {
    const presetName =
      str(output.presetName) ??
      presetsQuery.data?.find(item => item.id === active.presetId)?.name ??
      `#${active.presetId}`;
    const remain = liveRemain;
    const elapsed = computeElapsedMs(active, now);
    const clock = formatClock(remain ?? elapsed);
    const isPaused = active.status === "paused";
    const cycle = active.cycle;

    const togglePause = async () => {
      if (busy) return;
      setBusy(true);
      try {
        const context = await captureContentWriteContext(database);
        if (isPaused) await tauri.pomodoroResumeSession(context, active.id);
        else await tauri.pomodoroPauseSession(context, active.id);
        invalidatePomodoroQueries();
        void syncPomodoroLive().catch(() => undefined);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t("pomodoro.actionFailed"));
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          <Timer size={15} aria-hidden className={isPaused ? "text-warn" : "text-accent-text"} />
          <span className="flex-1 font-medium">
            {t(isPaused ? "done.pomodoroPaused" : "done.pomodoroRunning")}
          </span>
          <span className="text-tau-micro bg-accent-soft text-accent-text rounded-full px-2 py-0.5 font-semibold">
            {t(isPaused ? "pomodoro.paused" : "pomodoro.running")}
          </span>
        </div>

        <div className="mt-2.5 flex items-baseline justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-tau-body truncate font-semibold">{presetName}</div>
            {(active.boundTitle || (cycle && cycle.rounds > 1)) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {cycle && cycle.rounds > 1 ? (
                  <Chip>
                    {t("pomodoro.roundProgress", { round: cycle.round, rounds: cycle.rounds })}
                  </Chip>
                ) : null}
                {active.boundTitle ? <Chip>{active.boundTitle}</Chip> : null}
              </div>
            )}
          </div>
          <div className="text-ink-1 shrink-0 font-mono text-[26px] leading-none font-bold tracking-tight tabular-nums">
            {clock}
          </div>
        </div>

        {failedSettlement === active.id ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => setFailedSettlement(null)}
            className="text-accent-text text-tau-sm mt-3 font-semibold disabled:opacity-50"
          >
            {t("pomodoro.retryCompletion")}
          </button>
        ) : null}
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void togglePause()}
            className="text-ink-1 text-tau-sm inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-[12px] font-semibold shadow-[inset_0_0_0_1px_var(--tau-line-2)] active:opacity-75 disabled:opacity-50"
          >
            {isPaused ? <Play size={13} fill="currentColor" /> : <Pause size={13} />}
            {t(isPaused ? "pomodoro.resume" : "pomodoro.pause")}
          </button>
          <button
            type="button"
            onClick={() => getNavigator().push("pomodoroFocus")}
            className="bg-accent text-ink-inverse text-tau-sm inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-[12px] font-semibold active:opacity-85"
          >
            <Maximize2 size={13} />
            {t("pomodoro.enterFocus")}
          </button>
        </div>
      </div>
    );
  }

  // 预设类或已结束的计时会话：静态回执卡
  const presetName =
    str(output.presetName) ?? str(outputPreset?.name) ?? t("tool.pomodoro_control");
  const danger = action === "delete_preset";
  const doneKey =
    action === "stop" || (isTimerAction && !isLive)
      ? "done.pomodoroStopped"
      : action === "create_preset"
        ? "done.pomodoroPresetCreated"
        : action === "update_preset"
          ? "done.pomodoroPresetUpdated"
          : action === "archive_preset"
            ? output.archived === false
              ? "done.pomodoroPresetRestored"
              : "done.pomodoroPresetArchived"
            : action === "delete_preset"
              ? "done.pomodoroPresetDeleted"
              : "done.pomodoroControl";

  const durationMin = num(outputPreset?.durationMin);
  const mode = str(outputPreset?.mode);
  const boundTitle = str(outputSession?.boundTitle);
  const loggedMs = completedSession?.focusMs ?? num(outputSession?.focusMs);
  const viewRoute = isTimerAction || action === "stop" ? "pomodoroHistory" : "pomodoro";

  return (
    <ReceiptShell
      done={t(doneKey)}
      danger={danger}
      gone={danger}
      onView={!danger ? () => getNavigator().push(viewRoute) : undefined}
      mark={<Timer size={16} className={danger ? "text-ink-3" : "text-accent-text"} />}
      title={presetName}
      chips={
        <>
          {durationMin ? (
            <Chip>
              {mode === "countup"
                ? t("pomodoro.modeCountup")
                : t("pomodoro.durationMin", { min: durationMin })}
            </Chip>
          ) : loggedMs ? (
            <Chip>{t("pomodoro.thisDuration", { duration: formatFocusDuration(loggedMs) })}</Chip>
          ) : null}
          {boundTitle ? <Chip>{boundTitle}</Chip> : null}
          {isTimerAction && !isLive ? <Chip>{t("pomodoro.endedMeta")}</Chip> : null}
        </>
      }
    />
  );
}

/** open_app_target 的内联入口卡：用户点击再导航，不自动打断全屏对话 */
export function OpenTargetCard(props: { output: Data }) {
  const { t } = useToolsI18n();
  const target = props.output.target as Data | undefined;
  const routeKey = str(target?.routeKey);
  if (!target || !routeKey) return null;

  const routeParams =
    target.routeParams &&
    typeof target.routeParams === "object" &&
    !Array.isArray(target.routeParams)
      ? (target.routeParams as Record<string, unknown>)
      : {};
  const title = str(target.title)?.trim() || routeKey;
  const subtitle = str(target.subtitle)?.trim();
  const excerpt = str(target.excerpt)?.trim();
  const entityKind = str(target.entityKind) ?? "";
  const refKind = entityKind ? referenceKindOf(entityKind) : null;
  const Icon = refKind?.icon ?? ExternalLink;

  return (
    <div className="bg-surface border-line-1 my-1.5 rounded-[18px] border px-3.5 py-3">
      <div className="flex items-start gap-2.5">
        <span className="bg-accent-soft text-accent-text mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[10px]">
          <Icon size={14} strokeWidth={1.85} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-ink-1 text-tau-body leading-[1.4] font-semibold">{title}</div>
          {subtitle ? <div className="text-ink-3 text-tau-sm mt-0.5">{subtitle}</div> : null}
          {excerpt ? (
            <div className="text-ink-2 text-tau-sm mt-1 line-clamp-2 leading-relaxed">
              {excerpt}
            </div>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        onClick={() => getNavigator().push(routeKey, routeParams)}
        className="bg-accent text-ink-inverse mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-[12px] py-2 text-[13px] font-bold active:opacity-90"
      >
        <ExternalLink size={13} />
        <span>{t("openTarget.button", { title })}</span>
      </button>
    </div>
  );
}

/** add_content_link / remove_content_link 的双向连接结果卡 */
export function ContentLinkCard(props: {
  toolName: "add_content_link" | "remove_content_link";
  output: Data;
  metadata?: Record<string, unknown>;
}) {
  const { t } = useToolsI18n();
  const { t: referenceT } = useConversationI18n();
  const host = useChatToolHost();
  const isRemove = props.toolName === "remove_content_link";
  const changed = props.output.changed === true;
  const fromContentId = num(props.output.fromContentId);
  const toContentId = num(props.output.toContentId);
  const fromEntity = (props.output.fromEntity ?? props.metadata?.fromEntity) as Data | undefined;
  const toEntity = (props.output.toEntity ?? props.metadata?.toEntity) as Data | undefined;

  const doneKey = isRemove
    ? changed
      ? "done.removeContentLink"
      : "done.removeContentLinkNone"
    : changed
      ? "done.addContentLink"
      : "done.addContentLinkExists";

  const renderEndpoint = (entity: Data | undefined, fallbackId: number | undefined) => {
    const type = str(entity?.type) ?? "";
    const id = num(entity?.id);
    const title = str(entity?.title)?.trim() || `#${fallbackId ?? ""}`;
    const kind = referenceKindOf(type) ?? FALLBACK_REFERENCE_KIND;
    const Icon = kind.icon;
    const openable = id !== undefined && canResolveChatReference(type);
    const content = (
      <>
        <Icon
          size={15}
          aria-hidden
          className={cn("shrink-0", isRemove ? "text-ink-3" : kind.text)}
        />
        <span
          className={cn(
            "text-tau-body min-w-0 flex-1 truncate font-medium",
            isRemove ? "text-ink-3 line-through" : "text-ink-1"
          )}
        >
          {title}
        </span>
        {type ? (
          <span className="text-ink-3 text-tau-micro shrink-0">{referenceT(kind.labelKey)}</span>
        ) : null}
        {openable ? <ChevronRight size={14} aria-hidden className="text-ink-3 shrink-0" /> : null}
      </>
    );
    return openable ? (
      <button
        type="button"
        onClick={() => host.openReference(id, type, title)}
        className="active:bg-surface-hover flex w-full min-w-0 items-center gap-2 px-3 py-2.5 text-left"
      >
        {content}
      </button>
    ) : (
      <div className="flex min-w-0 items-center gap-2 px-3 py-2.5">{content}</div>
    );
  };

  const LinkIcon = isRemove ? Unlink2 : Link2;

  return (
    <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
      <div className="text-tau-sm text-ink-3 mb-2 flex items-center gap-1.5">
        {isRemove ? (
          <LinkIcon size={15} aria-hidden className="text-danger" />
        ) : (
          <CircleCheck size={15} aria-hidden className="text-ok" />
        )}
        <span className="flex-1">{t(doneKey)}</span>
        {!changed ? <span className="text-tau-micro text-ink-3">{t("link.unchanged")}</span> : null}
      </div>
      <div className={cn(GROUP, DIVIDED, "overflow-hidden")}>
        {renderEndpoint(fromEntity, fromContentId)}
        {renderEndpoint(toEntity, toContentId)}
      </div>
    </div>
  );
}

/** 卡片/文章/日记/项目的元数据更新、移动、关联与删除结果卡 */
export function EntityMutationCard(props: {
  toolName: string;
  output: Data;
  before?: Data;
  done: string;
}) {
  const { t, locale } = useToolsI18n();
  const { toolName, output, before } = props;

  switch (toolName) {
    case "delete_card":
      return (
        <ReceiptShell
          done={t("done.deleteCard")}
          danger
          gone
          mark={<StickyNote size={16} className="text-ink-3" />}
          title={str(output.title)?.trim() || `#${num(output.cardId) ?? ""}`}
        />
      );

    case "set_card_pinned":
    case "update_card_tags": {
      const card = (output.card ?? {}) as Data;
      const cardId = num(card.id);
      const title = str(card.title)?.trim() || (cardId ? `#${cardId}` : t("tool.create_card"));
      const isPin = toolName === "set_card_pinned";
      const pinned = card.isTop === true;
      return (
        <ReceiptShell
          done={isPin ? t(pinned ? "done.pinCard" : "done.unpinCard") : t("done.updateCardTags")}
          onView={cardId ? () => getNavigator().push("contentDetail", { cardId }) : undefined}
          mark={
            isPin ? (
              <Pin size={16} className="text-accent-text" />
            ) : (
              <Tag size={16} className="text-accent-text" />
            )
          }
          title={title}
          chips={
            isPin ? (
              <Chip changed>{t(pinned ? "preview.pinned" : "preview.unpinned")}</Chip>
            ) : (
              <TagDiffChips
                before={before?.tags ? stringArray(before.tags) : undefined}
                after={stringArray(card.tags)}
              />
            )
          }
        />
      );
    }

    case "delete_article":
      return (
        <ReceiptShell
          done={t("done.deleteArticle")}
          danger
          gone
          mark={<FileText size={16} className="text-ink-3" />}
          title={str(output.title)?.trim() || `#${num(output.articleId) ?? ""}`}
        />
      );

    case "update_article_title": {
      const articleId = num(output.articleId);
      const title = str(output.title)?.trim() || `#${articleId ?? ""}`;
      const oldTitle = str(before?.title)?.trim();
      return (
        <ReceiptShell
          done={t("done.updateArticleTitle")}
          onView={articleId ? () => getNavigator().push("articleEditor", { articleId }) : undefined}
          mark={<FileText size={16} className="text-accent-text" />}
          title={title}
          oldTitle={oldTitle && oldTitle !== title ? oldTitle : undefined}
        />
      );
    }

    case "set_article_pinned":
    case "update_article_tags": {
      const article = (output.article ?? {}) as Data;
      const articleId = num(article.id);
      const title = str(article.title)?.trim() || `#${articleId ?? ""}`;
      const isPin = toolName === "set_article_pinned";
      const pinned = article.isTop === true;
      return (
        <ReceiptShell
          done={
            isPin
              ? t(pinned ? "done.pinArticle" : "done.unpinArticle")
              : t("done.updateArticleTags")
          }
          onView={articleId ? () => getNavigator().push("articleEditor", { articleId }) : undefined}
          mark={
            isPin ? (
              <Pin size={16} className="text-accent-text" />
            ) : (
              <Tag size={16} className="text-accent-text" />
            )
          }
          title={title}
          chips={
            isPin ? (
              <Chip changed>{t(pinned ? "preview.pinned" : "preview.unpinned")}</Chip>
            ) : (
              <TagDiffChips
                before={before?.tags ? stringArray(before.tags) : undefined}
                after={stringArray(article.tags)}
              />
            )
          }
        />
      );
    }

    case "manage_diary_segment": {
      const action = str(output.action) ?? "";
      if (action === "delete_tag") {
        const tagName = str(output.tagName) ?? "";
        const affected = num(output.affectedSegments) ?? 0;
        return (
          <ReceiptShell
            done={t("done.diaryDeleteTag")}
            danger
            gone
            mark={<Tag size={16} className="text-ink-3" />}
            title={`#${tagName}`}
            chips={
              affected > 0 ? (
                <Chip>
                  {t("count.moments", { count: affected, number: formatCount(affected, locale) })}
                </Chip>
              ) : null
            }
          />
        );
      }
      if (action === "delete") {
        return (
          <ReceiptShell
            done={t("done.diaryDeleteSegment")}
            danger
            gone
            mark={<NotebookPen size={16} className="text-ink-3" />}
            title={
              str(output.excerpt)?.trim() || str(output.date) || `#${num(output.segmentId) ?? ""}`
            }
            chips={str(output.date) ? <Chip old>{str(output.date)}</Chip> : null}
          />
        );
      }
      const contentId = num(output.contentId);
      const date = str(output.date);
      return (
        <ReceiptShell
          done={t("done.diarySetTags")}
          onView={
            contentId
              ? () =>
                  getNavigator().push("contentDetail", {
                    contentId,
                    fromDiary: true,
                    ...(date ? { diaryDate: { mode: "daily" as const, baseDate: date } } : {}),
                  })
              : undefined
          }
          mark={<NotebookPen size={16} className="text-accent-text" />}
          title={str(output.excerpt)?.trim() || date || `#${num(output.segmentId) ?? ""}`}
          chips={
            <>
              {date ? <Chip>{date}</Chip> : null}
              <TagDiffChips
                before={before?.tags ? stringArray(before.tags) : undefined}
                after={stringArray(output.tags)}
              />
            </>
          }
        />
      );
    }

    case "manage_project": {
      const action = str(output.action) ?? "";
      const projectId = num(output.projectId);
      const title = str(output.title)?.trim() || `#${projectId ?? ""}`;
      const oldTitle = str(before?.title)?.trim();
      const danger = action === "delete";
      const doneKey =
        action === "create"
          ? "done.projectCreate"
          : action === "delete"
            ? "done.projectDelete"
            : action === "set_pinned"
              ? output.pinned === false
                ? "done.projectUnpin"
                : "done.projectPin"
              : action === "set_archived"
                ? output.archived === false
                  ? "done.projectUnarchive"
                  : "done.projectArchive"
                : "done.projectUpdate";
      const Icon = action === "set_archived" ? Archive : action === "set_pinned" ? Pin : FolderGit2;
      return (
        <ReceiptShell
          done={t(doneKey)}
          danger={danger}
          gone={danger}
          onView={
            !danger && projectId
              ? () => getNavigator().push("projectDetail", { projectId })
              : undefined
          }
          mark={<Icon size={16} className={danger ? "text-ink-3" : "text-accent-text"} />}
          title={title}
          oldTitle={oldTitle && oldTitle !== title ? oldTitle : undefined}
          chips={
            <>
              {action === "set_pinned" ? (
                <Chip changed>{t(output.pinned ? "preview.pinned" : "preview.unpinned")}</Chip>
              ) : null}
              {action === "set_archived" ? (
                <Chip changed>{t(output.archived ? "preview.archived" : "preview.active")}</Chip>
              ) : null}
              {action === "create" && str(output.description) ? (
                <Chip>{str(output.description)}</Chip>
              ) : null}
            </>
          }
        />
      );
    }

    case "update_project_document_title":
    case "update_project_document_tags": {
      const docId = num(output.documentId);
      const title = str(output.title)?.trim() || `#${docId ?? ""}`;
      const oldTitle = str(before?.title)?.trim();
      const isTags = toolName === "update_project_document_tags";
      return (
        <ReceiptShell
          done={t(isTags ? "done.updateProjectDocTags" : "done.updateProjectDocTitle")}
          onView={
            docId
              ? () => getNavigator().push("projectDocEditor", { itemId: docId, projectTitle: "" })
              : undefined
          }
          mark={
            isTags ? (
              <Tag size={16} className="text-accent-text" />
            ) : (
              <FileText size={16} className="text-accent-text" />
            )
          }
          title={title}
          oldTitle={!isTags && oldTitle && oldTitle !== title ? oldTitle : undefined}
          chips={
            isTags ? (
              <TagDiffChips
                before={before?.tags ? stringArray(before.tags) : undefined}
                after={stringArray(output.tags)}
              />
            ) : undefined
          }
        />
      );
    }

    case "delete_project_document": {
      const stillMounted = output.stillMounted === true;
      const docId = num(output.documentId);
      const title = str(output.title)?.trim() || `#${docId ?? ""}`;
      return (
        <ReceiptShell
          done={t(stillMounted ? "done.detachProjectDoc" : "done.deleteProjectDoc")}
          danger={!stillMounted}
          gone={!stillMounted}
          onView={
            stillMounted && docId
              ? () => getNavigator().push("projectDocEditor", { itemId: docId, projectTitle: "" })
              : undefined
          }
          mark={<FileText size={16} className="text-ink-3" />}
          title={title}
          chips={str(output.path) ? <Chip old>{str(output.path)}</Chip> : undefined}
        />
      );
    }

    case "link_to_project": {
      const docId = num(output.documentId);
      const projectTitle = str(output.projectTitle) ?? "";
      const changed = output.changed !== false;
      return (
        <ReceiptShell
          done={t(changed ? "done.linkToProject" : "done.linkToProjectExists")}
          onView={
            docId
              ? () => getNavigator().push("projectDocEditor", { itemId: docId, projectTitle })
              : undefined
          }
          mark={<FolderPlus size={16} className="text-accent-text" />}
          title={str(output.sourceTitle)?.trim() || `#${docId ?? ""}`}
          chips={str(output.path) ? <Chip changed={changed}>{str(output.path)}</Chip> : undefined}
        />
      );
    }

    case "move_project_document": {
      const docId = num(output.documentId);
      const title = str(output.title)?.trim() || `#${docId ?? ""}`;
      const fromPath = str(output.fromPath);
      const toPath = str(output.toPath);
      return (
        <ReceiptShell
          done={t("done.moveProjectDoc")}
          onView={
            docId
              ? () => getNavigator().push("projectDocEditor", { itemId: docId, projectTitle: "" })
              : undefined
          }
          mark={<ArrowRightLeft size={16} className="text-accent-text" />}
          title={title}
          chips={
            <>
              {fromPath ? <Chip old>{fromPath}</Chip> : null}
              {toPath ? (
                <Chip icon={<ArrowRight aria-hidden />} changed>
                  {toPath}
                </Chip>
              ) : null}
            </>
          }
        />
      );
    }

    default:
      return null;
  }
}
