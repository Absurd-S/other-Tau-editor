import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isMissingFile, libraryFileDiagnosticCode, LibraryStorageError } from "./error";

export function normalizeLibraryName(value: string): string {
  if (typeof value !== "string") throw new LibraryStorageError("invalid-name", "请输入数据库名称");
  const trimmed = value.trim().normalize("NFC");
  const base = trimmed.replace(/\.db$/i, "");
  if (
    !base ||
    base === "." ||
    base === ".." ||
    base.length > 120 ||
    /[<>:"/\\|?*]/.test(base) ||
    [...base].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    /[. ]$/.test(base) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(base)
  )
    throw new LibraryStorageError("invalid-name", "数据库名称包含不可用的字符或保留名称");
  return base + ".db";
}

export const libraryNameKey = (name: string) => normalizeLibraryName(name).toLowerCase();

export function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

export function isAbsoluteDirectory(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && !value.includes("\0");
}

export async function canonicalDirectory(value: string): Promise<string> {
  if (!isAbsoluteDirectory(value))
    throw new LibraryStorageError("invalid-path", "请选择绝对目录路径");
  try {
    return await fs.realpath(value);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    const parent = path.dirname(value);
    if (parent === value) throw new LibraryStorageError("unavailable", "数据库所在磁盘不可用");
    return path.join(await canonicalDirectory(parent), path.basename(value));
  }
}

export async function requireRegularFile(filename: string): Promise<void> {
  const info = await fs.lstat(filename).catch(error => {
    if (isMissingFile(error))
      throw new LibraryStorageError("unavailable", "数据库文件不存在，请重新定位已有数据库");
    throw error;
  });
  if (!info.isFile() || info.isSymbolicLink())
    throw new LibraryStorageError("invalid-path", "数据库文件不能是目录或链接");
}

export async function syncLibraryDirectory(filename: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fs.open(filename, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** exFAT 不支持硬链接，独占复制也必须保留先到的文件。 */
export async function linkOrCopyExclusive(input: string, output: string): Promise<void> {
  try {
    await fs.link(input, output);
    return;
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error) ||
      !["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV"].includes(String(error.code))
    )
      throw error;
  }
  await fs.copyFile(input, output, fs.constants.COPYFILE_EXCL);
  const handle = await fs.open(output, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function claimLibraryFile(
  directory: string,
  name: string,
  content: string,
  temporaryDirectory = directory
): Promise<void> {
  const temporary = path.join(temporaryDirectory, randomUUID() + ".tmp");
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await linkOrCopyExclusive(temporary, path.join(directory, name)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    await syncLibraryDirectory(directory);
  } finally {
    await fs.unlink(temporary);
  }
}

export async function writeJsonAtomically(
  filename: string,
  value: unknown,
  options: { durable?: boolean } = {}
): Promise<void> {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + "." + randomUUID() + ".tmp";
  try {
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value));
      if (options.durable) await handle.sync();
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, filename);
    if (options.durable) await syncLibraryDirectory(path.dirname(filename));
  } finally {
    await fs.rm(temporary, { force: true }).catch(error =>
      console.warn("[LibraryStorage] 登记临时文件清理失败", {
        code: libraryFileDiagnosticCode(error),
      })
    );
  }
}
