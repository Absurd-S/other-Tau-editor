// 工具交互宿主：确认卡与提问卡（tools/）经 @tau/chat-ui 的交互宿主从对话状态里读等待项，按单次执行身份对应到工具行。

import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import { activeDatabase } from "../../services/database-runtime";
import { mobileI18n } from "../../services/i18n";
import { askMessages } from "./askMessages";
import {
  configureToolInteractions,
  type PendingToolApproval,
  type PendingToolQuestion,
  type ToolInteractionHost,
} from "@tau/chat-ui/conversation";
import type { AiApproval, AiQuestion } from "../../services/ai";
import {
  answerQuestion,
  requestApprovalRevision,
  resolveApproval,
  useChatStore,
} from "../../services/aiChat/chatController";
import { isWriteTool } from "./tools/presenters";

const interactionText = mobileI18n.get(askMessages).t;
const riskLabel = (risk: string) =>
  risk === "read" || risk === "write" || risk === "execute"
    ? interactionText(`risk.${risk}`)
    : risk;

function findBySession(execution: ToolCallExecutionState) {
  const executionId = execution.metadata?.interactionExecutionId;
  if (typeof executionId !== "string" || !executionId) return null;
  const matches = (item: AiApproval | AiQuestion) =>
    item.executionId === executionId && item.toolCallId === execution.toolCallId;
  for (const chat of Object.values(useChatStore.getState().chats)) {
    if (chat.databaseName !== activeDatabase()) continue;
    const approval = chat.approvals.find(
      item => matches(item) && item.toolName === execution.toolName
    );
    const question = chat.questions.find(matches);
    if (approval || question) return { chat, approval, question };
  }
  return null;
}

/** useSyncExternalStore 要求同一状态读出同一引用：按原等待项缓存映射结果 */
const approvalViews = new WeakMap<AiApproval, PendingToolApproval>();
const questionViews = new WeakMap<AiQuestion, PendingToolQuestion>();

function approvalView(approval: AiApproval) {
  let view = approvalViews.get(approval);
  if (!view) {
    view = {
      requestId: approval.requestId,
      toolName: approval.toolName,
      risk: isWriteTool(approval.toolName) ? "write" : "execute",
      input: JSON.stringify(approval.input ?? {}),
    };
    approvalViews.set(approval, view);
  }
  return view;
}

function questionView(question: AiQuestion) {
  let view = questionViews.get(question);
  if (!view) {
    view = { requestId: question.requestId, payload: question.payload };
    questionViews.set(question, view);
  }
  return view;
}

function createChatInteractionHost(): ToolInteractionHost {
  return {
    subscribe: listener =>
      useChatStore.subscribe((state, previous) => {
        if (state.chats !== previous.chats) listener();
      }),
    approvalOf: execution => {
      const approval = findBySession(execution)?.approval;
      return approval ? approvalView(approval) : undefined;
    },
    questionOf: execution => {
      const question = findBySession(execution)?.question;
      return question ? questionView(question) : undefined;
    },
    isReady: execution => !!findBySession(execution)?.chat.runId,
    decideApproval: async (execution, request, choice) => {
      const found = findBySession(execution);
      if (found?.approval?.requestId === request.requestId)
        await resolveApproval(found.chat.sessionId, found.approval, choice);
    },
    answerQuestion: async (execution, request, answers) => {
      const found = findBySession(execution);
      if (found?.question?.requestId === request.requestId)
        await answerQuestion(found.chat.sessionId, found.question, {
          answers,
          submittedAt: Date.now(),
        });
    },
    riskLabel,
  };
}

export async function requestToolApprovalRevision(
  execution: ToolCallExecutionState,
  requestId: string,
  feedback: string
): Promise<boolean> {
  const found = findBySession(execution);
  if (found?.approval?.requestId !== requestId) return false;
  await requestApprovalRevision(found.chat.sessionId, found.approval, feedback);
  return true;
}

let configured = false;
/** 对话页首次挂载时登记一次；宿主为模块级单例。提问卡由 tools/QuestionCard 渲染，不登记共享的桌面版 */
export function ensureChatInteractions() {
  if (configured) return;
  configured = true;
  configureToolInteractions(createChatInteractionHost());
}
