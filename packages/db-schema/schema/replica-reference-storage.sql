CREATE TABLE replica_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  baseline BLOB,
  materialized BLOB,
  baseline_order INTEGER
);
CREATE TABLE replica_identity (
  row_key BLOB PRIMARY KEY NOT NULL,
  id INTEGER NOT NULL UNIQUE REFERENCES replica_rows(id) ON DELETE RESTRICT,
  table_name TEXT NOT NULL,
  local_key BLOB,
  UNIQUE(table_name,local_key)
) WITHOUT ROWID;
CREATE UNIQUE INDEX idx_replica_rows_baseline_order
  ON replica_rows(baseline_order) WHERE baseline_order IS NOT NULL;
