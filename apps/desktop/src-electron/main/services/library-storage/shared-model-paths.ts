import path from "node:path";
import type { LibraryLocation, SharedModelPaths } from "@/commands/contracts/library-storage";
import type { ModelStorageKind } from "@/commands/contracts/model-storage";
import { LibraryStorageError } from "./error";
import { canonicalDirectory, containsPath, isAbsoluteDirectory } from "./files";

const kinds = ["transcription", "embedding"] as const;

export function readSharedModels(value: unknown): SharedModelPaths | undefined {
  if (value === undefined) return;
  const state = value as SharedModelPaths;
  if (
    !state ||
    (state.systemDriveAccepted !== undefined && typeof state.systemDriveAccepted !== "boolean") ||
    !isAbsoluteDirectory(state.root) ||
    kinds.some(
      kind =>
        !isAbsoluteDirectory(state[kind]) ||
        !Array.isArray(state.pending?.[kind]) ||
        !state.pending[kind].every(id => typeof id === "string")
    )
  )
    throw new LibraryStorageError("invalid-registry", "本机模型位置登记损坏，已保留原配置");
  return state;
}

export function overlaps(a: string, b: string) {
  return containsPath(a, b) || containsPath(b, a);
}

export function sharedModelPaths(
  libraries: LibraryLocation[],
  active: LibraryLocation,
  app: string
): SharedModelPaths {
  const parent =
    active.layout === "directory" ? path.dirname(active.root) : path.join(app, "libraries");
  const independent = libraries.filter(item => item.layout === "directory");
  const sources = libraries.filter(item => !item.detached);
  const ids = [active.id, ...sources.filter(item => item.id !== active.id).map(item => item.id)];
  const external = (kind: ModelStorageKind) => {
    const paths = new Set(
      sources.flatMap(item => {
        const directory = item.modelDirectories[kind];
        return directory && !independent.some(other => overlaps(other.root, directory))
          ? [directory]
          : [];
      })
    );
    return paths.size === 1 ? [...paths][0] : undefined;
  };
  const speech = external("transcription");
  const vectors = external("embedding");
  const reserved = independent.map(item => item.root);
  for (const value of [speech, vectors])
    if (value && !containsPath(value, parent)) reserved.push(value);
  if (independent.some(item => containsPath(item.root, parent)))
    throw new LibraryStorageError("invalid-path", "公共模型目录不能位于数据库内");
  let root = path.join(parent, "models");
  for (let n = 1; reserved.some(existing => overlaps(existing, root)); n++)
    root = path.join(parent, "Tau Models" + (n === 1 ? "" : " " + n));
  const transcription =
    speech && !overlaps(speech, root) ? speech : path.join(root, "transcription");
  const embedding = vectors && !overlaps(vectors, root) ? vectors : path.join(root, "embedding");
  return { root, transcription, embedding, pending: { transcription: ids, embedding: [...ids] } };
}

export async function validateSharedDirectory(
  libraries: LibraryLocation[],
  state: SharedModelPaths,
  kind: ModelStorageKind,
  target: string
) {
  if (!kinds.includes(kind) || !isAbsoluteDirectory(target))
    throw new LibraryStorageError("invalid-path", "公共模型目录无效");
  const directory = await canonicalDirectory(target);
  for (const item of libraries) {
    if (item.layout !== "directory") continue;
    const root = await canonicalDirectory(item.root).catch(() => path.resolve(item.root));
    if (overlaps(directory, root))
      throw new LibraryStorageError("conflict", "公共模型目录不能与数据库目录重叠");
  }
  const other = state[kind === "embedding" ? "transcription" : "embedding"];
  if (
    (path.relative(other, directory) !== "" && overlaps(directory, other)) ||
    overlaps(directory, path.join(state.root, "runtime-packages"))
  )
    throw new LibraryStorageError("invalid-path", "模型目录不能与其他模型目录嵌套或占用运行包目录");
  return directory;
}
