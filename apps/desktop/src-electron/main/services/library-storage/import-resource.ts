import type { WebContents } from "electron";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LibraryFileScope } from "@/commands/contracts/library-storage";
import database from "../../modules/database";
import { fileContextForEvent } from "./request";

interface Input {
  owner: WebContents;
  check: () => void;
  name: string;
  dispose: () => Promise<void>;
}
const pending = new Map<string, Input>();

/** 临时文件由主进程分配，上传中断或窗口关闭都不留下可被整库同步的半份原件。 */
export async function startResource(owner: WebContents, scope: LibraryFileScope) {
  const original = fileContextForEvent({ sender: owner }, scope);
  let closed = false;
  const check = () => {
    if (closed || owner.isDestroyed()) throw new Error("上传窗口已关闭");
    const current = fileContextForEvent({ sender: owner }, original);
    if (
      original.connectionId !== current.connectionId ||
      original.locationId !== current.locationId
    )
      throw new Error("DATABASE_REPLACED: 上传期间资料库已变化");
  };
  let directory: string | undefined;
  let stage: string | undefined;
  const discard = () => {
    void dispose();
  };
  const dispose = async () => {
    if (closed) return;
    closed = true;
    if (stage) pending.delete(stage);
    owner.off("did-navigate", discard);
    owner.off("destroyed", discard);
    owner.off("render-process-gone", discard);
    if (directory)
      await fs
        .rm(directory, { recursive: true, force: true })
        .catch(error => console.warn("清理资源暂存失败", error));
  };
  try {
    owner.once("did-navigate", discard);
    owner.once("destroyed", discard);
    owner.once("render-process-gone", discard);
    directory = await fs.mkdtemp(join(tmpdir(), "tau-resource-"));
    if (closed) await fs.rm(directory, { recursive: true, force: true });
    check();
    stage = join(directory, "input");
    pending.set(stage, { owner, check, name: original.databaseName, dispose });
    return stage;
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function finishResource(owner: WebContents, stage: string, size: number | null) {
  const input = pending.get(stage);
  if (!input || input.owner !== owner) throw new Error("资源上传请求已失效");
  pending.delete(stage);
  try {
    if (size === null) return "";
    input.check();
    const info = await fs.lstat(stage);
    if (!info.isFile() || info.size !== size) throw new Error("资源上传不完整");
    const result = await database.importReplicaResource(input.name, stage, input.check);
    input.check();
    return result;
  } finally {
    await input.dispose();
  }
}
