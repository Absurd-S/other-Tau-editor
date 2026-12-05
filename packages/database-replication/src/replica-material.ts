import type Database from "better-sqlite3";
import { quoteIdentifier } from "./catalog";

export function replicaMaterialExists(database: Database.Database): boolean {
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
    name: string;
  }[];
  return tables.some(
    ({ name }) =>
      name.startsWith("replica_") &&
      Boolean(
        database
          .prepare(
            `SELECT 1 FROM ${quoteIdentifier(name)}${name === "replica_install_context" ? " WHERE id IS NOT 'main' OR active IS NOT 0" : ""} LIMIT 1`
          )
          .get()
      )
  );
}
