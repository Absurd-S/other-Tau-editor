// 仅在内存暂存系统分享转交 AI 对话的图片 data URL，避免路由参数携带大体积 base64，
// 同时让 shareIntake 模块不静态依赖 features/aiChat（保证 iOS 非满血包零 AI 代码引入）。

const MAX_PENDING_SESSIONS = 4;
const pendingImagesBySession = new Map<string, string[]>();

export function setPendingAiShareImages(sessionId: string, images: readonly string[]): void {
  const clean = images.filter(item => item.trim().length > 0);
  if (clean.length === 0) {
    pendingImagesBySession.delete(sessionId);
    return;
  }
  if (
    !pendingImagesBySession.has(sessionId) &&
    pendingImagesBySession.size >= MAX_PENDING_SESSIONS
  ) {
    throw new Error("SHARE_AI_PENDING_FULL: 请先完成已有的图片转交，再重试本次分享");
  }
  pendingImagesBySession.set(sessionId, clean);
}

export function getPendingAiShareImages(sessionId: string): string[] {
  return [...(pendingImagesBySession.get(sessionId) ?? [])];
}

export function clearPendingAiShareImages(sessionId: string): void {
  pendingImagesBySession.delete(sessionId);
}
