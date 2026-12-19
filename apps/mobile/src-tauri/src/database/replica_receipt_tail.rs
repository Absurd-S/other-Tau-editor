//! 捕获事务的页差证据。WAL 只提供候选页号，任何漏页都会使原映像摘要不匹配。
use super::{
    hex, load, pages, prepare_file, verify_file,
    wal::{Evidence, MAX_FRAMES},
    Receipt, INVALID,
};
use ring::digest::{self, SHA256};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

const SLOTS: usize = 256;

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
    if path.is_file() || path.with_extension("audit").is_file() || super::history::exists(&path) {
        activate(db, &path, revision);
    }
}

pub(crate) struct Pending {
    anchor: PathBuf,
    pub(crate) first_write: Option<String>,
    old: Connection,
    size: usize,
    before: u32,
}

fn page_count(db: &Connection) -> Option<u32> {
    db.pragma_query_value(None, "page_count", |row| row.get(0))
        .ok()
}

// 只读事务固定写前版本。提交帧写出前只读取本笔变动页的前值。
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

fn checksum(anchor: &Path, material: &str) -> Option<String> {
    let mut hash = digest::Context::new(&SHA256);
    hash.update(anchor.file_name()?.to_str()?.as_bytes());
    hash.update(material.as_bytes());
    Some(hex(hash.finish()))
}

impl Pending {
    pub(crate) fn stage(self, db: &Connection, batch: i64, update: Update) -> Option<Evidence> {
        let (transaction,payload,oldest):(String,String,i64)=db.query_row(
            "SELECT transaction_id,payload_hash,(SELECT min(id) FROM replica_capture_batches) FROM replica_capture_batches WHERE id=?",
            [batch],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).ok()?;
        // 未转换的批次仍持有自己的槽位。回滚不能破坏上一次已提交的证明。
        if batch.checked_sub(oldest)? >= SLOTS as i64 {
            return None;
        }
        let after = page_count(db)?;
        if after < self.before || after - self.before > MAX_FRAMES as u32 {
            return None;
        }
        verify_file(db).ok()?;
        Some(Evidence::new(self.size, move |pages, count| {
            if count != after || (self.before + 1..=after).any(|n| !pages.contains_key(&n)) {
                return Ok(());
            }
            let mut changes: Changes = pages
                .iter()
                .map(|(&page, &hash)| (page, (None, hash)))
                .collect();
            pages::visit_numbers(
                &self.old,
                self.size,
                pages.keys().copied().take_while(|n| *n <= self.before),
                |number, bytes| {
                    let mut hash = [0; 32];
                    hash.copy_from_slice(digest::digest(&SHA256, bytes).as_ref());
                    if let Some(change) = changes.get_mut(&number) {
                        change.0 = Some(hash);
                    }
                },
            )?;
            verify_file(&self.old)?;
            let material = serde_json::to_string(&Delta {
                batch,
                transaction,
                payload,
                before: self.before,
                after,
                changes,
            })
            .map_err(|_| INVALID)?;
            let digest = checksum(&self.anchor, &material).ok_or(INVALID)?;
            prepare_file(
                &slot(&self.anchor, batch),
                &Receipt {
                    context: "capture-v1".into(),
                    material,
                    digest,
                },
            )?;
            *update.0.borrow_mut() = Some((pages, count));
            Ok(())
        }))
    }
}

#[derive(Clone, Default)]
pub(crate) struct Update(std::rc::Rc<std::cell::RefCell<Option<(super::wal::Pages, u32)>>>);
impl Update {
    pub(crate) fn confirm(self, before: &str, after: &str) {
        if let Some((pages, count)) = self.0.take() {
            super::verified::advance_capture(before, after, pages, count);
        }
    }
}

pub(crate) fn after_commit(db: &Connection, stamp: &str) {
    if let Ok(reader) = pages::open_reader(db) {
        if reader
            .execute_batch("BEGIN;SELECT 1 FROM sqlite_schema LIMIT 1")
            .is_ok()
            && verify_file(&reader).is_ok()
        {
            super::verified::after_first_write(&reader, stamp);
        }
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
