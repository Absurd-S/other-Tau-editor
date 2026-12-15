import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { resourceMimeFromBytes } from "@tau/collaboration";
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

// 后缀来自业务记录，只允许与文件头相符的常用格式交给系统。
function matchingExtensions(bytes: Buffer): string[] {
  const header = bytes.toString("latin1");
  const mime = resourceMimeFromBytes(bytes);
  if (mime === "image/jpeg") return ["jpg", "jpeg"];
  if (mime === "audio/mp4") return ["m4a", "mp4"];
  if (mime?.startsWith("image/")) return [mime.slice(6)];
  if (header.startsWith("%PDF-")) return ["pdf"];
  if (header.startsWith("PK\x03\x04"))
    return ["zip", "docx", "xlsx", "pptx", "epub", "odt", "ods", "odp", "pages", "numbers", "key"];
  if (header.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")) return ["doc", "xls", "ppt"];
  if (header.startsWith("RIFF")) {
    if (header.slice(8, 12) === "WAVE") return ["wav"];
    if (header.slice(8, 12) === "AVI ") return ["avi"];
  }
  if (header.startsWith("OggS")) return ["ogg", "opus", "oga", "ogv"];
  if (header.startsWith("fLaC")) return ["flac"];
  if (header.startsWith("ID3") || (bytes[0] === 255 && (bytes[1] & 224) === 224))
    return ["mp3", "aac"];
  if (header.startsWith("\x1a\x45\xdf\xa3")) return ["webm", "mkv"];
  if (header.slice(4, 8) === "ftyp") return ["mp4", "mov", "m4a", "m4v", "heic"];
  if (header.startsWith("7z\xbc\xaf\x27\x1c")) return ["7z"];
  if (header.startsWith("Rar!\x1a\x07")) return ["rar"];
  if (header.startsWith("MZ") || header.startsWith("\x7fELF") || header.startsWith("#!")) return [];
  if (!header.includes("\0") || header.startsWith("\xff\xfe") || header.startsWith("\xfe\xff"))
    return ["txt", "md", "markdown", "csv", "tsv", "json", "html", "htm", "rtf", "xml"];
  return [];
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
