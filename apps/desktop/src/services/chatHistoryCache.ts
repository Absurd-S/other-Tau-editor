import type { ChatMessage, ChatSessionMessage } from "@/types";
import { chatIdentity } from "./chatDatabase";

/** 空闲条目最多保留几条：超出按最近使用淘汰；在跑、等待交互、有队列/插话、挂着的不计入也不淘汰 */
const MAX_IDLE_CONVERSATIONS = 20;
// 只计算消息载荷的 UTF-16 预算，避免为了回收再序列化一份完整历史。
const MAX_IDLE_PAYLOAD_BYTES = 64 * 1024 * 1024;
const payloadSizes = new WeakMap<ChatSessionMessage[], number>();

function payloadBytes(messages: ChatSessionMessage[]) {
  const cached = payloadSizes.get(messages);
  if (cached !== undefined) return cached;
  let chars = 0;
  for (const message of messages) {
    if (typeof message.content === "string") chars += message.content.length;
    else
      for (const part of message.content)
        chars += (part.type === "text" ? part.text : part.type === "image" ? part.image : part.file)
          .length;
    chars += message.reasoning_content?.length ?? 0;
    for (const call of message.tool_calls ?? []) chars += call.function.arguments?.length ?? 0;
    if ("assistant_blocks" in message) {
      for (const block of message.assistant_blocks ?? []) {
        if (block.type === "tool_call") {
          chars += block.toolCall.function.arguments?.length ?? 0;
          chars += block.execution?.input.length ?? 0;
          chars += block.execution?.output?.length ?? 0;
        } else chars += block.content.length;
      }
    }
    if (chars * 2 > MAX_IDLE_PAYLOAD_BYTES) break;
  }
  payloadSizes.set(messages, chars * 2);
  return chars * 2;
}

export const cachedPayloadBytes = (messages: ChatSessionMessage[]) =>
  payloadSizes.get(messages) ?? 0;

interface HistoryEntry {
  key: string;
  chat: ChatMessage;
  lastUsed: number;
  idle: boolean;
  onIdle?(): void;
  evict(): void;
}

// 两端按需加载，只在回收时读取现有持有者，不另存一份消息。
let runtimeHistory: () => HistoryEntry[] = () => [];
let openedHistory: () => HistoryEntry[] = () => [];
export function registerRuntimeHistory(read: () => HistoryEntry[]) {
  runtimeHistory = read;
}
export function registerOpenedHistory(read: () => HistoryEntry[]) {
  openedHistory = read;
}

const readers = new Map<string, number>();
export function retainChatHistory(id: string) {
  const key = chatIdentity(id);
  readers.set(key, (readers.get(key) ?? 0) + 1);
  return () => {
    const remaining = (readers.get(key) ?? 1) - 1;
    if (remaining) readers.set(key, remaining);
    else readers.delete(key);
    scheduleChatHistorySweep();
  };
}

let scheduled = false;
export function scheduleChatHistorySweep() {
  if (scheduled) return;
  scheduled = true;
  // 同一轮提交先卸载旧视图再挂载新视图，等挂载计数稳定后再回收。
  queueMicrotask(() => {
    scheduled = false;
    sweepChatHistory();
  });
}

export function sweepChatHistory(limit = MAX_IDLE_CONVERSATIONS, budget = MAX_IDLE_PAYLOAD_BYTES) {
  // 有运行时的对话由它判断忙闲，并在淘汰时一并释放 store。
  const entries = new Map<string, HistoryEntry>();
  for (const entry of [...openedHistory(), ...runtimeHistory()]) {
    const id = chatIdentity(entry.chat.id, entry.chat.databaseName);
    if (!readers.has(id)) entries.set(id, entry);
  }
  const idle = [...entries.values()]
    .filter(entry => entry.idle)
    .sort((a, b) => b.lastUsed - a.lastUsed);
  const evicted: string[] = [];
  for (const entry of idle) {
    entry.onIdle?.();
    const size = payloadBytes(entry.chat.messages);
    if (limit > 0 && size <= budget) {
      limit--;
      budget -= size;
    } else {
      entry.evict();
      evicted.push(entry.key);
    }
  }
  return evicted;
}
