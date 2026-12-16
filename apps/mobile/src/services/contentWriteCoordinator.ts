import { PluginConflictError } from "@tau/plugins";
import type { ContentWriteContext } from "./content-write-context";
import type { ContentDetailResponse } from "../types";

type Writer = {
  flush(): Promise<boolean>;
  clean(): boolean;
  receive?(head: ContentDetailResponse): Promise<boolean>;
};
const writers = new Map<string, Set<Writer>>();
const keyOf = (library: string, document: string) => JSON.stringify([library, document]);
const operations = new Map<string, Promise<unknown>>();

// 只通知当前代次的活动视图，包含没有注册保存动作的只读视图。
const readers = new Set<{ context: ContentWriteContext; refresh(trace?: unknown): void }>();

export function registerReplicaReader(
  context: ContentWriteContext,
  refresh: (trace?: unknown) => void
) {
  const reader = { context, refresh };
  readers.add(reader);
  refresh();
  return () => {
    readers.delete(reader);
  };
}

export function refreshReplicaReaders(context: ContentWriteContext, trace?: unknown) {
  for (const reader of readers) {
    const target = reader.context;
    if (
      target.database === context.database &&
      target.generation === context.generation &&
      target.version === context.version
    )
      reader.refresh(trace);
  }
}

export function contentWritesSettled(): boolean {
  return (
    operations.size === 0 &&
    [...writers.values()].every(entries => [...entries].every(writer => writer.clean()))
  );
}

/** 同一资料代次内的正文初始化与候选提交串行，界面输入不持有这个锁。 */
export function serializeContentWrite<T>(
  context: ContentWriteContext,
  document: string,
  write: () => Promise<T>
): Promise<T> {
  const key = JSON.stringify([context.database, context.generation, context.version, document]);
  const next = (operations.get(key) ?? Promise.resolve()).catch(() => undefined).then(write);
  operations.set(key, next);
  return next.finally(() => {
    if (operations.get(key) === next) operations.delete(key);
  });
}

/** 活动编辑视图保留草稿的所有权；外部修改必须先冲洗，且不能越过新输入。 */
export function registerContentWriter(library: string, document: string, writer: Writer) {
  const key = keyOf(library, document);
  const entries = writers.get(key) ?? new Set<Writer>();
  entries.add(writer);
  writers.set(key, entries);
  return () => {
    entries.delete(writer);
    if (!entries.size) writers.delete(key);
  };
}

export function hasContentWriters(library: string, document: string): boolean {
  return Boolean(writers.get(keyOf(library, document))?.size);
}

export async function flushContentWriters(
  library: string,
  document: string,
  head?: ContentDetailResponse
) {
  const entries = [...(writers.get(keyOf(library, document)) ?? [])];
  if (!entries.length) return;
  for (const writer of entries) {
    if (head && writer.receive && !(await writer.receive(head))) return { pending: true };
    if (head?.stateIntent && !writer.receive) return { pending: true };
    if (!(await writer.flush())) return { pending: true };
  }
  return {
    pending: [...(writers.get(keyOf(library, document)) ?? [])].some(writer => !writer.clean()),
  };
}

export async function prepareContentWrite(library: string, document: string) {
  if ((await flushContentWriters(library, document))?.pending)
    throw new PluginConflictError("编辑器有尚未保存的输入");
  return () => {
    for (const writer of writers.get(keyOf(library, document)) ?? [])
      if (!writer.clean()) throw new PluginConflictError("准备修改期间用户继续输入，请重新读取");
  };
}
