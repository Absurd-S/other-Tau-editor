// 同一主进程内的资料库共享变化队列预算。整理只能占用空闲时段。
let tasks = 0;
let retained = 0;
const limit = 32 * 1024 * 1024;

export function beginReplicaPlanning() {
  tasks++;
  return () => {
    tasks--;
  };
}

export function retainReplicaChanges(bytes: number) {
  if (retained + bytes > limit) return false;
  retained += bytes;
  return true;
}

export function releaseReplicaChanges(bytes: number) {
  retained -= bytes;
}

// 队列可以在两轮同步之间保留，不能仅因未消费就一直阻止整理。
export const replicaPlanningBusy = () => tasks > 0;
