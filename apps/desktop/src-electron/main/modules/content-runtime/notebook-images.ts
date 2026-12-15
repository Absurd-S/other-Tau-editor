import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import { lstat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import log from "electron-log";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { beginReplicaPlanning } from "../database-replication/planning-load";
import { clipImage, imageUrls } from "./notebook-image-urls";
import { resourceReferenceId, RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import { CLIP_IMAGE_MAX_BYTES } from "@tau/shared/browser-companion";
import databaseModule from "../database";
import { prepareReplicaWrite } from "../database-replication/managed";
import { replicaFilePreparation } from "./file-source-input";
import { hasReplicaResources } from "./resource-input-guard";

type Image = { url: string; id: string };
type SavedImages = { source: string; images: Image[]; pending: boolean };

async function readImageUrls(input: string | Uint8Array, check: () => void) {
  if (
    typeof input === "string" &&
    !input.includes("~/.editor/resources/") &&
    !input.includes(RESOURCE_REFERENCE_PREFIX)
  )
    return [];
  if (process.type !== "browser" || (typeof input === "string" && input.length < 16384))
    return imageUrls(input);
  check();
  const transferList =
    input instanceof Uint8Array &&
    input.buffer instanceof ArrayBuffer &&
    input.byteOffset === 0 &&
    input.byteLength === input.buffer.byteLength &&
    input.byteLength > Buffer.poolSize
      ? [input.buffer]
      : [];
  const worker = new Worker(join(__dirname, "notebook-images-worker.js"), {
    workerData: input,
    transferList,
  });
  worker.once("exit", beginReplicaPlanning());
  return new Promise<Set<string>>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("剪藏解析线程已退出")));
  });
}

export async function prepareNotebookImages(
  db: Database.Database,
  source: string,
  markdown: string | Uint8Array,
  check: () => void,
  uploaded: ReadonlySet<string> | null,
  previous: Image[] = []
) {
  const preparation = replicaFilePreparation(db, check);
  const images = [...previous];
  const known = new Set(images.map(image => image.url));
  let pending = false;
  const urls = await readImageUrls(markdown, check);
  preparation.check();
  let processed = 0;
  for (const url of urls) {
    if (++processed % 64 === 0) {
      await setImmediate();
      preparation.check();
    }
    if (known.has(url) || (uploaded && !uploaded.has(url))) continue;
    if (url.startsWith(RESOURCE_REFERENCE_PREFIX)) {
      const id = resourceReferenceId(url);
      if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(id)) {
        if (uploaded) throw new Error("剪藏图片清单不存在");
        pending = true;
      } else images.push({ url, id });
      continue;
    }
    const path = preparation.localPath(url);
    if (!path) continue;
    try {
      preparation.check();
      const info = await lstat(path);
      if (!info.isFile() || info.size > CLIP_IMAGE_MAX_BYTES)
        throw new Error("剪藏图片文件无效或过大");
      const ref = await preparation.files.importFile(path, preparation.check);
      images.push({ url, id: resourceReferenceId(ref) });
    } catch (error) {
      preparation.check();
      if (uploaded || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      pending = true;
    }
  }
  return { source, images, pending };
}

interface ClipRow {
  id: number;
  source: string;
  markdown_images: string | null;
}
const clips = `SELECT r.id, COALESCE(r.markdown_resource,r.original_path) AS source,r.markdown_images
  FROM vibe_learning_resources r
  WHERE r.resource_type='md' AND r.source_type='remote'
    AND EXISTS(SELECT 1 FROM entity_lineage l WHERE l.dst_kind='vl-resource' AND l.dst_id=CAST(r.id AS TEXT)
      AND l.src_kind='web-page' AND l.relation='clipped_from')`;

function saved(row: ClipRow): SavedImages | undefined {
  if (!row.markdown_images) return;
  const value: SavedImages = JSON.parse(row.markdown_images);
  if (value?.source !== row.source || !Array.isArray(value.images)) return;
  if (
    value.images.every(
      image =>
        image &&
        /^[a-f0-9]{64}$/.test(image.id) &&
        (clipImage.test(image.url) || image.url === RESOURCE_REFERENCE_PREFIX + image.id)
    )
  )
    return value;
}

