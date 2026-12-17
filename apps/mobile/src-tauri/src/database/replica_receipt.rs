use super::{pages, pin_reader, replica_commit, CaptureScope};
use crate::database::{main_connection::MainConnection, replica_exchange, schema};
use ring::digest::{self, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    ops::Deref,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, WebviewWindow};

#[path = "replica_receipt_tail.rs"]
pub(crate) mod tail;
#[path = "replica_receipt_pages.rs"]
mod verified;
pub(crate) use verified::FirstCommit;

const INVALID: &str = "REPLICA_RECEIPT_INVALID";
const STALE: &str = "REPLICA_PAGES_STALE";
const LIMIT: usize = 512 * 1024;
// 仅在核验语义或摘要格式与旧回执不兼容时递增，普通发版可复用已核验的映像。
const VERIFICATION_VERSION: u32 = 3;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub(super) scope: CaptureScope,
    pub(super) id: String,
    pub(super) expected: String,
    pub(super) context: String,
    pub(super) save: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    context: String,
    digest: String,
    material: String,
}

fn hex(value: digest::Digest) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(64);
    for byte in value.as_ref() {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}

pub(crate) fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| INVALID)?
        .join("replica-verification"))
}

fn receipt_key(scope: &CaptureScope) -> Result<String, String> {
    let bytes = serde_json::to_vec(scope).map_err(|_| INVALID)?;
    Ok(hex(digest::digest(&SHA256, &bytes)))
}

