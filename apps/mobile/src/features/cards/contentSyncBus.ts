import type { Descendant } from "slate";
import type { ContentDetailResponse } from "../../types";

type ContentUpdatedPayload = {
  contentId: number;
  content: Descendant[];
  sourceId: string;
  updateTime?: number;
  count?: number;
  document?: ContentDetailResponse;
};

const EVENT_NAME = "mobile-content-updated";
const eventTarget = new EventTarget();

// 新建和非编辑器保存只唤醒归档，不能用保存回执覆盖其他编辑器的草稿。
const preparationEvent = "mobile-content-preparation";
type PreparationRequest = { database: string; contentId: number };

export function requestContentPreparation(database: string, contentId: number | null) {
  if (contentId == null) return;
  eventTarget.dispatchEvent(
    new CustomEvent<PreparationRequest>(preparationEvent, { detail: { database, contentId } })
  );
}

export function subscribeContentPreparation(database: string, onRequest: (id: number) => void) {
  const handle = (event: Event) => {
    const request = (event as CustomEvent<PreparationRequest>).detail;
    if (request.database === database) onRequest(request.contentId);
  };
  eventTarget.addEventListener(preparationEvent, handle);
  return () => eventTarget.removeEventListener(preparationEvent, handle);
}

export function createContentSyncSourceId(): string {
  return `mobile-content-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function publishContentUpdate(payload: ContentUpdatedPayload): void {
  eventTarget.dispatchEvent(
    new CustomEvent<ContentUpdatedPayload>(EVENT_NAME, {
      detail: payload,
    })
  );
}

export function subscribeContentUpdate(
  contentId: number,
  sourceId: string,
  onUpdate: (content: Descendant[], document?: ContentDetailResponse) => void
): () => void {
  const handler = (event: Event) => {
    const customEvent = event as CustomEvent<ContentUpdatedPayload>;
    const payload = customEvent.detail;
    if (!payload) return;
    if (payload.contentId !== contentId) return;
    if (payload.sourceId === sourceId) return;
    onUpdate(payload.content, payload.document);
  };

  eventTarget.addEventListener(EVENT_NAME, handler as EventListener);
  return () => {
    eventTarget.removeEventListener(EVENT_NAME, handler as EventListener);
  };
}

export function subscribeContentUpdateAll(
  onUpdate: (payload: ContentUpdatedPayload) => void
): () => void {
  const handler = (event: Event) => {
    const customEvent = event as CustomEvent<ContentUpdatedPayload>;
    const payload = customEvent.detail;
    if (!payload) return;
    onUpdate(payload);
  };

  eventTarget.addEventListener(EVENT_NAME, handler as EventListener);
  return () => {
    eventTarget.removeEventListener(EVENT_NAME, handler as EventListener);
  };
}
