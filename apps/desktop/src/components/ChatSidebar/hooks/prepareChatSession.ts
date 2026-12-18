import { DEFAULT_SYSTEM_PROMPT, buildSessionAwareSystemPrompt } from "@/constants";
import {
  buildPiChatSystemPrompt,
  piChatSessionManager,
  withForcedSkillReadmes,
} from "@/services/piChatSession";
import { resolveChatCwd } from "@/stores/useChatSessionStore";
import type { ChatMessage, Skill } from "@/types";
import type { LLMModelSetting, LLMProviderSetting, PiThinkingLevel } from "@/types/pi-llm";
import { chatIdentity } from "@/services/chatDatabase";
import { createChatViewCache } from "./chatViewCache";
import { SidebarError } from "../sidebar-errors";

// 只保留时间锚点，让连续发送的系统提示保持稳定，不常驻完整提示词。
const promptTimes = createChatViewCache<Date>();
const sessionSystemPromptOf = (chat: ChatMessage, base: string): string => {
  const key = chatIdentity(chat.id, chat.databaseName);
  let time = promptTimes.get(key);
  if (!time) {
    time = new Date();
    promptTimes.set(key, time);
  }
  return buildSessionAwareSystemPrompt(base, time);
};

interface ChatSessionSetup {
  chatProviderConfig: LLMProviderSetting | null;
  chatModelConfig: LLMModelSetting | null;
  skills: Skill[];
  thinkingLevel: PiThinkingLevel;
  chatScope: string;
  customSystemPrompt?: string;
  forcedSkills?: string[];
  toolScope?: string;
  toolContext?: Record<string, unknown>;
}

export async function prepareChatSession(
  chat: ChatMessage,
  {
    chatProviderConfig,
    chatModelConfig,
    skills,
    thinkingLevel,
    chatScope,
    customSystemPrompt,
    forcedSkills = [],
    toolScope,
    toolContext,
  }: ChatSessionSetup
) {
  if (!chatProviderConfig || !chatModelConfig)
    throw new SidebarError("config.required", "请先在设置中配置对话功能的大模型");
  const baseSystem = sessionSystemPromptOf(chat, customSystemPrompt || DEFAULT_SYSTEM_PROMPT);
  const systemPrompt = buildPiChatSystemPrompt(
    baseSystem,
    await withForcedSkillReadmes(skills, forcedSkills),
    forcedSkills
  );
  // 不传历史：pi 从会话文件恢复上下文（草稿首轮以对话 id 新建会话）
  return piChatSessionManager.ensureChatSession({
    databaseName: chat.databaseName,
    chatScope,
    chatId: chat.id,
    ...(chat.sessionFile ? { sessionFile: chat.sessionFile } : {}),
    provider: chatProviderConfig,
    model: chatModelConfig,
    systemPrompt,
    // 只有主对话可选工作目录；学习项目由主进程按场景固定，PDF / 视频笔记在应用数据目录
    cwd: chatScope === "main-chat" ? resolveChatCwd(chat.id) : "",
    ...(chatModelConfig.reasoning ? { thinkingLevel } : {}),
    ...(toolScope ? { toolScope } : {}),
    ...(toolContext ? { toolContext } : {}),
  });
}
