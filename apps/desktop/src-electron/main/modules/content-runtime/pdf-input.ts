import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchMediaStream } from "../../services/online-video-stream-request";
import { prepareReplicaFileSource } from "../database-replication/resource-source";
import { replicaFilePreparation } from "./file-source-input";

export class PdfHashMismatch extends Error {}

export async function preparePdfSnapshot(
  db: Database.Database,
  source: { url: string } | { path: string },
  check: () => void,
  expectedHash?: string | null
) {
  check();
  const preparation = replicaFilePreparation(db, () => undefined);
  const importFile = async (path: string) => {
    // 登录页也可能返回 200，校验暂存文件后才能发布资源清单。
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(1024), 0, 1024, 0);
      if (!buffer.subarray(0, bytesRead).includes("%PDF-"))
        throw new Error("文件不是有效的 PDF，请检查链接或选择本地 PDF");
      if (expectedHash) {
        const hash = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false, start: 0 }))
          hash.update(chunk);
        if (hash.digest("hex") !== expectedHash.toLowerCase()) throw new PdfHashMismatch();
      }
    } finally {
      await file.close();
    }
    check();
    preparation.check();
    return preparation.files.importFile(path, preparation.check);
  };
  if ("url" in source)
    return prepareReplicaFileSource(source.url, {
      ...preparation,
      download: async url => {
        try {
          const response = await fetchMediaStream({ url }, { signal: AbortSignal.timeout(60_000) });
          if (response.status === 200) return response;
          await response.body?.cancel();
        } catch {
          throw new Error("无法下载 PDF，请检查网络或在浏览器中下载副本");
        }
        throw new Error("无法获取完整 PDF，请在浏览器中下载副本");
      },
      files: { importFile },
    });

  // 用户选择的文件可能在校验与入库之间被修改。
  const directory = await mkdtemp(join(tmpdir(), "tau-pdf-"));
  try {
    const path = join(directory, "original.pdf");
    await copyFile(source.path, path);
    return await importFile(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
