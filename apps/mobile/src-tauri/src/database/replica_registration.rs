use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::{fs, path::Path};
use tauri::{AppHandle, WebviewWindow};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegistrationScope {
    pub database: String,
    pub generation: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegistrationAdmission {
    pub database: String,
    pub generation: String,
    pub source_id: String,
    pub profile_hash: String,
    pub schema_revision: i64,
    pub initialization: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AdmissionRecord {
    format: String,
    version: u32,
    request: RegistrationAdmission,
}

fn valid_admission(request: &RegistrationAdmission) -> bool {
    crate::setting::normalize_database_name(&request.database).as_deref()
        == Ok(request.database.as_str())
        && [&request.generation, &request.source_id]
            .iter()
            .all(|value| !value.is_empty() && value.len() <= 256 && !value.contains('\0'))
        && request.profile_hash.len() == 64
        && request
            .profile_hash
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        && request.schema_revision > 0
        && matches!(request.initialization.as_str(), "create" | "join")
}

pub(crate) fn admission(root: &Path, name: &str) -> Result<Option<RegistrationAdmission>, String> {
    let name = crate::setting::normalize_database_name(name)?;
    let directory = root.join("replica-admissions");
    let damaged = "REPLICA_ADMISSION_DAMAGED: 原同步准入记录损坏，原材料保留";
    match fs::symlink_metadata(&directory) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(info) if info.is_dir() => {}
        _ => return Err(damaged.into()),
    }
    let filename = directory.join(format!("{name}.json"));
    match fs::symlink_metadata(&filename) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(info) if info.is_file() && info.len() <= 16 * 1024 => {}
        _ => return Err(damaged.into()),
    }
    let record: AdmissionRecord =
        serde_json::from_slice(&fs::read(filename).map_err(|e| e.to_string())?)
            .map_err(|_| damaged)?;
    if record.format != "tau-replica-admission"
        || record.version != 1
        || !valid_admission(&record.request)
        || record.request.database != name
    {
        return Err(damaged.into());
    }
    Ok(Some(record.request))
}

fn validate_admission_observation(
    request: &RegistrationAdmission,
    observed: &RegistrationObservation,
) -> Result<(), String> {
    if !valid_admission(request)
        || request.schema_revision != super::migrator::main_schema_version()
        || observed.generation != request.generation
        || observed.schema_revision != request.schema_revision
        || (observed.source_id.as_ref() != Some(&request.source_id)
            && !(observed.source_id.is_none()
                && observed.state.is_none()
                && !observed.has_replica_material
                && request.initialization == "join"))
        || observed.state.as_ref().is_some_and(|state| {
            state.get("profileHash").and_then(Value::as_str) != Some(&request.profile_hash)
        })
        || observed.capture.as_ref().is_some_and(|capture| {
            capture.source_id != request.source_id
                || capture.generation != request.generation
                || capture.profile_hash != request.profile_hash
        })
    {
        return Err(
            "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 当前资料与原同步准入不符，原材料保留".into(),
        );
    }
    Ok(())
}

pub(crate) fn validate_admission(root: &Path, name: &str, db: &Connection) -> Result<(), String> {
    if let Some(request) = admission(root, name)? {
        validate_admission_observation(&request, &observe(db, &request.generation)?)?;
    }
    Ok(())
}

