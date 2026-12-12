import { useWorkspaceI18n } from "./workspace.i18n";
// 对话页：二级页面（隐藏 Dock）。新对话首条消息发出时才建会话；副标题是当前模型，点按只为本会话切换。
// 带来源内容时是就近对话：顶部原文条，输入框上方预置整篇 / 选中片段引用与快捷问法。

import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { MentionRef } from "@tau/shared/chat-core";
import { ChevronDown, CircleAlert, History, SquarePen, GitBranch } from "lucide-react";
import { PortalScope } from "@tau/ui";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { useNavigator, usePageLifecycle } from "../../router";
import { modelLabel } from "../../services/ai-settings";
import { stopRun, switchChatBranch } from "../../services/aiChat/chatController";
import { BottomSheet } from "../../components/BottomSheet";
import { toast } from "../../components/toast";
import { ModelPickerSheet } from "../settings/ai/AiUi";
import { ChatComposer } from "./ChatComposer";
import { ChatEmpty, ChatSetup } from "./ChatEmpty";
import { ChatMessages } from "./ChatMessages";
import { describeChatError } from "./chatErrors";
import {
  CONTENT_KIND_TITLE_KEYS,
  mentionOf,
  QUOTE_PROMPTS,
  WHOLE_PROMPTS,
  type ContentChatTarget,
} from "./contentChat";
import { useMessageActions } from "./MessageActions";
import { SourceBar } from "./SourceBar";
import { workspaceErrorText } from "./workspace-errors";
import { useChatSession } from "./useChatSession";
import { getPendingAiShareImages, clearPendingAiShareImages } from "../shareIntake/shareAiHandoff";

