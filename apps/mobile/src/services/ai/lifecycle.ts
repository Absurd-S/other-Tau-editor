import { AiError } from "@tau/ai/contracts";
import { isMobileForeground, observeMobileLifecycle } from "../mobile-lifecycle";
import type { MobileAiService } from "./service";

// 首发建会话、改名和历史回退都早于运行登记，切后台时要等这段提交完成。
const submissions = new Map<symbol, Promise<unknown>>();

export function trackAiSubmission<T>(submit: (ticket: symbol) => Promise<T>): Promise<T> {
  if (!isMobileForeground())
    return Promise.reject(new AiError("AI_LIBRARY_BUSY", "应用在后台，不能发送新消息"));
  const ticket = Symbol();
  const submission = Promise.resolve().then(() => submit(ticket));
  submissions.set(ticket, submission);
  return submission.finally(() => submissions.delete(ticket));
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
  const sync = (foreground: boolean) => {
    if (foreground) observe(service.lifecycle.resume());
    else observe(service.lifecycle.suspend(new Map(submissions)));
  };
  const stop = observeMobileLifecycle(sync, owner);
  sync(isMobileForeground(owner));
  return stop;
}
