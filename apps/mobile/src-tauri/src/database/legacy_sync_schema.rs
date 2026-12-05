use super::recovery_rows::RecoveryRowStore;
use rusqlite::{types::Value, Connection, Transaction};
use std::collections::BTreeMap;

#[derive(Clone)]
struct Object {
    kind: String,
    name: String,
    sql: String,
}
struct Change {
    table: String,
    keys: Vec<String>,
    columns: Vec<String>,
    remove: Vec<Object>,
    create: Vec<Object>,
}
fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
fn columns(db: &Connection, table: &str) -> Result<Vec<(String, i64)>, String> {
    let mut statement = db
        .prepare(&format!("PRAGMA table_info({})", quote(table)))
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([], |row| Ok((row.get(1)?, row.get(5)?)))
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}
fn objects(db: &Connection, table: &str) -> Result<Vec<Object>, String> {
    let mut statement = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE tbl_name=?1 AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name").map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([table], |row| {
            Ok(Object {
                kind: row.get(0)?,
                name: row.get(1)?,
                sql: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

pub(super) fn prepare(
    tx: &Transaction<'_>,
    source: &str,
    schema: &str,
    tables: &[String],
) -> Result<BTreeMap<String, usize>, String> {
    if super::replica_registration::has_replica_material(tx)? {
        return Err(
            "REPLICA_LEGACY_SCHEMA_ACTIVE: 已有复制材料须显式迁移，原结构与队列保留".into(),
        );
    }
    let expected = Connection::open_in_memory().map_err(|e| e.to_string())?;
    expected.execute_batch(schema).map_err(|e| e.to_string())?;
    let mut changes = Vec::new();
    for table in tables {
        let desired = columns(&expected, table)?;
        let actual = columns(tx, table)?;
        if desired.is_empty() || actual.is_empty() {
            continue;
        }
        let retired = actual
            .iter()
            .filter(|(name, _)| !desired.iter().any(|(target, _)| target == name))
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        let mut keys = actual.iter().filter(|(_, pk)| *pk > 0).collect::<Vec<_>>();
        keys.sort_by_key(|(_, pk)| *pk);
        let keys = keys.into_iter().map(|(name, _)| name.clone()).collect();
        let old = objects(tx, table)?;
        let next = objects(&expected, table)?;
        let create = next
            .iter()
            .filter(|object| {
                !old.iter().any(|previous| {
                    previous.name == object.name
                        && previous.kind == object.kind
                        && previous.sql == object.sql
                })
            })
            .cloned()
            .collect::<Vec<_>>();
        let remove = old
            .into_iter()
            .filter(|object| {
                !next.iter().any(|target| {
                    target.name == object.name
                        && target.kind == object.kind
                        && target.sql == object.sql
                })
            })
            .collect::<Vec<_>>();
        if !retired.is_empty() || !remove.is_empty() || !create.is_empty() {
            changes.push(Change {
                table: table.clone(),
                keys,
                columns: retired,
                remove,
                create,
            });
        }
    }
    let allowed = changes
        .iter()
        .filter(|change| !change.columns.is_empty())
        .map(|change| change.table.as_str())
        .collect::<Vec<_>>();
    let archive = RecoveryRowStore::new(tx, source, &allowed)?;
    let mut preserved = BTreeMap::new();
    for change in &changes {
        if change.columns.is_empty() {
            continue;
        }
        if change.keys.is_empty() {
            return Err("REPLICA_LEGACY_SCHEMA_KEY: 旧列原行缺少稳定主键，原材料保留".into());
        }
        let null_key: bool = tx
            .query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM {} WHERE {})",
                    quote(&change.table),
                    change
                        .keys
                        .iter()
                        .map(|key| format!("{} IS NULL", quote(key)))
                        .collect::<Vec<_>>()
                        .join(" OR ")
                ),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if null_key {
            return Err("REPLICA_LEGACY_SCHEMA_KEY: 旧列原行主键为空，原材料保留".into());
        }
        let mut statement = tx
            .prepare(&format!(
                "SELECT {} FROM {}",
                change
                    .keys
                    .iter()
                    .map(|key| quote(key))
                    .collect::<Vec<_>>()
                    .join(","),
                quote(&change.table)
            ))
            .map_err(|e| e.to_string())?;
        let mut rows = statement.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let key = (0..change.keys.len())
                .map(|index| row.get::<_, Value>(index))
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            let saved =
                archive.capture(&change.table, &key, "legacy-schema-columns", &change.table)?;
            if saved.created {
                *preserved.entry(change.table.clone()).or_insert(0) += 1;
            }
        }
    }
    let mut remove = BTreeMap::new();
    for change in &changes {
        for object in &change.remove {
            remove.insert((object.kind.clone(), object.name.clone()), object);
        }
        for object in &change.create {
            let present: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type=?1 AND name=?2)",
                    [&object.kind, &object.name],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if present {
                remove.insert((object.kind.clone(), object.name.clone()), object);
            }
        }
    }
    for object in remove.values() {
        tx.execute_batch(&format!("DROP {} {}", object.kind, quote(&object.name)))
            .map_err(|e| e.to_string())?;
    }
    drop(remove);
    for change in changes {
        for column in change.columns {
            tx.execute_batch(&format!(
                "ALTER TABLE {} DROP COLUMN {}",
                quote(&change.table),
                quote(&column)
            ))
            .map_err(|e| e.to_string())?;
        }
        for object in change.create {
            tx.execute_batch(&object.sql).map_err(|e| e.to_string())?;
        }
    }
    Ok(preserved)
}
