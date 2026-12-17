import { useReviewToolI18n, type ReviewToolTranslate } from "./review.i18n";
/**
 * 对话里的修改卡：Agent 在某篇正文留下的一组改动，不打开文章也能逐条接受、退回、回复。
 * 每处一行直接显示差异；多处全部处理完后收起成一行摘要，可展开回看或整体撤销。
 */

import { memo, startTransition, useEffect, useRef, useState } from "react";
import { CheckCheck, ChevronDown, FileText, Undo2 } from "lucide-react";
import { Button, cn } from "@tau/ui";
import { ToolCard, ToolCardHeader, ToolMutedText } from "@tau/chat-ui";
import { AgentAvatar, AgentName } from "@/components/AgentIdentity/AgentAvatar";
import {
  SuggestionCard,
  agentNameOf,
  isApplying,
  needsReview,
  useSuggestionActions,
  useSuggestionFocus,
} from "@/components/ContentReview";
import {
  openSuggestionTarget,
  targetLabel,
  useSuggestionTarget,
} from "@/components/ContentReview/target";
import { useProposalSuggestions } from "@/services/content-editing/suggestion-queries";
import useSettingStore from "@/stores/useSettingStore";
import { formatAgo } from "@/utils/formatAgo";
import type { ContentSuggestion } from "@/types/content-suggestion";

const summaryOf = (items: ContentSuggestion[], direct: boolean, t: ReviewToolTranslate) => {
  const count = (status: ContentSuggestion["status"]) =>
    items.filter(item => item.status === status).length;
  return [
    count("accepted") &&
      t(direct ? "review.summary.applied" : "review.summary.accepted", {
        count: count("accepted"),
      }),
    count("answered") && t("review.summary.answered", { count: count("answered") }),
    count("rejected") && t("review.summary.rejected", { count: count("rejected") }),
    count("expired") && t("review.summary.expired", { count: count("expired") }),
    count("undone") && t("review.summary.undone", { count: count("undone") }),
    count("superseded") && t("review.summary.superseded", { count: count("superseded") }),
  ]
    .filter(Boolean)
    .join(" · ");
};

const verbOf = (
  items: ContentSuggestion[],
  direct: boolean,
  finished: boolean,
  t: ReviewToolTranslate
) => {
  const edits = items.filter(item => item.kind === "edit").length;
  const questions = items.length - edits;
  if (finished) return direct ? t("review.verb.direct") : t("review.verb.finished");
  return [
    questions && t("review.verb.questions", { count: questions }),
    edits && t("review.verb.edits", { count: edits }),
  ]
    .filter(Boolean)
    .join(t("review.verb.join"));
};

interface ProposalCardProps {
  proposalId: string;
  contentId: number;
  databaseName?: string;
  isDark: boolean;
  /** 发起它的工具调用还在等逐条结果 */
  waiting: boolean;
}

// 一条助手消息可以包含很多历史提案，消息级虚拟列表无法分摊这些卡片的挂载。
const pendingCards = new WeakMap<Element, () => void>();
const observers = new WeakMap<Element | Document, IntersectionObserver>();
const heights = new Map<string, { width: number; height: number }>();

function observeCard(element: HTMLElement, load: () => void) {
  const root = element.closest("[data-chat-scroll-root]");
  const key = root ?? element.ownerDocument;
  let observer = observers.get(key);
  if (!observer) {
    observer = new IntersectionObserver(
      entries => {
        startTransition(() => {
          for (const entry of entries) {
            if (entry.isIntersecting) pendingCards.get(entry.target)?.();
          }
        });
      },
      { root, rootMargin: "360px 0px" }
    );
    observers.set(key, observer);
  }
  pendingCards.set(element, load);
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    pendingCards.delete(element);
  };
}

