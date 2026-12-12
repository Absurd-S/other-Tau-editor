import type { UserMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { MessageContent } from "@tau/shared/chat-core";
import { AiError, type AiToolResult } from "../contracts";

export function prepareUserContent(content: MessageContent[]): UserMessage["content"] {
  const blocks: Exclude<UserMessage["content"], string> = [];
  for (const item of content) {
    if (item.type === "text") {
      blocks.push({ type: "text", text: item.text });
      continue;
    }
    if (item.type === "image") {
      const data = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(item.image);
      if (data) {
        blocks.push({ type: "image", mimeType: data[1], data: data[2].replace(/[\r\n]/g, "") });
        continue;
      }
    }
    throw new AiError(
      "AI_ATTACHMENT_UNAVAILABLE",
      "附件需要宿主资源解析，不能把其他设备的本机路径当作可用附件"
    );
  }
  if (!blocks.some(block => block.type === "image" || (block.type === "text" && block.text.trim())))
    throw new AiError("AI_SESSION_INVALID", "消息内容不能为空");
  return blocks;
}

export function prepareInlineImages(
  images: readonly { data: string; mimeType: string }[]
): ImageContent[] {
  if (!Array.isArray(images)) throw new AiError("AI_ATTACHMENT_UNAVAILABLE", "图片列表格式无效");
  return images.map(image => {
    if (
      !image ||
      typeof image.data !== "string" ||
      !/^[A-Za-z0-9+/=\r\n]+$/.test(image.data) ||
      !/^image\/[\w.+-]+$/.test(image.mimeType)
    )
      throw new AiError("AI_ATTACHMENT_UNAVAILABLE", "图片必须提供有效的 MIME 与 base64 数据");
    return { type: "image", mimeType: image.mimeType, data: image.data.replace(/[\r\n]/g, "") };
  });
}

export function assertImageSupport(
  model: { input: readonly string[] },
  messages: readonly { content?: unknown }[]
): void {
  const containsImage = messages.some(
    message =>
      Array.isArray(message.content) &&
      message.content.some(block => block && typeof block === "object" && block.type === "image")
  );
  if (containsImage && !model.input?.includes("image"))
    throw new AiError("AI_MODEL_UNAVAILABLE", "所选模型不支持图片输入，请选择支持图片的模型");
}

export const userModelText = (content: UserMessage["content"]): string =>
  typeof content === "string"
    ? content
    : content
        .filter(block => block.type === "text")
        .map(block => block.text)
        .join("");

export function prepareToolResultContent(
  output: AiToolResult,
  model: { input: readonly string[] }
): (TextContent | ImageContent)[] {
  const raw = output.modelContent;
  if (raw === undefined || typeof raw === "string") {
    return [{ type: "text", text: raw ?? output.content }];
  }
  const blocks: (TextContent | ImageContent)[] = [];
  for (const item of raw) {
    if (item.type === "text") {
      blocks.push({ type: "text", text: item.text });
      continue;
    }
    if (item.type === "image") {
      if ("image" in item && typeof item.image === "string") {
        const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(item.image);
        if (!match) {
          throw new AiError(
            "AI_ATTACHMENT_UNAVAILABLE",
            "工具返回的图片必须是有效的 base64 data URL"
          );
        }
        blocks.push({ type: "image", mimeType: match[1], data: match[2].replace(/[\r\n]/g, "") });
        continue;
      }
      if ("data" in item && "mimeType" in item) {
        blocks.push(...prepareInlineImages([{ data: item.data, mimeType: item.mimeType }]));
        continue;
      }
      throw new AiError("AI_ATTACHMENT_UNAVAILABLE", "工具返回的图片块格式无效");
    }
  }
  if (!blocks.length) blocks.push({ type: "text", text: output.content });
  assertImageSupport(model, [{ content: blocks }]);
  return blocks;
}
