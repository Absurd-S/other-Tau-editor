use super::{
    cache_adoption, cache_recovery, cache_revision, session_id, session_store, CACHE_WRITE_LOCK,
};
use crate::database::recovery_rows::RecoveryRowStore;
use rusqlite::{
    params, types::Value as SqlValue, Connection, OptionalExtension, TransactionBehavior,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

fn digest(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}
fn rows(conn: &Connection, document: &str) -> Result<Vec<(String, Option<String>)>, String> {
    let store = RecoveryRowStore::new(
        conn,
        "cache-pending-drafts",
        &["document_drafts", "input_drafts", "settings"],
    )?;
    let mut query=conn.prepare("SELECT 'document_drafts',view_id,'','' FROM document_drafts WHERE document_id=?1 AND applied=0 UNION ALL SELECT 'input_drafts',view_id,node_id,field FROM input_drafts WHERE document_id=?1 AND applied=0").map_err(|e|e.to_string())?;
    let selected = query
        .query_map([document], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    for row in selected {
        let (kind, view, node, field) = row.map_err(|e| e.to_string())?;
        let input = kind == "input_drafts";
        let base_key = format!(
            "input-base:{}",
            digest(json!([view, node, field]).to_string().as_bytes())
        );
        let base = if input
            && conn
                .query_row("SELECT 1 FROM settings WHERE key=?1", [&base_key], |_| {
                    Ok(())
                })
                .optional()
                .map_err(|e| e.to_string())?
                .is_some()
        {
            Some(store.fingerprint("settings", &[SqlValue::Text(base_key)])?)
        } else {
            None
        };
        let key = if input {
            vec![
                SqlValue::Text(view),
                SqlValue::Text(node),
                SqlValue::Text(field),
            ]
        } else {
            vec![SqlValue::Text(view)]
        };
        result.push((store.fingerprint(&kind, &key)?, base));
    }
    result.sort();
    Ok(result)
}
pub(super) fn observe(conn: &Connection, document: &str) -> Result<(String, bool), String> {
    let pending = rows(conn, document)?;
    let batches: (i64, i64) = conn
        .query_row(
            "SELECT count(*),coalesce(max(rowid),0) FROM cache_recovery_batches",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    Ok((
        digest(
            json!([cache_revision(conn, document)?, pending, batches])
                .to_string()
                .as_bytes(),
        ),
        !pending.is_empty(),
    ))
}
pub(super) fn assert_revision(
    conn: &Connection,
    document: &str,
    expected: &str,
) -> Result<(), String> {
    if observe(conn, document)?.0 != expected {
        return Err("COLLAB_CACHE_CONFLICT: 未确认草稿仍在变化，原队列保留".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheDraftPromotion {
    metadata: Value,
    expected_revision: String,
    draft_revision: String,
}
fn promote(
    cache: &mut Connection,
    payload: &CacheDraftPromotion,
) -> Result<Option<String>, String> {
    let metadata = &payload.metadata;
    let document = metadata["id"].as_str().ok_or("恢复来源缺失")?;
    session_id(document)?;
    let tx = cache
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    cache_adoption::assert_binding(&tx, metadata)?;
    if cache_revision(&tx, document)? != payload.expected_revision {
        return Err("COLLAB_CACHE_CONFLICT: 活动缓存仍在变化".into());
    }
    assert_revision(&tx, document, &payload.draft_revision)?;
    let source = cache_adoption::source_key(metadata)?;
    let mut unseen = Vec::new();
    for (row, base) in rows(&tx, document)? {
        let id = digest(json!([source, row, base]).to_string().as_bytes());
        if tx
            .query_row(
                "SELECT 1 FROM cache_recovery_drafts WHERE id=?1",
                [&id],
                |_| Ok(()),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .is_none()
        {
            unseen.push(id);
        }
    }
    if unseen.is_empty() {
        return Ok(None);
    }
    let batch = cache_recovery::archive(&tx, document, "未确认草稿交接")?;
    for id in unseen {
        tx.execute(
            "INSERT INTO cache_recovery_drafts(id,document_id,batch_id) VALUES(?1,?2,?3)",
            params![id, document, batch],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(Some(batch))
}
pub(super) fn promote_scoped(
    main: Option<&mut Connection>,
    cache: &mut Connection,
    payload: CacheDraftPromotion,
) -> Result<Option<String>, String> {
    let metadata = &payload.metadata;
    if metadata["status"] != "active"
        || metadata["frozen"] == true
        || metadata["leaving"] == true
        || ![Some("owner"), Some("editor")].contains(&metadata["role"].as_str())
    {
        return Err("COLLAB_SESSION_CHANGED: 当前正文不可恢复".into());
    }
    if metadata["mode"] == "local" {
        let tx = main
            .ok_or("CONTENT_SOURCE_CONFLICT: 恢复缺少当前资料库")?
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        crate::database::cache_adoption_scope(&tx, metadata)?;
        promote(cache, &payload)
    } else {
        promote(cache, &payload)
    }
}
#[tauri::command]
pub fn collab_cache_promote(
    app: AppHandle,
    window: tauri::WebviewWindow,
    payload: CacheDraftPromotion,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut cache = session_store(&app)?;
    if payload.metadata["mode"] == "local" {
        let mut main = crate::database::open_active_database(&app)?;
        if payload.metadata["source"]["databaseName"] != main.database_name() {
            return Err("DATABASE_REPLACED: 正文资料库已切换".into());
        }
        promote_scoped(Some(&mut main), &mut cache, payload)
    } else {
        promote_scoped(None, &mut cache, payload)
    }
}
