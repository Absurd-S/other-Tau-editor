use super::{replica_commit, replica_snapshot};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tauri::{AppHandle, WebviewWindow};

const MAX_PLAN: usize = 1024 * 1024;
fn invalid() -> String {
    "REPLICA_RESOURCE_GC_INVALID: 回收参与材料无效，原件与队列保留".into()
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn is_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn is_text(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|v| !v.is_empty() && v.len() <= 16_384 && !v.contains('\0'))
}
fn valid_fact_entries(value: &Value, scope: &Value) -> bool {
    if !is_text(&value["handler"]) {
        return false;
    }
    let Some(entries) = value["entries"]
        .as_array()
        .filter(|entries| !entries.is_empty() && entries.len() <= 256)
    else {
        return false;
    };
    let mut ids = HashSet::new();
    entries.iter().all(|entry| {
        let original = &entry["original"];
        let row = &original["row"];
        let origin = &original["origin"];
        let id = entry["id"].as_str().unwrap_or("");
        let unique = ids.insert(id);
        entry
            .as_object()
            .is_some_and(|v| v.len() == 3 || (v.len() == 4 && v.contains_key("guards")))
            && (entry.get("guards").is_none()
                || entry["guards"].as_object().is_some_and(|fields| {
                    fields.iter().all(|(field, value)| {
                        !field.is_empty()
                            && field.len() <= 16_384
                            && !field.contains('\0')
                            && value.as_str().is_some_and(is_hash)
                    })
                }))
            && unique
            && is_text(&entry["id"])
            && entry["payload"].as_str().is_some_and(is_hash)
            && original.as_object().is_some_and(|v| v.len() == 6)
            && original["source"] == scope["source"]
            && original["epoch"] == scope["epoch"]
            && is_text(&original["field"])
            && original["sha256"].as_str().is_some_and(is_hash)
            && row.as_object().is_some_and(|v| v.len() == 3)
            && ["table", "key", "birth"]
                .iter()
                .all(|key| is_text(&row[*key]))
            && origin.as_object().is_some_and(|v| v.len() == 2)
            && ((origin["kind"] == "baseline" && is_text(&origin["checkpoint"]))
                || (origin["kind"] == "event" && is_text(&origin["id"])))
    })
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceGcAction {
    Remember,
    Hold,
    Release,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceGcRequest {
    pub witness: replica_snapshot::CheckRequest,
    pub action: ResourceGcAction,
    pub plan: String,
    pub roots: String,
    pub pins: String,
}
pub(crate) struct PreparedPlan {
    bytes: Vec<u8>,
    hash: Vec<u8>,
    value: Value,
}
impl PreparedPlan {
    pub(crate) fn parse(input: &ResourceGcRequest) -> Result<Self, String> {
        if input.plan.len() > MAX_PLAN.div_ceil(3) * 4
            || !is_hash(&input.roots)
            || !is_hash(&input.pins)
        {
            return Err(invalid());
        }
        let bytes = STANDARD.decode(&input.plan).map_err(|_| invalid())?;
        if bytes.is_empty() || bytes.len() > MAX_PLAN {
            return Err(invalid());
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        let scope = &value["scope"];
        let fact = value["format"] == "tau-replica-fact-gc";
        if value
            .as_object()
            .is_none_or(|v| v.len() != if fact { 9 } else { 8 })
            || (!fact && value["format"] != "tau-replica-resource-gc")
            || value["version"] != 1
            || value["kind"] != "mark"
            || scope.as_object().is_none_or(|v| v.len() != 6)
            || scope["protocolEpoch"].as_u64().is_none_or(|v| v < 2)
            || scope["schemaRevision"]
                .as_u64()
                .is_none_or(|v| v == 0 || v > 9_007_199_254_740_991)
            || ["source", "epoch", "checkpoint"].iter().any(|key| {
                scope[*key]
                    .as_str()
                    .is_none_or(|v| v.is_empty() || v.len() > 4096 || v.contains('\0'))
            })
            || scope["profile"].as_str().is_none_or(|v| !is_hash(v))
            || value["nonce"].as_str().is_none_or(|v| {
                !(16..=128).contains(&v.len())
                    || !v
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
        {
            return Err(invalid());
        }
        let horizon = value["horizon"].as_object().ok_or_else(invalid)?;
        for (actor, sequence) in horizon {
            let sequence = sequence.as_str().ok_or_else(invalid)?;
            let counter = sequence.parse::<i64>().map_err(|_| invalid())?;
            if actor.is_empty()
                || actor.len() > 4096
                || actor.contains('\0')
                || counter < 0
                || counter.to_string() != sequence
            {
                return Err(invalid());
            }
        }
        let members = value["participants"]
            .as_array()
            .filter(|v| !v.is_empty() && v.len() <= 256)
            .ok_or_else(invalid)?;
        let mut actors = HashSet::new();
        for member in members {
            let actor = member["actor"].as_str().ok_or_else(invalid)?;
            if member.as_object().is_none_or(|v| v.len() != 2)
                || actor.is_empty()
                || actor.len() > 4096
                || actor.contains('\0')
                || !actors.insert(actor)
                || member["roots"].as_str().is_none_or(|v| !is_hash(v))
            {
                return Err(invalid());
            }
        }
        if fact {
            if !valid_fact_entries(&value, scope) {
                return Err(invalid());
            }
        } else {
            let library = digest(
                &serde_json::to_vec(&[
                    scope["source"].as_str().unwrap(),
                    scope["epoch"].as_str().unwrap(),
                ])
                .map_err(|_| invalid())?,
            );
            let root = format!("tau-replica-v1/{library}/resources/");
            let objects = value["objects"]
                .as_array()
                .filter(|v| !v.is_empty() && v.len() <= 256)
                .ok_or_else(invalid)?;
            let mut names = HashSet::new();
            for object in objects {
                let name = object["name"].as_str().ok_or_else(invalid)?;
                let hash = object["sha256"]
                    .as_str()
                    .filter(|v| is_hash(v))
                    .ok_or_else(invalid)?;
                let local = name.strip_prefix(&root).ok_or_else(invalid)?;
                let known = local == format!("chunks/{hash}.bin")
                    || local
                        .strip_prefix("incarnations/")
                        .and_then(|tail| tail.split_once('/'))
                        .is_some_and(|(plan, tail)| is_hash(plan) && tail == format!("{hash}.bin"));
                if object.as_object().is_none_or(|v| v.len() != 3)
                    || !known
                    || !names.insert(name)
                    || object["declaredBytes"].as_u64().is_none_or(|v| {
                        v == 0 || v > crate::chunked_sync::protocol().chunk_bytes as u64
                    })
                {
                    return Err(invalid());
                }
            }
        }
        Ok(Self {
            hash: Sha256::digest(&bytes).to_vec(),
            bytes,
            value,
        })
    }
}

/** 不运行网络删除；资源锁与缓存见证固定后，只转换本机参与状态。 */
pub(crate) fn install(
    db: &Connection,
    input: &ResourceGcRequest,
    plan: &PreparedPlan,
    pinned: &HashSet<String>,
) -> Result<Value, String> {
    let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut pins: Vec<_> = pinned.iter().collect();
    pins.sort();
    if digest(&serde_json::to_vec(&pins).map_err(|_| invalid())?) != input.pins
        || replica_snapshot::check_retention(&tx, &input.witness)?["valid"] != true
    {
        return Ok(json!({"applied":false}));
    }
    let c = &input.witness.scope.configuration;
    let scope = &plan.value["scope"];
    let checkpoint: Vec<u8> = tx
        .query_row(
            "SELECT checkpoint FROM replica_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| invalid())?;
    let checkpoint: Value = serde_json::from_slice(&checkpoint).map_err(|_| invalid())?;
    if scope["source"] != c.source_id
        || scope["epoch"] != c.epoch
        || scope["checkpoint"] != checkpoint["id"]
    {
        return Err(invalid());
    }
    if matches!(input.action, ResourceGcAction::Hold) {
        let version: Value = serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/replication-version.json"
        ))
        .map_err(|_| invalid())?;
        if scope["profile"] != c.profile_hash
            || scope["protocolEpoch"] != version["protocolEpoch"]
            || scope["schemaRevision"] != super::migrator::main_schema_version()
            || !plan.value["participants"]
                .as_array()
                .is_some_and(|members| {
                    members
                        .iter()
                        .any(|m| m["actor"] == c.actor && m["roots"] == input.roots)
                })
        {
            return Err(invalid());
        }
    }
    let previous: Option<Vec<u8>> = tx
        .query_row(
            "SELECT plan FROM replica_resource_gc_fences WHERE plan_hash=?1",
            [&plan.hash],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if previous.as_ref().is_some_and(|bytes| bytes != &plan.bytes) {
        return Err(invalid());
    }
    let phase: Option<String> = tx
        .query_row(
            "SELECT phase FROM replica_resource_gc_releases WHERE plan_hash=?1",
            [&plan.hash],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match input.action {
        ResourceGcAction::Remember => {
            if previous.is_none() {
                tx.execute(
                    "INSERT INTO replica_resource_gc_fences VALUES(?1,?2)",
                    params![plan.hash, plan.bytes],
                )
                .map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO replica_resource_gc_releases VALUES(?1,'observed')",
                    [&plan.hash],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        ResourceGcAction::Hold => {
            if previous.is_none() {
                tx.execute(
                    "INSERT INTO replica_resource_gc_fences VALUES(?1,?2)",
                    params![plan.hash, plan.bytes],
                )
                .map_err(|e| e.to_string())?;
            }
            if phase.as_deref() == Some("observed") {
                tx.execute(
                    "DELETE FROM replica_resource_gc_releases WHERE plan_hash=?1",
                    [&plan.hash],
                )
                .map_err(|e| e.to_string())?;
            }
            // 已释放计划不会因重复投递重新取得参与资格。
        }
        ResourceGcAction::Release => {
            if previous.is_none() {
                return Err(invalid());
            }
            tx.execute("INSERT INTO replica_resource_gc_releases VALUES(?1,'released') ON CONFLICT(plan_hash) DO UPDATE SET phase='released' WHERE phase<>'released'", [&plan.hash]).map_err(|e| e.to_string())?;
        }
    }
    let held: bool = tx
        .query_row(
            include_str!("../../../../../packages/db-schema/schema/replica-resource-gc-held.sql"),
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let phase: String = tx.query_row("SELECT COALESCE((SELECT phase FROM replica_resource_gc_releases WHERE plan_hash=?1),'held')", [&plan.hash], |row| row.get(0)).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({"applied":true,"held":held,"phase":phase,"token":replica_commit::token(db)?}))
}

#[tauri::command]
pub async fn replica_resource_gc(
    app: AppHandle,
    window: WebviewWindow,
    payload: ResourceGcRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let plan = PreparedPlan::parse(&payload)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::library_resources::directory(
            &crate::setting::resolve_app_dir(&app)?,
            &payload.witness.scope.configuration.source_id,
        );
        // 与原件读写共用资源锁，随后按缓存→主库顺序复核所属快照。
        let use_state = crate::replica_resource_cache::pins(&root)?;
        let pinned = use_state.lock().map_err(|_| invalid())?;
        let _cache = crate::collaboration::CACHE_WRITE_LOCK
            .lock()
            .map_err(|_| invalid())?;
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.witness.scope.database {
            return Err("DATABASE_REPLACED: 回收参与资料库已切换".into());
        }
        install(&db, &payload, &plan, &pinned)
    })
    .await
    .map_err(|_| invalid())?
}
