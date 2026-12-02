use super::{session_store, CACHE_WRITE_LOCK};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::AppHandle;

#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CacheRecoverySource {
    source_key: String,
    pub(super) library_source_id: Option<String>,
    pub(super) document_id: Option<String>,
    pub(super) created_at: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheRecoveryIndex {
    batch_id: String,
    record_id: String,
    source: CacheRecoverySource,
}

pub(super) fn unindexed(conn: &Connection, after: &str, limit: usize) -> Result<Value, String> {
    if limit == 0
        || limit > 64
        || (!after.is_empty()
            && (after.len() != 64 || !after.bytes().all(|v| v.is_ascii_hexdigit())))
    {
        return Err("CACHE_RECOVERY_CORRUPT: 索引分页超过预算".into());
    }
    let pending: bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM cache_recovery_batches WHERE status='pending' AND scope_kind='document')",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !pending {
        return Ok(json!({"entries":[],"after":after,"hasMore":false}));
    }
    let mut query=conn.prepare("SELECT r.id,r.component_id,r.table_name,r.source_id,r.reason_code,r.byte_length,r.part_count FROM cache_recovery_members m JOIN recovery_records r ON r.id=m.record_id JOIN cache_recovery_batches b ON b.id=m.batch_id LEFT JOIN cache_recovery_sources s ON s.record_id=r.id WHERE b.status='pending' AND b.scope_kind='document' AND r.table_name='sessions' AND r.component_id=m.batch_id AND s.record_id IS NULL AND r.id>?1 ORDER BY r.id LIMIT ?2").map_err(|e|e.to_string())?;
    let mut entries=query.query_map(params![after,limit+1],|row|Ok(json!({"id":row.get::<_,String>(0)?,"batchId":row.get::<_,String>(1)?,"table":row.get::<_,String>(2)?,"source":row.get::<_,String>(3)?,"reason":row.get::<_,String>(4)?,"bytes":row.get::<_,i64>(5)?,"parts":row.get::<_,i64>(6)?}))).map_err(|e|e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|e|e.to_string())?;
    let has_more = entries.len() > limit;
    entries.truncate(limit);
    Ok(
        json!({"after":entries.last().and_then(|v|v["id"].as_str()).unwrap_or(after),"entries":entries,"hasMore":has_more}),
    )
}

pub(super) fn index(conn: &mut Connection, payload: CacheRecoveryIndex) -> Result<(), String> {
    let source = &payload.source;
    if source.source_key.is_empty() || source.source_key.len() > 16384 {
        return Err("缓存来源索引无效".into());
    }
    match (
        &source.library_source_id,
        &source.document_id,
        source.created_at,
    ) {
        (Some(library), Some(document), Some(birth))
            if !library.is_empty()
                && library.len() <= 256
                && !document.is_empty()
                && document.len() <= 256
                && birth.unsigned_abs() <= 9007199254740991 =>
        {
            if source.source_key != json!(["local", "", library, document, birth]).to_string() {
                return Err("缓存来源索引身份不一致".into());
            }
        }
        (None, None, None) => {}
        _ => return Err("缓存来源索引缺少稳定身份".into()),
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let member:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM cache_recovery_members m JOIN recovery_records r ON r.id=m.record_id JOIN cache_recovery_batches b ON b.id=m.batch_id WHERE m.batch_id=?1 AND m.record_id=?2 AND r.table_name='sessions' AND r.component_id=m.batch_id AND b.status='pending' AND b.scope_kind='document')",params![payload.batch_id,payload.record_id],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !member {
        return Err("缓存来源索引的原件已变化".into());
    }
    tx.execute("INSERT INTO cache_recovery_sources(record_id,batch_id,source_key,library_source_id,document_id,created_at) VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(record_id) DO NOTHING",params![payload.record_id,payload.batch_id,source.source_key,source.library_source_id,source.document_id,source.created_at]).map_err(|e|e.to_string())?;
    let stored=tx.query_row("SELECT source_key,library_source_id,document_id,created_at FROM cache_recovery_sources WHERE record_id=?1",[&payload.record_id],|row|Ok(CacheRecoverySource{source_key:row.get(0)?,library_source_id:row.get(1)?,document_id:row.get(2)?,created_at:row.get(3)?})).map_err(|e|e.to_string())?;
    if stored != *source {
        return Err("缓存来源索引与原件冲突".into());
    }
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn collab_cache_recovery_index(
    app: AppHandle,
    window: tauri::WebviewWindow,
    payload: CacheRecoveryIndex,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    index(&mut session_store(&app)?, payload)
}
