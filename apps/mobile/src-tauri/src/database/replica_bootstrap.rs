use super::{
    capture::{self, CaptureConfiguration},
    capture_exchange::METADATA,
    capture_registration, replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const BASELINE_METADATA: &[&str] = &[
    "replica_state",
    "replica_identity",
    "replica_rows",
    "replica_capture_state",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JoinBootstrap {
    pub tables: Vec<String>,
    pub sequences: BTreeMap<String, String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum BootstrapObservation {
    Ready,
    Snapshot { stamp: String, image: String },
}

fn uninitialized(db: &Connection, configuration: &CaptureConfiguration) -> Result<bool, String> {
    capture::validate(db, configuration).map_err(|e| e.to_string())?;
    let existing: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    if existing {
        capture_registration::inspect(db, configuration)?;
        return Ok(false);
    }
    for name in METADATA.iter().copied().chain([
        "replica_capture_state",
        "replica_capture_batches",
        "replica_capture_parts",
    ]) {
        let occupied: bool = db
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM \"{name}\")"),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if occupied {
            return Err(
                "REPLICA_CAPTURE_MIGRATION_REQUIRED: 旧复制或捕获材料须显式接管，不能重新登记"
                    .into(),
            );
        }
    }
    let installing: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_install_context WHERE active<>0)",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if installing {
        return Err("REPLICA_INSTALL_ACTIVE: 原安装作用域尚未结束".into());
    }
    Ok(true)
}

pub(crate) fn observe(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> Result<BootstrapObservation, String> {
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    if !uninitialized(&tx, configuration)? {
        return Ok(BootstrapObservation::Ready);
    }
    let size: i64 = tx
        .query_row(
            "SELECT page_count*page_size FROM pragma_page_count(),pragma_page_size()",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if size <= 0 || size > 256 * 1024 * 1024 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记映像超过预算，原材料保留".into());
    }
    let (stamp, image) = replica_commit::snapshot(&tx)?;
    if image.len() > 256 * 1024 * 1024 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记映像超过预算，原材料保留".into());
    }
    Ok(BootstrapObservation::Snapshot {
        stamp,
        image: STANDARD.encode(image),
    })
}

/** 基线与捕获同时提交，失败回滚到未登记状态，旧日志永不通过初始化覆盖。 */
pub(crate) fn commit(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
) -> Result<Option<String>, String> {
    commit_with(db, configuration, expected, bytes, None, || Ok(()))
}

pub(crate) fn commit_join(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    join: &JoinBootstrap,
) -> Result<Option<String>, String> {
    commit_with(db, configuration, expected, bytes, Some(join), || Ok(()))
}

#[cfg(test)]
pub(crate) fn commit_join_for_validation(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    join: &JoinBootstrap,
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    commit_with(
        db,
        configuration,
        expected,
        bytes,
        Some(join),
        before_commit,
    )
}

