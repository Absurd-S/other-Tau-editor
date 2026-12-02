import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { statSync } from "node:fs";
import { localSecrets, localSecretsPath } from "../../services/local-secrets";

// 主机登记使用数据库名无法占用的命名空间，不进入插件凭据或用户资料的同步范围。
const workspace = "@tau/replica";
const owner = "host";
export const desktopReplicaRegistrations = new ReplicaRegistrations({
  read: async key =>
    statSync(localSecretsPath(), { throwIfNoEntry: false })
      ? localSecrets.get(workspace, owner, key)
      : undefined,
  compare: async (key, expected, value) =>
    localSecrets.compare(workspace, owner, key, expected, value),
});
