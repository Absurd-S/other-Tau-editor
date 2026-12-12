import { serializeContentMarkdown } from "../../features/contentExport/exportContent";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../services/content-write-context";
import { getContentDetail, type BatchItem } from "../../services/tauri";
import { isDatabaseReplaced } from "./batchOperations";

export async function buildBatchMarkdown(
  database: string,
  items: readonly BatchItem[],
  signal: AbortSignal
) {
  const context = await captureContentWriteContext(database);
  const sections: string[] = [];
  let failed = 0;
  let empty = 0;
  for (const item of items) {
    if (signal.aborted) return null;
    assertContentWriteContext(context);
    try {
      if (!item.contentId) {
        empty++;
        continue;
      }
      const detail = await getContentDetail(item.contentId, context);
      if (signal.aborted) return null;
      assertContentWriteContext(context);
      const markdown = serializeContentMarkdown(detail.content, item.title);
      if (markdown) sections.push(markdown);
      else empty++;
    } catch (error) {
      if (isDatabaseReplaced(error)) throw error;
      failed++;
    }
  }
  assertContentWriteContext(context);
  return { context, markdown: sections.join("\n\n---\n\n"), count: sections.length, failed, empty };
}