async function recover(db: Database.Database, name: string, row: ClipRow, content?: string) {
  const previous = saved(row);
  if (previous && !previous.pending) return previous;
  const check = () => {
    if (!db.open || databaseModule.getDatabase(name) !== db || !hasReplicaResources(db))
      throw new Error("Notebook 资料库已切换");
  };
  check();
  let input: string | Uint8Array;
  if (content === undefined) {
    // 后台仅处理本机已有的剪藏，远端正文在用户打开时再检查。
    if (
      !db
        .prepare("SELECT 1 FROM resource_local_files WHERE blob_id=?")
        .get(resourceReferenceId(row.source))
    )
      return;
    input = await replicaFilePreparation(db, check).read(row.source, 32 * 1024 * 1024, false);
  } else input = content;
  const next = await prepareNotebookImages(db, row.source, input, check, null, previous?.images);
  if (next.pending && next.images.length === (previous?.images.length ?? 0)) return previous;
  const preparing = prepareReplicaWrite(db);
  if (preparing) await preparing;
  check();
  const changed = db.transaction(
    () =>
      db
        .prepare(
          `UPDATE vibe_learning_resources SET markdown_images=? WHERE id=?
       AND COALESCE(markdown_resource,original_path)=? AND markdown_images IS ?`
        )
        .run(JSON.stringify(next), row.id, row.source, row.markdown_images).changes
  )();
  if (changed) return next;
  const current = db.prepare(`${clips} AND r.id=?`).get(row.id) as ClipRow | undefined;
  if (current?.source === row.source) return saved(current);
}

export async function recoverNotebookImages(name: string) {
  const db = databaseModule.getDatabase(name);
  if (!db?.open || !hasReplicaResources(db)) return;
  let after = 0;
  const select = db.prepare(`${clips} AND r.id>? AND
    CASE WHEN json_valid(r.markdown_images) THEN json_extract(r.markdown_images,'$.pending') ELSE 1 END=1
    ORDER BY r.id LIMIT 32`);
  while (db.open && databaseModule.getDatabase(name) === db && hasReplicaResources(db)) {
    const rows = select.all(after) as ClipRow[];
    if (!rows.length) break;
    for (const row of rows) {
      after = row.id;
      if (!row.source.startsWith(RESOURCE_REFERENCE_PREFIX)) continue;
      try {
        await recover(db, name, row);
      } catch {
        if (!db.open || databaseModule.getDatabase(name) !== db) return;
        log.warn("[Notebook] 暂时无法补齐剪藏图片，保留原资料", { resourceId: row.id });
      }
    }
    await setImmediate();
  }
}

export async function resolveNotebookImages(
  name: string,
  id: number,
  source: string,
  markdown: string,
  nodes: Descendant[],
  truncated: boolean
) {
  const db = databaseModule.getDatabase(name);
  if (
    !db?.open ||
    !source.startsWith(RESOURCE_REFERENCE_PREFIX) ||
    !markdown.includes("~/.editor/resources/")
  )
    return;
  const row = db.prepare(`${clips} AND r.id=?`).get(id) as ClipRow | undefined;
  if (!row || row.source !== source) return;
  let binding = saved(row);
  if (hasReplicaResources(db) && (!binding || binding.pending)) {
    try {
      binding = await recover(db, name, row, truncated ? undefined : markdown);
    } catch {
      log.warn("[Notebook] 剪藏图片暂不可用，保留正文", { resourceId: id });
    }
  }
  if (!binding?.images.length || !db.open || databaseModule.getDatabase(name) !== db) return;
  const urls = new Map(
    binding.images.map(image => [image.url, RESOURCE_REFERENCE_PREFIX + image.id])
  );
  // 只替换阅读节点，原 Markdown 与批注、摘录使用的字符偏移保持不变。
  function visit(node: Descendant) {
    if (!("children" in node)) return;
    if (
      (node.type === "image" || node.type === "inline-image") &&
      "url" in node &&
      typeof node.url === "string"
    )
      node.url = urls.get(node.url) ?? node.url;
    node.children.forEach(visit);
  }
  nodes.forEach(visit);
}