/// 调用方持有库名租约；记录就绪后才能保存安全存储中的启用意图。
pub(crate) fn admit(
    root: &Path,
    db: &Connection,
    request: &RegistrationAdmission,
) -> Result<RegistrationObservation, String> {
    let observed = observe(db, &request.generation)?;
    validate_admission_observation(request, &observed)?;
    if let Some(original) = admission(root, &request.database)? {
        if original != *request {
            return Err("REPLICA_ADMISSION_CONFLICT: 原同步准入已变化，原材料保留".into());
        }
        return Ok(observed);
    }
    let directory = root.join("replica-admissions");
    super::replica_library::directory(&directory)?;
    super::replica_library::sync_directory(root)?;
    super::replica_library::claim_file(
        &directory,
        &format!("{}.json", request.database),
        &serde_json::to_vec(&AdmissionRecord {
            format: "tau-replica-admission".into(),
            version: 1,
            request: request.clone(),
        })
        .map_err(|e| e.to_string())?,
    )?;
    if admission(root, &request.database)?.as_ref() != Some(request) {
        return Err("REPLICA_ADMISSION_CONFLICT: 原同步准入已变化，原材料保留".into());
    }
    super::replica_library::sync_directory(root)?;
    Ok(observed)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationObservation {
    #[serde(skip_serializing_if = "Option::is_none")]
    source_id: Option<String>,
    generation: String,
    schema_revision: i64,
    has_replica_material: bool,
    catalog: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture: Option<super::capture::CaptureConfiguration>,
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(crate) fn assert_legacy_sync(root: &std::path::Path, name: &str) -> Result<(), String> {
    let refused = "REPLICA_BRANCH_RECOVERY_REQUIRED: 增量同步资料库不能整库覆盖，原资料与队列保留";
    if admission(root, name)?.is_some()
        || super::replica_library_publication::reservation(root, name)?.is_some()
    {
        return Err(refused.into());
    }
    let path = crate::setting::resolve_database_path_at(root, name)?;
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let mut tables = db
        .prepare(
            "SELECT name FROM sqlite_schema WHERE type='table' AND substr(name,1,8)='replica_'",
        )
        .map_err(|e| e.to_string())?;
    let names = tables
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for table in names {
        let predicate = if table == "replica_install_context" {
            " WHERE id IS NOT 'main' OR active IS NOT 0"
        } else {
            ""
        };
        let occupied: bool = db
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {}{predicate})", quoted(&table)),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if occupied {
            return Err(refused.into());
        }
    }
    Ok(())
}

