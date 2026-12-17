//! 捕获事务的页差证据。WAL 只提供候选页号，任何漏页都会使原映像摘要不匹配。
use super::{hex, load, pages, replica_commit, save, verify_file, Receipt};
use ring::digest::{self, SHA256};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{mpsc, Mutex, OnceLock},
};

const SLOTS: usize = 256;
const MAX_FRAMES: usize = 256;
type Hash = [u8; 32];
type Changes = BTreeMap<u32, (Option<Hash>, Hash)>;
static ANCHORS: Mutex<BTreeMap<PathBuf, (PathBuf, i64)>> = Mutex::new(BTreeMap::new());

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Delta {
    batch: i64,
    transaction: String,
    payload: String,
    before: u32,
    after: u32,
    changes: Changes,
}

fn slot(anchor: &Path, batch: i64) -> PathBuf {
    anchor.with_extension(format!("capture-{}", batch as usize % SLOTS))
}

pub(super) fn activate(db: &Connection, anchor: &Path, revision: i64) {
    if let (Some(name), Ok(mut map)) = (db.path(), ANCHORS.lock()) {
        if map.len() >= 32 {
            map.clear();
        }
        map.insert(name.into(), (anchor.into(), revision));
    }
}

// 启动写入可能早于同步线程。这里只恢复页差的记录位置，复用回执仍须核对完整摘要。
pub(crate) fn observe_open(
    db: &Connection,
    database: &str,
    directory: impl FnOnce() -> Option<PathBuf>,
) {
    let Some(name) = db.path() else { return };
    if ANCHORS
        .lock()
        .is_ok_and(|map| map.contains_key(Path::new(name)))
    {
        return;
    }
    let Ok((raw, revision)) = db.query_row(
        "SELECT c.configuration,s.revision FROM replica_capture_state c JOIN replica_state s ON s.id=c.id WHERE c.id='main'",
        [],
        |row| Ok((row.get::<_, String>(0)?,row.get::<_, i64>(1)?)),
    ) else { return };
    let Ok(configuration) = serde_json::from_str(&raw) else {
        return;
    };
    let scope = super::CaptureScope {
        database: database.into(),
        configuration,
    };
    let (Ok(key), Some(directory)) = (super::receipt_key(&scope), directory()) else {
        return;
    };
    let path = directory.join(key);
    if path.is_file() || path.with_extension("audit").is_file() {
        activate(db, &path, revision);
    }
}

pub(crate) struct Pending {
    anchor: PathBuf,
    first_write: Option<String>,
    old: Connection,
    size: usize,
    before: u32,
}

fn page_count(db: &Connection) -> Option<u32> {
    db.pragma_query_value(None, "page_count", |row| row.get(0))
        .ok()
}