fn load(path: &Path) -> Option<Receipt> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take((LIMIT * 2 + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > LIMIT * 2 {
        return None;
    }
    let receipt: Receipt = serde_json::from_slice(&bytes).ok()?;
    (receipt.digest.len() == 64 && receipt.material.len() <= LIMIT).then_some(receipt)
}

fn save(path: &Path, receipt: &Receipt) -> Result<(), String> {
    fs::create_dir_all(path.parent().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let temporary = path.with_extension(uuid::Uuid::new_v4().to_string());
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|_| INVALID)?;
    let result = (|| {
        let bytes = serde_json::to_vec(receipt).map_err(|_| INVALID)?;
        if bytes.len() > LIMIT * 2 {
            return Err(INVALID.into());
        }
        file.write_all(&bytes).map_err(|_| INVALID)?;
        file.sync_all().map_err(|_| INVALID)?;
        drop(file);
        fs::rename(&temporary, path).map_err(|_| INVALID.to_owned())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

// 路径相同不能证明两个连接仍然指向同一文件。
fn verify_file(db: &rusqlite::Connection) -> Result<(), String> {
    use rusqlite::ffi;
    let mut moved = 0i32;
    let status = unsafe {
        ffi::sqlite3_file_control(
            db.handle(),
            c"main".as_ptr(),
            ffi::SQLITE_FCNTL_HAS_MOVED,
            (&mut moved as *mut i32).cast(),
        )
    };
    if status != ffi::SQLITE_OK || moved != 0 {
        return Err(STALE.into());
    }
    Ok(())
}

pub(crate) fn run<D: Deref<Target = MainConnection>>(
    request: Request,
    owner: &str,
    directory: &Path,
    acquire: impl Fn() -> Result<D, String>,
) -> Result<Value, String> {
    let saving = request.save.is_some();
    let check = || {
        pages::check_receipt(
            owner,
            &request.scope,
            &request.id,
            (!saving).then_some(request.expected.as_str()),
        )
    };
    let capture = check()?;
    if request.context.is_empty() || request.context.len() > 4096 {
        return Err(INVALID.into());
    }
    let key = receipt_key(&request.scope)?;
    let path = directory.join(&key);
    let context = hex(digest::digest(
        &SHA256,
        &serde_json::to_vec(&(
            "tau-page-receipt",
            VERIFICATION_VERSION,
            key,
            &request.context,
        ))
        .map_err(|_| INVALID)?,
    ));
    let mut receipt = match request.save {
        Some(material) if material.len() <= LIMIT => Receipt {
            context,
            digest: String::new(),
            material,
        },
        Some(_) => return Err(INVALID.into()),
        None => match load(&path) {
            Some(receipt) if receipt.context == context => receipt,
            _ => return Ok(json!({"status":"miss","bytes":0})),
        },
    };
    let active = acquire()?;
    verify_file(&active)?;
    let reader = pages::open_reader(&active)?;
    let (tx, stamp) = pin_reader(&active, &reader, &request.scope)?;
    let frames = if saving {
        verified::frame_count(&active)
    } else {
        None
    };
    drop(active);
    if stamp != request.expected {
        return Err(STALE.into());
    }
    if capture {
        replica_exchange::validate_identity(&tx, &request.scope)?;
    } else {
        replica_exchange::validate_state(&tx, &request.scope)?;
    }
    let inactive: bool = tx
        .query_row(
            "SELECT active=0 FROM replica_install_context WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| INVALID)?;
    if !inactive {
        return Err(INVALID.into());
    }
    let revision = tx
        .query_row(
            "SELECT revision FROM replica_state WHERE id='main'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|_| INVALID)?;
    let version = pages::version(&tx)?;
    let size: usize = tx
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|_| INVALID)?;
    let count: u32 = tx
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|_| INVALID)?;
    if count == 0 || count == u32::MAX || !size.is_power_of_two() || !(512..=65536).contains(&size)
    {
        return Err(INVALID.into());
    }
    let rewind = if capture {
        let Some(rewind) = tail::Rewind::load(&tx, &path, count) else {
            return Ok(json!({"status":"miss","bytes":0}));
        };
        Some(rewind)
    } else {
        None
    };
    let mut cache = verified::VerifiedPages::new(&tx, &stamp, &receipt.context, size, count);
    let extended = frames.and_then(|frames| cache.as_mut()?.extend(&tx, count, frames));
    if let Some(current) = &mut cache {
        if extended.is_none() {
            std::sync::Arc::make_mut(&mut current.hashes).reserve_exact(count as usize);
        }
    }
    drop(tx);
    let mut hash = digest::Context::new(&SHA256);
    hash.update(receipt.context.as_bytes());
    hash.update(&(receipt.material.len() as u64).to_le_bytes());
    hash.update(receipt.material.as_bytes());
    hash.update(&(size as u32).to_le_bytes());
    hash.update(&rewind.as_ref().map_or(count, |r| r.count).to_le_bytes());
    let mut first = 1;
    if extended.is_some() {
        let current = cache.as_ref().ok_or(INVALID)?;
        if current.hashes.len() != count as usize {
            return Err(INVALID.into());
        }
        // 保留原根的逐页字节顺序，分段释放取消机会，写入抢先时无需等整个根计算完。
        for segment in current.hashes.chunks(8192) {
            check()?;
            if pages::version(&reader)? != version {
                return Err(STALE.into());
            }
            hash.update(segment.as_flattened());
        }
        first = count + 1;
    }
    while first <= count {
        // 同一独立连接逐段检查 data_version，任何并发提交都放弃本轮，避免长读事务拖住 WAL。
        check()?;
        let length = (count - first + 1).min((1024 * 1024 / size) as u32);
        let tx = reader.unchecked_transaction().map_err(|_| STALE)?;
        tx.query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(()))
            .map_err(|_| STALE)?;
        if pages::version(&tx)? != version {
            return Err(STALE.into());
        }
        let mut matched = true;
        pages::visit_pages(&tx, size, first, length, |number, page| {
            let digest = digest::digest(&SHA256, page);
            if let Some(current) = &mut cache {
                let mut page_hash = [0; 32];
                page_hash.copy_from_slice(digest.as_ref());
                std::sync::Arc::make_mut(&mut current.hashes).push(page_hash);
            }
            if let Some(rewind) = &rewind {
                match rewind.original(number, digest.as_ref()) {
                    Some(Some(original)) => hash.update(&original),
                    Some(None) => {}
                    None => matched = false,
                }
            } else {
                hash.update(digest.as_ref());
            }
        })?;
        drop(tx);
        if !matched {
            return Ok(json!({"status":"miss","bytes":u64::from(first-1+length)*size as u64}));
        }
        first += length;
    }
    let digest = hex(hash.finish());
    check()?;
    let current = {
        let db = acquire()?;
        verify_file(&reader)?;
        verify_file(&db)?;
        replica_commit::token(&db)?
    };
    if current != stamp {
        return Err(STALE.into());
    }
    let bytes = extended.unwrap_or(u64::from(count) * size as u64);
    if saving {
        receipt.digest = digest;
        save(&path, &receipt)?;
        if let Some(current) = cache {
            current.publish(None);
        }
        tail::activate(&reader, &path, revision);
        Ok(json!({"status":"saved","bytes":bytes,"fullScan":extended.is_none(),"rootPages":count}))
    } else if receipt.digest == digest {
        if let Some(current) = cache {
            current.publish((!capture).then_some((&request.id, &stamp)));
        }
        tail::activate(&reader, &path, revision);
        Ok(json!({"status":"hit","bytes":bytes,"material":receipt.material}))
    } else {
        Ok(json!({"status":"miss","bytes":bytes}))
    }
}

#[tauri::command]
pub async fn replica_snapshot_receipt(
    app: AppHandle,
    window: WebviewWindow,
    payload: Request,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let directory = directory(&app)?;
        let name = payload.scope.database.clone();
        run(payload, window.label(), &directory, || {
            let db = schema::open_active_replica_database(&app)?;
            if db.database_name() != name {
                return Err(STALE.into());
            }
            Ok(db)
        })
    })
    .await
    .map_err(|_| INVALID.to_string())?
}
