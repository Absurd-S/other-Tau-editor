use regex::Regex;
use rusqlite::{Connection, OptionalExtension};

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn objects(conn: &Connection, schema: &str, table: &str) -> Result<Vec<(String, String)>, String> {
    conn.prepare(&format!("SELECT name,sql FROM {schema}.sqlite_schema WHERE tbl_name=?1 AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid"))
        .map_err(|e| e.to_string())?
        .query_map([table], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())
}

/// 私有元数据仅重排布局，原键、列、额外约束、队列和用户事实原样保留。
pub(super) fn migrate(conn: &Connection) -> Result<(), String> {
    let foreign_keys: bool = conn
        .pragma_query_value(None, "foreign_keys", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if conn.is_autocommit() || foreign_keys {
        return Err("复制元数据布局升级需要开库事务及外键保护边界".into());
    }
    let integer_rows: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('replica_rows') WHERE name='id') AND EXISTS(SELECT 1 FROM pragma_table_info('replica_identity') WHERE name='row_key')", [],|row|row.get(0)).map_err(|e|e.to_string())?;
    if integer_rows {
        return Ok(());
    }
    let legacy: bool = conn
        .pragma_query_value(None, "legacy_alter_table", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    conn.pragma_update(None, "legacy_alter_table", true)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        let local = Regex::new(r"(?i)\b(local_key\s+)TEXT\b").map_err(|e| e.to_string())?;
        let temporary = Regex::new(r"(?i)^CREATE\s+TRIGGER\b").map_err(|e| e.to_string())?;
        for table in ["replica_identity", "replica_rows"] {
            let sql: Option<String> = conn
                .query_row(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some(sql) = sql else {
                continue;
            };
            let start = sql.find('(').ok_or("复制元数据定义缺失，原材料保留")?;
            let mut definition = sql[start..].to_string();
            let columns = conn
                .prepare(&format!("PRAGMA main.table_xinfo({})", quote(table)))
                .map_err(|e| e.to_string())?
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(6)?,
                    ))
                })
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            let mut changed = false;
            if table == "replica_identity" {
                let kind = columns
                    .iter()
                    .find(|(name, _, _)| name == "local_key")
                    .map(|(_, kind, _)| kind)
                    .ok_or("复制本机键定义缺失，原材料保留")?;
                if kind.eq_ignore_ascii_case("TEXT") {
                    if !local.is_match(&definition) {
                        return Err("复制本机键定义不能无损升级，原材料保留".into());
                    }
                    definition = local.replace(&definition, "${1}BLOB").into_owned();
                    changed = true;
                } else if !kind.eq_ignore_ascii_case("BLOB") {
                    return Err("复制本机键类型不受支持，原材料保留".into());
                }
            }
            let without: bool = conn
                .query_row(
                    "SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?1",
                    [table],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !without {
                if !definition.trim_end().ends_with(')') {
                    return Err("复制元数据布局不受支持，原材料保留".into());
                }
                definition.push_str(" WITHOUT ROWID");
                changed = true;
            }
            if !changed {
                continue;
            }
            let main_objects = objects(conn, "main", table)?;
            let temp_objects = objects(conn, "temp", table)?;
            let name = format!("_tau_compact_{table}");
            let projection = columns
                .iter()
                .filter(|(_, _, hidden)| *hidden == 0)
                .map(|(name, _, _)| quote(name))
                .collect::<Vec<_>>()
                .join(",");
            conn.execute_batch(&format!("CREATE TABLE main.{} {definition}", quote(&name)))
                .map_err(|e| e.to_string())?;
            if table == "replica_identity" {
                let kind:String=conn.query_row(&format!("SELECT type FROM pragma_table_xinfo('{}','main') WHERE name='local_key'",name),[],|row|row.get(0)).map_err(|e|e.to_string())?;
                if !kind.eq_ignore_ascii_case("BLOB") {
                    return Err("复制本机键定义不能无损升级，原材料保留".into());
                }
            }
            conn.execute_batch(&format!("INSERT INTO main.{}({projection}) SELECT {projection} FROM main.{}; DROP TABLE main.{}; ALTER TABLE main.{} RENAME TO {}",quote(&name),quote(table),quote(table),quote(&name),quote(table))).map_err(|e|e.to_string())?;
            for (name, sql) in main_objects {
                if name != "idx_replica_rows_entity" {
                    conn.execute_batch(&sql).map_err(|e| e.to_string())?;
                }
            }
            for (_, sql) in temp_objects {
                conn.execute_batch(&temporary.replace(&sql, "CREATE TEMP TRIGGER"))
                    .map_err(|e| e.to_string())?;
            }
        }
        conn.execute_batch("DROP INDEX IF EXISTS idx_replica_rows_entity")
            .map_err(|e| e.to_string())
    })();
    let restored = conn
        .pragma_update(None, "legacy_alter_table", legacy)
        .map_err(|e| e.to_string());
    result.and(restored)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commit_failure_preserves_legacy_metadata_and_unconfirmed_bytes() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"PRAGMA foreign_keys=OFF;CREATE TABLE replica_identity(table_name TEXT NOT NULL,global_key TEXT NOT NULL,birth TEXT NOT NULL,local_key TEXT NOT NULL,extra BLOB,PRIMARY KEY(table_name,global_key,birth),UNIQUE(table_name,local_key));CREATE TABLE replica_rows(row_key TEXT PRIMARY KEY NOT NULL,table_name TEXT NOT NULL,global_key TEXT NOT NULL,birth TEXT NOT NULL,baseline BLOB,materialized BLOB,CHECK(baseline IS NOT NULL OR materialized IS NOT NULL));CREATE INDEX idx_replica_rows_entity ON replica_rows(table_name,global_key,birth);CREATE TABLE queue(payload BLOB);INSERT INTO queue VALUES(x'00FF80');INSERT INTO replica_rows VALUES('original','facts','global','birth',x'00FF',x'80FF');INSERT INTO replica_identity VALUES('facts','global','birth','[{\"kind\":\"integer\",\"value\":\"9007199254740993\"}]',x'00FF');CREATE TEMP TRIGGER keep_metadata BEFORE UPDATE ON main.replica_identity BEGIN SELECT RAISE(ABORT,'retained-metadata-trigger');END"#).unwrap();
        let original: String = db
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name='replica_rows'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        db.commit_hook(Some(|| true)).unwrap();
        let tx = db.transaction().unwrap();
        migrate(&tx).unwrap();
        assert!(tx.commit().is_err());
        db.commit_hook(None::<fn() -> bool>).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT sql FROM sqlite_schema WHERE name='replica_rows'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            original
        );
        let tx = db.transaction().unwrap();
        migrate(&tx).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            db.query_row(
                "SELECT typeof(local_key)||':'||hex(extra) FROM replica_identity",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "text:00FF"
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(baseline)||':'||hex(materialized) FROM replica_rows",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FF:80FF"
        );
        assert_eq!(
            db.query_row("SELECT hex(payload) FROM queue", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "00FF80"
        );
        assert!(db
            .execute_batch("UPDATE replica_identity SET local_key='changed'")
            .unwrap_err()
            .to_string()
            .contains("retained-metadata-trigger"));
        let cookie: i64 = db
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .unwrap();
        let tx = db.transaction().unwrap();
        migrate(&tx).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            db.pragma_query_value(None, "schema_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            cookie
        );
    }
}
