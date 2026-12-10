use super::{guard, guard_material, SessionRequest};
use crate::{chunked_sync::Manifest, library_resources, replica_resource_files as files};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

const INLINE_BYTES: usize = 64 * 1024;
const BATCH_ITEMS: usize = 16;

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
    inline: bool,
) -> Result<Value, String> {
    if inline && part.is_some() {
        return Err("PDF 对话内联原件请求不能同时指定分片".into());
    }
    scoped(db, root, request, |tx| {
        let Some(manifest) = library_resources::read_manifest(tx, reference)? else {
            return Ok(Value::Null);
        };
        if let Some(part) = part {
            return chunk(root, request, &manifest, part);
        }
        if !inline {
            return serde_json::to_value(manifest).map_err(|e| e.to_string());
        }
        let mut response = json!({"manifest": manifest});
        if manifest.chunks.len() == 1 && manifest.size <= INLINE_BYTES as u64 {
            response["data"] = chunk(root, request, &manifest, 0)?;
        }
        Ok(response)
    })
}

pub(super) fn batch(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    references: &[String],
) -> Result<Value, String> {
    if references.len() > BATCH_ITEMS
        || references.iter().collect::<HashSet<_>>().len() != references.len()
    {
        return Err("REPLICA_CAPACITY: 会话材料批次过大或含重复引用，原件保留".into());
    }
    scoped(db, root, request, |tx| {
        let mut replies = Vec::new();
        let mut remaining = INLINE_BYTES - 2;
        for reference in references {
            let material = library_resources::read_manifest(tx, reference)?;
            let mut reply = json!({"reference": reference, "material": null});
            if let Some(manifest) = material {
                reply["material"] = json!({"manifest": manifest});
                let metadata = serde_json::to_vec(&reply).map_err(|e| e.to_string())?.len();
                let separator = usize::from(!replies.is_empty());
                if metadata + separator > remaining {
                    continue;
                }
                if manifest.chunks.len() == 1 && manifest.size <= INLINE_BYTES as u64 {
                    let encoded = (manifest.size as usize).div_ceil(3) * 4;
                    if metadata + encoded + 10 + separator <= remaining {
                        reply["material"]["data"] = chunk(root, request, &manifest, 0)?;
                    }
                }
            }
            let bytes = serde_json::to_vec(&reply).map_err(|e| e.to_string())?.len()
                + usize::from(!replies.is_empty());
            if bytes > remaining {
                continue;
            }
            remaining -= bytes;
            replies.push(reply);
        }
        Ok(Value::Array(replies))
    })
}
