import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { matchingExtensions } from "../../../../shared/attachment-format";
import { containsPath } from "./files";

const WEEK = 7 * 24 * 60 * 60 * 1000;

export function attachmentName(value: string) {
  const leaf = path.win32
    .basename(value)
    .replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, "_")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!leaf || /^(con|prn|aux|nul|com[¹²³1-9]|lpt[¹²³1-9]) *(?:\.|$)/i.test(leaf))
    return "attachment" + path.extname(leaf);
  const extension = path.extname(leaf);
  const stem = path.basename(leaf, extension);
  return Array.from(stem).slice(0, 52).join("") + (extension.length <= 12 ? extension : "");
}

async function fileHeader(source: string) {
  const file = await fs.open(source, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function htmlContentType(source: string) {
  const bytes = await fileHeader(source);
  if (!bytes.length || !matchingExtensions(bytes).includes("html"))
    throw new Error("RESOURCE_INVALID_FORMAT");
  // 明确声明编码的历史网页交给浏览器按 BOM / meta 识别。
  return /<meta\b[^>]*charset\s*=/i.test(bytes.toString("latin1"))
    ? "text/html"
    : "text/html; charset=utf-8";
}

export async function copyNameForOpen(source: string, suggested: string) {
  const formats = matchingExtensions(await fileHeader(source));
  const name = attachmentName(suggested);
  const ext = path.extname(name).slice(1).toLowerCase();
  if (formats.includes(ext)) return name;
  if ((!ext || ext === "bin") && formats.length === 1)
    return path.parse(name).name + "." + formats[0];
  return null;
}

export const copyRoot = (userData: string) => path.join(userData, "attachment-copies");

export async function createAttachmentCopy(
  root: string,
  source: string,
  name: string,
  check: () => void
) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(root)).isDirectory()) throw new Error("RESOURCE_OUTSIDE_LIBRARY");
  const { size } = await fs.stat(source);
  const space = await fs.statfs(root);
  if (space.bavail * space.bsize < size) throw new Error("ENOSPC");
  const folder = await fs.mkdtemp(path.join(root, "copy-"));
  const target = path.join(folder, attachmentName(name));
  const hash = createHash("sha256");
  try {
    check();
    await pipeline(
      createReadStream(source),
      async function* (chunks) {
        for await (const chunk of chunks) {
          check();
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(target, { flags: "wx", mode: 0o600 })
    );
    check();
    if ((await fs.stat(target)).size !== size) throw new Error("RESOURCE_CHANGED");
    const final = folder + "-" + hash.digest("hex");
    await fs.rename(folder, final);
    return path.join(final, path.basename(target));
  } catch (error) {
    await fs.rm(target, { force: true });
    await fs.rmdir(folder);
    throw error;
  }
}

// Windows 回收站会拒绝正在使用的文件，其他平台先检查打开的文件描述符。
async function canRetire(filename: string) {
  if (process.platform === "win32") return true;
  try {
    await promisify(execFile)(
      process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof",
      ["-t", "--", filename],
      { timeout: 5000 }
    );
    return false;
  } catch (error) {
    const result = error as { code?: number; stderr?: string; stdout?: string };
    return result.code === 1 && result.stderr === "" && result.stdout === "";
  }
}

/** 仅回收本应用创建且未被改写的副本，目录内有其他材料时保留。 */
export async function cleanupAttachmentCopies(
  root: string,
  retire: (file: string) => Promise<void>
) {
  const info = await fs.lstat(root).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info?.isDirectory()) return;
  const folders = await fs.readdir(root, { withFileTypes: true });
  for (const folder of folders) {
    if (!folder.isDirectory() || !/^copy-[a-zA-Z0-9]{6}-[a-f0-9]{64}$/.test(folder.name)) continue;
    try {
      const directory = path.join(root, folder.name);
      const entries = await fs.readdir(directory, { withFileTypes: true });
      if (entries.length !== 1 || !entries[0].isFile()) continue;
      const filename = path.join(directory, entries[0].name);
      const before = await fs.lstat(filename);
      if (
        Date.now() - Math.max(before.mtimeMs, before.atimeMs) < WEEK ||
        !containsPath(await fs.realpath(root), await fs.realpath(filename))
      )
        continue;
      if (!(await canRetire(filename))) continue;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(filename)) hash.update(chunk);
      if (!folder.name.endsWith("-" + hash.digest("hex"))) continue;
      const after = await fs.lstat(filename);
      if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) continue;
      await retire(filename);
      await fs.rmdir(directory);
    } catch (error) {
      console.warn("[attachments] 无法回收旧副本，保留文件", error);
    }
  }
}
