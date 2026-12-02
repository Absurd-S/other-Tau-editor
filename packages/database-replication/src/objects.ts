import type { ReplicaObjectProvider } from "./transport";

/** 内容寻址对象已由不可变协议确认时，只查元数据，不重传原字节。 */
export async function replicaObjectExists(
  provider: ReplicaObjectProvider,
  name: string
): Promise<boolean> {
  let after: string | undefined,
    found = false;
  const cursors = new Set<string>();
  do {
    const page = await provider.list(name, after);
    if (
      !page ||
      !Array.isArray(page.names) ||
      page.names.length > 1 ||
      page.names.some(item => item !== name) ||
      (found && page.names.length) ||
      (page.next !== undefined && typeof page.next !== "string")
    )
      throw new Error("不可变对象的准确列举回执无效");
    if (page.next && (!page.names.length || cursors.has(page.next)))
      throw new Error("不可变对象的准确列举游标没有前进");
    found ||= page.names.length === 1;
    after = page.next || undefined;
    if (after) cursors.add(after);
  } while (after);
  return found;
}
