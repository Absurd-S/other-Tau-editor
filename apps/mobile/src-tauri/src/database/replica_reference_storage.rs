use super::{
    replica_json,
    replica_reference::Basis,
    replica_row_reencoding::{decode_sql_key, encode_sql_key},
};
use rusqlite::{params, types::Value, Connection, OptionalExtension, Statement};

const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED: 复制身份布局不能无损转换，原材料保留";
const ROWS: &str = "_tau_reference_rows";
const IDENTITY: &str = "_tau_reference_identity";
pub(super) fn integer(db: &Connection) -> Result<bool, String> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('replica_rows')WHERE name='id') AND EXISTS(SELECT 1 FROM pragma_table_info('replica_identity')WHERE name='row_key')",[],|row|row.get(0)).map_err(|e|e.to_string())
}
pub(super) fn basis(db: &Connection) -> Result<Basis, String> {
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT material FROM replica_reference_basis WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Basis::read(&bytes)
}
pub(super) fn validate_completion(old: &[u8], new: &[u8]) -> Result<(), String> {
    Basis::read(old)?;
    Basis::read(new)?;
    let mut old: serde_json::Value = serde_json::from_slice(old).map_err(|_| DAMAGED)?;
    let mut new: serde_json::Value = serde_json::from_slice(new).map_err(|_| DAMAGED)?;
    let previous = old.as_object_mut().ok_or(DAMAGED)?.remove("completed");
    if previous.is_some_and(|value| value != 2)
        || new.as_object_mut().ok_or(DAMAGED)?.remove("completed") != Some(serde_json::json!(2))
        || old != new
    {
        return Err(DAMAGED.into());
    }
    Ok(())
}
pub(super) fn finalize_baseline(db: &Connection) -> Result<(), String> {
    if db.is_autocommit() {
        return Err("复制首次存储接纳需要外层事务".into());
    }
    let ready: bool = db
        .query_row(
            "SELECT materialized=CAST('replica-rows-v3' AS BLOB)FROM replica_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !ready {
        return Err(DAMAGED.into());
    }
    migrate(db)?;
    let old: Vec<u8> = db
        .query_row(
            "SELECT material FROM replica_reference_basis WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut value: serde_json::Value = serde_json::from_slice(&old).map_err(|_| DAMAGED)?;
    value["completed"] = serde_json::json!(2);
    let new = replica_json::canonical_bytes(&value)?;
    validate_completion(&old, &new)?;
    db.execute(
        "UPDATE replica_reference_basis SET material=?1 WHERE id='main'",
        [new],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
pub(super) fn completed(db: &Connection) -> Result<bool, String> {
    if !integer(db)? {
        return Ok(false);
    }
    basis(db)?;
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT material FROM replica_reference_basis WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| DAMAGED)?;
    match value.get("completed") {
        None => Ok(false),
        Some(value) if *value == 2 => Ok(true),
        _ => Err(DAMAGED.into()),
    }
}
pub(super) struct ReferenceLookup<'a> {
    basis: Basis,
    row: Statement<'a>,
}
impl<'a> ReferenceLookup<'a> {
    pub(super) fn new(db: &'a Connection) -> Result<Self, String> {
        Ok(Self {
            basis: basis(db)?,
            row: db
                .prepare("SELECT row_key,table_name FROM replica_identity WHERE id=?1")
                .map_err(|e| e.to_string())?,
        })
    }
    pub(super) fn reference(&mut self, id: i64) -> Result<[String; 3], String> {
        let (bytes, table): (Vec<u8>, String) = self
            .row
            .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?;
        let reference = self.basis.decode(&bytes)?;
        if reference[0] != table {
            return Err(DAMAGED.into());
        }
        Ok(reference)
    }
}
fn key(value: Value) -> Result<Vec<u8>, String> {
    let bytes = match value {
        Value::Text(value) => value.into_bytes(),
        Value::Blob(value) => value,
        _ => return Err(DAMAGED.into()),
    };
    let value = decode_sql_key(&bytes)?;
    let next = encode_sql_key(&value)?;
    if replica_json::canonical_bytes(&decode_sql_key(&next)?)?
        != replica_json::canonical_bytes(&value)?
    {
        return Err(DAMAGED.into());
    }
    Ok(next)
}

/// 外层升级事务已冻结来源并确认原捕获；原包和逻辑载荷不参与表示迁移。
pub(super) fn migrate(db: &Connection) -> Result<(), String> {
    if db.is_autocommit() {
        return Err("复制引用布局升级需要开库事务".into());
    }
    if integer(db)? {
        basis(db)?;
        return Ok(());
    }
    for table in ["replica_capture_batches", "replica_capture_parts"] {
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
                [table],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists
            && db
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            return Err("REPLICA_CAPTURE_PENDING: 先按原布局确认捕获队列，原材料保留".into());
        }
    }
    for (table, allowed) in [
        (
            "replica_rows",
            &[
                "row_key",
                "table_name",
                "global_key",
                "birth",
                "baseline",
                "materialized",
            ][..],
        ),
        (
            "replica_identity",
            &["table_name", "global_key", "birth", "local_key"][..],
        ),
    ] {
        let names = db
            .prepare(&format!("SELECT name FROM pragma_table_xinfo('{table}')"))
            .map_err(|e| e.to_string())?
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        if names.is_empty() || names.iter().any(|name| !allowed.contains(&name.as_str())) {
            return Err(DAMAGED.into());
        }
        let unknown:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE tbl_name=?1 AND type IN('trigger','index')AND sql IS NOT NULL AND name<>'idx_replica_rows_entity') OR EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE tbl_name=?1 AND type='trigger')",[table],|row|row.get(0)).map_err(|e|e.to_string())?;
        if unknown {
            return Err(DAMAGED.into());
        }
    }
    let foreign:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema m JOIN pragma_foreign_key_list(m.name) f WHERE m.type='table' AND f.\"table\" IN('replica_rows','replica_identity'))",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if foreign {
        return Err(DAMAGED.into());
    }
    let birth: Option<String> = db
        .query_row(
            "SELECT birth FROM replica_identity GROUP BY birth ORDER BY count(*)DESC,birth LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let tables=db.prepare("SELECT table_name FROM replica_identity UNION SELECT table_name FROM replica_rows ORDER BY table_name").map_err(|e|e.to_string())?.query_map([],|row|row.get::<_,String>(0)).map_err(|e|e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|e|e.to_string())?;
    let basis = Basis::new(birth.unwrap_or_default(), tables)?;
    db.execute(
        "INSERT INTO replica_reference_basis(id,material)VALUES('main',?1)",
        [basis.material()?],
    )
    .map_err(|e| e.to_string())?;
    let legacy: bool = db
        .pragma_query_value(None, "legacy_alter_table", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let foreign_keys: bool = db
        .pragma_query_value(None, "foreign_keys", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    db.pragma_update(None, "legacy_alter_table", true)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        let sql =
            include_str!("../../../../../packages/db-schema/schema/replica-reference-storage.sql")
                .replace("CREATE TABLE replica_rows", &format!("CREATE TABLE {ROWS}"))
                .replace(
                    "CREATE TABLE replica_identity",
                    &format!("CREATE TABLE {IDENTITY}"),
                )
                .replace(
                    "ON replica_rows(baseline_order)",
                    &format!("ON {ROWS}(baseline_order)"),
                );
        let sql = if foreign_keys {
            sql.replace(
                "REFERENCES replica_rows(id)",
                &format!("REFERENCES {ROWS}(id)"),
            )
        } else {
            sql
        };
        db.execute_batch(&sql).map_err(|e| e.to_string())?;
        let mut allocate = db
            .prepare(&format!("INSERT INTO {ROWS} DEFAULT VALUES"))
            .map_err(|e| e.to_string())?;
        let mut insert = db
            .prepare(&format!(
                "INSERT INTO {IDENTITY}(row_key,id,table_name,local_key)VALUES(?1,?2,?3,?4)"
            ))
            .map_err(|e| e.to_string())?;
        let mut first_identities=db.prepare("SELECT table_name,global_key,birth,local_key FROM replica_identity ORDER BY table_name,global_key,birth LIMIT 64").map_err(|e|e.to_string())?;
        let mut identities=db.prepare("SELECT table_name,global_key,birth,local_key FROM replica_identity WHERE (table_name,global_key,birth)>(?1,?2,?3) ORDER BY table_name,global_key,birth LIMIT 64").map_err(|e|e.to_string())?;
        let mut cursor: Option<[String; 3]> = None;
        loop {
            let read = |row: &rusqlite::Row<'_>| {
                Ok((
                    [
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ],
                    row.get::<_, Value>(3)?,
                ))
            };
            let page = if let Some(cursor) = &cursor {
                identities
                    .query_map(params![cursor[0], cursor[1], cursor[2]], read)
                    .map_err(|e| e.to_string())?
                    .collect::<rusqlite::Result<Vec<_>>>()
            } else {
                first_identities
                    .query_map([], read)
                    .map_err(|e| e.to_string())?
                    .collect::<rusqlite::Result<Vec<_>>>()
            }
            .map_err(|e| e.to_string())?;
            if page.is_empty() {
                break;
            }
            for (reference, local) in page {
                let packed = basis.encode(reference.each_ref().map(String::as_str))?;
                let local = key(local)?;
                allocate.execute([]).map_err(|e| e.to_string())?;
                insert
                    .execute(params![packed, db.last_insert_rowid(), reference[0], local])
                    .map_err(|e| e.to_string())?;
                cursor = Some(reference);
            }
        }
        let mut first_rows=db.prepare("SELECT row_key,table_name,global_key,birth,baseline,materialized FROM replica_rows ORDER BY row_key LIMIT 1").map_err(|e|e.to_string())?;
        let mut rows=db.prepare("SELECT row_key,table_name,global_key,birth,baseline,materialized FROM replica_rows WHERE row_key>?1 ORDER BY row_key LIMIT 1").map_err(|e|e.to_string())?;
        let mut find = db
            .prepare(&format!("SELECT id FROM {IDENTITY} WHERE row_key=?1"))
            .map_err(|e| e.to_string())?;
        let mut update = db
            .prepare(&format!(
                "UPDATE {ROWS} SET baseline=?1,materialized=?2,baseline_order=?3 WHERE id=?4"
            ))
            .map_err(|e| e.to_string())?;
        let mut after: Option<String> = None;
        let mut ordinal = 0i64;
        loop {
            let read = |row: &rusqlite::Row<'_>| {
                Ok((
                    row.get::<_, String>(0)?,
                    [
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ],
                    row.get::<_, Value>(4)?,
                    row.get::<_, Value>(5)?,
                ))
            };
            let value = if let Some(after) = &after {
                rows.query_row([after], read)
            } else {
                first_rows.query_row([], read)
            }
            .optional()
            .map_err(|e| e.to_string())?;
            let Some((original, reference, baseline, materialized)) = value else {
                break;
            };
            if replica_json::canonical_bytes(&serde_json::json!(reference))? != original.as_bytes()
            {
                return Err(DAMAGED.into());
            }
            let packed = basis.encode(reference.each_ref().map(String::as_str))?;
            let id: Option<i64> = find
                .query_row([&packed], |row| row.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            let id = if let Some(id) = id {
                id
            } else {
                allocate.execute([]).map_err(|e| e.to_string())?;
                let id = db.last_insert_rowid();
                insert
                    .execute(params![packed, id, reference[0], None::<Vec<u8>>])
                    .map_err(|e| e.to_string())?;
                id
            };
            let order = if matches!(baseline, Value::Null) {
                None
            } else {
                let order = ordinal;
                ordinal = ordinal.checked_add(1).ok_or(DAMAGED)?;
                Some(order)
            };
            update
                .execute(params![baseline, materialized, order, id])
                .map_err(|e| e.to_string())?;
            after = Some(original);
        }
        drop((
            first_identities,
            identities,
            first_rows,
            rows,
            find,
            allocate,
            insert,
            update,
        ));
        db.execute_batch(&format!("DROP TABLE replica_identity;DROP TABLE replica_rows;ALTER TABLE {ROWS} RENAME TO replica_rows;ALTER TABLE {IDENTITY} RENAME TO replica_identity;")).map_err(|e|e.to_string())?;
        if db
            .prepare("PRAGMA foreign_key_check(replica_identity)")
            .map_err(|e| e.to_string())?
            .exists([])
            .map_err(|e| e.to_string())?
        {
            return Err(DAMAGED.into());
        }
        Ok(())
    })();
    db.pragma_update(None, "legacy_alter_table", legacy)
        .map_err(|e| e.to_string())?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires the synthetic Node/WASM reference migration corpus"]
    fn migration_matches_shared_ids_and_keeps_original_queues_through_failed_commit() {
        let directory =
            std::path::PathBuf::from(std::env::var("TAU_NATIVE_REFERENCE_MIGRATION").unwrap());
        for foreign in [false, true] {
            let path = directory.join(format!("native-{}.db", uuid::Uuid::new_v4()));
            std::fs::copy(directory.join("legacy.db"), &path).unwrap();
            let mut db = Connection::open(&path).unwrap();
            db.pragma_update(None, "foreign_keys", foreign).unwrap();
            let before:Vec<(String,String)>=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name IN('replica_rows','replica_identity')ORDER BY name").unwrap().query_map([],|row|Ok((row.get(0)?,row.get(1)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap();
            {
                let tx = db.transaction().unwrap();
                migrate(&tx).unwrap();
                tx.rollback().unwrap();
            }
            assert!(!integer(&db).unwrap());
            assert_eq!(
                db.query_row("SELECT count(*)FROM replica_reference_basis", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            db.pragma_update(None, "foreign_keys", true).unwrap();
            {
                let tx = db.transaction().unwrap();
                migrate(&tx).unwrap();
                tx.execute("INSERT INTO migration_gate VALUES(1,99)", [])
                    .unwrap();
                assert!(tx.commit().is_err());
            }
            assert!(!integer(&db).unwrap());
            let after:Vec<(String,String)>=db.prepare("SELECT name,sql FROM sqlite_schema WHERE name IN('replica_rows','replica_identity')ORDER BY name").unwrap().query_map([],|row|Ok((row.get(0)?,row.get(1)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap();
            assert_eq!(before, after);
            db.pragma_update(None, "foreign_keys", foreign).unwrap();
            {
                let tx = db.transaction().unwrap();
                migrate(&tx).unwrap();
                tx.commit().unwrap();
            }
            {
                let tx = db.transaction().unwrap();
                migrate(&tx).unwrap();
                tx.commit().unwrap();
            }
            db.execute(
                "ATTACH DATABASE ?1 AS expected",
                [directory.join("integer.db").to_str().unwrap()],
            )
            .unwrap();
            let tables: Vec<String> = db
                .prepare("SELECT name FROM expected.sqlite_schema WHERE type='table'")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert!(!tables.is_empty());
            for table in tables {
                let table = table.replace('"', "\"\"");
                let columns: Vec<String> = db
                    .prepare(&format!("PRAGMA expected.table_info(\"{table}\")"))
                    .unwrap()
                    .query_map([], |row| row.get(1))
                    .unwrap()
                    .collect::<rusqlite::Result<_>>()
                    .unwrap();
                assert!(!columns.is_empty());
                let typed = columns
                    .iter()
                    .map(|name| {
                        let name = name.replace('"', "\"\"");
                        format!("typeof(\"{name}\"),\"{name}\"")
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                let difference:bool=db.query_row(&format!("SELECT EXISTS(SELECT {typed} FROM main.\"{table}\" EXCEPT SELECT {typed} FROM expected.\"{table}\") OR EXISTS(SELECT {typed} FROM expected.\"{table}\" EXCEPT SELECT {typed} FROM main.\"{table}\")"),[],|row|row.get(0)).unwrap();
                assert!(!difference, "original SQL values differ in {table}");
            }
            assert_eq!(
                db.pragma_query_value(None, "integrity_check", |row| row.get::<_, String>(0))
                    .unwrap(),
                "ok"
            );
            assert!(!db
                .prepare("PRAGMA foreign_key_check")
                .unwrap()
                .exists([])
                .unwrap());
            drop(db);
            std::fs::remove_file(path).unwrap();
        }
    }
}
