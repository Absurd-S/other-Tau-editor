use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

pub(super) const APPEND_UPDATE: &str =
    include_str!("../../../../../packages/db-schema/schema/collaboration-update.sql");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Column {
    table: String,
    column: String,
    definition: String,
    digest_of: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Migration {
    version: i64,
    digest_before_version: i64,
    columns: Vec<Column>,
    replace_indexes: Vec<String>,
}

fn migration() -> &'static Migration {
    static RULE: OnceLock<Migration> = OnceLock::new();
    RULE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/collaboration.migrations.json"
        ))
        .expect("invalid collaboration cache migration")
    })
}

fn quote(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

fn version(conn: &Connection) -> Result<i64, String> {
    let version = conn
        .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        .map_err(|error| error.to_string())?;
    if version < 0 || version > migration().version {
        return Err(format!(
            "COLLAB_CACHE_UPGRADE_REQUIRED: 本机缓存版本不受支持 ({version})"
        ));
    }
    Ok(version)
}

pub(super) fn prepare(conn: &mut Connection) -> Result<(), String> {
    version(conn)?;
    conn.pragma_update(None, "synchronous", "FULL")
        .map_err(|error| error.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let previous = version(&tx)?;
    if previous < migration().digest_before_version {
        for index in &migration().replace_indexes {
            tx.execute_batch(&format!("DROP INDEX IF EXISTS {}", quote(index)))
                .map_err(|error| error.to_string())?;
        }
        for column in &migration().columns {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
                    [&column.table],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            if !exists {
                continue;
            }
            let table = quote(&column.table);
            let target = quote(&column.column);
            let columns = tx
                .prepare(&format!("PRAGMA table_info({table})"))
                .and_then(|mut statement| {
                    statement
                        .query_map([], |row| row.get::<_, String>(1))?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .map_err(|error| error.to_string())?;
            if !columns.contains(&column.column) {
                tx.execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN {target} {}",
                    column.definition
                ))
                .map_err(|error| error.to_string())?;
            }
            let select = format!("SELECT rowid,{} FROM {table}", quote(&column.digest_of));
            let mut first = tx
                .prepare(&format!(
                    "{select} WHERE {target} IS NULL ORDER BY rowid LIMIT 1"
                ))
                .map_err(|error| error.to_string())?;
            let mut next = tx
                .prepare(&format!(
                    "{select} WHERE rowid>?1 AND {target} IS NULL ORDER BY rowid LIMIT 1"
                ))
                .map_err(|error| error.to_string())?;
            let mut save = tx
                .prepare(&format!("UPDATE {table} SET {target}=?1 WHERE rowid=?2"))
                .map_err(|error| error.to_string())?;
            let mut after: Option<i64> = None;
            loop {
                let read = |row: &rusqlite::Row<'_>| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
                };
                let row = if let Some(after) = after {
                    next.query_row([after], read)
                } else {
                    first.query_row([], read)
                }
                .optional()
                .map_err(|error| error.to_string())?;
                let Some((position, state)) = row else {
                    break;
                };
                save.execute(rusqlite::params![
                    format!("{:x}", Sha256::digest(&state)),
                    position
                ])
                .map_err(|error| error.to_string())?;
                after = Some(position);
            }
        }
    }
    tx.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/collaboration.sql"
    ))
    .map_err(|error| error.to_string())?;
    crate::content_history::prepare(&tx).map_err(|error| error.to_string())?;
    if previous < migration().version {
        let mut statement = tx
            .prepare("SELECT metadata FROM sessions")
            .map_err(|error| error.to_string())?;
        let metadata = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        for raw in metadata {
            let raw = raw.map_err(|error| error.to_string())?;
            let value = serde_json::from_str(&raw)
                .ok()
                .and_then(|value| super::recovery_metadata(&value));
            if let Some(value) = value {
                if let Some(id) = value["id"].as_str() {
                    tx.execute(
                        "INSERT OR IGNORE INTO settings(key,value) VALUES (?1,?2)",
                        rusqlite::params![format!("session-recovery:{id}"), value.to_string()],
                    )
                    .map_err(|error| error.to_string())?;
                }
            }
        }
        tx.pragma_update(None, "user_version", migration().version)
            .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn legacy() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA user_version=1;
            CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE sessions(id TEXT PRIMARY KEY,metadata TEXT NOT NULL,state BLOB NOT NULL,private_nodes TEXT NOT NULL DEFAULT '[]');
            CREATE TABLE updates(id INTEGER PRIMARY KEY,document_id TEXT NOT NULL,state BLOB NOT NULL);
            CREATE TABLE legacy_material(id TEXT PRIMARY KEY,payload BLOB NOT NULL);
            INSERT INTO legacy_material VALUES('unconfirmed',x'0001ff');
            INSERT INTO sessions VALUES('doc','{\"id\":\"doc\",\"pending\":true}',x'0002ff','[\"private\"]');")
            .unwrap();
        for id in [i64::MIN, 9_007_199_254_740_993, i64::MAX] {
            db.execute(
                "INSERT INTO updates VALUES(?1,'doc',?2)",
                params![id, b"same-unconfirmed-update"],
            )
            .unwrap();
        }
        db
    }

    #[test]
    fn legacy_duplicates_original_ids_and_extra_material_survive_upgrade() {
        let mut db = legacy();
        crate::content_history::prepare(&db).unwrap();
        db.execute_batch("INSERT INTO local_history_action_receipts VALUES('doc','base','restore','original-proof');")
            .unwrap();
        prepare(&mut db).unwrap();
        let updates: Vec<(i64, Vec<u8>, String)> = db
            .prepare("SELECT id,state,hash FROM updates ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            updates.iter().map(|row| row.0).collect::<Vec<_>>(),
            [i64::MIN, 9_007_199_254_740_993, i64::MAX]
        );
        for (_, state, hash) in &updates {
            assert_eq!(state, b"same-unconfirmed-update");
            assert_eq!(hash, &format!("{:x}", Sha256::digest(state)));
        }
        assert_eq!(
            db.execute(
                APPEND_UPDATE,
                rusqlite::named_params! {
                    ":document":"doc", ":state":b"same-unconfirmed-update",
                    ":hash":format!("{:x}",Sha256::digest(b"same-unconfirmed-update"))
                }
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT private_nodes FROM sessions", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "[\"private\"]"
        );
        assert_eq!(
            db.query_row("SELECT payload FROM legacy_material", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            [0, 1, 255]
        );
        assert_eq!(
            db.query_row(
                "SELECT fingerprint FROM local_history_action_receipts",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "original-proof"
        );
        prepare(&mut db).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM updates", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            updates.len() as i64
        );
    }

    #[test]
    fn migration_and_commit_failure_roll_back_schema_header_and_bytes() {
        for fault in ["statement", "commit"] {
            let mut db = legacy();
            db.pragma_update(None, "foreign_keys", true).unwrap();
            if fault == "statement" {
                db.execute_batch("CREATE TRIGGER fail_upgrade BEFORE UPDATE ON updates BEGIN SELECT RAISE(ABORT,'upgrade-fault'); END;").unwrap();
            } else {
                db.execute_batch("CREATE TABLE migration_parent(id TEXT PRIMARY KEY);
                    CREATE TABLE migration_child(id TEXT REFERENCES migration_parent(id) DEFERRABLE INITIALLY DEFERRED);
                    CREATE TRIGGER fail_upgrade AFTER UPDATE ON updates BEGIN INSERT INTO migration_child VALUES('missing'); END;").unwrap();
            }
            let failure = prepare(&mut db).unwrap_err();
            assert!(
                failure.contains(if fault == "statement" {
                    "upgrade-fault"
                } else {
                    "FOREIGN KEY"
                }),
                "{failure}"
            );
            assert!(db.is_autocommit());
            assert_eq!(version(&db).unwrap(), 1);
            assert!(!db
                .prepare("PRAGMA table_info(sessions)")
                .unwrap()
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .any(|name| name.unwrap() == "state_hash"));
            assert_eq!(
                db.query_row("SELECT state FROM updates WHERE id=?1", [i64::MAX], |row| {
                    row.get::<_, Vec<u8>>(0)
                })
                .unwrap(),
                b"same-unconfirmed-update"
            );
            db.execute_batch("DROP TRIGGER fail_upgrade").unwrap();
            prepare(&mut db).unwrap();
            assert_eq!(version(&db).unwrap(), migration().version);
        }
    }

    #[test]
    fn existing_hash_mismatch_is_preserved_and_current_null_hash_is_not_repaired() {
        let mut db = legacy();
        db.execute_batch(
            "ALTER TABLE sessions ADD COLUMN state_hash TEXT;
            UPDATE sessions SET state_hash='original-mismatch';",
        )
        .unwrap();
        prepare(&mut db).unwrap();
        assert_eq!(
            db.query_row("SELECT state_hash FROM sessions", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "original-mismatch"
        );
        db.execute("UPDATE updates SET hash=NULL", []).unwrap();
        prepare(&mut db).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM updates WHERE hash IS NULL",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            3
        );
    }

    #[test]
    #[ignore = "TAU_CACHE_UPGRADE_FIXTURE 提供只读原件的一致性隔离副本"]
    fn real_isolated_caches_survive_upgrade_and_cross_binding_reopen() {
        let root = std::path::PathBuf::from(std::env::var("TAU_CACHE_UPGRADE_FIXTURE").unwrap());
        let mode = std::env::var("TAU_CACHE_UPGRADE_MODE").unwrap_or_default();
        let sources: serde_json::Value =
            serde_json::from_slice(&std::fs::read(root.join("sources.json")).unwrap()).unwrap();
        let sources = sources.as_array().unwrap();
        assert!(!sources.is_empty());
        for source in sources {
            let label = source["label"].as_str().unwrap();
            if std::env::var("TAU_CACHE_UPGRADE_LABEL")
                .ok()
                .is_some_and(|selected| selected != label)
            {
                continue;
            }
            let file = |name: &str| root.join(label).join(name).join("collaboration.db");
            if mode == "crash" {
                let mut db = Connection::open(file("crash-mobile")).unwrap();
                db.create_scalar_function(
                    "cache_upgrade_crash",
                    0,
                    rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                    |_| -> rusqlite::Result<i64> { std::process::exit(86) },
                )
                .unwrap();
                db.execute_batch("CREATE TRIGGER cache_upgrade_crash BEFORE UPDATE ON updates BEGIN SELECT cache_upgrade_crash(); END;").unwrap();
                prepare(&mut db).unwrap();
                panic!("crash fault did not execute");
            } else if mode == "recover" {
                let db = Connection::open(file("crash-mobile")).unwrap();
                assert_eq!(version(&db).unwrap(), 1);
                assert!(!db
                    .prepare("PRAGMA table_info(sessions)")
                    .unwrap()
                    .query_map([], |row| row.get::<_, String>(1))
                    .unwrap()
                    .any(|name| name.unwrap() == "state_hash"));
                db.execute_batch("DROP TRIGGER cache_upgrade_crash")
                    .unwrap();
                drop(db);
                drop(
                    super::super::open_session_store(&root.join(label).join("crash-mobile"))
                        .unwrap(),
                );
            } else if mode == "cross" {
                drop(
                    super::super::open_session_store(&root.join(label).join("desktop-mobile"))
                        .unwrap(),
                );
            } else {
                for name in ["mobile", "mobile-desktop", "legacy-mobile"] {
                    drop(super::super::open_session_store(&root.join(label).join(name)).unwrap());
                }
                let mut failed = Connection::open(file("failed-mobile")).unwrap();
                failed.pragma_update(None, "foreign_keys", true).unwrap();
                failed.execute_batch("CREATE TABLE migration_parent(id TEXT PRIMARY KEY);
                    CREATE TABLE migration_child(id TEXT REFERENCES migration_parent(id) DEFERRABLE INITIALLY DEFERRED);
                    CREATE TRIGGER cache_upgrade_fail AFTER UPDATE ON updates BEGIN INSERT INTO migration_child VALUES('missing'); END;").unwrap();
                assert!(prepare(&mut failed).unwrap_err().contains("FOREIGN KEY"));
                failed
                    .execute(
                        "VACUUM INTO ?1",
                        [root
                            .join(label)
                            .join("failed-mobile/failed.db")
                            .to_str()
                            .unwrap()],
                    )
                    .unwrap();
                failed
                    .execute_batch("DROP TRIGGER cache_upgrade_fail")
                    .unwrap();
                drop(failed);
                drop(
                    super::super::open_session_store(&root.join(label).join("failed-mobile"))
                        .unwrap(),
                );
                let future = std::fs::read(file("future-mobile")).unwrap();
                assert!(
                    super::super::open_session_store(&root.join(label).join("future-mobile"))
                        .unwrap_err()
                        .contains("COLLAB_CACHE_UPGRADE_REQUIRED")
                );
                assert_eq!(std::fs::read(file("future-mobile")).unwrap(), future);
            }
        }
    }
}
