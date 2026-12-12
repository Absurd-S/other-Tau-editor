import fs from "node:fs/promises";
import path from "node:path";
import {
  hashLibraryFile,
  collectLibraryTree,
  validateLibraryTreePaths,
  type LibraryFile,
  type LibraryTree,
} from "./tree";
import { isMissingFile } from "./error";
import { linkOrCopyExclusive, syncLibraryDirectory } from "./files";

async function verifiedFile(filename: string, expected: LibraryFile) {
  const before = await fs.lstat(filename);
  if (
    !before.isFile() ||
    (await fs.realpath(filename)) !== filename ||
    before.size !== expected.size ||
    (await hashLibraryFile(filename)) !== expected.digest
  )
    throw new Error("REPLICA_PUBLICATION_DAMAGED: 发布材料与完整副本不符，原文件保留");
  const after = await fs.lstat(filename);
  if (
    [before.dev, before.ino, before.size, before.mtimeMs, before.ctimeMs].join(":") !==
    [after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs].join(":")
  )
    throw new Error("REPLICA_PUBLICATION_CHANGED: 校验期间发布材料已变化");
  return after;
}

/** 普通库标记由调用方最后提交；恢复时只接纳同一完整副本，永不覆盖目标。 */
export async function transferReplicaPublication(
  source: string,
  target: string,
  tree: LibraryTree,
  check: () => void
): Promise<void> {
  validateLibraryTreePaths(source, tree);
  validateLibraryTreePaths(target, tree);
  const remaining = await collectLibraryTree(source);
  const allowedFiles = new Set(tree.files.map(file => file.relative));
  const allowedDirectories = new Set(tree.directories);
  if (
    remaining.files.some(file => !allowedFiles.has(file.relative)) ||
    remaining.directories.some(relative => !allowedDirectories.has(relative))
  )
    throw new Error("REPLICA_PUBLICATION_CHANGED: 暂存目录出现未知材料，原文件保留");
  for (const relative of [...tree.directories].sort((a, b) => a.length - b.length)) {
    check();
    const directory = path.join(target, relative);
    await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    if (!(await fs.lstat(directory)).isDirectory() || (await fs.realpath(directory)) !== directory)
      throw new Error("REPLICA_PUBLICATION_CHANGED: 发布目录不能是链接或其他文件");
  }
  for (const file of tree.files) {
    if (file.relative === "library.json" || file.relative === "publication.json") continue;
    check();
    const input = path.join(source, file.relative),
      output = path.join(target, file.relative);
    const existing = await fs.lstat(output).catch(error => {
      if (isMissingFile(error)) return;
      throw error;
    });
    if (!existing) {
      await verifiedFile(input, file);
      await linkOrCopyExclusive(input, output).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
    }
    await verifiedFile(output, file);
    await syncLibraryDirectory(path.dirname(output));
    const remaining = await fs.lstat(input).catch(error => {
      if (isMissingFile(error)) return;
      throw error;
    });
    if (remaining) {
      const verified = await verifiedFile(input, file);
      if (remaining.dev !== verified.dev || remaining.ino !== verified.ino)
        throw new Error("REPLICA_PUBLICATION_CHANGED: 原暂存文件已替换，停止清理");
      await fs.unlink(input);
      await syncLibraryDirectory(path.dirname(input));
    }
    check();
  }
  for (const relative of [...tree.directories].sort((a, b) => b.length - a.length))
    await syncLibraryDirectory(path.join(target, relative));
}
