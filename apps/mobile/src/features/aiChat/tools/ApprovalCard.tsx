import { useToolsI18n } from "../tools.i18n";
import { useConversationI18n } from "../conversation.i18n";
// 确认卡：写入与执行类工具等待用户确认时，在它执行顺序的位置出现。
// 字段与结果卡同一口径；卡片/日记草稿直接渲染为富文本预览（不向用户暴露原始 Markdown），支持查看全文与提意见让 AI 重写。

import { useState } from "react";
import {
  Calendar,
  CircleAlert,
  FileDiff,
  FolderGit2,
  Globe,
  Link2,
  Maximize2,
  MessageSquareText,
  ShieldAlert,
  Trash2,
  Unlink2,
} from "lucide-react";
import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import {
  getToolInteractionHost,
  MarkdownRenderer,
  useToolInteraction,
  type ToolApprovalChoice,
} from "@tau/chat-ui/conversation";
import { cn } from "@tau/ui";
import { BottomSheet } from "../../../components/BottomSheet";
import { tagToneVars } from "../../../components/tagTone";
import { toast } from "../../../components/toast";
import { requestToolApprovalRevision } from "../interactions";
import { FALLBACK_REFERENCE_KIND, referenceKindOf } from "../referenceKinds";
import { useApprovalPreview, type PreviewField } from "./approvalPreview";
import {
  ContentDiffFullSheet,
  ContentDiffPreviewBox,
  HttpRequestPreviewBox,
} from "./Batch2ApprovalViews";
import { useChatToolHost } from "./context";
import { parseObject, str } from "./format";
import { FieldList } from "./parts";
import { presentTool } from "./presenters";
import { GROUP } from "./results";
import { TimelineRow, ToolTitle } from "./ToolRow";

