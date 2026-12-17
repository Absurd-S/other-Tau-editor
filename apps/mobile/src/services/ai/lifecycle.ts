import type { MobileAiService } from "./service";

// 首发建会话、改名和历史回退都早于运行登记，切后台时要等这段提交完成。
const submissions = new Set<Promise<unknown>>();

export function trackAiSubmission<T>(submission: Promise<T>): Promise<T> {
  submissions.add(submission);
  return submission.finally(() => submissions.delete(submission));
}

/** 只绑定宿主生命周期，不创建页面，也不在恢复前台时重放任务。 */
export function bindMobileAiLifecycle(
  service: MobileAiService,
  owner: Document | undefined = typeof document === "undefined" ? undefined : document,
  onError?: (error: unknown) => void
): () => void {
  if (!owner) return () => undefined;
  const observe = (operation: Promise<void>) => {
    void operation.catch(error => {
      try {
        onError?.(error);
      } catch {
        /* 观察者不拥有运行生命周期。 */
      }
    });
  };
  const hide = () => observe(service.lifecycle.suspend([...submissions]));
  const show = () => {
    if (owner.visibilityState !== "hidden") observe(service.lifecycle.resume());
  };
  const visibility = () => (owner.visibilityState === "hidden" ? hide() : show());
  owner.addEventListener("visibilitychange", visibility);
  owner.defaultView?.addEventListener("pagehide", hide);
  owner.defaultView?.addEventListener("pageshow", show);
  visibility();
  return () => {
    owner.removeEventListener("visibilitychange", visibility);
    owner.defaultView?.removeEventListener("pagehide", hide);
    owner.defaultView?.removeEventListener("pageshow", show);
  };
}
