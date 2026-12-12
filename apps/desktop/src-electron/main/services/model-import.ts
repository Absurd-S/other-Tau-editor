import fs from "node:fs/promises";
import path from "node:path";
import type { LibraryLocation } from "@/commands/contracts/library-storage";
import type { ModelStorageKind } from "@/commands/contracts/model-storage";
import type { LibraryRegistry } from "./library-storage/registry";
import { containsPath } from "./library-storage/files";
import { overlaps } from "./library-storage/shared-model-paths";
import type { StoredModel } from "./model-storage-catalog";
import { ModelStorageError, isMissingFile } from "./model-storage-error";
import {
  canonicalDirectory,
  cleanupSourceModels,
  collectModelFiles,
  recognizedModels,
  stageModelMigration,
} from "./model-storage-migration";
import type { RuntimeAssets } from "./runtime-assets";

export async function ensureModelVolume(registry: LibraryRegistry, kind: ModelStorageKind) {
  const state = registry.sharedModels();
  const target = state[kind];
  const managed = target === path.join(state.root, kind);
  // 只在确定父目录仍在线时创建子目录，避免在卸载的挂载点下重建一份空模型。
  const base = managed ? path.dirname(state.root) : target;
  if (!(await fs.stat(base).catch(() => null))?.isDirectory())
    throw new ModelStorageError("unavailable", "模型磁盘不可用，请重新连接或更改存放位置");
  if (kind === "transcription" && managed) {
    const runtime = path.join(state.root, "runtime-packages");
    if (path.relative(await canonicalDirectory(runtime), runtime))
      throw new ModelStorageError("invalid-path", "运行包目录经过链接，已停止写入");
  }
  if (path.relative(await canonicalDirectory(target), target))
    throw new ModelStorageError("invalid-path", "模型目录经过链接，已停止写入");
  return target;
}

export async function importLibraryModels(
  registry: LibraryRegistry,
  runtimes: RuntimeAssets,
  location: LibraryLocation,
  kind: ModelStorageKind,
  catalog: StoredModel[],
  keepCurrent: boolean
) {
  const target = await ensureModelVolume(registry, kind);
  await registry.validateModelTarget(kind, target);
  const source = registry.modelDirectoryForLocation(location, kind);
  const internal = location.layout === "directory" && containsPath(location.root, source);
  if (internal) {
    const { marker } = await registry.inspectDirectory(location.root);
    if (marker.id !== location.id || marker.name !== location.name)
      throw new ModelStorageError("source-changed", "原模型所属的数据库已改变");
  }
  const info = await fs.lstat(source).catch(error => {
    if (isMissingFile(error) && !location.modelDirectories[kind]) return null;
    throw error;
  });
  if (
    info &&
    (!info.isDirectory() ||
      info.isSymbolicLink() ||
      path.relative(await fs.realpath(source), source))
  )
    throw new ModelStorageError("invalid-path", "旧模型位置必须是普通目录");
  const same = !path.relative(source, target);
  if (!same && overlaps(source, target))
    throw new ModelStorageError("conflict", "新旧模型目录互相包含");
  const names = info && !same ? await recognizedModels(source, catalog) : [];
  const models = await collectModelFiles(source, names);
  const staged = [];
  const verified = [];
  try {
    if (models.length) await fs.mkdir(target, { recursive: true, mode: 0o700 });
    let conflict: unknown;
    for (const model of models) {
      try {
        staged.push(await stageModelMigration(source, target, [model], () => undefined, kind));
        verified.push(model);
      } catch (error) {
        if (!(error instanceof ModelStorageError) || error.code !== "conflict") throw error;
        if (!keepCurrent) conflict = error;
      }
    }
    const assets =
      kind === "transcription"
        ? await runtimes.prepare(location, source, target, keepCurrent ? "use" : "move")
        : undefined;
    if (conflict) throw conflict;
    for (const stage of staged) await stage.verify();
    await assets?.verify();
    await ensureModelVolume(registry, kind);
    await registry.finishModelImport(kind, location, target);
    // 自选位置可能还有其他使用方，只自动清理本应用管理且已逐文件核验的原件。
    if (internal && !location.modelDirectories[kind]) {
      if (verified.length) await cleanupSourceModels(source, target, verified);
      for (const receipt of assets?.sources ?? []) {
        if (receipt.legacy || !containsPath(source, receipt.source)) continue;
        await runtimes
          .remove(location, source, receipt.id, { receipt, destination: target })
          .catch(error => console.warn("[ModelStorage] 保留无法安全清理的旧运行包", error));
      }
    }
  } finally {
    for (const stage of staged) await stage.dispose();
  }
}
