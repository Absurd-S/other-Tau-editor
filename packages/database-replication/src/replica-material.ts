import type Database from "better-sqlite3";
import { quoteIdentifier } from "./catalog";
import {
  ReplicaIdentities,
  usesIntegerReplicaRows,
  replicaReferenceStorageCompleted,
} from "./reference-storage";

export function replicaMaterialExists(
  database: Database.Database,
  options: { allowEmptyReferenceLayout?: boolean } = {}
): boolean {
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
    name: string;
  }[];
  return tables.some(({ name }) => {
    if (
      name === "replica_reference_basis" &&
      options.allowEmptyReferenceLayout &&
      usesIntegerReplicaRows(database)
    ) {
      new ReplicaIdentities(database);
      if (replicaReferenceStorageCompleted(database)) return true;
      return Boolean(
        database.prepare("SELECT 1 FROM replica_reference_basis WHERE id<>'main' LIMIT 1").get()
      );
    }
    return (
      name.startsWith("replica_") &&
      Boolean(
        database
          .prepare(
            `SELECT 1 FROM ${quoteIdentifier(name)}${name === "replica_install_context" ? " WHERE id IS NOT 'main' OR active IS NOT 0" : ""} LIMIT 1`
          )
          .get()
      )
    );
  });
}
