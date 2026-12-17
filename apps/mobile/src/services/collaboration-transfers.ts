import { invoke } from "@tauri-apps/api/core";

interface Transfer {
  documentId: string;
  id?: string;
  controller: AbortController;
}
const active = new Set<Transfer>();
let until: number | undefined;
let revision = 0;

function control(id?: string, close = false) {
  return invoke<string>("collab_transfer", { id, revision, until, close });
}

function cancel(task: Transfer) {
  if (task.controller.signal.aborted) return;
  task.controller.abort();
  if (task.id) void control(task.id, true).catch(() => undefined);
}

export function cancelCollaborationTransfers(documentId?: string) {
  for (const task of active) if (!documentId || task.documentId === documentId) cancel(task);
}

export function hasCollaborationTransfers() {
  return active.size > 0;
}

export function limitCollaborationTransfers(deadline?: number) {
  revision++;
  until = deadline;
  for (const task of active) {
    if (task.controller.signal.aborted) continue;
    if (deadline !== undefined && deadline <= Date.now()) cancel(task);
    else if (task.id) void control(task.id).catch(() => cancel(task));
  }
}

export async function withCollaborationTransfer<T>(
  documentId: string,
  run: (id: string, signal: AbortSignal) => Promise<T>
) {
  const task: Transfer = { documentId, controller: new AbortController() };
  active.add(task);
  const check = () => {
    if (task.controller.signal.aborted || (until !== undefined && Date.now() >= until))
      throw new DOMException("协作资源任务已暂停", "AbortError");
  };
  try {
    check();
    const initial = revision;
    task.id = await control();
    check();
    if (initial !== revision) await control(task.id);
    check();
    const result = await run(task.id, task.controller.signal);
    check();
    return result;
  } finally {
    active.delete(task);
    if (task.id) void control(task.id, true).catch(() => undefined);
  }
}
