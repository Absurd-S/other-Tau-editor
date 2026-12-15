import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute, sep } from "node:path";
import { resolveLibraryResourcePath, type LibraryResourceContext } from "@tau/shared/resource-path";
import { resourceReferenceId } from "@tau/db-schema/replication";
import type { ResourceIssue } from "@/commands/contracts/library-storage";

export class UpgradeIssue extends Error {
  constructor(readonly reason: ResourceIssue) {
    super(reason);
  }
}

export interface UpgradeSource {
  db: Database.Database;
  context: LibraryResourceContext;
  check(): void;
  onChange?(): void;
  importFile(path: string, check: () => void): Promise<string>;
}

export interface FileWitness {
  original: string;
  reference: string;
  digest: string;
}

function managedPath(original: string, context: LibraryResourceContext) {
  if (!original || original.startsWith("tau-") || original.startsWith("data:")) return;
  const path = resolveLibraryResourcePath(original, context);
  if (!isAbsolute(path)) return;
  const local = relative(join(context.directory, "resources"), path);
  if (!local || isAbsolute(local) || local.split(sep)[0] === "..") return;
  if (
    /^(?:blobs|chunks|collaboration|cache)(?:[\\/]|$)|^tau-blob-[a-f0-9]{64}\.bin$|^\./i.test(local)
  )
    return;
  return { path, local };
}

function stamp(path: string, root: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || realpathSync(path) !== join(realpathSync(root), relative(root, path)))
    throw new UpgradeIssue("invalid");
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
}

async function hash(path: string, check: () => void) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    check();
    digest.update(bytes);
  }
  return digest.digest("hex");
}

/** 每行持有自己的文件见证，提交和撤销都不依赖同名文件仍然指向原字节。 */
export class UpgradeFiles {
  private readonly seen = new Map<string, FileWitness>();
  private readonly checks: (() => void)[] = [];
  constructor(private readonly source: UpgradeSource) {}
  get witnesses() {
    return [...this.seen.values()];
  }
  verify() {
    this.source.check();
    for (const check of this.checks) check();
  }
  private guard(original: string) {
    const { context, db } = this.source;
    const file = managedPath(original, context);
    if (!file) return;
    const { path, local } = file;
    const before = stamp(path, context.directory);
    const check = () => {
      if (stamp(path, context.directory) !== before) throw new UpgradeIssue("changed");
      if (db.prepare("SELECT 1 FROM resource_sync_blacklist WHERE file_name=?").get(local))
        throw new UpgradeIssue("excluded");
    };
    check();
    this.checks.push(check);
    return { path, check };
  }
  async replace(original: string, expected?: string) {
    const previous = this.seen.get(original);
    if (previous) return previous.reference;
    const file = this.guard(original);
    if (!file) return original;
    const { path } = file;
    const { db, check, importFile } = this.source;
    const digest = await hash(path, check);
    if (expected && digest !== expected.toLowerCase()) throw new UpgradeIssue("changed");
    check();
    file.check();
    const reference = await importFile(path, check);
    const id = resourceReferenceId(reference);
    if (
      !db
        .prepare(
          "SELECT 1 FROM resource_blobs b JOIN resource_local_files f ON b.id=f.blob_id WHERE b.id=?"
        )
        .get(id)
    )
      throw new UpgradeIssue("invalid");
    this.seen.set(original, { original, reference, digest });
    return reference;
  }
  async verifyOriginals(witnesses: FileWitness[]) {
    for (const { original, digest } of witnesses) {
      const file = this.guard(original);
      if (!file || (await hash(file.path, this.source.check)) !== digest)
        throw new UpgradeIssue("changed");
    }
  }
}