export function ChatPage(props: {
  sessionId: string;
  isNew: boolean;
  prompt?: string;
  /** 就近对话的来源内容 */
  content?: ContentChatTarget;
}) {
  const { t } = useWorkspaceI18n();
  const navigator = useNavigator();
  const { content } = props;
  const {
    databaseName,
    chat,
    providers,
    model,
    modelInfo,
    running,
    ready,
    loadError,
    thinking,
    send,
    pickModel,
  } = useChatSession({
    sessionId: props.sessionId,
    isNew: props.isNew,
    ...(content && {
      domain: { ...content, title: content.title || "未命名" },
    }),
  });
  const [mentions, setMentions] = useState<MentionRef[]>(() =>
    content ? [mentionOf(content)] : []
  );
  const [picking, setPicking] = useState(false);
  const [branchPicker, setBranchPicker] = useState(false);
  const actions = useMessageActions(props.sessionId, thinking.level);

  const [promptSent, setPromptSent] = useState(false);
  const [promptFailed, setPromptFailed] = useState(false);
  const promptSending = useRef(false);
  usePageLifecycle({ onDestroy: () => clearPendingAiShareImages(props.sessionId) });
  const sendPresetPrompt = useMemoizedFn(async () => {
    if (!props.prompt || !model || promptSent || promptSending.current || !props.isNew) return;
    promptSending.current = true;
    setPromptFailed(false);
    try {
      const images = getPendingAiShareImages(props.sessionId);
      const accepted = await send(
        images.length > 0 ? { text: props.prompt, images } : props.prompt
      );
      if (accepted) {
        clearPendingAiShareImages(props.sessionId);
        setPromptSent(true);
      } else {
        setPromptFailed(true);
      }
    } catch (error) {
      console.warn("[incoming-share] AI 转交失败", error);
      setPromptFailed(true);
    } finally {
      promptSending.current = false;
    }
  });
  useEffect(() => {
    if (props.prompt && model && !promptSent && !promptFailed && props.isNew)
      void sendPresetPrompt();
  }, [props.prompt, props.isNew, model, promptSent, promptFailed, sendPresetPrompt]);

  const openSettings = () => navigator.push("settingsModule", { module: "ai-models" });
  const error = chat?.error ? describeChatError(chat.error, t) : null;
  return (
    <PortalScope>
      <div className="bg-page fixed inset-0 z-50">
        <div className="mobile-kb-screen bg-page flex flex-col">
          <PageHeader
            onBack={() => void navigator.goBack("ui")}
            center={
              <button
                type="button"
                disabled={!providers.length}
                onClick={() => setPicking(true)}
                className="flex max-w-full flex-col items-center"
              >
                <span className="text-ink-1 max-w-full truncate text-[16px] font-bold">
                  {content
                    ? t(CONTENT_KIND_TITLE_KEYS[content.entityType])
                    : chat?.title || t("chat.new")}
                </span>
                {model && (
                  <span className="text-ink-2 text-tau-sm flex max-w-full items-center gap-1">
                    <span className="bg-ok h-1.5 w-1.5 shrink-0 rounded-full" aria-hidden="true" />
                    <span className="truncate">
                      {modelInfo ? modelLabel(modelInfo) : model.modelId}
                    </span>
                    <ChevronDown size={12} className="shrink-0" aria-hidden="true" />
                  </span>
                )}
              </button>
            }
            actions={
              <>
                {(chat?.branches?.length ?? 0) > 1 && (
                  <PageHeaderButton
                    icon={<GitBranch size={20} />}
                    aria-label={t("chat.branches")}
                    disabled={running}
                    onClick={() => setBranchPicker(true)}
                  />
                )}
                <PageHeaderButton
                  icon={<History size={20} />}
                  aria-label={t("chat.history")}
                  className="text-ink-2 [&_svg]:stroke-2"
                  onClick={() => navigator.push("aiChatHistory", {})}
                />
                {!content && (
                  <PageHeaderButton
                    icon={<SquarePen size={19} />}
                    className="text-ink-2 [&_svg]:stroke-2"
                    disabled={!chat?.messages.length}
                    aria-label={t("chat.new")}
                    onClick={() =>
                      navigator.replace("aiChat", { sessionId: crypto.randomUUID(), isNew: "1" })
                    }
                  />
                )}
              </>
            }
          />
          <BottomSheet
            open={branchPicker}
            title={t("chat.branches")}
            onClose={() => setBranchPicker(false)}
          >
            <div className="flex flex-col px-5 pb-6">
              {chat?.branches?.map(branch => (
                <button
                  key={branch.id}
                  type="button"
                  disabled={running || branch.active}
                  aria-current={branch.active ? "true" : undefined}
                  className="text-ink-1 min-h-12 py-3 text-left disabled:opacity-50"
                  onClick={() =>
                    void switchChatBranch(props.sessionId, branch.id)
                      .then(changed => {
                        if (changed) setBranchPicker(false);
                      })
                      .catch(error =>
                        toast.error(error instanceof Error ? error.message : t("error.load"))
                      )
                  }
                >
                  {branch.title || t("chat.new")}
                </button>
              ))}
            </div>
          </BottomSheet>
          {content && (
            <SourceBar contentId={content.contentId} title={content.title} quote={content.quote} />
          )}
          {!model ? (
            <div className="flex-1 overflow-y-auto px-4">
              <ChatSetup hasProvider={providers.length > 0} onSetup={openSettings} />
            </div>
          ) : (
            <>
              <ChatMessages
                messages={chat?.messages ?? []}
                running={running}
                empty={
                  content ? (
                    <p className="text-ink-3 text-tau-meta px-6 pt-10 text-center leading-relaxed">
                      {content.quote ? t("content.quoteHint") : t("content.wholeHint")}
                    </p>
                  ) : (
                    <ChatEmpty
                      databaseName={databaseName}
                      onPick={text => void send(text)}
                      onOpenSession={sessionId => navigator.replace("aiChat", { sessionId })}
                      onOpenHistory={() => navigator.push("aiChatHistory", {})}
                    />
                  )
                }
                onAction={actions.onAction}
                onMenu={actions.onMenu}
                onOpenModelPicker={() => setPicking(true)}
              />
              {(error || loadError) && (
                <div
                  role="alert"
                  className="bg-danger-soft text-tau-meta mx-4 mb-1 flex items-start gap-2.5 rounded-2xl px-3.5 py-2.5"
                >
                  <CircleAlert
                    size={16}
                    className="text-danger mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-ink-2 min-w-0 flex-1 leading-relaxed">
                    <b className="text-ink-1 text-tau-body block font-semibold">
                      {error?.title ?? t("error.load")}
                    </b>
                    {error?.detail ?? workspaceErrorText(loadError)}
                  </span>
                  {error?.action === "settings" && (
                    <button
                      type="button"
                      onClick={openSettings}
                      className="text-accent-text self-center font-semibold"
                    >
                      {t("error.check")}
                    </button>
                  )}
                  {error?.action === "model" && (
                    <button
                      type="button"
                      onClick={() => setPicking(true)}
                      className="text-accent-text self-center font-semibold"
                    >
                      {t("error.changeModel")}
                    </button>
                  )}
                </div>
              )}
              {promptFailed && (
                <button
                  type="button"
                  disabled={running}
                  onClick={() => void sendPresetPrompt()}
                  className="text-accent-text mx-4 mb-2 self-start font-semibold"
                >
                  {t("action.retry")}
                </button>
              )}
              <ChatComposer
                key={databaseName}
                databaseName={databaseName}
                running={running}
                disabled={!!loadError || !ready}
                imageInput={!!modelInfo?.input.includes("image")}
                {...(thinking.level && {
                  thinking: {
                    level: thinking.level,
                    options: thinking.options,
                    onPick: thinking.pick,
                  },
                })}
                {...(content && {
                  placeholder: t("content.placeholder"),
                  mentions,
                  onMentionsChange: setMentions,
                  quickPrompts: (content.quote ? QUOTE_PROMPTS : WHOLE_PROMPTS).map(prompt => ({
                    id: prompt.id,
                    label: t(prompt.labelKey),
                    text: prompt.text,
                  })),
                })}
                onSend={send}
                onStop={() => void stopRun(props.sessionId)}
              />
            </>
          )}
          {actions.sheets}
          <ModelPickerSheet
            open={picking}
            title={t("chat.modelTitle")}
            description={t("chat.modelHint")}
            providers={providers}
            value={model}
            clearable={false}
            onSelect={next => {
              pickModel(next);
              setPicking(false);
            }}
            onOpenProvider={providerId => {
              setPicking(false);
              navigator.push("aiProvider", { providerId });
            }}
            onClose={() => setPicking(false)}
          />
        </div>
      </div>
    </PortalScope>
  );
}