export const SuggestionProposalCard = memo(function SuggestionProposalCard(
  props: ProposalCardProps
) {
  const key = JSON.stringify([props.databaseName, props.contentId, props.proposalId]);
  const placeholder = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  const locating = useSuggestionFocus(
    state => state.focused?.from === "mark" && state.focused.id.startsWith(`${props.proposalId}.`)
  );
  const ready = loaded || props.waiting || locating || typeof IntersectionObserver === "undefined";
  useEffect(() => {
    const element = placeholder.current;
    if (!element) return;
    if (!ready) {
      const previous = heights.get(key);
      if (previous && Math.abs(element.clientWidth - previous.width) > 1)
        element.style.height = "6rem";
      return observeCard(element, () => setLoaded(true));
    }
    setLoaded(true);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(
      ([
        {
          contentRect: { width, height },
        },
      ]) => {
        if (!width || !height) return;
        heights.delete(key);
        heights.set(key, { width, height });
        const oldest = heights.keys().next().value;
        if (heights.size > 512 && oldest !== undefined) heights.delete(oldest);
      }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [ready, key]);
  const size = heights.get(key);
  return (
    <div
      ref={placeholder}
      aria-busy={!ready || undefined}
      className={!ready && !size ? "min-h-24" : undefined}
      style={!ready && size ? { height: size.height } : undefined}
    >
      {ready && <ProposalCard {...props} locating={locating} />}
    </div>
  );
});

function ProposalCard({
  proposalId,
  contentId,
  databaseName,
  isDark,
  waiting,
  locating,
}: ProposalCardProps & { locating: boolean }) {
  const { t, locale } = useReviewToolI18n();
  const active = useSettingStore(state => state.setting.database.active);
  const database = databaseName ?? active;
  const { data: items } = useProposalSuggestions(proposalId, database);
  const { data: target } = useSuggestionTarget(contentId, database);
  const actions = useSuggestionActions(database);
  const [opened, setExpanded] = useState(false);
  const expanded = opened || locating;

  if (!items?.length)
    return (
      <ToolCard isDark={isDark}>
        <ToolCardHeader isDark={isDark}>
          <div className="text-tau-body text-ink-1 font-medium">{t("review.modify")}</div>
          <ToolMutedText isDark={isDark} className="mt-1 mb-2">
            {items ? t("review.cleared") : t("review.reading")}
          </ToolMutedText>
        </ToolCardHeader>
      </ToolCard>
    );

  const agent = agentNameOf(items[0]);
  const open = items.filter(item => needsReview(item) || isApplying(item));
  const pendingEdits = items.filter(item => item.status === "pending" && item.kind === "edit");
  const pendingQuestions = items.filter(
    item => item.status === "pending" && item.kind === "question"
  );
  const accepted = items.filter(item => item.status === "accepted" && item.applied);
  const direct = items.some(item => item.mode === "direct");
  const finished = open.length === 0;
  const collapsible = finished && items.length > 1;
  const handled = items.length - open.length;
  const showList = !collapsible || expanded;

  const toggleExpanded = () => {
    if (expanded) {
      const activeId = useSuggestionFocus.getState().focused?.id;
      if (activeId && items.some(item => item.id === activeId)) {
        useSuggestionFocus.getState().clear(activeId);
      }
    }
    setExpanded(!expanded);
  };

  return (
    <ToolCard isDark={isDark}>
      <div
        className={cn(
          "text-tau-body flex items-center gap-1.5 px-3 py-2.5",
          collapsible && "hover:bg-hover cursor-pointer"
        )}
        onClick={collapsible ? toggleExpanded : undefined}
      >
        <AgentAvatar name={agent} size={20} status={!finished ? "waiting" : undefined} />
        <AgentName name={agent} />
        <span className="text-ink-2 shrink-0">{verbOf(items, direct, finished, t)}</span>
        <button
          type="button"
          className="text-accent-text inline-flex min-w-0 cursor-pointer items-center gap-1 hover:underline"
          onClick={event => {
            event.stopPropagation();
            openSuggestionTarget(target);
          }}
        >
          <FileText size={13} strokeWidth={1.75} className="shrink-0" />
          <span className="truncate">{targetLabel(target)}</span>
        </button>
        <span className="flex-1" />
        {finished ? (
          <>
            {collapsible ? (
              <span className="text-tau-meta text-ink-3 shrink-0">
                {summaryOf(items, direct, t)}
              </span>
            ) : null}
            {accepted.length > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                icon={Undo2}
                className="-my-1"
                disabled={actions.busy}
                loading={accepted.some(item => actions.busyOn(item) === "undo")}
                onClick={event => {
                  event.stopPropagation();
                  void actions.undo(accepted);
                }}
              >
                {t("review.undoAll")}
              </Button>
            ) : null}
            {collapsible ? (
              <ChevronDown
                aria-hidden
                size={14}
                className={cn("text-ink-3 shrink-0 transition-transform", expanded && "rotate-180")}
              />
            ) : (
              <span className="text-tau-micro text-ink-3 shrink-0 tabular-nums">
                {formatAgo(items[0].createdAt, locale)}
              </span>
            )}
          </>
        ) : handled ? (
          <span className="text-tau-meta text-ink-3 flex shrink-0 items-center gap-1.5 tabular-nums">
            <span className="bg-line-1 h-[3px] w-12 overflow-hidden rounded-full">
              <span
                className="bg-ok block h-full rounded-full"
                style={{ width: `${(handled / items.length) * 100}%` }}
              />
            </span>
            {handled}/{items.length}
          </span>
        ) : (
          <span className="text-tau-micro text-ink-3 shrink-0 tabular-nums">
            {formatAgo(items[0].createdAt, locale)}
          </span>
        )}
      </div>

      {showList ? (
        <ul className="border-line-2 border-t">
          {items.map((item, index) => (
            <li
              key={item.id}
              className="border-line-2 hover:bg-surface-hover border-b px-3 py-2 last:border-b-0"
            >
              <SuggestionCard
                item={item}
                index={items.length > 1 ? index + 1 : undefined}
                actions={actions}
                onLocate={target ? () => openSuggestionTarget(target, item.id) : undefined}
              />
            </li>
          ))}
        </ul>
      ) : null}

      {!finished ? (
        <div className="border-line-2 flex flex-wrap items-center gap-1.5 border-t px-3 py-2">
          <span className="text-tau-meta text-ink-3 min-w-0 flex-1">
            {pendingQuestions.length
              ? t("review.answerFirst", { agent })
              : waiting
                ? t("review.continueAgent", { agent })
                : t("review.pending", { count: open.length })}
          </span>
          {pendingEdits.length > 1 ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={actions.busy}
              onClick={() => void actions.reject(pendingEdits)}
            >
              {t("review.rejectAll")}
            </Button>
          ) : null}
          {pendingEdits.length ? (
            <Button
              variant="primary"
              size="sm"
              icon={CheckCheck}
              disabled={actions.busy}
              loading={pendingEdits.some(item => actions.busyOn(item) === "accept")}
              onClick={() => void actions.accept(pendingEdits)}
            >
              {handled
                ? t("review.acceptRemaining", { count: pendingEdits.length })
                : pendingEdits.length > 1
                  ? t("review.acceptAll")
                  : t("review.accept")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </ToolCard>
  );
}