// 只读事务固定写前版本。仅有界核验阶段可持有读者，文件写队列不持有 WAL。
pub(crate) fn pin(db: &Connection, stamp: &str) -> Option<Pending> {
    let (anchor, revision) = ANCHORS.lock().ok()?.get(Path::new(db.path()?))?.clone();
    // 安装或队列转换已推进物化修订时，继续给旧锚点记页差没有收益。
    if db
        .query_row(
            "SELECT revision FROM replica_state WHERE id='main'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .ok()?
        != revision
    {
        return None;
    }
    let mode: String = db
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .ok()?;
    if mode != "wal" {
        return None;
    }
    verify_file(db).ok()?;
    let old = pages::open_reader(db).ok()?;
    old.execute_batch("PRAGMA busy_timeout=0;BEGIN;SELECT 1 FROM sqlite_schema LIMIT 1")
        .ok()?;
    let size: usize = old
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .ok()?;
    if !size.is_power_of_two() || !(512..=65536).contains(&size) {
        return None;
    }
    let before = page_count(&old)?;
    Some(Pending {
        anchor,
        first_write: super::verified::before_first_write(stamp),
        old,
        size,
        before,
    })
}

fn committed_frames(db: &Connection) -> Option<u32> {
    // NOOP 只取当前有效帧数，不执行检查点，也不替换 SQLite 的自动检查点回调。
    let (busy, frames): (i32, u32) = db
        .query_row("PRAGMA main.wal_checkpoint(NOOP)", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .ok()?;
    if busy != 0 || frames == 0 {
        return None;
    }
    Some(frames)
}

fn changed_pages(db: &Connection, size: usize, after: u32, frames: u32) -> Option<BTreeSet<u32>> {
    let mut wal = File::open(format!("{}-wal", db.path()?)).ok()?;
    let mut numbers = BTreeSet::new();
    for i in (0..frames).rev().take(MAX_FRAMES + 1) {
        let mut header = [0; 8];
        wal.seek(SeekFrom::Start(32 + u64::from(i) * (size as u64 + 24)))
            .ok()?;
        wal.read_exact(&mut header).ok()?;
        let count = u32::from_be_bytes(header[4..].try_into().ok()?);
        if i == frames - 1 {
            if count != after {
                return None;
            }
        } else if count != 0 {
            return Some(numbers);
        }
        let page = u32::from_be_bytes(header[..4].try_into().ok()?);
        if page == 0 || page > after {
            return None;
        }
        numbers.insert(page);
        if i == 0 {
            return Some(numbers);
        }
    }
    None
}

fn checksum(anchor: &Path, material: &str) -> Option<String> {
    let mut hash = digest::Context::new(&SHA256);
    hash.update(anchor.file_name()?.to_str()?.as_bytes());
    hash.update(material.as_bytes());
    Some(hex(hash.finish()))
}

// 提交成功后异步写可丢弃的摘要。崩溃、满队列、乱序覆盖或缓存被清理都只造成未命中。
type Write = Box<dyn FnOnce() + Send>;
#[cfg(test)]
pub(crate) fn flush() {
    for queue in [reader(), writer()] {
        let (send, receive) = mpsc::channel();
        queue
            .unwrap()
            .send(Box::new(move || send.send(()).unwrap()))
            .unwrap();
        receive.recv().unwrap();
    }
}

fn queue(name: &str, capacity: usize) -> Option<mpsc::SyncSender<Write>> {
    let (sender, receiver) = mpsc::sync_channel::<Write>(capacity);
    std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            for run in receiver {
                run();
            }
        })
        .ok()?;
    Some(sender)
}

fn reader() -> Option<&'static mpsc::SyncSender<Write>> {
    static READER: OnceLock<Option<mpsc::SyncSender<Write>>> = OnceLock::new();
    READER
        .get_or_init(|| queue("replica-evidence-reader", 2))
        .as_ref()
}
fn writer() -> Option<&'static mpsc::SyncSender<Write>> {
    static WRITER: OnceLock<Option<mpsc::SyncSender<Write>>> = OnceLock::new();
    WRITER
        .get_or_init(|| queue("replica-page-evidence", 16))
        .as_ref()
}
impl Pending {
    pub(crate) fn committed(self, db: &Connection, batch: i64, expected: &str) -> Option<()> {
        let current = pages::open_reader(db).ok()?;
        current
            .execute_batch("PRAGMA busy_timeout=0;BEGIN;SELECT 1 FROM sqlite_schema LIMIT 1")
            .ok()?;
        let after = page_count(&current)?;
        if after < self.before || after - self.before > MAX_FRAMES as u32 {
            return None;
        }
        let frames = committed_frames(db)?;
        verify_file(&self.old).ok()?;
        verify_file(&current).ok()?;
        verify_file(db).ok()?;
        if replica_commit::token(db).ok()? != expected {
            return None;
        }
        if let Some(stamp) = &self.first_write {
            super::verified::after_first_write(&current, stamp);
        }
        // 先固定首尾读版本及提交边界。后续写入可以追加帧，不能改变本次取证的末帧。
        reader()?
            .try_send(Box::new(move || {
                let _ = self.collect(current, batch, after, frames);
            }))
            .ok()
    }