fn catalog(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut query = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")?;
    let tables = query.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut result = Vec::new();
    for table in tables {
        let (name, sql) = table?;
        let identifier = quoted(&name);
        let mut columns = db.prepare(&format!("PRAGMA table_info({identifier})"))?;
        let columns = columns.query_map([], |row| {
            Ok(json!({"name": row.get::<_, String>(1)?, "type": row.get::<_, String>(2)?,
                "notnull": row.get::<_, i64>(3)?, "dflt_value": row.get::<_, Option<String>>(4)?, "pk": row.get::<_, i64>(5)?}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut origins = db.prepare(&format!("PRAGMA index_list({identifier})"))?;
        let origins = origins
            .query_map([], |row| Ok(json!({"origin": row.get::<_, String>(3)?})))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut foreign = db.prepare(&format!("PRAGMA foreign_key_list({identifier})"))?;
        let foreign = foreign.query_map([], |row| {
            Ok(json!({"id": row.get::<_, i64>(0)?, "seq": row.get::<_, i64>(1)?, "table": row.get::<_, String>(2)?,
                "from": row.get::<_, String>(3)?, "to": row.get::<_, Option<String>>(4)?}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut indexes = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name=?1 AND sql IS NOT NULL ORDER BY name")?;
        let indexes = indexes
            .query_map([&name], |row| {
                Ok(json!({"name": row.get::<_, String>(0)?, "sql": row.get::<_, String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut triggers = db.prepare(
            "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=?1 ORDER BY name",
        )?;
        let triggers = triggers
            .query_map([&name], |row| {
                Ok(json!({"name": row.get::<_, String>(0)?, "sql": row.get::<_, String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        result.push(json!({"name":name,"sql":sql,"columns":columns,"indexOrigins":origins,"foreign":foreign,"indexes":indexes,"triggers":triggers}));
    }
    Ok(result)
}

/** 普通开库只观察身份、结构与材料占用，不导出用户行或重置旧队列。 */
pub(crate) fn observe(
    db: &Connection,
    generation: &str,
) -> Result<RegistrationObservation, String> {
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    let actual: Option<String> = tx
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if generation.is_empty() || actual.as_deref() != Some(generation) {
        return Err("DATABASE_REPLACED: 同步登记资料库代次已变化".into());
    }
    let revision: Option<String> = tx
        .query_row(
            "SELECT value FROM schema_meta WHERE key='main_schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let schema_revision = revision
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .ok_or("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 主库结构标记须显式升级，原材料保留")?;
    let mut names = tx
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .map_err(|e| e.to_string())?;
    let tables = names
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<BTreeSet<_>>>()
        .map_err(|e| e.to_string())?;
    let source_id = if tables.contains("library_identity") {
        tx.query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    } else {
        None
    };
    let mut has_replica_material = false;
    for name in super::capture_exchange::METADATA.iter().copied().chain([
        "replica_install_context",
        "replica_capture_state",
        "replica_capture_batches",
        "replica_capture_parts",
    ]) {
        if !tables.contains(name) {
            continue;
        }
        let predicate = if name == "replica_install_context" {
            " WHERE id<>'main' OR active<>0"
        } else {
            ""
        };
        let occupied: bool = tx
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {}{predicate})", quoted(name)),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        has_replica_material |= occupied;
    }
    let state = if tables.contains("replica_state") {
        tx.query_row("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'", [], |row| {
            Ok(json!({"sourceId": row.get::<_, String>(0)?, "epoch": row.get::<_, String>(1)?, "actor": row.get::<_, String>(2)?, "profileHash": row.get::<_, String>(3)?}))
        }).optional().map_err(|e| e.to_string())?
    } else {
        None
    };
    let capture = if tables.contains("replica_capture_state") {
        let raw: Option<String> = tx
            .query_row(
                "SELECT configuration FROM replica_capture_state WHERE id='main'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        raw.map(|value| serde_json::from_str(&value))
            .transpose()
            .map_err(|_| {
                "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原捕获配置须显式接管".to_string()
            })?
    } else {
        None
    };
    Ok(RegistrationObservation {
        source_id,
        generation: generation.into(),
        schema_revision,
        has_replica_material,
        catalog: catalog(&tx).map_err(|e| e.to_string())?,
        state,
        capture,
    })
}

#[tauri::command]
pub async fn replica_registration_admit(
    app: AppHandle,
    window: WebviewWindow,
    payload: RegistrationAdmission,
) -> Result<RegistrationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::setting::resolve_app_dir(&app)?;
        let _ownership = super::replica_library_lock::acquire(&root, &payload.database)?;
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 原同步准入资料库已切换".into());
        }
        admit(&root, &db, &payload)
    })
    .await
    .map_err(|_| "REPLICA_ADMISSION_FAILED: 原同步准入中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_registration_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: RegistrationScope,
) -> Result<RegistrationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 同步登记资料库已切换".into());
        }
        observe(&db, &payload.generation)
    })
    .await
    .map_err(|_| "REPLICA_REGISTRATION_FAILED: 登记观察中断，原材料保留".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn admission_fixture() -> (std::path::PathBuf, Connection, RegistrationAdmission) {
        let root = std::env::temp_dir().join(format!("tau-admission-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let db = Connection::open(root.join("data.db")).unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO schema_meta VALUES('local_generation','original-generation',1);INSERT INTO library_identity VALUES(1,'original-source','baseline',NULL,1);INSERT INTO home_panel_layout VALUES('original',9007199254740993,0,1)").unwrap();
        db.execute(
            "INSERT INTO schema_meta VALUES('main_schema_version',?1,1)",
            [super::super::migrator::main_schema_version().to_string()],
        )
        .unwrap();
        // 先把夹具提交到主文件，避免连接关闭时的正常检查点改变原件见证。
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        let request = RegistrationAdmission {
            database: "data.db".into(),
            generation: "original-generation".into(),
            source_id: "original-source".into(),
            profile_hash: "a".repeat(64),
            schema_revision: super::super::migrator::main_schema_version(),
            initialization: "create".into(),
        };
        (root, db, request)
    }

    #[test]
    fn admission_precedes_replica_material_and_lost_reply_retains_exact_original_database() {
        let (root, db, request) = admission_fixture();
        let original = fs::read(root.join("data.db")).unwrap();
        let lease = super::super::replica_library_lock::acquire(&root, &request.database).unwrap();
        let observed = admit(&root, &db, &request).unwrap();
        assert!(!observed.has_replica_material);
        let marker = fs::read(root.join("replica-admissions/data.db.json")).unwrap();
        admit(&root, &db, &request).unwrap();
        assert_eq!(
            admission(&root, "data.db").unwrap().as_ref(),
            Some(&request)
        );
        assert!(fs::read(root.join("data.db")).unwrap() == original);
        assert!(assert_legacy_sync(&root, "data.db")
            .unwrap_err()
            .contains("REPLICA_BRANCH_RECOVERY_REQUIRED"));
        assert_eq!(
            fs::read(root.join("replica-admissions/data.db.json")).unwrap(),
            marker
        );
        drop(db);
        drop(lease);
        let reopened = super::super::schema::ensure_main_file(&root, "data.db").unwrap();
        assert_eq!(
            reopened
                .query_row("SELECT sort FROM home_panel_layout", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            9007199254740993
        );
        drop(reopened);
        assert!(fs::read(root.join("data.db")).unwrap() == original);
        fs::rename(root.join("data.db"), root.join("retained.db")).unwrap();
        assert!(crate::setting::resolve_database_path_at(&root, "data.db")
            .unwrap_err()
            .contains("REPLICA_ADMISSION_MISSING"));
        assert!(super::super::schema::ensure_main_file(&root, "data.db").is_err());
        assert!(!root.join("data.db").exists());
        assert!(fs::read(root.join("retained.db")).unwrap() == original);
        assert_eq!(
            fs::read(root.join("replica-admissions/data.db.json")).unwrap(),
            marker
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn admission_conflict_damage_and_generation_change_never_rewrite_original_material() {
        let (root, db, request) = admission_fixture();
        let _lease = super::super::replica_library_lock::acquire(&root, "data.db").unwrap();
        admit(&root, &db, &request).unwrap();
        let marker = root.join("replica-admissions/data.db.json");
        let original = fs::read(&marker).unwrap();
        let mut changed = request.clone();
        changed.profile_hash = "b".repeat(64);
        assert!(admit(&root, &db, &changed)
            .err()
            .unwrap()
            .contains("REPLICA_ADMISSION_CONFLICT"));
        changed = request.clone();
        changed.generation = "another-generation".into();
        assert!(admit(&root, &db, &changed).is_err());
        assert_eq!(fs::read(&marker).unwrap(), original);
        fs::write(&marker, b"damaged original").unwrap();
        assert!(admission(&root, "data.db")
            .unwrap_err()
            .contains("REPLICA_ADMISSION_DAMAGED"));
        assert!(admit(&root, &db, &request).is_err());
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        assert!(super::super::schema::ensure_main_file(&root, "data.db").is_err());
        assert_eq!(fs::read(&marker).unwrap(), b"damaged original");
        drop(db);
        drop(_lease);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_job_and_admission_use_the_same_name_lease_without_changing_main_bytes() {
        let (root, db, request) = admission_fixture();
        let original = fs::read(root.join("data.db")).unwrap();
        let legacy = super::super::replica_library_lock::acquire(&root, "data.db").unwrap();
        assert!(
            super::super::replica_library_lock::acquire(&root, &request.database)
                .err()
                .unwrap()
                .contains("REPLICA_CANDIDATE_BUSY")
        );
        assert!(admission(&root, "data.db").unwrap().is_none());
        assert_eq!(fs::read(root.join("data.db")).unwrap(), original);
        drop(legacy);
        let new_owner = super::super::replica_library_lock::acquire(&root, "data.db").unwrap();
        admit(&root, &db, &request).unwrap();
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        drop(new_owner);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_sync_refuses_current_and_unknown_old_replica_queues_without_touching_original_bytes()
    {
        let root = std::env::temp_dir().join(format!("tau-legacy-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("old.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE user_fact(value BLOB);INSERT INTO user_fact VALUES(x'00FF0100');CREATE TABLE replica_old_outbox(payload BLOB);INSERT INTO replica_old_outbox VALUES(x'CAFEBABE')").unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        assert!(assert_legacy_sync(&root, "old.db")
            .unwrap_err()
            .contains("REPLICA_BRANCH_RECOVERY_REQUIRED"));
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inactive_install_sentinel_is_ordinary_but_unconfirmed_material_blocks_whole_database_sync() {
        let root = std::env::temp_dir().join(format!("tau-legacy-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        assert_legacy_sync(&root, "missing.db").unwrap();
        assert!(!root.join("missing.db").exists());
        let db = Connection::open(root.join("data.db")).unwrap();
        db.execute_batch("CREATE TABLE replica_install_context(id TEXT PRIMARY KEY,active INTEGER);INSERT INTO replica_install_context VALUES('main',0);CREATE TABLE replica_inbox(payload BLOB)").unwrap();
        assert_legacy_sync(&root, "data.db").unwrap();
        db.execute("INSERT INTO replica_inbox VALUES(x'00FF')", [])
            .unwrap();
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        assert_eq!(
            db.query_row("SELECT hex(payload) FROM replica_inbox", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "00FF"
        );
        db.execute_batch(
            "DELETE FROM replica_inbox;UPDATE replica_install_context SET active=NULL",
        )
        .unwrap();
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
}
