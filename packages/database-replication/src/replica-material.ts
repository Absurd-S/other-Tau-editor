import type Database from "better-sqlite3";
import { quoteIdentifier } from "./catalog";
import { usesIntegerReplicaRows, replicaReferenceStorageCompleted } from "./reference-storage";

const materialStatements = new WeakMap<Database.Database, Map<string, Database.Statement>>();
const materialStatementBudget = 128;

function materialStatement(database: Database.Database, sql: string): Database.Statement {
  let statements = materialStatements.get(database);
  if (!statements) {
    statements = new Map();
    materialStatements.set(database, statements);
  }
  let statement = statements.get(sql);
  if (!statement) statement = database.prepare(sql);
  else statements.delete(sql);
  statements.set(sql, statement);
  if (statements.size > materialStatementBudget) {
    const oldest = statements.keys().next().value;
    if (oldest !== undefined) statements.delete(oldest);
  }
  return statement;
}

export function replicaMaterialExists(
  database: Database.Database,
  options: { allowEmptyReferenceLayout?: boolean } = {}
): boolean {
  const tables = materialStatement(
    database,
    "SELECT name FROM sqlite_schema WHERE type='table'"
  ).all() as {
    name: string;
  }[];
  return tables.some(({ name }) => {
    if (
      name === "replica_reference_basis" &&
      options.allowEmptyReferenceLayout &&
      usesIntegerReplicaRows(database)
    ) {
      if (replicaReferenceStorageCompleted(database)) return true;
      return Boolean(
        materialStatement(
          database,
          "SELECT 1 FROM replica_reference_basis WHERE id<>'main' LIMIT 1"
        ).get()
      );
    }
    return (
      name.startsWith("replica_") &&
      Boolean(
        materialStatement(
          database,
          `SELECT 1 FROM ${quoteIdentifier(name)}${name === "replica_install_context" ? " WHERE id IS NOT 'main' OR active IS NOT 0" : ""} LIMIT 1`
        ).get()
      )
    );
  });
}