    fn collect(self, current: Connection, batch: i64, after: u32, frames: u32) -> Option<()> {
        let changed = changed_pages(&current, self.size, after, frames)?;
        if changed.len() * self.size > 1024 * 1024 {
            return None;
        }
        let (transaction, payload) = current
            .query_row(
                "SELECT transaction_id,payload_hash FROM replica_capture_batches WHERE id=?",
                [batch],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok()?;
        // 前后页只保留摘要，写文件前必须释放两个快照。
        let mut changes = Changes::new();
        pages::visit_numbers(
            &current,
            self.size,
            changed.iter().copied(),
            |number, bytes| {
                let mut hash = [0; 32];
                hash.copy_from_slice(digest::digest(&SHA256, bytes).as_ref());
                changes.insert(number, (None, hash));
            },
        )
        .ok()?;
        pages::visit_numbers(
            &self.old,
            self.size,
            changed.into_iter().take_while(|n| *n <= self.before),
            |number, bytes| {
                let mut hash = [0; 32];
                hash.copy_from_slice(digest::digest(&SHA256, bytes).as_ref());
                if let Some(change) = changes.get_mut(&number) {
                    change.0 = Some(hash);
                }
            },
        )
        .ok()?;
        verify_file(&self.old).ok()?;
        verify_file(&current).ok()?;
        drop(current);
        drop(self.old);
        writer()?
            .try_send(Box::new(move || {
                let Ok(material) = serde_json::to_string(&Delta {
                    batch,
                    transaction,
                    payload,
                    before: self.before,
                    after,
                    changes,
                }) else {
                    return;
                };
                let Some(digest) = checksum(&self.anchor, &material) else {
                    return;
                };
                let path = slot(&self.anchor, batch);
                let receipt = Receipt {
                    context: "capture-v1".into(),
                    material,
                    digest,
                };
                let _ = save(&path, &receipt);
            }))
            .ok()
    }
}

pub(super) struct Rewind {
    pub count: u32,
    changes: Changes,
}

impl Rewind {
    pub fn load(db: &Connection, anchor: &Path, count: u32, through: i64) -> Option<Self> {
        let mut query=db.prepare("SELECT id,transaction_id,payload_hash FROM replica_capture_batches WHERE id>?1 ORDER BY id DESC LIMIT ?2").ok()?;
        let mut rows = query.query(rusqlite::params![through, SLOTS + 1]).ok()?;
        let mut result = Self {
            count,
            changes: Changes::new(),
        };
        let mut seen = 0;
        while let Some(row) = rows.next().ok()? {
            seen += 1;
            if seen > SLOTS {
                return None;
            }
            let batch: i64 = row.get(0).ok()?;
            let receipt = load(&slot(anchor, batch))?;
            if receipt.context != "capture-v1"
                || receipt.digest != checksum(anchor, &receipt.material)?
            {
                return None;
            }
            let delta: Delta = serde_json::from_str(&receipt.material).ok()?;
            if delta.after != result.count
                || delta.before == 0
                || delta.before > delta.after
                || delta.after - delta.before > MAX_FRAMES as u32
                || delta.batch != batch
                || delta.transaction != row.get::<_, String>(1).ok()?
                || delta.payload != row.get::<_, String>(2).ok()?
                || delta.changes.is_empty()
                || delta.changes.len() > MAX_FRAMES
            {
                return None;
            }
            if (delta.before + 1..=delta.after).any(|p| !delta.changes.contains_key(&p)) {
                return None;
            }
            for (number, (previous, next)) in delta.changes {
                if number == 0
                    || number > delta.after
                    || previous.is_some() != (number <= delta.before)
                {
                    return None;
                }
                let change = result.changes.entry(number).or_insert((Some(next), next));
                if change.0 != Some(next) {
                    return None;
                }
                change.0 = previous;
            }
            result.count = delta.before;
        }
        (seen > 0).then_some(result)
    }
    pub fn original(&self, number: u32, hash: &[u8]) -> Option<Option<Hash>> {
        match self.changes.get(&number) {
            Some((before, after)) if hash == after => Some(*before),
            Some(_) => None,
            None => Some(Some(hash.try_into().ok()?)),
        }
    }
}