export function ApprovalCard(props: { execution: ToolCallExecutionState; linked?: boolean }) {
  const context = useToolsI18n();
  const { t } = context;
  const { t: referenceT } = useConversationI18n();
  const { execution } = props;
  const toolHost = useChatToolHost();
  const pending = useToolInteraction(execution, (host, item) => host.approvalOf(item), undefined);
  const ready = useToolInteraction(execution, (host, item) => host.isReady(item), false);
  const [submitting, setSubmitting] = useState(false);
  const [fullPreviewOpen, setFullPreviewOpen] = useState(false);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseText, setReviseText] = useState("");
  const host = getToolInteractionHost();
  const toolName = pending?.toolName ?? execution.toolName;
  const input = parseObject(pending?.input ?? execution.input) ?? {};
  const preview = useApprovalPreview(
    toolName,
    input,
    str(execution.metadata?.interactionExecutionId)
  );
  const presentation = presentTool(execution, context);

  if (!pending || !ready) {
    return (
      <TimelineRow
        linked={props.linked}
        tone="dim"
        icon={<ShieldAlert strokeWidth={1.9} />}
        title={<ToolTitle label={presentation.label} subject={presentation.subject} />}
        meta={pending ? t("approval.restoring") : t("state.interrupted")}
        note={pending ? undefined : t("approval.interruptedHint")}
      />
    );
  }

  const danger =
    preview?.dangerOverride !== undefined ? preview.dangerOverride : !!presentation.write?.danger;
  const allowDisabled = submitting || preview === null || preview.blocked === true;
  const noteDraft = preview?.noteDraft;
  const linkPair = preview?.linkPair;
  const contentDiff = preview?.contentDiff;
  const httpRequest = preview?.httpRequest;
  const canRevise = Boolean(noteDraft || contentDiff);
  const allowSession = preview?.allowSession !== false;

  const renderTagPill = (tag: string, variant?: "old" | "added") => {
    const tone = tagToneVars(tag);
    return (
      <span
        key={`${variant ?? "keep"}-${tag}`}
        className={cn(
          "text-tau-micro inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-semibold whitespace-nowrap",
          variant === "old" && "opacity-60 line-through"
        )}
        style={
          variant === "old"
            ? {
                background: "transparent",
                color: "var(--tau-ink-3)",
                boxShadow: "inset 0 0 0 1px var(--tau-line-1)",
              }
            : { background: tone.soft, color: tone.color }
        }
      >
        <span
          className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
          style={{ background: variant === "old" ? "var(--tau-ink-3)" : tone.color }}
          aria-hidden
        />
        {tag}
      </span>
    );
  };

  const renderFieldValue = (field: PreviewField) => {
    if (field.tagPill) {
      return (
        <div className="flex flex-wrap items-center gap-1.5">{renderTagPill(field.tagPill)}</div>
      );
    }
    if (field.tagDiff) {
      const before = field.tagDiff.before ?? [];
      const after = field.tagDiff.after;
      const beforeSet = new Set(before);
      const afterSet = new Set(after);
      const removed = before.filter(tag => !afterSet.has(tag));
      if (removed.length === 0 && after.length === 0) {
        return <span className="text-ink-3">{t("field.noTags")}</span>;
      }
      return (
        <div className="flex flex-wrap items-center gap-1.5">
          {removed.map(tag => renderTagPill(tag, "old"))}
          {after.map(tag => renderTagPill(tag, beforeSet.has(tag) ? undefined : "added"))}
        </div>
      );
    }
    const wrapDot = (content: React.ReactNode) =>
      field.dotColor ? (
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className="size-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: field.dotColor }}
          />
          <span className="min-w-0 break-words">{content}</span>
        </span>
      ) : (
        content
      );
    if (field.before) {
      const stack = field.before.length + field.value.length > 26;
      if (stack) {
        return (
          <div className="space-y-0.5">
            <div className="text-tau-sm text-ink-3 line-through">{field.before}</div>
            <div>{wrapDot(field.value)}</div>
          </div>
        );
      }
      return (
        <>
          <span className="text-ink-3 mr-1.5 line-through">{field.before}</span>
          {wrapDot(field.value)}
        </>
      );
    }
    if (field.tone === "strike") {
      return <span className="text-ink-3 line-through">{field.value}</span>;
    }
    if (field.tone === "accent") {
      return wrapDot(<span className="text-accent-text font-semibold">{field.value}</span>);
    }
    return wrapDot(field.value);
  };
  const decide = async (choice: ToolApprovalChoice) => {
    if (
      !host ||
      submitting ||
      (choice !== "deny" && allowDisabled) ||
      (choice === "allow-session" && !allowSession)
    )
      return;
    setSubmitting(true);
    try {
      await host.decideApproval(execution, pending, choice);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("approval.failed"));
    } finally {
      setSubmitting(false);
    }
  };

  const submitRevision = async () => {
    const trimmed = reviseText.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      const sent = await requestToolApprovalRevision(execution, pending.requestId, trimmed);
      if (sent) {
        setReviseOpen(false);
        setReviseText("");
        toast.info(t("approval.reviseSent"));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("approval.failed"));
    } finally {
      setSubmitting(false);
    }
  };

  const quickReviseChips = [
    t("approval.reviseChipShorten"),
    t("approval.reviseChipDetail"),
    t("approval.reviseChipTone"),
    t("approval.reviseChipTags"),
  ];

  const appendQuickChip = (chip: string) => {
    setReviseText(prev => {
      const trimmed = prev.trim();
      if (!trimmed) return chip;
      if (trimmed.includes(chip)) return prev;
      return `${trimmed}，${chip}`;
    });
  };

  const Icon = contentDiff ? FileDiff : danger ? Trash2 : httpRequest ? Globe : ShieldAlert;
  const title = contentDiff?.baseHashDrifted
    ? t("confirm.editContentConflict")
    : (presentation.write?.confirm(input) ??
      t("approval.allowTitle", { label: presentation.label }));
  const subtitle =
    preview?.subtitle ??
    (danger && !contentDiff
      ? t("approval.dangerHint")
      : t("approval.confirmHint", {
          risk: host?.riskLabel(pending.risk) ?? t("approval.execute"),
        }));

  return (
    <>
      <div
        className={cn(
          "bg-surface my-1.5 rounded-[20px] p-3.5",
          danger
            ? "shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--tau-danger)_45%,transparent)]"
            : "shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--tau-warn)_45%,transparent)]"
        )}
      >
        <div className="text-tau-body text-ink-1 flex items-center gap-2 font-semibold">
          <Icon
            size={20}
            aria-hidden
            className={cn("shrink-0", danger ? "text-danger" : "text-warn")}
          />
          {title}
        </div>
        <div className="text-tau-sm text-ink-3 mt-0.5 mb-2.5 ml-7">{subtitle}</div>

        {preview === null ? (
          <div className="text-tau-meta text-ink-3 mb-3 px-1">{t("approval.loading")}</div>
        ) : contentDiff ? (
          <ContentDiffPreviewBox data={contentDiff} onOpenFull={() => setFullPreviewOpen(true)} />
        ) : httpRequest ? (
          <HttpRequestPreviewBox data={httpRequest} />
        ) : noteDraft ? (
          <div className={cn(GROUP, "bg-surface mb-3 overflow-hidden")}>
            {(noteDraft.title || noteDraft.path || noteDraft.date || noteDraft.tags.length > 0) && (
              <div className="border-line-1 space-y-1.5 border-b px-3.5 py-2.5">
                {noteDraft.path ? (
                  <div className="text-ink-3 text-tau-sm flex items-center gap-1.5 truncate">
                    <FolderGit2 size={13} aria-hidden className="shrink-0" />
                    <span className="truncate">{noteDraft.path}</span>
                  </div>
                ) : null}
                {noteDraft.title ? (
                  <div className="text-ink-1 text-tau-body leading-[1.35] font-semibold break-words">
                    {noteDraft.title}
                  </div>
                ) : null}
                {(noteDraft.date || noteDraft.tags.length > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {noteDraft.date ? (
                      <span className="text-ink-2 text-tau-sm inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
                        <Calendar size={12} aria-hidden />
                        {noteDraft.date}
                      </span>
                    ) : null}
                    {noteDraft.tags.map(tag => renderTagPill(tag))}
                  </div>
                )}
              </div>
            )}
            {noteDraft.markdown.trim() ? (
              <div
                className="text-ink-1 relative max-h-[184px] overflow-hidden px-3.5 py-2.5"
                onClick={() => setFullPreviewOpen(true)}
              >
                <MarkdownRenderer content={noteDraft.markdown} isDark={toolHost.isDark} />
                {noteDraft.markdown.length > 140 ? (
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--tau-bg-surface)] to-transparent"
                  />
                ) : null}
              </div>
            ) : null}
            {noteDraft.markdown.trim() ? (
              <div className="border-line-1 flex items-center justify-end border-t px-3 py-1.5">
                <button
                  type="button"
                  onClick={() => setFullPreviewOpen(true)}
                  className="text-accent-text text-tau-sm inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold active:opacity-70"
                >
                  <Maximize2 size={13} aria-hidden />
                  {t("approval.viewFull")}
                </button>
              </div>
            ) : null}
          </div>
        ) : linkPair ? (
          <div className={cn(GROUP, "bg-surface mb-3 px-3.5 py-3")}>
            {(() => {
              const fromKind = referenceKindOf(linkPair.from.type ?? "") ?? FALLBACK_REFERENCE_KIND;
              const toKind = referenceKindOf(linkPair.to.type ?? "") ?? FALLBACK_REFERENCE_KIND;
              const FromIcon = fromKind.icon;
              const ToIcon = toKind.icon;
              const ConnectorIcon = linkPair.removing ? Unlink2 : Link2;
              return (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <FromIcon size={15} aria-hidden className={cn("shrink-0", fromKind.text)} />
                    <span className="text-ink-1 text-tau-body min-w-0 flex-1 truncate font-medium">
                      {linkPair.from.title}
                    </span>
                    {linkPair.from.type ? (
                      <span className="text-ink-3 text-tau-micro shrink-0">
                        {referenceT(fromKind.labelKey)}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 pl-0.5">
                    <span
                      className={cn(
                        "text-tau-micro inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-semibold",
                        linkPair.removing
                          ? "bg-danger-soft text-danger"
                          : "bg-accent-soft text-accent-text"
                      )}
                    >
                      <ConnectorIcon size={11} aria-hidden />
                      {t(linkPair.removing ? "link.removed" : "link.bidirectional")}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <ToIcon size={15} aria-hidden className={cn("shrink-0", toKind.text)} />
                    <span className="text-ink-1 text-tau-body min-w-0 flex-1 truncate font-medium">
                      {linkPair.to.title}
                    </span>
                    {linkPair.to.type ? (
                      <span className="text-ink-3 text-tau-micro shrink-0">
                        {referenceT(toKind.labelKey)}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })()}
          </div>
        ) : (
          preview.fields.length > 0 && (
            <div className="mb-3">
              <FieldList
                fields={preview.fields.map(field => ({
                  id: field.id,
                  label: field.label,
                  value: renderFieldValue(field),
                }))}
              />
            </div>
          )
        )}

        {preview?.warning && (
          <div className="bg-danger-soft text-danger text-tau-meta mb-3 flex items-start gap-1.5 rounded-[10px] px-2.5 py-2 leading-[1.5]">
            <CircleAlert size={15} aria-hidden className="mt-[2px] shrink-0" />
            {preview.warning}
          </div>
        )}

        {canRevise ? (
          <div className="space-y-2">
            <div className="flex gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void decide("deny")}
                className="text-tau-body text-ink-1 h-[44px] flex-1 rounded-[14px] font-semibold shadow-[inset_0_0_0_1px_var(--tau-line-2)] active:opacity-70 disabled:opacity-50"
              >
                {t("approval.deny")}
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setReviseOpen(true)}
                className="bg-accent-soft text-accent-text text-tau-body inline-flex h-[44px] flex-1 items-center justify-center gap-1.5 rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50"
              >
                <MessageSquareText size={15} aria-hidden />
                {t("approval.revise")}
              </button>
            </div>
            <button
              type="button"
              disabled={allowDisabled}
              onClick={() => void decide("allow")}
              className={cn(
                "text-tau-body text-ink-inverse h-[46px] w-full rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50",
                danger ? "bg-danger" : "bg-accent"
              )}
            >
              {preview?.primaryLabel ?? t("approval.allow")}
            </button>
          </div>
        ) : (
          <div className="flex gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide("deny")}
              className="text-tau-body text-ink-1 h-[46px] flex-1 rounded-[14px] font-semibold shadow-[inset_0_0_0_1px_var(--tau-line-2)] active:opacity-70 disabled:opacity-50"
            >
              {t("approval.deny")}
            </button>
            <button
              type="button"
              disabled={allowDisabled}
              onClick={() => void decide("allow")}
              className={cn(
                "text-tau-body text-ink-inverse h-[46px] flex-1 rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50",
                danger ? "bg-danger" : "bg-accent"
              )}
            >
              {preview?.primaryLabel ?? (danger ? t("action.delete") : t("approval.allow"))}
            </button>
          </div>
        )}

        {allowSession ? (
          <button
            type="button"
            disabled={allowDisabled}
            onClick={() => void decide("allow-session")}
            className="text-tau-sm text-ink-2 mt-1 flex min-h-9 w-full items-center justify-center disabled:opacity-50"
          >
            {preview?.sessionLabel ? (
              <span className="break-all">
                {t("http.allowDomain", {
                  method: preview.sessionLabel.split(" ")[0] ?? "",
                  host: preview.sessionLabel.split(" ").slice(1).join(" "),
                })}
              </span>
            ) : (
              <>
                {t("approval.session")}
                <span
                  className={cn("ml-1 font-semibold", danger ? "text-danger" : "text-accent-text")}
                >
                  {presentation.label}
                </span>
              </>
            )}
          </button>
        ) : null}
      </div>

      {contentDiff ? (
        <ContentDiffFullSheet
          open={fullPreviewOpen}
          data={contentDiff}
          allowDisabled={allowDisabled}
          onClose={() => setFullPreviewOpen(false)}
          onRevise={() => {
            setFullPreviewOpen(false);
            setReviseOpen(true);
          }}
          onApply={() => {
            setFullPreviewOpen(false);
            void decide("allow");
          }}
        />
      ) : null}

      {canRevise ? (
        <BottomSheet
          open={reviseOpen}
          title={t("approval.reviseTitle")}
          onClose={() => setReviseOpen(false)}
        >
          <p className="text-ink-2 text-tau-sm mb-3 leading-relaxed">{t("approval.reviseHint")}</p>
          <div className="mb-3 flex flex-wrap gap-1.5">
            {quickReviseChips.map(chip => (
              <button
                key={chip}
                type="button"
                onClick={() => appendQuickChip(chip)}
                className="bg-surface text-ink-2 text-tau-sm rounded-full px-3 py-1.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)] transition-transform active:scale-95"
              >
                {chip}
              </button>
            ))}
          </div>
          <textarea
            value={reviseText}
            onChange={event => setReviseText(event.target.value)}
            rows={4}
            placeholder={t("approval.revisePlaceholder")}
            className="bg-surface border-line-1 focus:border-accent text-ink-1 placeholder:text-ink-3 text-tau-body mb-3.5 w-full resize-none rounded-[14px] border px-3.5 py-2.5 leading-relaxed outline-none"
          />
          <div className="flex gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => setReviseOpen(false)}
              className="text-tau-body text-ink-1 h-[46px] flex-1 rounded-[14px] font-semibold shadow-[inset_0_0_0_1px_var(--tau-line-2)] active:opacity-70 disabled:opacity-50"
            >
              {t("approval.reviseCancel")}
            </button>
            <button
              type="button"
              disabled={submitting || !reviseText.trim()}
              onClick={() => void submitRevision()}
              className="bg-accent text-tau-body text-ink-inverse h-[46px] flex-1 rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50"
            >
              {t("approval.reviseSend")}
            </button>
          </div>
        </BottomSheet>
      ) : null}

      {noteDraft ? (
        <BottomSheet
          open={fullPreviewOpen}
          title={t("approval.fullPreviewTitle")}
          onClose={() => setFullPreviewOpen(false)}
        >
          {(noteDraft.path || noteDraft.title || noteDraft.date || noteDraft.tags.length > 0) && (
            <div className="mb-3 space-y-1.5">
              {noteDraft.path ? (
                <div className="text-ink-3 text-tau-sm flex items-center gap-1.5">
                  <FolderGit2 size={13} aria-hidden className="shrink-0" />
                  <span className="truncate">{noteDraft.path}</span>
                </div>
              ) : null}
              {noteDraft.title ? (
                <div className="text-ink-1 text-tau-body font-semibold break-words">
                  {noteDraft.title}
                </div>
              ) : null}
              {(noteDraft.date || noteDraft.tags.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {noteDraft.date ? (
                    <span className="text-ink-2 text-tau-sm inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
                      <Calendar size={12} aria-hidden />
                      {noteDraft.date}
                    </span>
                  ) : null}
                  {noteDraft.tags.map(tag => renderTagPill(tag))}
                </div>
              )}
            </div>
          )}
          <div
            data-allow-touchmove="true"
            className={cn(GROUP, "bg-surface text-ink-1 max-h-[55vh] overflow-y-auto px-4 py-3")}
          >
            <MarkdownRenderer content={noteDraft.markdown} isDark={toolHost.isDark} />
          </div>
          <div className="mt-3.5 flex gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => {
                setFullPreviewOpen(false);
                setReviseOpen(true);
              }}
              className="bg-accent-soft text-accent-text text-tau-body h-[46px] flex-1 rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50"
            >
              {t("approval.revise")}
            </button>
            <button
              type="button"
              disabled={allowDisabled}
              onClick={() => {
                setFullPreviewOpen(false);
                void decide("allow");
              }}
              className="bg-accent text-tau-body text-ink-inverse h-[46px] flex-1 rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50"
            >
              {t("approval.allow")}
            </button>
          </div>
        </BottomSheet>
      ) : null}
    </>
  );
}
