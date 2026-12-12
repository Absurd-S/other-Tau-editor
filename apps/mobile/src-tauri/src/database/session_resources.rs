use super::{guard, guard_material, SessionRequest};
use crate::{chunked_sync::Manifest, library_resources, replica_resource_files as files};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde_json::Value;
use std::path::Path;

fn scoped<T>(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    body: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let before = super::super::replica_commit::token(db)?;
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    guard(&tx, root, request)?;
    let response = body(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    if before != super::super::replica_commit::token(db)? {
        return Err("REPLICA_READ_STALE: 对话原件读取期间资料库已变化，请重试；原材料保留".into());
    }
    guard_material(root, request)?;
    Ok(response)
}

fn chunk(
    root: &Path,
    request: &SessionRequest,
    manifest: &Manifest,
    part: usize,
) -> Result<Value, String> {
    Ok(files::recover_chunk(
        &library_resources::directory(root, &request.source),
        manifest,
        part,
        &|| guard_material(root, request),
    )?
    .map(|bytes| Value::String(crate::plugin_files::encode_chunk(&bytes)))
    .unwrap_or(Value::Null))
}

pub(super) fn one(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    reference: &str,
    part: Option<usize>,
) -> Result<Value, String> {
    scoped(db, root, request, |tx| {
        let Some(manifest) = library_resources::read_manifest(tx, reference)? else {
            return Ok(Value::Null);
        };
        if let Some(part) = part {
            return chunk(root, request, &manifest, part);
        }
        serde_json::to_value(manifest).map_err(|e| e.to_string())
    })
}
