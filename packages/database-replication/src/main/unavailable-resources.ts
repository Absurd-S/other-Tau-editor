import type Database from "better-sqlite3";
import { createHash } from "../crypto";
import { replicaMaterialExists } from "../replica-material";
import {
  canonicalJson,
  createUnavailableResource,
  type UnavailableResource,
} from "@tau/db-schema/replication";

/** 仅旧库首次准备可建立缺件描述；未确认队列和已登记库不能降级真实附件。 */
export function rememberUnavailableResource(
  db: Database.Database,
  reference: string,
  check: () => void,
  reason: UnavailableResource["reason"] = "legacy-original-missing"
): string {
  return db.transaction(() => {
    check();
    if (replicaMaterialExists(db))
      throw new Error("RESOURCE_MIGRATION_REQUIRED: 原复制材料尚未接管，旧引用保留");
    const source = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
    if (typeof source !== "string") throw new Error("资源资料库身份缺失，原引用保留");
    const material = createUnavailableResource(
      source,
      reference,
      bytes => createHash("sha256").update(bytes).digest("hex"),
      reason
    );
    const raw = canonicalJson(material);
    db.prepare("INSERT OR IGNORE INTO resource_blobs(id,manifest)VALUES(?,?)").run(
      material.rootHash,
      raw
    );
    if (
      db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(material.rootHash) !== raw
    )
      throw new Error("RESOURCE_CONFLICT: 原缺件描述不一致，未覆盖原材料");
    return `tau-resource:${material.rootHash}`;
  })();
}
