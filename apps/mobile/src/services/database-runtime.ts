import { invoke } from "@tauri-apps/api/core";
import { settleLibraryRequests, trackLibraryRequest } from "./ipc-requests";

let activeName = "";
const idle = { version: 0, active: false };
const replacements = new Map<string, typeof idle>();
const listeners = new Set<() => void>();
const replicaIntents = new Map<string, number>();
export const replicaIntentVersion = (name: string) => replicaIntents.get(name) ?? 0;
export const notifyReplicaIntent = (name: string) => {
  replicaIntents.set(name, replicaIntentVersion(name) + 1);
  for (const listener of listeners) listener();
};
type Preparation = () => Promise<(() => void) | void>;
const preparations = new Map<string, Set<Preparation>>();
type CloseLibrary = () => Promise<void | (() => void)>;
const closures = new Map<string, Set<CloseLibrary>>();
const busySnapshots = new Map<string, typeof idle>();
let replacing = false;
let fenced = false;

export const activeDatabase = () => activeName;
export const setActiveDatabase = (name: string) => {
  activeName = name;
};
export const databaseReplacementState = (name = activeName) => {
  const current = replacements.get(name) ?? idle;
  if (!fenced || current.active) return current;
  let busy = busySnapshots.get(name);
  if (!busy || busy.version !== current.version) {
    busy = { version: current.version, active: true };
    busySnapshots.set(name, busy);
  }
  return busy;
};
export const libraryRequestsFenced = () => fenced;

export function runLibraryRequest<T>(
  command: string,
  request: () => Promise<T>,
  options: { replacementControl?: boolean; independent?: boolean } = {}
): Promise<T> {
  if (fenced && !options.replacementControl && !options.independent)
    return Promise.reject(new Error("DATABASE_REPLACED: 当前库正在恢复"));
  const task = request();
  return options.independent ? task : trackLibraryRequest(task, command);
}

function register<T>(entries: Map<string, Set<T>>, name: string, value: T) {
  const set = entries.get(name) ?? new Set<T>();
  set.add(value);
  entries.set(name, set);
  return () => {
    set.delete(value);
    if (!set.size && entries.get(name) === set) entries.delete(name);
  };
}
export const prepareLibraryReplacement = (name: string, prepare: Preparation) =>
  register(preparations, name, prepare);
export const closeBeforeLibraryReplacement = (name: string, close: CloseLibrary) =>
  register(closures, name, close);
export const subscribeDatabaseReplacement = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const databaseGeneration = (name = activeName) =>
  name ? invoke<string>("database_generation", { name }) : Promise.resolve("");

function beginDatabaseReplacement(name = activeName) {
  if (databaseReplacementState(name).active) throw new Error("当前资料库正在替换");
  const update = (active: boolean) => {
    fenced = active;
    replacements.set(name, { version: (replacements.get(name) ?? idle).version + 1, active });
    for (const listener of listeners) listener();
  };
  update(true);
  return () => update(false);
}

export async function replaceLocalLibrary<T>(name: string, action: () => Promise<T>): Promise<T> {
  if (replacing) throw new Error("DATABASE_BUSY: 资料库切换或恢复尚未完成");
  replacing = true;
  try {
    const observed = [...(preparations.get(name) ?? [])];
    const checks: Array<() => void> = [];
    for (const prepare of observed) {
      const check = await prepare();
      if (check) checks.push(check);
    }
    const current = preparations.get(name) ?? new Set<Preparation>();
    if ([...current].some(prepare => !observed.includes(prepare)))
      throw new Error("DATABASE_BUSY: 编辑会话已变化，请重试");
    if (activeName !== name) throw new Error("DATABASE_REPLACED: 准备期间活动资料库已变化");
    for (const check of checks) check();
    const finish = beginDatabaseReplacement(name);
    const restore: Array<() => void> = [];
    let completed = false;
    try {
      const stopped = await Promise.allSettled(
        [...(closures.get(name) ?? [])].map(async stop => {
          const rollback = await stop();
          if (rollback) restore.push(rollback);
        })
      );
      const failure = stopped.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      await settleLibraryRequests();
      const result = await action();
      completed = true;
      return result;
    } finally {
      finish();
      if (!completed && activeName === name) for (const rollback of restore) rollback();
    }
  } finally {
    replacing = false;
  }
}
