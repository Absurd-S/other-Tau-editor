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