fn commit_with(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    join: Option<&JoinBootstrap>,
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    if bytes.is_empty()
        || bytes.len() > 64 * 1024 * 1024
        || expected.is_empty()
        || expected.len() > 1024
    {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记候选无效或超过预算".into());
    }
    if !uninitialized(db, configuration)? {
        capture::verify_configuration(db, configuration)?;
        return Ok(Some(replica_commit::token(db)?));
    }
    let rows = replica_native::inspect(bytes)?;
    if rows.is_empty()
        || rows.iter().any(|row| {
            !BASELINE_METADATA.contains(&row.table())
                && !(join.is_some()
                    && configuration
                        .tables
                        .iter()
                        .any(|table| table == row.table()))
        })
    {
        return Err("REPLICA_BOOTSTRAP_INVALID: 首次基线越出核验范围".into());
    }
    let counters = if let Some(join) = join {
        if join.tables.is_empty()
            || join.tables.len() > 256
            || join.tables.windows(2).any(|pair| pair[0] >= pair[1])
            || join
                .tables
                .iter()
                .any(|table| !configuration.tables.contains(table))
        {
            return Err("REPLICA_BOOTSTRAP_INVALID: 加入事实范围无效".into());
        }
        replica_commit::allocator_counters(&join.sequences, &configuration.tables)?
    } else {
        BTreeMap::new()
    };
    let mut observed = configuration.tables.clone();
    observed.extend(METADATA.iter().map(|name| name.to_string()));
    observed.push("replica_capture_state".into());
    replica_commit::commit_observed_checked(
        db,
        expected,
        bytes,
        &counters,
        &observed,
        || {
            if !uninitialized(db, configuration)? {
                return Err("REPLICA_BOOTSTRAP_CONFLICT: 原基线已变化".into());
            }
            if let Some(join) = join {
                for table in &join.tables {
                    let occupied: bool = db
                        .query_row(
                            &format!(
                                "SELECT EXISTS(SELECT 1 FROM \"{}\")",
                                table.replace('"', "\"\"")
                            ),
                            [],
                            |row| row.get(0),
                        )
                        .map_err(|e| e.to_string())?;
                    if occupied {
                        return Err("REPLICA_BOOTSTRAP_NOT_EMPTY: 加入不能覆盖现有资料".into());
                    }
                }
            }
            Ok(())
        },
        || {
            capture::validate(db, configuration).map_err(|e| e.to_string())?;
            let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)",
            params![configuration.source_id, configuration.epoch, configuration.actor, configuration.profile_hash], |row| row.get(0)
        ).map_err(|e| e.to_string())?;
            if !valid {
                return Err("REPLICA_BOOTSTRAP_INVALID: 首次基线身份不匹配，原资料保留".into());
            }
            capture::verify_configuration(db, configuration)?;
            before_commit()
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::session::Session;

    fn fixture() -> (Connection, CaptureConfiguration) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT NOT NULL);CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO library_identity VALUES(1,'library');INSERT INTO schema_meta VALUES('local_generation','generation');CREATE TABLE facts(id INTEGER PRIMARY KEY,label TEXT NOT NULL);INSERT INTO facts VALUES(1,'original');CREATE TABLE commit_guard(id INTEGER PRIMARY KEY,fact_id INTEGER REFERENCES facts(id) DEFERRABLE INITIALLY DEFERRED)").unwrap();
        let configuration = CaptureConfiguration {
            source_id: "library".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "actor".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        (db, configuration)
    }
    fn candidate(configuration: &CaptureConfiguration) -> Vec<u8> {
        let (db, _) = fixture();
        let mut session = Session::new(&db).unwrap();
        session.attach(Some("replica_state")).unwrap();
        session.attach(Some("replica_capture_state")).unwrap();
        db.execute(
            "INSERT INTO replica_state VALUES('main',?1,?2,?3,?4,0,0,0,x'01',x'02')",
            params![
                configuration.source_id,
                configuration.epoch,
                configuration.profile_hash,
                configuration.actor
            ],
        )
        .unwrap();
        let cookie: i64 = db
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .unwrap();
        db.execute(
            "INSERT INTO replica_capture_state VALUES('main',?1,?2)",
            params![serde_json::to_string(configuration).unwrap(), cookie],
        )
        .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        bytes
    }
    #[test]
    fn baseline_and_capture_commit_together_and_lost_reply_never_replaces_new_input() {
        let (db, configuration) = fixture();
        let bytes = candidate(&configuration);
        let stale = replica_commit::token(&db).unwrap();
        db.execute("UPDATE facts SET label='late input'", [])
            .unwrap();
        assert_eq!(commit(&db, &configuration, &stale, &bytes).unwrap(), None);
        db.execute_batch("CREATE TEMP TRIGGER rewrite_bootstrap AFTER INSERT ON main.replica_capture_state BEGIN UPDATE facts SET label='unexpected rewrite';END").unwrap();
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes)
            .unwrap_err()
            .contains("Unexpected native side effects"));
        assert_eq!(
            db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "late input"
        );
        db.execute_batch("DROP TRIGGER rewrite_bootstrap").unwrap();
        let stamp = replica_commit::token(&db).unwrap();
        // 安装核验之后制造延迟外键失败，确保实际到达最终COMMIT。
        let error = commit_with(&db, &configuration, &stamp, &bytes, None, || {
            db.execute("INSERT INTO commit_guard VALUES(1,999)", [])
                .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("FOREIGN KEY constraint failed"), "{error}");
        for table in ["replica_state", "replica_capture_state", "commit_guard"] {
            assert!(!db
                .prepare(&format!("SELECT 1 FROM {table}"))
                .unwrap()
                .exists([])
                .unwrap());
        }
        assert_eq!(
            db.query_row("SELECT label FROM facts WHERE id=1", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "late input"
        );
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes)
            .unwrap()
            .is_some());
        capture::verify_configuration(&db, &configuration).unwrap();
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='after activation'", [])
            .unwrap();
        tx.commit().unwrap();
        let pending: Vec<u8> = db
            .query_row("SELECT bytes FROM replica_capture_parts", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes)
            .unwrap()
            .is_some());
        assert_eq!(
            db.query_row("SELECT bytes FROM replica_capture_parts", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            pending
        );
        assert!(matches!(
            observe(&db, &configuration).unwrap(),
            BootstrapObservation::Ready
        ));
        assert_eq!(
            db.query_row("SELECT label FROM facts WHERE id=1", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "after activation"
        );
        assert_eq!(
            db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(!db
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
    }
    #[test]
    fn existing_material_and_user_fact_candidates_cannot_be_reinitialized() {
        let (db, configuration) = fixture();
        let mut session = Session::new(&db).unwrap();
        session.attach(Some("facts")).unwrap();
        db.execute("UPDATE facts SET label='other input'", [])
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes)
            .unwrap_err()
            .contains("REPLICA_BOOTSTRAP_INVALID"));
        for material in [
            "INSERT INTO replica_events VALUES('original','actor',1,1,x'00FF',0)",
            "INSERT INTO replica_capture_state VALUES('main','{}',0)",
            "INSERT INTO replica_capture_batches VALUES(1,'original','{}',1,1,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')",
        ] {
            let (db, configuration) = fixture();
            db.execute_batch(material).unwrap();
            let before = db.total_changes();
            assert!(observe(&db,&configuration).err().unwrap().contains("REPLICA_CAPTURE_MIGRATION_REQUIRED"));
            assert!(commit(&db,&configuration,&replica_commit::token(&db).unwrap(),&candidate(&configuration)).unwrap_err().contains("REPLICA_CAPTURE_MIGRATION_REQUIRED"));
            assert_eq!(db.total_changes(),before);
        }
    }
}
