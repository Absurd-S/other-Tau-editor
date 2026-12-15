import remarkParse from "remark-parse";
import { unified } from "unified";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";

const parser = unified().use(remarkParse);
export const clipImage =
  /^~\/\.editor\/resources\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.(?:png|jpe?g|webp|gif|avif)$/i;
export function imageUrls(input: string | Uint8Array) {
  const markdown =
    typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
  const urls = new Set<string>();
  if (markdown.includes("~/.editor/resources/") || markdown.includes(RESOURCE_REFERENCE_PREFIX)) {
    const visit = (node: { type: string; url?: string; children?: (typeof node)[] }) => {
      if (
        node.type === "image" &&
        node.url &&
        (clipImage.test(node.url) || /^tau-resource:[a-f0-9]{64}$/.test(node.url))
      )
        urls.add(node.url);
      node.children?.forEach(visit);
    };
    visit(parser.parse(markdown));
  }
  return urls;
}
