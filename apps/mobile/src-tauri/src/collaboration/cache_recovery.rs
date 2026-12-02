use crate::database::recovery_rows::RecoveryRowStore;
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use serde::Deserialize;
use std::{collections::BTreeMap, sync::OnceLock};

#[derive(Deserialize)]
struct Scope {
    column: String,
    prefix: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rules {
    excluded_prefixes: Vec<String>,
    all_rows: Vec<String>,
    scopes: BTreeMap<String, Scope>,
    document_column: String,
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/collaboration-recovery.json"
        ))
        .expect("invalid cache recovery scope")
    })
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(super) fn archive(conn: &Connection, document: &str, reason: &str) -> Result<String, String> {
    if conn.is_autocommit() {
        return Err("缓存保全需要原写入事务".into());
    }
    conn.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main/57_recovery_records.sql"
    ))
    .map_err(|e| e.to_string())?;
    let existing: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key='cache-recovery-source'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let source: String = match existing {
        Some(raw) => serde_json::from_str(&raw).map_err(|e| format!("缓存恢复来源无效：{e}"))?,
        None => {
            let source = uuid::Uuid::new_v4().to_string();
            conn.execute(
                "INSERT INTO settings(key,value) VALUES('cache-recovery-source',?1)",
                [serde_json::to_string(&source).map_err(|e| e.to_string())?],
            )
            .map_err(|e| e.to_string())?;
            source
        }
    };
    let batch = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO cache_recovery_batches(id,document_id,reason) VALUES(?1,?2,?3)",
        params![batch, document, reason],
    )
    .map_err(|e| e.to_string())?;
    let aliases = conn
        .prepare(include_str!(
            "../../../../../packages/db-schema/schema/collaboration-recovery-identities.sql"
        ))
        .and_then(|mut query| {
            query
                .query_map(rusqlite::named_params! {":document":document}, |row| {
                    row.get::<_, String>(0)
                })?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?;
    let tables = conn
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
        .and_then(|mut query| {
            query
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|name| {
            !rules()
                .excluded_prefixes
                .iter()
                .any(|prefix| name.starts_with(prefix))
        })
        .collect::<Vec<_>>();
    let allowed = tables.iter().map(String::as_str).collect::<Vec<_>>();
    let archive = RecoveryRowStore::new(conn, &source, &allowed)?;
    let mut position = 0i64;
    for table in &tables {
        let columns = conn
            .prepare(&format!("PRAGMA table_xinfo({})", quote(table)))
            .and_then(|mut query| {
                query
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .map_err(|e| e.to_string())?;
        let scope = rules().scopes.get(table);
        let all = rules().all_rows.contains(table);
        let column = scope.map_or(rules().document_column.as_str(), |scope| {
            scope.column.as_str()
        });
        if !all && !columns.iter().any(|value| value.0 == column) {
            continue;
        }
        let mut keys = columns
            .iter()
            .filter(|value| value.1 > 0)
            .collect::<Vec<_>>();
        keys.sort_by_key(|value| value.1);
        if keys.is_empty() {
            return Err("缓存材料缺少稳定主键，原记录保留".into());
        }
        let values: Vec<String> = if all {
            vec![]
        } else if let Some(scope) = scope {
            vec![format!("{}{document}", scope.prefix)]
        } else {
            aliases.clone()
        };
        let predicate = if all {
            String::new()
        } else {
            format!(
                " WHERE {} IN ({})",
                quote(column),
                vec!["?"; values.len()].join(",")
            )
        };
        let mut query = conn
            .prepare(&format!(
                "SELECT {} FROM {}{predicate}",
                keys.iter()
                    .map(|value| quote(&value.0))
                    .collect::<Vec<_>>()
                    .join(","),
                quote(table)
            ))
            .map_err(|e| e.to_string())?;
        let rows = query
            .query_map(params_from_iter(values.iter()), |row| {
                (0..keys.len())
                    .map(|index| row.get::<_, Value>(index))
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let record =
                archive.capture(table, &row.map_err(|e| e.to_string())?, reason, &batch)?;
            conn.execute(
                "INSERT INTO cache_recovery_members(batch_id,position,record_id) VALUES(?1,?2,?3)",
                params![batch, position, record.id],
            )
            .map_err(|e| e.to_string())?;
            position = position.checked_add(1).ok_or("缓存保全编号已耗尽")?;
        }
    }
    if position == 0 {
        return Err("缓存保全未捕获任何材料".into());
    }
    conn.execute("INSERT OR IGNORE INTO entity_holds(workspace_id,holder,reason,source_id,entity_kind,entity_id)
        SELECT workspace_id,?1,'cache-recovery',source_id,entity_kind,entity_id FROM entity_holds WHERE holder=?2",params![format!("recovery:{batch}"),format!("document:{document}")]).map_err(|e|e.to_string())?;
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/collaboration.sql"
        ))
        .unwrap();
        crate::content_history::prepare(&conn).unwrap();
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN original_extra BLOB;
            INSERT INTO sessions VALUES('doc','{\"id\":\"doc\"}',x'0102','broken',x'0001ff');
            INSERT INTO updates VALUES(9007199254740993,'doc',x'0304','update-hash');
            INSERT INTO input_drafts VALUES('lib','doc','base',2,'view','node','code','original input','rev',19,0,7);
            INSERT INTO document_drafts VALUES('view','lib','doc','base',2,x'0506','draft-hash',21,0);
            INSERT INTO entity_holds VALUES('lib','document:doc','editor','source','card','7');
            INSERT INTO local_content_history VALUES('doc',1,'operation','base',1,'{}',x'0708');
            CREATE TABLE future_material(id INTEGER PRIMARY KEY,document_id TEXT,payload BLOB);
            INSERT INTO future_material VALUES(1,'doc',x'0002ff');
            INSERT INTO future_material VALUES(2,'other',x'ff');").unwrap();
        conn
    }

    #[test]
    fn cache_retirement_preserves_complete_drafts_history_extra_columns_and_resource_holds() {
        let mut db = database();
        super::super::discard_cache(&mut db, "doc", "corrupt-cache").unwrap();
        let source: String = serde_json::from_str(
            &db.query_row(
                "SELECT value FROM settings WHERE key='cache-recovery-source'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
        )
        .unwrap();
        let allowed = [
            "sessions",
            "updates",
            "input_drafts",
            "document_drafts",
            "entity_holds",
            "local_content_history",
            "future_material",
            "settings",
        ];
        let store = RecoveryRowStore::new(&db, &source, &allowed).unwrap();
        for table in allowed {
            let records = db
                .prepare("SELECT id FROM recovery_records WHERE table_name=?1")
                .unwrap()
                .query_map([table], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            assert!(!records.is_empty(), "{table}");
            for id in records {
                store.verify(&id).unwrap();
            }
        }
        let batch:String=db.query_row("SELECT id FROM cache_recovery_batches WHERE document_id='doc' AND status='pending'",[],|row|row.get(0)).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM entity_holds WHERE holder=?1 AND entity_id='7'",
                [format!("recovery:{batch}")],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        for table in ["sessions", "updates", "input_drafts", "document_drafts"] {
            assert_eq!(
                db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM recovery_records WHERE table_name='future_material'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn failed_archive_part_or_commit_keeps_original_material_and_can_retry() {
        for fault in ["part", "commit"] {
            let mut db = database();
            db.execute_batch(include_str!(
                "../../../../../packages/db-schema/schema/main/57_recovery_records.sql"
            ))
            .unwrap();
            db.pragma_update(None, "foreign_keys", true).unwrap();
            if fault == "part" {
                db.execute_batch("CREATE TRIGGER archive_failure BEFORE INSERT ON recovery_record_parts BEGIN SELECT RAISE(ABORT,'part-fault'); END;").unwrap();
            } else {
                db.execute_batch("CREATE TABLE archive_parent(id TEXT PRIMARY KEY);
                CREATE TABLE archive_child(id TEXT REFERENCES archive_parent(id) DEFERRABLE INITIALLY DEFERRED);
                CREATE TRIGGER archive_failure AFTER DELETE ON sessions BEGIN INSERT INTO archive_child VALUES('missing'); END;").unwrap();
            }
            let error = super::super::discard_cache(&mut db, "doc", "failure").unwrap_err();
            assert!(
                error.contains(if fault == "part" {
                    "part-fault"
                } else {
                    "FOREIGN KEY"
                }),
                "{error}"
            );
            assert_eq!(
                db.query_row("SELECT state FROM sessions", [], |row| row
                    .get::<_, Vec<u8>>(0))
                    .unwrap(),
                [1, 2]
            );
            assert_eq!(
                db.query_row("SELECT sequence FROM document_drafts", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                21
            );
            assert_eq!(
                db.query_row("SELECT id FROM updates", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                9_007_199_254_740_993
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM cache_recovery_batches", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM recovery_records", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            db.execute_batch("DROP TRIGGER archive_failure").unwrap();
            super::super::discard_cache(&mut db, "doc", "retry").unwrap();
        }
    }

    #[test]
    fn incomplete_replica_metadata_does_not_bypass_queue_preservation() {
        let mut db = database();
        db.execute_batch("CREATE TABLE replica_old_queue(id INTEGER PRIMARY KEY,bytes BLOB); INSERT INTO replica_old_queue VALUES(1,x'0001ff');").unwrap();
        assert!(
            super::super::discard_cache(&mut db, "doc", "incomplete-profile")
                .unwrap_err()
                .contains("显式迁移")
        );
        assert_eq!(
            db.query_row("SELECT bytes FROM replica_old_queue", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            [0, 1, 255]
        );
        assert_eq!(
            db.query_row("SELECT state FROM sessions", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            [1, 2]
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cache_recovery_batches", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    #[ignore = "TAU_CACHE_RECOVERY_ROOT 提供真实缓存的一致性隔离材料"]
    fn real_cache_material_survives_retirement_failure_crash_and_cross_binding() {
        let root = std::path::PathBuf::from(std::env::var("TAU_CACHE_RECOVERY_ROOT").unwrap());
        let mode = std::env::var("TAU_CACHE_RECOVERY_MODE").unwrap_or_default();
        for label in ["local", "shared"] {
            if std::env::var("TAU_CACHE_RECOVERY_LABEL")
                .ok()
                .is_some_and(|selected| selected != label)
            {
                continue;
            }
            let name = if mode == "crash" || mode == "recover" {
                "crash-mobile"
            } else if mode == "cross" {
                "desktop"
            } else {
                "mobile"
            };
            let directory = root.join(label).join(name);
            let mut db = super::super::open_session_store(&directory).unwrap();
            db.execute_batch(include_str!(
                "../../../../../packages/db-schema/schema/main/57_recovery_records.sql"
            ))
            .unwrap();
            let ids = db
                .prepare("SELECT id FROM sessions ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            if mode == "crash" {
                db.pragma_update(
                    None,
                    "journal_mode",
                    std::env::var("TAU_CACHE_RECOVERY_JOURNAL").unwrap_or("WAL".into()),
                )
                .unwrap();
                let count = std::sync::atomic::AtomicUsize::new(0);
                let marker = directory.join("writer-killed.json");
                db.create_scalar_function(
                    "cache_recovery_crash",
                    0,
                    rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                    move |_| -> rusqlite::Result<i64> {
                        if count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 7 {
                            std::fs::write(&marker, "{\"phase\":\"recovery-part\",\"parts\":8}")
                                .unwrap();
                            std::process::exit(86);
                        }
                        Ok(0)
                    },
                )
                .unwrap();
                db.execute_batch("CREATE TRIGGER archive_crash BEFORE INSERT ON recovery_record_parts BEGIN SELECT cache_recovery_crash(); END;").unwrap();
                super::super::discard_cache(&mut db, &ids[0], "crash").unwrap();
                panic!("crash fault did not execute");
            } else if mode == "cross" {
                let count: i64 = db
                    .query_row(
                        "SELECT count(*) FROM cache_recovery_batches WHERE status='pending'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert!(count > 0);
            } else {
                assert!(!ids.is_empty());
                if mode == "recover" {
                    assert_eq!(
                        db.query_row("SELECT count(*) FROM cache_recovery_batches", [], |row| row
                            .get::<_, i64>(0))
                            .unwrap(),
                        0
                    );
                    db.execute_batch("DROP TRIGGER archive_crash").unwrap();
                } else {
                    db.pragma_update(None, "foreign_keys", true).unwrap();
                    db.execute_batch("CREATE TABLE archive_parent(id TEXT PRIMARY KEY);
                        CREATE TABLE archive_child(id TEXT REFERENCES archive_parent(id) DEFERRABLE INITIALLY DEFERRED);
                        CREATE TRIGGER archive_failure AFTER DELETE ON sessions BEGIN INSERT INTO archive_child VALUES('missing'); END;").unwrap();
                    assert!(super::super::discard_cache(&mut db, &ids[0], "failure")
                        .unwrap_err()
                        .contains("FOREIGN KEY"));
                    assert_eq!(
                        db.query_row("SELECT count(*) FROM sessions", [], |row| row
                            .get::<_, i64>(0))
                            .unwrap(),
                        ids.len() as i64
                    );
                    assert_eq!(
                        db.query_row("SELECT count(*) FROM cache_recovery_batches", [], |row| row
                            .get::<_, i64>(0))
                            .unwrap(),
                        0
                    );
                    db.execute(
                        "VACUUM INTO ?1",
                        [directory.join("failed.db").to_str().unwrap()],
                    )
                    .unwrap();
                    db.execute_batch("DROP TRIGGER archive_failure").unwrap();
                }
                for id in ids {
                    super::super::discard_cache(&mut db, &id, "retained-material").unwrap();
                }
            }
        }
    }
}
