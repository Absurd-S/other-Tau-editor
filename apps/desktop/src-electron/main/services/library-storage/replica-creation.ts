import fs from "node:fs/promises";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { canonicalJson, type TableDefinition, type TablePolicy } from "@tau/db-schema/replication";
import {
  assertMainReplicaPairingRevision,
  assertMainReplicaRegistration,
  mainReplicaLibraryRequest,
  observeMainReplicaRegistration,
  requestMainReplicaRegistrationObservation,
  type MainReplicaEnrollment,
  type ReplicaLibraryRequest,
} from "@tau/database-replication/main/registration";
import {
  readReplicaPairing,
  type ReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { replicaSchemaCookieMatches } from "@tau/database-replication/metadata-maintenance";
import { assertCurrentMainSchema, initializeReplicaMainSchema } from "../../modules/main-schema";
import { isMissingFile } from "./error";
import {
  normalizeLibraryName,
  requireRegularFile,
  claimLibraryFile,
  syncLibraryDirectory,
} from "./files";
import { makeLibraryDirectoryPrivate } from "./platform-directories";
import { withDesktopReplicaCandidate } from "./replica-library-scope";

async function directory(filename: string): Promise<void> {
  await fs.mkdir(filename, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const info = await fs.lstat(filename);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error("REPLICA_CANDIDATE_INVALID: 候选目录不能是链接或其他文件");
  await makeLibraryDirectoryPrivate(filename);
}

async function claimOwnership(directory: string, name: string, id: string): Promise<void> {
  const filename = path.join(directory, name);
  await claimLibraryFile(directory, name, id);
  await requireRegularFile(filename);
  if ((await fs.stat(filename)).size > 128 || (await fs.readFile(filename, "utf8")) !== id)
    throw new Error("REPLICA_CANDIDATE_INVALID: 原候选文件归属无法确认");
}

async function claimCandidate(root: string, request: ReplicaLibraryRequest): Promise<string> {
  const parent = path.join(root, "replica-candidates");
  await directory(parent);
  await syncLibraryDirectory(root);
  const candidate = path.join(parent, request.id);
  await directory(candidate);
  await syncLibraryDirectory(parent);
  const filename = path.join(candidate, "candidate.json");
  const expected = canonicalJson({ format: "tau-replica-candidate", version: 1, request });
  const exists = await fs.lstat(filename).catch(error => {
    if (isMissingFile(error)) return;
    throw error;
  });
  if (!exists) {
    const original = await fs.lstat(path.join(candidate, "data.db")).catch(error => {
      if (isMissingFile(error)) return;
      throw error;
    });
    const markers = await Promise.all(
      ["database.created", "schema.ready"].map(name =>
        fs.lstat(path.join(candidate, name)).catch(error => {
          if (isMissingFile(error)) return;
          throw error;
        })
      )
    );
    if (original || markers.some(Boolean))
      throw new Error("REPLICA_CANDIDATE_INVALID: 原候选缺少归属记录，不能重新初始化");
    await claimLibraryFile(candidate, "candidate.json", expected);
  }
  await requireRegularFile(filename);
  if ((await fs.stat(filename)).size > 16 * 1024)
    throw new Error("REPLICA_CANDIDATE_INVALID: 候选归属记录无效，原材料保留");
  let actual: unknown;
  try {
    actual = JSON.parse(await fs.readFile(filename, "utf8"));
  } catch {
    throw new Error("REPLICA_CANDIDATE_INVALID: 候选归属记录损坏，原材料保留");
  }
  if (canonicalJson(actual) !== expected)
    throw new Error("REPLICA_CANDIDATE_CHANGED: 配对请求已变化，原候选与队列保留");
  return candidate;
}

type DesktopReplicaLibraryInput = {
  readonly profileDirectory: string;
  readonly id: string;
  readonly name: string;
  readonly enrollment: Extract<MainReplicaEnrollment, { initialization: "join" }>;
  readonly registrations: Pick<
    ReplicaRegistrations,
    "read" | "readGeneration" | "request" | "update"
  >;
  readonly check: () => void;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
};

export async function prepareDesktopReplicaLibrary(input: DesktopReplicaLibraryInput) {
  return withPreparedDesktopReplicaLibrary(input, async prepared => prepared);
}

type CandidateOperation<T> = (
  prepared: {
    candidate: ReplicaLibraryRequest;
    directory: string;
    registration: ReplicaRegistration;
  },
  database: Database.Database,
  check: () => void
) => Promise<T>;

export async function withPreparedDesktopReplicaLibrary<T>(
  input: DesktopReplicaLibraryInput,
  apply: CandidateOperation<T>
): Promise<T> {
  mainReplicaLibraryRequest(input.id, normalizeLibraryName(input.name), input.enrollment);
  return withDesktopReplicaCandidate(input.profileDirectory, input.id, owned =>
    withOwnedReplicaCandidate(
      {
        ...input,
        check: () => {
          input.check();
          owned();
        },
      },
      apply
    )
  );
}

export function withOwnedReplicaCandidate<T>(
  input: DesktopReplicaLibraryInput,
  apply: CandidateOperation<T>
): Promise<T> {
  const check = () => {
    input.check();
    for (const filename of [
      path.join(input.profileDirectory, "replica-candidates", input.id, "publication.json"),
      path.join(input.profileDirectory, "replica-publications", input.id + ".json"),
    ]) {
      try {
        lstatSync(filename);
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      throw new Error("REPLICA_CANDIDATE_PUBLISHED: 原候选已进入发布，请恢复固定目标");
    }
  };
  check();
  return prepareCandidate({ ...input, check }, apply);
}

async function prepareCandidate<T>(
  input: DesktopReplicaLibraryInput,
  apply: CandidateOperation<T>
): Promise<T> {
  input.check();
  if (!path.isAbsolute(input.profileDirectory))
    throw new Error("REPLICA_CANDIDATE_INVALID: 配对候选须使用本机资料目录");
  const request = mainReplicaLibraryRequest(
    input.id,
    normalizeLibraryName(input.name),
    input.enrollment
  );
  // 避免本机升级后被上次尝试创建的旧结构空库挡住。
  assertMainReplicaPairingRevision(readReplicaPairing(input.enrollment.pairing));
  const candidate = await claimCandidate(input.profileDirectory, request);
  input.check();
  const filename = path.join(candidate, "data.db");
  const allocated = path.join(candidate, "database.created");
  const exists = await fs.lstat(filename).catch(error => {
    if (isMissingFile(error)) return;
    throw error;
  });
  if (
    !exists &&
    (await fs.lstat(allocated).then(
      () => true,
      error => {
        if (isMissingFile(error)) return false;
        throw error;
      }
    ))
  )
    throw new Error("REPLICA_CANDIDATE_MISSING: 原候选文件缺失，不能重建空库");
  await fs
    .open(filename, "wx", 0o600)
    .then(async file => {
      try {
        await file.sync();
        await syncLibraryDirectory(candidate);
      } finally {
        await file.close();
      }
    })
    .catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    await requireRegularFile(filename + suffix).catch(error => {
      if (suffix && error instanceof Error && "code" in error && error.code === "unavailable")
        return;
      throw error;
    });
  await claimOwnership(candidate, "database.created", request.id);
  const original = lstatSync(filename, { bigint: true });
  const db = new Database(filename, { fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
      const initialized = await fs.lstat(path.join(candidate, "schema.ready")).then(
        () => true,
        error => {
          if (isMissingFile(error)) return false;
          throw error;
        }
      );
      if (initialized)
        throw new Error("REPLICA_CANDIDATE_DAMAGED: 已初始化候选的结构缺失，不能重建空库");
      initializeReplicaMainSchema(db, request.id);
    } else {
      assertCurrentMainSchema(db);
      if (
        db.prepare("SELECT value FROM schema_meta WHERE key='local_generation'").pluck().get() !==
        request.id
      )
        throw new Error("DATABASE_REPLACED: 原候选代次已变化，原资料与队列保留");
    }
    await claimOwnership(candidate, "schema.ready", request.id);
    const schemaCookie = String(db.pragma("schema_version", { simple: true }));
    const check = () => {
      input.check();
      for (const directory of [path.dirname(candidate), candidate])
        if (!lstatSync(directory).isDirectory())
          throw new Error("REPLICA_CANDIDATE_INVALID: 原候选目录归属已变化");
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        try {
          if (!lstatSync(filename + suffix).isFile())
            throw new Error("REPLICA_CANDIDATE_INVALID: 原候选文件不能是目录或链接");
        } catch (error) {
          if (suffix && isMissingFile(error)) continue;
          throw error;
        }
      }
      const current = lstatSync(filename, { bigint: true });
      if (current.ino !== original.ino || current.dev !== original.dev || current.size === 0n)
        throw new Error("DATABASE_REPLACED: 原候选文件已移动或替换");
      for (const marker of ["database.created", "schema.ready"])
        if (
          !lstatSync(path.join(candidate, marker)).isFile() ||
          readFileSync(path.join(candidate, marker), "utf8") !== request.id
        )
          throw new Error("REPLICA_CANDIDATE_INVALID: 原候选准备见证已变化");
      const marker = path.join(candidate, "candidate.json");
      if (
        !lstatSync(marker).isFile() ||
        canonicalJson(JSON.parse(readFileSync(marker, "utf8"))) !==
          canonicalJson({ format: "tau-replica-candidate", version: 1, request })
      )
        throw new Error("REPLICA_CANDIDATE_CHANGED: 原候选配对归属已变化");
      assertCurrentMainSchema(db);
      if (!replicaSchemaCookieMatches(db, schemaCookie))
        throw new Error("REPLICA_PROFILE_CHANGED: 原候选结构已变化");
      if (
        db.prepare("SELECT value FROM schema_meta WHERE key='local_generation'").pluck().get() !==
        request.id
      )
        throw new Error("DATABASE_REPLACED: 原候选代次已变化");
    };
    check();
    // 候选库只需按配对资料登记，工作线程不能加载主进程的旧库准备逻辑。
    const registration = await requestMainReplicaRegistrationObservation(
      observeMainReplicaRegistration(db, request.id),
      input.registrations,
      input.enrollment,
      input.policies,
      check
    );
    check();
    assertMainReplicaRegistration(db, registration);
    return await apply({ candidate: request, directory: candidate, registration }, db, check);
  } finally {
    db.close();
  }
}
