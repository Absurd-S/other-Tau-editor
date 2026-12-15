import { execFile } from "node:child_process";
import { freemem } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { utilityProcess } from "electron";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { TablePolicy } from "@tau/db-schema/replication";
import type { ReplicaRollupProcess } from "@tau/database-replication/rollup-maintenance";
import type { ReplicaStore } from "@tau/database-replication/store";
import type {
  ReplicaMaintenanceContext,
  ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import type { RollupCommand, RollupJob, RollupMessage } from "./rollup-protocol";
import { replicaPlanningBusy } from "./planning-load";
import { backupDesktopRollup } from "./rollup-snapshot";

let reserved = false;
const readSystem = promisify(execFile);
async function memoryAvailable() {
  // macOS 会用空闲页缓存文件，按系统压力判断，不能仅看 free 页数。
  if (process.platform === "darwin") {
    try {
      const { stdout } = await readSystem(
        "/usr/sbin/sysctl",
        ["-n", "kern.memorystatus_vm_pressure_level"],
        { timeout: 2000 }
      );
      return stdout.trim() === "1";
    } catch {
      // 不支持该指标时使用下方的可用内存检查。
    }
  }
  return freemem() >= 1024 * 1024 * 1024;
}

async function execute(
  job: RollupJob,
  provider: ReplicaObjectProvider,
  context: ReplicaMaintenanceContext
) {
  context.check();
  const shouldYield = () => replicaPlanningBusy() || context.shouldYield?.();
  if (shouldYield()) return;
  const { source, epoch } = job.configuration;
  const prefix = libraryObjectRoot(source, epoch) + "data/epoch-" + job.protocolEpoch + "/";
  const child = utilityProcess.fork(join(__dirname, "replica-rollup-worker.js"), [], {
    serviceName: "Tau Replica Rollup",
    stdio: "ignore",
  });
  let ended = false;
  const exited = new Promise<void>(resolve =>
    child.once("exit", () => {
      ended = true;
      resolve();
    })
  );
  let active = true;
  let timer: NodeJS.Timeout | undefined;
  let yieldTimer: NodeJS.Timeout | undefined;
  const send = (command: RollupCommand) => {
    context.check();
    if (active && !ended) child.postMessage(command);
  };
  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      child.once("exit", () => reject(new Error("REPLICA_ROLLUP_PROCESS_EXIT")));
      child.once("error", () => reject(new Error("REPLICA_ROLLUP_PROCESS_ERROR")));
      child.once("spawn", () => {
        if (!active) return void child.kill();
        try {
          send({ kind: "start", job });
        } catch (error) {
          reject(error);
        }
      });
      const monitor = async () => {
        context.check();
        if (!(await memoryAvailable())) throw new Error("REPLICA_ROLLUP_MEMORY_PRESSURE");
      };
      timer = setInterval(() => void monitor().catch(reject), 3000);
      // 子进程重放期间可能很久没有消息。开始写入后，自己的上传也会触发推送。
      let publishing = false;
      const defer = () => {
        if (!active || publishing || !shouldYield()) return false;
        active = false;
        resolve(undefined);
        return true;
      };
      yieldTimer = setInterval(() => {
        try {
          defer();
        } catch (error) {
          reject(error);
        }
      }, 100);
      const handle = async (message: RollupMessage) => {
        if (!active) return;
        context.check();
        if (message.kind === "progress") return context.onProgress?.(message.progress);
        if (message.kind === "failed") return reject(new Error(message.code));
        if (message.kind === "done") return resolve(message.digest);
        if (
          !message.name.startsWith(prefix) ||
          !/^(?:(?:rollups\/parts|fields\/(?:chunks|pages|roots))\/[a-f0-9]{64}\.bin|rollups\/manifests\/[a-f0-9]{64}\.json)$/.test(
            message.name.slice(prefix.length)
          )
        )
          throw new Error("REPLICA_ROLLUP_INVALID");
        if (message.kind === "put") {
          if (defer()) return;
          publishing = true;
          clearInterval(yieldTimer);
          await provider.putImmutable(message.name, message.bytes);
          if (active) context.onRollupUpload?.(message.bytes.byteLength);
          send({ kind: "reply", id: message.id });
        } else {
          send({ kind: "reply", id: message.id, bytes: await provider.get(message.name) });
        }
      };
      child.on("message", (message: RollupMessage) => void handle(message).catch(reject));
    });
  } finally {
    active = false;
    clearInterval(timer);
    clearInterval(yieldTimer);
    if (!ended) child.kill();
    await exited;
  }
}

/** 全应用只为一个资料库分配整理副本，未取得名额时等待下轮普通同步。 */
export async function reserveDesktopRollup(
  source: ReplicaStore,
  provider: ReplicaObjectProvider,
  policies: Readonly<Record<string, TablePolicy>>,
  schemaRevision: number,
  check: () => void,
  hasMemory = memoryAvailable
): Promise<ReplicaRollupProcess | undefined> {
  if (reserved || replicaPlanningBusy()) return;
  reserved = true;
  const defer = new Error("REPLICA_ROLLUP_DEFERRED");
  const available = () => {
    check();
    if (replicaPlanningBusy()) throw defer;
  };
  try {
    if (!(await hasMemory())) {
      reserved = false;
      return;
    }
    available();
    const history = await source.schemaHistory();
    const snapshot = await backupDesktopRollup(source, available);
    return {
      execute(existing, context) {
        return execute(
          {
            existing,
            file: snapshot.file,
            schemaRevision,
            protocolEpoch: source.protocolEpoch,
            policies,
            history,
            configuration: source.configuration,
            previousProfiles: source.previousProfiles,
            limits: source.limits,
            profileHash: source.profile.hash,
          },
          provider,
          context
        );
      },
      async close() {
        try {
          await snapshot.close();
        } finally {
          reserved = false;
        }
      },
    };
  } catch (error) {
    reserved = false;
    if (error === defer) return;
    throw error;
  }
}
