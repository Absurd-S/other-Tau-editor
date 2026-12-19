import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
  closeSync,
  renameSync,
  rmSync,
  type BigIntStats,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const fileFingerprint = (info: BigIntStats) =>
  [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");

export interface StagedSessionProjection {
  candidate: string;
  before?: string;
  after: string;
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function stageSessionProjection(
  file: string,
  before: Uint8Array | undefined,
  bytes: Uint8Array
): StagedSessionProjection {
  mkdirSync(dirname(file), { recursive: true });
  const path = `${file}.replica-${randomUUID()}.tmp`;
  const handle = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(handle, bytes);
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  return { candidate: path, before: before && digest(before), after: digest(bytes) };
}

export function sessionFileWitness(file: string) {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("会话接收材料不是普通文件");
    return fileFingerprint(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

export function discardSessionProjection(file: string, staged: StagedSessionProjection) {
  assertCandidate(file, staged.candidate);
  rmSync(staged.candidate, { force: true });
}

function assertCandidate(file: string, candidate: string) {
  const path = resolve(candidate);
  if (
    dirname(path) !== dirname(resolve(file)) ||
    !path.startsWith(resolve(file) + ".replica-") ||
    !path.endsWith(".tmp")
  )
    throw new Error("会话接收临时文件不属于当前会话");
}

// 主进程只保留一个读取窗口，文件发生替换或截断时不能沿用先前的摘要。
export async function verifySessionFile(
  file: string,
  witness: string,
  expected: string | undefined
) {
  if (witness === "missing") return expected === undefined && sessionFileWitness(file) === witness;
  if (!expected) return false;
  return (await sessionFileDigest(file, witness)) === expected;
}

export async function sessionFileDigest(file: string, witness: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (fileFingerprint(await handle.stat({ bigint: true })) !== witness) return;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (sessionFileWitness(file) === witness) return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

export async function installSessionProjection(
  file: string,
  staged: StagedSessionProjection,
  check: () => void
): Promise<boolean> {
  assertCandidate(file, staged.candidate);
  const original = sessionFileWitness(file);
  const candidate = sessionFileWitness(staged.candidate);
  check();
  if (
    !(await verifySessionFile(file, original, staged.before)) ||
    !(await verifySessionFile(staged.candidate, candidate, staged.after))
  )
    return false;
  check();
  if (sessionFileWitness(file) !== original || sessionFileWitness(staged.candidate) !== candidate)
    return false;
  renameSync(staged.candidate, file);
  return true;
}
