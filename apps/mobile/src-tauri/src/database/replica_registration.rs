use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use tauri::{AppHandle, WebviewWindow};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegistrationScope {
    pub database: String,
    pub generation: String,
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
    if super::replica_library_publication::reservation(root, name)?.is_some() {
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
