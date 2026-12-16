import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  mainReplicaLibraryRequest,
  inspectMainReplicaRegistration,
  type ReplicaLibraryRequest,
} from "@tau/database-replication/main/registration";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import {
  readReplicaPairing,
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
} from "@tau/database-replication/registration";
import type { LibraryDirectoryMarker } from "@/commands/contracts/library-storage";
import { assertCurrentMainSchema } from "../../modules/main-schema";
import { withLibraryDatabaseSnapshot } from "./database-files";
import {
  canonicalDirectory,
  claimLibraryFile,
  linkOrCopyExclusive,
  normalizeLibraryName,
  requireRegularFile,
  syncLibraryDirectory,
  writeJsonAtomically,
} from "./files";
import { isMissingFile } from "./error";
import type { LibraryRegistry } from "./registry";
import type { prepareDesktopReplicaLibrary } from "./replica-creation";
import { withDesktopReplicaCandidate } from "./replica-library-scope";
import { transferReplicaPublication } from "./replica-publication-files";
import {
  copyLibraryTree,
  fingerprintLibraryTree,
  isHashedLibraryTree,
  validateLibraryTreePaths,
  verifyLibraryTree,
  type LibraryTree,
} from "./tree";

type PublicationInput = Parameters<typeof prepareDesktopReplicaLibrary>[0] & {
  readonly parent: string;
  readonly registry: LibraryRegistry;
  readonly signal?: AbortSignal;
};
interface Owner {
  format: "tau-replica-publication";
  version: 1;
  id: string;
  request: ReplicaLibraryRequest;
  target: string;
  sourceId: string;
}
interface Journal {
  owner: Owner;
  phase: "copying" | "ready" | "published" | "committed";
  staging: string;
  stagingIdentity: string;
  original: LibraryTree;
  installed?: LibraryTree;
  retainedCandidates: string[];
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const damaged = () => new Error("REPLICA_PUBLICATION_DAMAGED: 发布归属或恢复材料损坏，原文件保留");
const identity = (info: { dev: number; ino: number }) => `${info.dev}:${info.ino}`;

async function readJson(filename: string): Promise<unknown | undefined> {
  try {
    await requireRegularFile(filename);
    return JSON.parse(await fs.readFile(filename, "utf8"));
  } catch (error) {
    if (
      isMissingFile(error) ||
      (error instanceof Error && "code" in error && error.code === "unavailable")
    )
      return;
    throw error;
  }
}
function owner(value: unknown, expected: Omit<Owner, "id">): Owner {
  if (!record(value) || typeof value.id !== "string" || !/^[A-Za-z\d_-]{1,128}$/.test(value.id))
    throw damaged();
  const result: Owner = { ...expected, id: value.id };
  if (canonicalJson(value) !== canonicalJson(result))
    throw new Error("REPLICA_PUBLICATION_CHANGED: 同一候选不能更改发布目标或配对意图");
  return result;
}
function journal(value: unknown, expected: Omit<Owner, "id">, source: string): Journal | undefined {
  if (value === undefined) return;
  if (!record(value)) throw damaged();
  const matchedOwner = owner(value.owner, expected);
  if (
    !record(value) ||
    typeof value.staging !== "string" ||
    path.dirname(value.staging) !== path.dirname(expected.target) ||
    !path.basename(value.staging).startsWith(".tau-replica-publish-") ||
    typeof value.stagingIdentity !== "string" ||
    !/^\d+:\d+$/.test(value.stagingIdentity) ||
    !["copying", "ready", "published", "committed"].includes(String(value.phase)) ||
    !isHashedLibraryTree(value.original) ||
    (value.phase !== "copying" && !isHashedLibraryTree(value.installed)) ||
    !Array.isArray(value.retainedCandidates) ||
    !value.retainedCandidates.every(
      item =>
        typeof item === "string" &&
        path.dirname(item) === path.dirname(expected.target) &&
        path.basename(item).startsWith(".tau-replica-publish-")
    )
  )
    throw damaged();
  validateLibraryTreePaths(source, value.original);
  if (isHashedLibraryTree(value.installed))
    validateLibraryTreePaths(expected.target, value.installed);
  return {
    owner: matchedOwner,
    phase: value.phase as Journal["phase"],
    staging: value.staging,
    stagingIdentity: value.stagingIdentity,
    original: value.original,
    ...(isHashedLibraryTree(value.installed) ? { installed: value.installed } : {}),
    retainedCandidates: [...value.retainedCandidates] as string[],
  };
}
async function claimJson(
  directory: string,
  name: string,
  value: unknown,
  temporaryDirectory = directory
): Promise<void> {
  await claimLibraryFile(directory, name, canonicalJson(value), temporaryDirectory);
  if (canonicalJson(await readJson(path.join(directory, name))) !== canonicalJson(value))
    throw damaged();
}
async function observe(
  input: PublicationInput,
  filename: string,
  request: ReplicaLibraryRequest
): Promise<ReplicaRegistration> {
  input.check();
  const registration = await withLibraryDatabaseSnapshot(filename, async db => {
    assertCurrentMainSchema(db);
    if (
      db.prepare("SELECT value FROM schema_meta WHERE key='local_generation'").pluck().get() !==
      request.id
    )
      throw damaged();
    const inspected = await inspectMainReplicaRegistration(
      db,
      request.id,
      input.registrations,
      input.policies
    );
    if (!inspected?.initialized || inspected.registration.phase !== "active")
      throw new Error("REPLICA_PUBLICATION_NOT_READY: 原候选的完整基线尚未确认");
    const registration = inspected.registration;
    const capture = db
      .prepare("SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'")
      .get() as { configuration: string; schema_cookie: number } | undefined;
    if (
      !capture ||
      String(capture.schema_cookie) !== String(db.pragma("schema_version", { simple: true })) ||
      canonicalJson(JSON.parse(capture.configuration)) !==
        canonicalJson({
          sourceId: registration.sourceId,
          generation: registration.generation,
          epoch: registration.epoch,
          actor: registration.actor,
          // 登记保留配对时的规则，捕获配置使用安装后已核验的本机规则。
          profileHash: inspected.profile.hash,
          tables: mainReplicaCaptureTables(inspected.policies),
        })
    )
      throw damaged();
    return registration;
  });
  input.check();
  return registration;
}
async function verifySource(source: string, request: ReplicaLibraryRequest) {
  if (!(await fs.lstat(source)).isDirectory()) throw damaged();
  const actual = await readJson(path.join(source, "candidate.json"));
  if (
    canonicalJson(actual) !==
    canonicalJson({ format: "tau-replica-candidate", version: 1, request })
  )
    throw damaged();
  for (const name of ["database.created", "schema.ready"]) {
    await requireRegularFile(path.join(source, name));
    if ((await fs.readFile(path.join(source, name), "utf8")) !== request.id) throw damaged();
  }
}
async function stage(
  input: PublicationInput,
  source: string,
  value: Owner,
  filename: string,
  previous: Journal | undefined,
  check: () => void
): Promise<Journal> {
  await verifySource(source, value.request);
  const registration = await observe(input, path.join(source, "data.db"), value.request);
  if (registration.sourceId !== value.sourceId) throw damaged();
  if (!registration.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 发布已暂停，原候选保留");
  await claimJson(source, "publication.json", value);
  check();
  if (previous) await verifyLibraryTree(source, previous.original, true);
  const original = previous?.original ?? (await fingerprintLibraryTree(source));
  if (
    original.files.some(
      file =>
        file.relative === "library.json" ||
        (value.request.name !== "data.db" &&
          ["", "-wal", "-shm", "-journal"].some(
            suffix => file.relative === value.request.name + suffix
          ))
    )
  )
    throw new Error("REPLICA_PUBLICATION_CONFLICT: 候选包含冲突的正式库文件，原材料保留");
  const staging = await fs.mkdtemp(path.join(path.dirname(value.target), ".tau-replica-publish-"));
  const payload = path.join(staging, "library");
  await fs.mkdir(payload, { mode: 0o700 });
  await syncLibraryDirectory(path.dirname(staging));
  const result: Journal = {
    owner: value,
    phase: "copying",
    staging,
    stagingIdentity: identity(await fs.lstat(staging)),
    original,
    retainedCandidates: previous ? [...previous.retainedCandidates, previous.staging] : [],
  };
  await writeJsonAtomically(filename, result, { durable: true });
  check();
  await copyLibraryTree(source, payload, original);
  await verifyLibraryTree(source, original, true);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (value.request.name === "data.db") break;
    const inputFile = path.join(payload, "data.db" + suffix);
    if (
      !(await fs.lstat(inputFile).catch(error => {
        if (isMissingFile(error)) return;
        throw error;
      }))
    )
      continue;
    await linkOrCopyExclusive(inputFile, path.join(payload, value.request.name + suffix));
    await fs.unlink(inputFile);
  }
  await claimJson(payload, "library.json", marker(value), staging);
  result.installed = await fingerprintLibraryTree(payload);
  for (const relative of [...result.installed.directories].sort((a, b) => b.length - a.length))
    await syncLibraryDirectory(path.join(payload, relative));
  await syncLibraryDirectory(staging);
  await observe(input, path.join(payload, value.request.name), value.request);
  check();
  result.phase = "ready";
  await writeJsonAtomically(filename, result, { durable: true });
  return result;
}
function marker(value: Owner): LibraryDirectoryMarker {
  return {
    format: "tau-library",
    version: 1,
    id: value.request.id,
    name: value.request.name,
    sourceId: value.sourceId,
  };
}
async function reserve(value: Owner, temporary: string): Promise<void> {
  await fs.mkdir(value.target, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  if (
    !(await fs.lstat(value.target)).isDirectory() ||
    (await fs.realpath(value.target)) !== value.target
  )
    throw damaged();
  const existing = await readJson(path.join(value.target, "publication.json"));
  if (existing === undefined && (await fs.readdir(value.target)).length)
    throw new Error("REPLICA_PUBLICATION_CONFLICT: 目标已有用户资料，不能覆盖");
  await claimJson(value.target, "publication.json", value, temporary);
  await syncLibraryDirectory(path.dirname(value.target));
}

export async function publishDesktopReplicaLibrary(input: PublicationInput) {
  const request = mainReplicaLibraryRequest(
    input.id,
    normalizeLibraryName(input.name),
    input.enrollment
  );
  const checkInput = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  checkInput();
  return withDesktopReplicaCandidate(input.profileDirectory, request.id, async held => {
    const check = () => {
      checkInput();
      held();
    };
    const parent = await canonicalDirectory(input.parent);
    const target = path.join(parent, request.name.replace(/\.db$/, ""));
    await input.registry.validateTarget(target, request.id);
    const source = path.join(input.profileDirectory, "replica-candidates", request.id);
    const filename = path.join(
      input.profileDirectory,
      "replica-publications",
      request.id + ".json"
    );
    const journals = path.dirname(filename);
    await fs.mkdir(journals, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    if (!(await fs.lstat(journals)).isDirectory()) throw damaged();
    await syncLibraryDirectory(input.profileDirectory);
    const expected: Omit<Owner, "id"> = {
      format: "tau-replica-publication",
      version: 1,
      request,
      target,
      sourceId: readReplicaPairing(input.enrollment.pairing).sourceId,
    };
    let current = journal(await readJson(filename), expected, source);
    const rawOwner = current?.owner ?? (await readJson(path.join(source, "publication.json")));
    const value =
      rawOwner === undefined ? { ...expected, id: randomUUID() } : owner(rawOwner, expected);
    const installedMarker = await readJson(path.join(target, "library.json"));
    if (installedMarker !== undefined) {
      if (
        !current ||
        canonicalJson(installedMarker) !== canonicalJson(marker(value)) ||
        canonicalJson(await readJson(path.join(target, "publication.json"))) !==
          canonicalJson(value)
      )
        throw damaged();
    } else {
      if (!current && rawOwner === undefined) {
        const targetInfo = await fs.lstat(target).catch(error => {
          if (isMissingFile(error)) return;
          throw error;
        });
        if (targetInfo && (!targetInfo.isDirectory() || (await fs.readdir(target)).length))
          throw new Error("REPLICA_PUBLICATION_CONFLICT: 目标已有用户资料，不能覆盖");
      }
      await fs.mkdir(parent, { recursive: true, mode: 0o700 });
      if (!current || current.phase === "copying")
        current = await stage(input, source, value, filename, current, check);
      if (!current.installed || current.phase !== "ready") throw damaged();
      check();
      if (
        !(await fs.lstat(current.staging)).isDirectory() ||
        identity(await fs.lstat(current.staging)) !== current.stagingIdentity
      )
        throw damaged();
      await verifyLibraryTree(source, current.original, true);
      await reserve(value, current.staging);
      await transferReplicaPublication(
        path.join(current.staging, "library"),
        target,
        current.installed,
        check
      );
      await verifyLibraryTree(target, {
        ...current.installed,
        files: current.installed.files.filter(file => file.relative !== "library.json"),
      });
      let registration = await observe(input, path.join(target, request.name), request);
      registration = await requireCurrentReplicaRegistration(input.registrations, registration);
      check();
      if (!registration.enabled)
        throw new Error("REPLICA_REGISTRATION_PAUSED: 发布已暂停，固定目标保留");
      await claimJson(target, "library.json", marker(value), current.staging);
      current.phase = "published";
      await writeJsonAtomically(filename, current, { durable: true });
    }
    check();
    const registration = await observe(input, path.join(target, request.name), request);
    const location = await input.registry.registerDirectory(target, request.id);
    check();
    if (!current) throw damaged();
    current.phase = "committed";
    await writeJsonAtomically(filename, current, { durable: true });
    return {
      location,
      registration,
      retainedSource: source,
      retainedCandidates: current.retainedCandidates,
    };
  });
}
