import {
  auditMainReplicationCatalog,
  MainReplicationNotReady,
} from "../../../../packages/db-schema/src/main-replication";
import type { TableDefinition } from "@tau/db-schema/replication";

export * from "../../../../packages/db-schema/src/main-replication";

/** 健康构造库显式验收全部声明；正式构建与拒绝套件仍使用原总门禁。 */
export function requireMainReplicationPolicies(catalog: readonly TableDefinition[]) {
  const audit = auditMainReplicationCatalog(catalog);
  const unresolved = audit.issues.filter(issue => issue.code !== "pending");
  if (unresolved.length) throw new MainReplicationNotReady(unresolved);
  return audit.policies;
}
