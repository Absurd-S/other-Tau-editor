use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::database::MainConnection;
use crate::plugin_files::{encode_chunk, CHUNK_BYTES};

#[path = "file_archive.rs"]
mod file_archive;

fn failure(error: impl std::fmt::Display) -> String {
    format!("AI_STORAGE_FAILED:{error}")
}
fn is_app_session(row: &Value) -> bool {
    matches!(
        row["scope"].as_str(),
        Some(
            "main-chat"
                | "content-chat"
                | "pdf-chat"
                | "audio-note-chat"
                | "video-note-chat"
                | "vibe-learning-chat"
        )
    )
}
fn assert_pdf_owner(db: &rusqlite::Connection, row: &Value) -> Result<(), String> {
    let query = match row["scope"].as_str() {
        Some("pdf-chat") => "SELECT EXISTS(SELECT 1 FROM pdfs WHERE CAST(id AS TEXT)=?1)",
        Some("audio-note-chat") => {
            "SELECT EXISTS(SELECT 1 FROM audio_note_sources WHERE CAST(id AS TEXT)=?1)"
        }
        Some("video-note-chat") => {
            "SELECT EXISTS(SELECT 1 FROM video_notes WHERE CAST(id AS TEXT)=?1)"
        }
        Some("vibe-learning-chat") => {
            "SELECT EXISTS(SELECT 1 FROM vibe_learning_project WHERE CAST(id AS TEXT)=?1)"
        }
        Some("content-chat") => {
            "SELECT EXISTS(SELECT 1 FROM contents WHERE 'content:'||CAST(id AS TEXT)=?1)"
        }
        _ => return Ok(()),
    };
    if !db
        .query_row(query, [row["domainRef"].as_str()], |r| r.get::<_, bool>(0))
        .map_err(failure)?
    {
        return Err("AI_SESSION_OWNER_MISSING:对话拥有者已删除或不存在，原会话输入保留".into());
    }
    Ok(())
}
fn assert_row_write(db: &rusqlite::Connection, row: &Value, append: bool) -> Result<(), String> {
    assert_pdf_owner(db, row)?;
    let known: Option<bool> = db.query_row(
        "SELECT session_file IS ?2 AND scope IS ?3 AND domain_ref IS ?4 FROM chat_session WHERE id=?1",
        params![row["id"].as_str(),row["sessionFile"].as_str(),row["scope"].as_str(),row["domainRef"].as_str()],
        |r| r.get(0),
    ).optional().map_err(failure)?;
    if known == Some(false) || (append && known.is_none()) {
        return Err("AI_SESSION_REVISION_CONFLICT:会话目录已删除或改绑，原文件和输入保留".into());
    }
    Ok(())
}
pub fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(failure)?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
pub fn safe_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 256
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("AI_SESSION_INVALID:标识无效".into());
    }
    Ok(())
}
fn safe_operation_id(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 4096 {
        return Err("AI_SESSION_INVALID:操作标识无效".into());
    }
    Ok(())
}
pub fn session_dir(root: &Path, database: &str) -> Result<PathBuf, String> {
    let database = crate::setting::stored_database_name(database)?;
    let stem = database.strip_suffix(".db").unwrap_or(&database);
    if stem.is_empty() || matches!(stem, "." | "..") {
        return Err("AI_SESSION_INVALID:会话库名无效".into());
    }
    let directory = crate::library_files::auxiliary_path(root, &database, "sessions", stem);
    let parent = directory.parent().unwrap();
    for path in [parent, directory.as_path()] {
        if path
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.file_type().is_symlink())
        {
            return Err("AI_SESSION_INVALID:会话目录不允许符号链接".into());
        }
    }
    Ok(directory)
}
pub fn safe_file(value: &str) -> Result<(), String> {
    if !crate::chunked_sync::valid_name(value) || !value.ends_with(".jsonl") {
        return Err("AI_SESSION_INVALID:会话文件名无效".into());
    }
    Ok(())
}
const HASH_CACHE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FileFingerprint {
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, u64),
    #[cfg(unix)]
    changed: (i64, i64),
}
impl FileFingerprint {
    pub(crate) fn of(metadata: &fs::Metadata) -> Result<Self, String> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            size: metadata.len(),
            modified: metadata.modified().map_err(failure)?,
            #[cfg(unix)]
            identity: (metadata.dev(), metadata.ino()),
            #[cfg(unix)]
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}
struct CachedHash {
    fingerprint: FileFingerprint,
    hash: Box<str>,
    last_used: u64,
}
#[derive(Default)]
struct HashCache {
    entries: HashMap<Arc<Path>, CachedHash>,
    order: BTreeMap<u64, Arc<Path>>,
    bytes: usize,
    clock: u64,
}
impl HashCache {
    fn weight(path: &Path, hash: &str) -> usize {
        // 路径在两个索引间共享，另计摘要和索引项的常驻开销。
        path.as_os_str().len()
            + hash.len()
            + std::mem::size_of::<CachedHash>()
            + 2 * std::mem::size_of::<Arc<Path>>()
            + 64
    }
    fn get(&mut self, path: &Path, fingerprint: &FileFingerprint) -> Option<String> {
        let entry = self.entries.get_mut(path)?;
        if entry.fingerprint != *fingerprint {
            return None;
        }
        let key = self.order.remove(&entry.last_used)?;
        self.clock = self.clock.wrapping_add(1);
        entry.last_used = self.clock;
        self.order.insert(self.clock, key);
        Some(entry.hash.to_string())
    }
    fn remove(&mut self, path: &Path) {
        if let Some(entry) = self.entries.remove(path) {
            self.order.remove(&entry.last_used);
            self.bytes -= Self::weight(path, &entry.hash);
        }
    }
    fn insert(&mut self, path: &Path, fingerprint: FileFingerprint, hash: String) {
        self.remove(path);
        let weight = Self::weight(path, &hash);
        if weight > HASH_CACHE_BYTES {
            return;
        }
        while self.bytes + weight > HASH_CACHE_BYTES {
            let Some((_, oldest)) = self.order.first_key_value() else {
                return;
            };
            let oldest = Arc::clone(oldest);
            self.remove(&oldest);
        }
        self.clock = self.clock.wrapping_add(1);
        let key: Arc<Path> = Arc::from(path);
        self.order.insert(self.clock, Arc::clone(&key));
        self.bytes += weight;
        self.entries.insert(
            key,
            CachedHash {
                fingerprint,
                hash: hash.into_boxed_str(),
                last_used: self.clock,
            },
        );
    }
}
fn hash_cache() -> &'static Mutex<HashCache> {
    static VALUE: OnceLock<Mutex<HashCache>> = OnceLock::new();
    VALUE.get_or_init(|| Mutex::new(HashCache::default()))
}
fn invalidate_file_hash(path: &Path) -> Result<(), String> {
    hash_cache()
        .lock()
        .map_err(|_| "AI_STORAGE_FAILED:文件摘要缓存不可用")?
        .remove(path);
    Ok(())
}
fn hash_reader(file: &mut File) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 65536];
    loop {
        let count = file.read(&mut buffer).map_err(failure)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
fn file_hash_with(
    path: &Path,
    read_hash: impl Fn(&mut File) -> Result<String, String>,
) -> Result<String, String> {
    // 同时复核句柄与路径，避免原子替换后缓存仍对应旧 inode。
    for _ in 0..3 {
        let mut file = File::open(path).map_err(failure)?;
        let before = FileFingerprint::of(&file.metadata().map_err(failure)?)?;
        if FileFingerprint::of(&fs::metadata(path).map_err(failure)?)? != before {
            continue;
        }
        let cached = hash_cache()
            .lock()
            .map_err(|_| "AI_STORAGE_FAILED:文件摘要缓存不可用")?
            .get(path, &before);
        let hash = match &cached {
            Some(hash) => hash.clone(),
            None => read_hash(&mut file)?,
        };
        if FileFingerprint::of(&file.metadata().map_err(failure)?)? != before
            || FileFingerprint::of(&fs::metadata(path).map_err(failure)?)? != before
        {
            continue;
        }
        if cached.is_none() {
            hash_cache()
                .lock()
                .map_err(|_| "AI_STORAGE_FAILED:文件摘要缓存不可用")?
                .insert(path, before, hash.clone());
        }
        return Ok(hash);
    }
    Err("AI_SESSION_REVISION_CONFLICT:计算摘要期间会话持续变化".into())
}
pub(crate) fn file_hash(path: &Path) -> Result<String, String> {
    file_hash_with(path, hash_reader)
}
fn entries(path: &Path) -> Result<Vec<Value>, String> {
    let file = File::open(path).map_err(failure)?;
    let mut result = Vec::new();
    let mut ids = HashSet::new();
    for line in BufReader::new(file).lines() {
        let line = line.map_err(failure)?;
        if line.trim().is_empty() {
            continue;
        }
        let value: Value =
            serde_json::from_str(&line).map_err(|_| "AI_SESSION_INVALID:会话包含损坏记录")?;
        if result.is_empty() {
            if value["type"] != "session" || value["version"] != 3 {
                return Err("AI_SESSION_FORMAT_UNSUPPORTED:仅支持 pi 会话 v3".into());
            }
        } else {
            let id = value["id"]
                .as_str()
                .ok_or("AI_SESSION_INVALID:记录缺少标识")?;
            safe_id(id)?;
            if !ids.insert(id.to_string()) {
                return Err("AI_SESSION_INVALID:记录标识重复".into());
            }
            if let Some(parent) = value["parentId"].as_str() {
                if parent == id || !ids.contains(parent) {
                    return Err("AI_SESSION_INVALID:记录父节点无效".into());
                }
            }
        }
        result.push(value);
    }
    if result.is_empty() {
        return Err("AI_SESSION_INVALID:会话文件为空".into());
    }
    Ok(result)
}

fn projection_entries(path: &Path, id: &str) -> Result<Vec<Value>, String> {
    let values = entries(path)?;
    if values[0]["id"] != id {
        return Err("AI_SESSION_INVALID:接收材料属于另一会话".into());
    }
    Ok(values)
}

pub(crate) fn projected_count(path: &Path, id: &str) -> Result<usize, String> {
    Ok(count_users(&projection_entries(path, id)?))
}

pub(crate) fn install_projection(path: &Path, staged: &Path, id: &str) -> Result<usize, String> {
    let values = projection_entries(staged, id)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err("AI_SESSION_INVALID:接收目标不是普通文件".into());
            }
            let mut original = File::open(path).map_err(failure)?;
            let mut candidate = File::open(staged).map_err(failure)?;
            let mut before = vec![0; CHUNK_BYTES];
            let mut after = vec![0; CHUNK_BYTES];
            loop {
                let size = original.read(&mut before).map_err(failure)?;
                if size == 0 {
                    break;
                }
                candidate.read_exact(&mut after[..size]).map_err(failure)?;
                if before[..size] != after[..size] {
                    return Err("AI_SESSION_REVISION_CONFLICT:接收材料改写了本机历史".into());
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(failure(error)),
    }
    let parent = path.parent().ok_or("AI_SESSION_INVALID:会话目录无效")?;
    fs::create_dir_all(parent).map_err(failure)?;
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(staged)
        .and_then(|file| file.sync_all())
        .map_err(failure)?;
    invalidate_file_hash(path)?;
    invalidate_file_hash(staged)?;
    fs::rename(staged, path).map_err(failure)?;
    sync_directory(parent)?;
    Ok(count_users(&values))
}
fn count_users(values: &[Value]) -> usize {
    let by_id: HashMap<&str, &Value> = values
        .iter()
        .skip(1)
        .filter_map(|value| value["id"].as_str().map(|id| (id, value)))
        .collect();
    let mut leaf = values.last().and_then(|value| value["id"].as_str());
    let mut path = Vec::new();
    while let Some(id) = leaf {
        let Some(value) = by_id.get(id) else {
            break;
        };
        path.push(*value);
        leaf = value["parentId"].as_str();
    }
    let omitted: HashSet<&str> = path
        .iter()
        .filter(|value| value["type"] == "context_edit" && value["replacement"].is_null())
        .filter_map(|value| value["targetId"].as_str())
        .collect();
    path.iter()
        .filter(|value| {
            value["type"] == "message"
                && value["message"]["role"] == "user"
                && !omitted.contains(value["id"].as_str().unwrap_or_default())
        })
        .count()
}

pub struct Store {
    pub root: PathBuf,
    pub database: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub row: Value,
    pub revision: String,
    pub size: u64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionChunk {
    pub row: Value,
    pub revision: String,
    pub data: String,
    pub next_offset: u64,
    pub eof: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSession {
    pub id: String,
    pub scope: String,
    pub domain_ref: Option<String>,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub header: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSession {
    pub session_id: String,
    pub operation_id: String,
    pub expected_revision: String,
    pub entries: Vec<Value>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    session_id: String,
    file_name: String,
    staged_name: String,
    row: Option<Value>,
    expected_hash: Option<String>,
    after_hash: Option<String>,
    #[serde(default)]
    previous_row: Option<Value>,
}

impl Store {
    pub fn connection(&self) -> Result<MainConnection, String> {
        let path = crate::setting::resolve_database_path_at(&self.root, &self.database)?;
        MainConnection::open_existing(path).map_err(failure)
    }
    pub fn directory(&self) -> Result<PathBuf, String> {
        session_dir(&self.root, &self.database)
    }
    fn journal_dir(&self) -> PathBuf {
        crate::library_files::auxiliary_path(
            &self.root,
            &self.database,
            "ai-journals",
            self.database.strip_suffix(".db").unwrap_or(&self.database),
        )
    }
    pub(crate) fn has_pending_material(&self) -> Result<bool, String> {
        match fs::read_dir(self.journal_dir()) {
            Ok(mut entries) => entries
                .next()
                .transpose()
                .map(|entry| entry.is_some())
                .map_err(failure),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(failure(error)),
        }
    }
    pub fn row(&self, id: &str) -> Result<Value, String> {
        safe_id(id)?;
        self.connection()?.query_row("SELECT id,scope,domain_ref,session_file,cwd,title,title_dirty,group_id,order_num,archived,source,message_count,create_time,update_time FROM chat_session WHERE id=?1", [id], |row| Ok(json!({
            "id":row.get::<_,String>(0)?, "scope":row.get::<_,String>(1)?, "domainRef":row.get::<_,Option<String>>(2)?, "sessionFile":row.get::<_,String>(3)?, "cwd":row.get::<_,String>(4)?, "title":row.get::<_,String>(5)?, "titleDirty":row.get::<_,i64>(6)? != 0, "groupId":row.get::<_,Option<i64>>(7)?, "orderNum":row.get::<_,Option<i64>>(8)?, "archived":row.get::<_,i64>(9)? != 0, "source":row.get::<_,String>(10)?, "messageCount":row.get::<_,i64>(11)?, "createTime":row.get::<_,i64>(12)?, "updateTime":row.get::<_,i64>(13)?
        }))).optional().map_err(failure)?.ok_or_else(|| "AI_SESSION_NOT_FOUND:会话不存在".into())
    }
    fn path(&self, row: &Value) -> Result<PathBuf, String> {
        let name = row["sessionFile"]
            .as_str()
            .ok_or("AI_SESSION_INVALID:会话没有文件")?;
        safe_file(name)?;
        let path = self.directory()?.join(name);
        if !path.is_file() {
            return Err("AI_SESSION_FILE_MISSING:会话正文缺失".into());
        }
        if path
            .symlink_metadata()
            .map_err(failure)?
            .file_type()
            .is_symlink()
        {
            return Err("AI_SESSION_INVALID:会话文件不允许符号链接".into());
        }
        Ok(path)
    }
    pub fn info(&self, id: &str) -> Result<SessionInfo, String> {
        let row = self.row(id)?;
        let path = self.path(&row)?;
        let mut hash = Sha256::new();
        hash.update(file_hash(&path)?);
        hash.update(serde_json::to_vec(&row).map_err(failure)?);
        Ok(SessionInfo {
            row,
            revision: format!("{:x}", hash.finalize()),
            size: path.metadata().map_err(failure)?.len(),
        })
    }
    pub fn read(&self, id: &str, offset: u64) -> Result<SessionChunk, String> {
        let info = self.info(id)?;
        if offset > info.size {
            return Err("AI_SESSION_INVALID:读取位置无效".into());
        }
        let mut file = File::open(self.path(&info.row)?).map_err(failure)?;
        file.seek(SeekFrom::Start(offset)).map_err(failure)?;
        let mut bytes = vec![0; CHUNK_BYTES / 2];
        let count = file.read(&mut bytes).map_err(failure)?;
        bytes.truncate(count);
        let next_offset = offset + count as u64;
        Ok(SessionChunk {
            row: info.row,
            revision: info.revision,
            data: encode_chunk(&bytes),
            next_offset,
            eof: next_offset == info.size,
        })
    }
    pub(crate) fn assert_writable(&self, id: &str) -> Result<(), String> {
        assert_pdf_owner(&*self.connection()?, &self.row(id)?)
    }
    fn save_row(&self, value: &Value, append: bool) -> Result<(), String> {
        let mut db = self.connection()?;
        let tx = db.transaction().map_err(failure)?;
        assert_row_write(&tx, value, append)?;
        if append {
            tx.execute(
                "UPDATE chat_session SET message_count=?1,update_time=?2 WHERE id=?3",
                params![
                    value["messageCount"].as_i64().unwrap_or(0),
                    value["updateTime"].as_i64(),
                    value["id"].as_str()
                ],
            )
            .map_err(failure)?;
        } else {
            tx.execute("INSERT INTO chat_session(id,scope,domain_ref,session_file,cwd,title,title_dirty,group_id,order_num,archived,source,message_count,create_time,update_time) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14) ON CONFLICT(id) DO NOTHING",params![
            value["id"].as_str(),value["scope"].as_str(),value["domainRef"].as_str(),value["sessionFile"].as_str(),value["cwd"].as_str().unwrap_or(""),value["title"].as_str().unwrap_or(""),i64::from(value["titleDirty"].as_bool().unwrap_or(false)),value["groupId"].as_i64(),value["orderNum"].as_i64(),i64::from(value["archived"].as_bool().unwrap_or(false)),value["source"].as_str().unwrap_or("mobile"),value["messageCount"].as_i64().unwrap_or(0),value["createTime"].as_i64(),value["updateTime"].as_i64()
        ]).map_err(failure)?;
        }
        tx.commit().map_err(failure)
    }
    fn apply_journal(&self, journal: &Journal) -> Result<(), String> {
        safe_id(&journal.session_id)?;
        safe_file(&journal.file_name)?;
        safe_id(&journal.staged_name)?;
        if let Some(row) = &journal.row {
            assert_row_write(&*self.connection()?, row, journal.expected_hash.is_some())?;
        }
        let target = self.directory()?.join(&journal.file_name);
        let staged = self.journal_dir().join(&journal.staged_name);
        if journal.row.is_none() {
            invalidate_file_hash(&target)?;
            let backup = self.root.join("backup").join("ai-sessions");
            fs::create_dir_all(&backup).map_err(failure)?;
            let backup_name = format!("{}-{}", journal.staged_name, journal.file_name);
            if let Some(row) = &journal.previous_row {
                let mut metadata =
                    File::create(backup.join(format!("{backup_name}.metadata.json")))
                        .map_err(failure)?;
                serde_json::to_writer(&mut metadata, row).map_err(failure)?;
                metadata.sync_all().map_err(failure)?;
            }
            if target.exists() {
                fs::rename(&target, backup.join(backup_name)).map_err(failure)?;
                sync_directory(target.parent().unwrap())?;
            }
            sync_directory(&backup)?;
            self.connection()?
                .execute(
                    "DELETE FROM chat_session WHERE id=?1",
                    [&journal.session_id],
                )
                .map_err(failure)?;
        } else {
            if staged.exists() {
                let current = if target.exists() {
                    Some(file_hash(&target)?)
                } else {
                    None
                };
                if current != journal.expected_hash && current != journal.after_hash {
                    return Err("AI_SESSION_REVISION_CONFLICT:恢复时会话已被其他写入改变".into());
                }
                invalidate_file_hash(&target)?;
                invalidate_file_hash(&staged)?;
                fs::rename(&staged, &target).map_err(failure)?;
                sync_directory(target.parent().unwrap())?;
            }
            if Some(file_hash(&target)?) != journal.after_hash {
                return Err("AI_STORAGE_FAILED:恢复文件与事务不一致".into());
            }
            self.save_row(
                journal.row.as_ref().unwrap(),
                journal.expected_hash.is_some(),
            )?;
        }
        Ok(())
    }
    pub fn recover(&self) -> Result<(), String> {
        let directory = self.journal_dir();
        if !directory.exists() {
            return Ok(());
        }
        for entry in fs::read_dir(directory).map_err(failure)? {
            let path = entry.map_err(failure)?.path();
            if path.extension().is_none_or(|value| value != "json") {
                continue;
            }
            let raw = fs::read(&path).map_err(failure)?;
            let journal: Journal = serde_json::from_slice(&raw).map_err(failure)?;
            let row = journal.row.as_ref().or(journal.previous_row.as_ref());
            if row.is_none() {
                return Err("会话旧日志缺少拥有者元数据，原日志和文件保留，需显式迁移".into());
            }
            let db = self.connection()?;
            let missing_owner = if let Some(row) = row {
                match assert_pdf_owner(&db, row) {
                    Ok(()) => false,
                    Err(error) if error.starts_with("AI_SESSION_OWNER_MISSING:") => true,
                    Err(error) => return Err(error),
                }
            } else {
                false
            };
            let missing_catalog = row.is_some_and(|row| is_app_session(row))
                && db
                    .query_row(
                        "SELECT NOT EXISTS(SELECT 1 FROM chat_session WHERE id=?1)",
                        [&journal.session_id],
                        |r| r.get::<_, bool>(0),
                    )
                    .map_err(failure)?;
            if missing_owner || missing_catalog {
                safe_id(&journal.session_id)?;
                safe_file(&journal.file_name)?;
                safe_id(&journal.staged_name)?;
                file_archive::archive(self, &path, &journal, &raw)?;
            } else {
                self.apply_journal(&journal)?;
            }
            self.finish_journal(&path, &journal)?;
        }
        Ok(())
    }
    fn finish_journal(&self, path: &Path, journal: &Journal) -> Result<(), String> {
        match fs::remove_file(self.journal_dir().join(&journal.staged_name)) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(failure(error)),
        }
        fs::remove_file(path).map_err(failure)?;
        sync_directory(&self.journal_dir())
    }
    fn transact(
        &self,
        id: &str,
        file_name: &str,
        row: Option<Value>,
        original: Option<&Path>,
        lines: &[Value],
        operation: &str,
    ) -> Result<(), String> {
        safe_operation_id(operation)?;
        if let Some(row) = &row {
            assert_row_write(&*self.connection()?, row, original.is_some())?;
        }
        let operation_key = format!("{:x}", Sha256::digest(operation.as_bytes()));
        let directory = self.journal_dir();
        fs::create_dir_all(&directory).map_err(failure)?;
        fs::create_dir_all(self.directory()?).map_err(failure)?;
        let staged_name = format!("{operation_key}-stage");
        let staged = directory.join(&staged_name);
        invalidate_file_hash(&staged)?;
        let mut output = File::create(&staged).map_err(failure)?;
        if let Some(original) = original {
            let mut source = File::open(original).map_err(failure)?;
            std::io::copy(&mut source, &mut output).map_err(failure)?;
            if source.metadata().map_err(failure)?.len() > 0 {
                source.seek(SeekFrom::End(-1)).map_err(failure)?;
                let mut last = [0];
                source.read_exact(&mut last).map_err(failure)?;
                if last[0] != b'\n' {
                    output.write_all(b"\n").map_err(failure)?;
                }
            }
        }
        for line in lines {
            serde_json::to_writer(&mut output, line).map_err(failure)?;
            output.write_all(b"\n").map_err(failure)?;
        }
        output.sync_all().map_err(failure)?;
        let previous_row = if row.is_none() {
            Some(self.row(id)?)
        } else {
            None
        };
        let journal = Journal {
            session_id: id.into(),
            file_name: file_name.into(),
            staged_name,
            row,
            expected_hash: original.map(file_hash).transpose()?,
            after_hash: Some(file_hash(&staged)?),
            previous_row,
        };
        let journal_path = directory.join(format!("{operation_key}.json"));
        let mut file = File::create(&journal_path).map_err(failure)?;
        serde_json::to_writer(&mut file, &journal).map_err(failure)?;
        file.sync_all().map_err(failure)?;
        sync_directory(&directory)?;
        self.apply_journal(&journal)?;
        if journal.row.is_none()
            && journal
                .previous_row
                .as_ref()
                .is_some_and(|row| is_app_session(row))
        {
            let raw = fs::read(&journal_path).map_err(failure)?;
            file_archive::archive(self, &journal_path, &journal, &raw)?;
        }
        self.finish_journal(&journal_path, &journal)
    }
    pub fn create(&self, input: CreateSession) -> Result<SessionInfo, String> {
        safe_id(&input.id)?;
        if input.header["type"] != "session"
            || input.header["version"] != 3
            || input.header["id"] != input.id
        {
            return Err("AI_SESSION_FORMAT_UNSUPPORTED:会话头必须为当前 v3 和指定标识".into());
        }
        let exists = self
            .connection()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_session WHERE id=?1)",
                [&input.id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(failure)?;
        if exists {
            return self.info(&input.id);
        }
        let now = chrono::Utc::now().timestamp_millis();
        let filename = format!(
            "{}_{}.jsonl",
            chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ"),
            input.id
        );
        let row = json!({"id":input.id,"scope":input.scope,"domainRef":input.domain_ref,"sessionFile":filename,"cwd":input.cwd.unwrap_or_default(),"title":input.title.unwrap_or_default(),"titleDirty":false,"groupId":null,"orderNum":null,"archived":false,"source":"mobile","messageCount":0,"createTime":now,"updateTime":now});
        self.transact(
            &input.id,
            &filename,
            Some(row),
            None,
            &[input.header],
            &uuid::Uuid::new_v4().to_string(),
        )?;
        self.info(&input.id)
    }
    pub fn commit(&self, input: CommitSession) -> Result<SessionInfo, String> {
        safe_operation_id(&input.operation_id)?;
        let info = self.info(&input.session_id)?;
        let path = self.path(&info.row)?;
        let mut values = entries(&path)?;
        if values[0]["id"] != input.session_id {
            return Err("AI_SESSION_INVALID:会话头与目录不一致".into());
        }
        let by_id: HashMap<String, Value> = values
            .iter()
            .skip(1)
            .filter_map(|value| value["id"].as_str().map(|id| (id.into(), value.clone())))
            .collect();
        if !input.entries.is_empty()
            && input
                .entries
                .iter()
                .all(|value| value["id"].as_str().and_then(|id| by_id.get(id)) == Some(value))
        {
            return Ok(info);
        }
        if info.revision != input.expected_revision {
            return Err("AI_SESSION_REVISION_CONFLICT:会话版本已变化".into());
        }
        let mut ids: HashSet<String> = by_id.keys().cloned().collect();
        for value in &input.entries {
            let id = value["id"]
                .as_str()
                .ok_or("AI_SESSION_INVALID:记录缺少标识")?;
            safe_id(id)?;
            if !ids.insert(id.into())
                || value["type"] == "session"
                || !value["type"].is_string()
                || value.get("parentId").is_none()
            {
                return Err("AI_SESSION_INVALID:重复记录、缺少父节点或无效类型".into());
            }
            if let Some(parent) = value["parentId"].as_str() {
                if parent == id || !ids.contains(parent) {
                    return Err("AI_SESSION_INVALID:记录父节点无效".into());
                }
            }
        }
        values.extend(input.entries.iter().cloned());
        let mut row = info.row;
        row["messageCount"] = json!(count_users(&values));
        row["updateTime"] = json!(chrono::Utc::now().timestamp_millis());
        let filename = row["sessionFile"].as_str().unwrap().to_string();
        self.transact(
            &input.session_id,
            &filename,
            Some(row),
            Some(&path),
            &input.entries,
            &input.operation_id,
        )?;
        self.info(&input.session_id)
    }
    pub fn patch(&self, id: &str, revision: &str, patch: Value) -> Result<SessionInfo, String> {
        if !patch.is_object()
            || patch.get("title").is_some_and(|value| !value.is_string())
            || ["titleDirty", "archived"]
                .iter()
                .any(|key| patch.get(key).is_some_and(|value| !value.is_boolean()))
            || ["groupId", "orderNum"].iter().any(|key| {
                patch
                    .get(key)
                    .is_some_and(|value| !value.is_null() && !value.is_i64())
            })
        {
            return Err("AI_SESSION_INVALID:目录修改字段类型无效".into());
        }
        let info = self.info(id)?;
        if info.revision != revision {
            return Err("AI_SESSION_REVISION_CONFLICT:会话版本已变化".into());
        }
        let mut assignments = vec!["update_time=?1".to_string()];
        let mut values = vec![rusqlite::types::Value::Integer(
            chrono::Utc::now().timestamp_millis(),
        )];
        for (key, column) in [
            ("title", "title"),
            ("titleDirty", "title_dirty"),
            ("groupId", "group_id"),
            ("orderNum", "order_num"),
            ("archived", "archived"),
        ] {
            if let Some(value) = patch.get(key) {
                values.push(match value {
                    Value::String(text) => rusqlite::types::Value::Text(text.clone()),
                    Value::Bool(flag) => rusqlite::types::Value::Integer(i64::from(*flag)),
                    Value::Null => rusqlite::types::Value::Null,
                    Value::Number(number) => rusqlite::types::Value::Integer(
                        number.as_i64().ok_or("AI_SESSION_INVALID:目录数字无效")?,
                    ),
                    _ => return Err("AI_SESSION_INVALID:目录字段无效".into()),
                });
                assignments.push(format!("{column}=?{}", values.len()));
            }
        }
        values.push(rusqlite::types::Value::Text(id.into()));
        if self
            .connection()?
            .execute(
                &format!(
                    "UPDATE chat_session SET {} WHERE id=?{}",
                    assignments.join(","),
                    values.len()
                ),
                rusqlite::params_from_iter(values),
            )
            .map_err(failure)?
            == 0
        {
            return Err("AI_SESSION_NOT_FOUND:会话目录已删除，原输入保留".into());
        }
        self.info(id)
    }
    pub fn remove(&self, id: &str, revision: &str) -> Result<(), String> {
        let info = self.info(id)?;
        if info.revision != revision {
            return Err("AI_SESSION_REVISION_CONFLICT:会话版本已变化".into());
        }
        if is_app_session(&info.row) {
            file_archive::prepare(self)?;
        }
        let filename = info.row["sessionFile"].as_str().unwrap();
        self.transact(
            id,
            filename,
            None,
            Some(&self.path(&info.row)?),
            &[],
            &uuid::Uuid::new_v4().to_string(),
        )
    }
    pub fn list(
        &self,
        scope: Option<&str>,
        domain_ref: Option<&str>,
        filter_domain: bool,
        archived: bool,
        offset: u64,
        limit: u64,
    ) -> Result<Value, String> {
        let connection = self.connection()?;
        let mut statement = connection.prepare("SELECT id FROM chat_session WHERE (?1 IS NULL OR scope=?1) AND (NOT ?2 OR domain_ref IS ?3) AND (?4 OR archived=0) ORDER BY update_time DESC,id DESC LIMIT ?5 OFFSET ?6").map_err(failure)?;
        let ids = statement
            .query_map(
                params![
                    scope,
                    filter_domain,
                    domain_ref,
                    archived,
                    limit.clamp(1, 100),
                    offset
                ],
                |row| row.get::<_, String>(0),
            )
            .map_err(failure)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failure)?;
        let rows = ids
            .iter()
            .map(|id| self.row(id))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(
            json!({"items":rows,"nextOffset":offset+rows.len() as u64,"hasMore":rows.len() as u64 == limit.clamp(1,100)}),
        )
    }
    pub fn sync_files(&self) -> Result<Vec<String>, String> {
        self.recover()?;
        let connection = self.connection()?;
        let mut query = connection
            .prepare("SELECT id FROM chat_session")
            .map_err(failure)?;
        let ids = query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(failure)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failure)?;
        for id in ids {
            self.path(&self.row(&id)?)?;
        }
        let directory = self.directory()?;
        if !directory.exists() {
            return Ok(Vec::new());
        }
        let mut files = fs::read_dir(directory)
            .map_err(failure)?
            .map(|entry| entry.map_err(failure))
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                name.ends_with(".jsonl").then_some(name)
            })
            .collect::<Vec<_>>();
        files.sort();
        Ok(files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    struct Fixture(Store);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0.root);
        }
    }
    fn fixture() -> Fixture {
        fixture_with_capture(false)
    }
    fn fixture_with_capture(capture: bool) -> Fixture {
        let root = std::env::temp_dir().join(format!("ai-store-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let store = Store {
            root,
            database: "data.db".into(),
        };
        Connection::open(store.root.join(&store.database))
            .unwrap()
            .execute_batch(include_str!(
                "../../../../../packages/db-schema/schema/main.sql"
            ))
            .unwrap();
        if capture {
            let mut db = store.connection().unwrap();
            db.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);
                INSERT INTO schema_meta VALUES('local_generation','generation',1);
                CREATE TABLE ai_capture_fault(mode TEXT);
                CREATE TRIGGER fail_pdf_create BEFORE INSERT ON chat_session WHEN NEW.id='pdf-session' AND EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='pdf-create') BEGIN SELECT RAISE(ABORT,'pdf create failure');END;
                CREATE TRIGGER fail_pdf_delete BEFORE DELETE ON chat_session WHEN OLD.id='pdf-session' AND EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='pdf-delete') BEGIN SELECT RAISE(ABORT,'pdf delete failure');END;
                CREATE TRIGGER fail_pdf_append_saved BEFORE UPDATE ON chat_session WHEN NEW.id='pdf-session' AND EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='pdf-append') BEGIN SELECT RAISE(ABORT,'pdf append failure');END;
                CREATE TRIGGER fail_ai_archive BEFORE INSERT ON chat_session_file_archives WHEN EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='archive') BEGIN SELECT RAISE(ABORT,'archive failure');END;
                CREATE TRIGGER fail_ai_archive_commit AFTER INSERT ON chat_session_file_archives WHEN EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='archive-commit') BEGIN INSERT INTO ai_capture_commit_fault VALUES(1,-1);END;
                CREATE TABLE ai_capture_commit_fault(id INTEGER PRIMARY KEY, owner INTEGER REFERENCES chat_group(id) DEFERRABLE INITIALLY DEFERRED);
                CREATE TRIGGER fail_ai_capture BEFORE INSERT ON replica_capture_parts WHEN EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='capture') BEGIN SELECT RAISE(ABORT,'ai capture fault');END;
                CREATE TRIGGER fail_ai_commit AFTER INSERT ON replica_capture_parts WHEN EXISTS(SELECT 1 FROM ai_capture_fault WHERE mode='commit') BEGIN INSERT INTO ai_capture_commit_fault VALUES(1,-1);END;").unwrap();
            crate::database::capture::configure(
                &mut db,
                &crate::database::capture::CaptureConfiguration {
                    source_id: "source".into(),
                    generation: "generation".into(),
                    epoch: "epoch".into(),
                    actor: "native".into(),
                    profile_hash: "a".repeat(64),
                    tables: [
                        "chat_session",
                        "chat_session_file_archives",
                        "resource_blobs",
                        "resource_local_files",
                    ]
                    .into_iter()
                    .map(str::to_owned)
                    .collect(),
                },
            )
            .unwrap();
        }
        store.create(CreateSession{id:"session-1".into(),scope:"main-chat".into(),domain_ref:None,title:Some("验证会话".into()),cwd:None,header:json!({"type":"session","version":3,"id":"session-1","timestamp":"2026-10-29T00:00:00Z","cwd":""})}).unwrap();
        Fixture(store)
    }
    fn captured(store: &Store) -> Vec<Vec<u8>> {
        let db = store.connection().unwrap();
        let mut batches = std::collections::BTreeMap::<i64, Vec<u8>>::new();
        let mut statement = db
            .prepare("SELECT batch_id,bytes FROM replica_capture_parts ORDER BY batch_id,part")
            .unwrap();
        for part in statement
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .unwrap()
        {
            let (id, bytes) = part.unwrap();
            batches.entry(id).or_default().extend(bytes);
        }
        batches.into_values().collect()
    }
    fn replay_catalog(store: &Store) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        for bytes in captured(store) {
            db.execute_batch("BEGIN IMMEDIATE").unwrap();
            db.apply_strm(&mut bytes.as_slice(), None::<fn(&str) -> bool>, |_, _| {
                rusqlite::session::ConflictAction::SQLITE_CHANGESET_ABORT
            })
            .unwrap();
            db.execute_batch("COMMIT").unwrap();
        }
        db
    }
    #[test]
    fn missing_pdf_owner_rejects_new_files_and_inputs_without_losing_existing_material() {
        let fixture = fixture();
        let store = &fixture.0;
        let request = || CreateSession {
            id: "pdf-session".into(),
            scope: "pdf-chat".into(),
            domain_ref: Some("7".into()),
            title: Some("保留标题".into()),
            cwd: None,
            header: json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-04T00:00:00Z","cwd":""}),
        };
        let files = store.sync_files().unwrap();
        assert!(store
            .create(request())
            .unwrap_err()
            .contains("AI_SESSION_OWNER_MISSING"));
        assert_eq!(store.sync_files().unwrap(), files);
        store
            .connection()
            .unwrap()
            .execute(
                "INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,1,1)",
                [],
            )
            .unwrap();
        let before = store.create(request()).unwrap();
        let path = store.path(&before.row).unwrap();
        let bytes = fs::read(&path).unwrap();
        store
            .connection()
            .unwrap()
            .execute("DELETE FROM pdfs WHERE id=7", [])
            .unwrap();
        assert!(store
            .assert_writable("pdf-session")
            .unwrap_err()
            .contains("AI_SESSION_OWNER_MISSING"));
        assert!(store.commit(CommitSession {session_id:"pdf-session".into(),operation_id:"rejected-pdf-input".into(),expected_revision:before.revision.clone(),entries:vec![json!({"type":"message","id":"new-input","parentId":null,"message":{"role":"user","content":"不能丢失"}})]}).unwrap_err().contains("AI_SESSION_OWNER_MISSING"));
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!store.has_pending_material().unwrap());
        let metadata = store
            .patch(
                "pdf-session",
                &before.revision,
                json!({"title":"旧资料仍可整理"}),
            )
            .unwrap();
        assert_eq!(metadata.row["title"], "旧资料仍可整理");
        assert_eq!(fs::read(path).unwrap(), bytes);
    }
    #[test]
    fn deleted_pdf_journals_archive_original_bytes_and_retry_without_resurrecting_catalog() {
        for (mode, expected) in [
            ("archive", "archive failure"),
            ("archive-commit", "FOREIGN KEY constraint failed"),
        ] {
            let fixture = fixture_with_capture(true);
            let store = &fixture.0;
            let db = store.connection().unwrap();
            db.execute_batch(
                "INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,1,1)",
            )
            .unwrap();
            let before = store.create(CreateSession{id:"pdf-session".into(),scope:"pdf-chat".into(),domain_ref:Some("7".into()),title:Some("原标题".into()),cwd:None,header:json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-04T00:00:00Z","cwd":""})}).unwrap();
            // 真实文件已经落盘，目录写失败，留下生产格式的耐久日志。
            db.execute("INSERT INTO ai_capture_fault VALUES('pdf-append')", [])
                .unwrap();
            assert!(store.commit(CommitSession {session_id:"pdf-session".into(),operation_id:"pending-pdf-input".into(),expected_revision:before.revision,entries:vec![json!({"type":"message","id":"pending-input","parentId":null,"message":{"role":"user","content":"未确认的输入"}})]}).unwrap_err().contains("pdf append failure"));
            let path = store.path(&before.row).unwrap();
            let bytes = fs::read(&path).unwrap();
            let marker = fs::read_dir(store.journal_dir())
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.extension().is_some_and(|v| v == "json"))
                .unwrap();
            let pending = fs::read(&marker).unwrap();
            let journal: Journal = serde_json::from_slice(&pending).unwrap();
            let staged = store.journal_dir().join(&journal.staged_name);
            db.execute_batch(
                "DELETE FROM ai_capture_fault;DELETE FROM chat_session WHERE id='pdf-session'",
            )
            .unwrap();
            if mode == "archive" {
                db.execute("DELETE FROM pdfs WHERE id=7", []).unwrap();
            }
            fs::write(&staged, b"damaged pending bytes").unwrap();
            assert!(store.recover().unwrap_err().contains("暂存原件与日志不符"));
            assert_eq!(fs::read(&marker).unwrap(), pending);
            assert_eq!(fs::read(&staged).unwrap(), b"damaged pending bytes");
            fs::write(&staged, &bytes).unwrap();
            db.execute("INSERT INTO ai_capture_fault VALUES(?1)", [mode])
                .unwrap();
            assert!(store.recover().unwrap_err().contains(expected));
            assert_eq!(fs::read(&marker).unwrap(), pending);
            assert_eq!(fs::read(&staged).unwrap(), bytes);
            assert_eq!(fs::read(&path).unwrap(), bytes);
            assert_eq!(
                db.query_row("SELECT count(*) FROM chat_session_file_archives", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            db.execute("DELETE FROM ai_capture_fault", []).unwrap();
            // 模拟归档已提交、清理中断；重开必须认回原回执而非再次发布旧事实。
            file_archive::archive(store, &marker, &journal, &pending).unwrap();
            let archived = captured(store);
            let (metadata, file, stage): (String,String,String) = db.query_row("SELECT metadata_blob_id,file_blob_id,staged_blob_id FROM chat_session_file_archives", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            let directory = crate::library_resources::directory(&store.root, "source");
            for (blob, original) in [(metadata, &pending), (file, &bytes), (stage, &bytes)] {
                let manifest =
                    crate::library_resources::read_manifest(&db, &format!("tau-resource:{blob}"))
                        .unwrap()
                        .unwrap();
                assert!(
                    crate::replica_resource_files::verify(&directory, &manifest, &|| Ok(()))
                        .unwrap()
                );
                assert_eq!(
                    fs::read(crate::replica_resource_files::file_path(
                        &directory, &manifest
                    ))
                    .unwrap(),
                    *original
                );
            }
            fs::remove_file(staged).unwrap();
            let reopened = Store {
                root: store.root.clone(),
                database: store.database.clone(),
            };
            reopened.recover().unwrap();
            assert_eq!(captured(store), archived);
            assert!(!reopened.has_pending_material().unwrap());
            assert!(store.row("pdf-session").is_err());
            assert_eq!(fs::read(path).unwrap(), bytes);
            assert_eq!(
                db.query_row("SELECT count(*) FROM chat_session_file_archives", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM pdfs WHERE id=7", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                i64::from(mode != "archive")
            );
            reopened.recover().unwrap();
            assert_eq!(captured(store), archived);
        }
    }
    #[test]
    fn completed_pdf_removal_holds_backup_bytes_in_the_owning_library() {
        for capture in [false, true] {
            let fixture = fixture_with_capture(capture);
            let store = &fixture.0;
            let db = store.connection().unwrap();
            db.execute(
                "INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,1,1)",
                [],
            )
            .unwrap();
            let before = store.create(CreateSession{id:"pdf-session".into(),scope:"pdf-chat".into(),domain_ref:Some("7".into()),title:Some("删除前标题".into()),cwd:None,header:json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-04T00:00:00Z","cwd":""})}).unwrap();
            let path = store.path(&before.row).unwrap();
            let bytes = fs::read(&path).unwrap();
            if capture {
                db.execute("INSERT INTO ai_capture_fault VALUES('archive-commit')", [])
                    .unwrap();
                assert!(store
                    .remove("pdf-session", &before.revision)
                    .unwrap_err()
                    .contains("FOREIGN KEY constraint failed"));
                assert!(store.has_pending_material().unwrap());
                assert_eq!(
                    db.query_row("SELECT count(*) FROM chat_session_file_archives", [], |r| r
                        .get::<_, i64>(0))
                        .unwrap(),
                    0
                );
                db.execute("DELETE FROM ai_capture_fault", []).unwrap();
                store.recover().unwrap();
            } else {
                store.remove("pdf-session", &before.revision).unwrap();
            }
            assert!(!path.exists());
            assert!(store.row("pdf-session").is_err());
            assert!(!store.has_pending_material().unwrap());
            let source: String = db
                .query_row(
                    "SELECT source_id FROM library_identity WHERE id=1",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let (record, file, metadata): (String,String,String) = db.query_row("SELECT metadata_blob_id,backup_blob_id,backup_metadata_blob_id FROM chat_session_file_archives WHERE source_session='pdf-session'", [], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            let directory = crate::library_resources::directory(&store.root, &source);
            let read = |blob: &str| {
                let manifest =
                    crate::library_resources::read_manifest(&db, &format!("tau-resource:{blob}"))
                        .unwrap()
                        .unwrap();
                assert!(
                    crate::replica_resource_files::verify(&directory, &manifest, &|| Ok(()))
                        .unwrap()
                );
                fs::read(crate::replica_resource_files::file_path(
                    &directory, &manifest,
                ))
                .unwrap()
            };
            let raw = read(&record);
            let journal: Journal = serde_json::from_slice(&raw).unwrap();
            assert!(journal.row.is_none());
            assert_eq!(
                journal.previous_row.as_ref().unwrap()["title"],
                "删除前标题"
            );
            assert_eq!(read(&file), bytes);
            let saved_metadata = read(&metadata);
            assert_eq!(
                serde_json::from_slice::<Value>(&saved_metadata).unwrap(),
                journal.previous_row.unwrap()
            );
            let backup = store
                .root
                .join("backup/ai-sessions")
                .join(format!("{}-{}", journal.staged_name, journal.file_name));
            assert_eq!(fs::read(&backup).unwrap(), bytes);
            assert_eq!(
                fs::read(backup.with_file_name(format!(
                    "{}.metadata.json",
                    backup.file_name().unwrap().to_str().unwrap()
                )))
                .unwrap(),
                saved_metadata
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM pdfs WHERE id=7", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
            let queue = captured(store);
            store.recover().unwrap();
            assert_eq!(captured(store), queue);
        }
    }
    #[test]
    fn unidentified_old_replica_material_blocks_pdf_removal_before_files_change() {
        let fixture = fixture();
        let store = &fixture.0;
        let db = store.connection().unwrap();
        db.execute(
            "INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,1,1)",
            [],
        )
        .unwrap();
        let before = store.create(CreateSession{id:"pdf-session".into(),scope:"pdf-chat".into(),domain_ref:Some("7".into()),title:Some("原目录".into()),cwd:None,header:json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-04T00:00:00Z","cwd":""})}).unwrap();
        let path = store.path(&before.row).unwrap();
        let bytes = fs::read(&path).unwrap();
        db.execute_batch("CREATE TABLE replica_old_queue(payload BLOB);INSERT INTO replica_old_queue VALUES(x'00FF80')").unwrap();
        assert!(store
            .remove("pdf-session", &before.revision)
            .unwrap_err()
            .contains("RESOURCE_MIGRATION_REQUIRED"));
        assert_eq!(fs::read(path).unwrap(), bytes);
        assert_eq!(store.row("pdf-session").unwrap(), before.row);
        assert_eq!(
            db.query_row("SELECT payload FROM replica_old_queue", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0, 255, 128]
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM library_identity", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(!store.root.join("backup/ai-sessions").exists());
        assert!(!store.has_pending_material().unwrap());
    }
    #[test]
    fn first_pdf_creation_journal_does_not_resurrect_a_missing_catalog() {
        // 首次创建没有旧文件摘要，不能据此认定目录从未提交或从未被删除。
        for state in ["uncommitted", "deleted", "live"] {
            let fixture = fixture_with_capture(true);
            let store = &fixture.0;
            let db = store.connection().unwrap();
            db.execute_batch("INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,1,1);INSERT INTO ai_capture_fault VALUES('pdf-create')").unwrap();
            assert!(store.create(CreateSession{id:"pdf-session".into(),scope:"pdf-chat".into(),domain_ref:Some("7".into()),title:Some("首次输入的标题".into()),cwd:None,header:json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-04T00:00:00Z","cwd":""})}).unwrap_err().contains("pdf create failure"));
            let marker = fs::read_dir(store.journal_dir())
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.extension().is_some_and(|v| v == "json"))
                .unwrap();
            let raw = fs::read(&marker).unwrap();
            let journal: Journal = serde_json::from_slice(&raw).unwrap();
            assert!(journal.expected_hash.is_none());
            let target = store.directory().unwrap().join(&journal.file_name);
            let bytes = fs::read(&target).unwrap();
            db.execute("DELETE FROM ai_capture_fault", []).unwrap();
            if state != "uncommitted" {
                store
                    .save_row(journal.row.as_ref().unwrap(), false)
                    .unwrap();
                if state == "deleted" {
                    db.execute("DELETE FROM chat_session WHERE id='pdf-session'", [])
                        .unwrap();
                } else {
                    db.execute("UPDATE chat_session SET title='并发改名',title_dirty=1 WHERE id='pdf-session'", []).unwrap();
                }
            }
            let queued = captured(store);
            store.recover().unwrap();
            assert_eq!(fs::read(&target).unwrap(), bytes);
            assert!(!store.has_pending_material().unwrap());
            if state == "live" {
                assert_eq!(store.row("pdf-session").unwrap()["title"], "并发改名");
                assert_eq!(captured(store), queued);
            } else {
                assert!(store.row("pdf-session").is_err());
                let (metadata, file): (String, String) = db
                    .query_row(
                        "SELECT metadata_blob_id,file_blob_id FROM chat_session_file_archives",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap();
                let directory = crate::library_resources::directory(&store.root, "source");
                for (blob, original) in [(metadata, &raw), (file, &bytes)] {
                    let manifest = crate::library_resources::read_manifest(
                        &db,
                        &format!("tau-resource:{blob}"),
                    )
                    .unwrap()
                    .unwrap();
                    assert_eq!(
                        fs::read(crate::replica_resource_files::file_path(
                            &directory, &manifest
                        ))
                        .unwrap(),
                        *original
                    );
                }
                let archived = captured(store);
                assert_eq!(&archived[..queued.len()], queued.as_slice());
                store.recover().unwrap();
                assert_eq!(captured(store), archived);
            }
            assert_eq!(
                db.query_row("SELECT count(*) FROM pdfs WHERE id=7", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                1
            );
        }
    }
    #[test]
    fn deleted_pdf_pending_removal_preserves_backup_metadata_and_original_file() {
        let fixture = fixture_with_capture(true);
        let store = &fixture.0;
        let db = store.connection().unwrap();
        db.execute(
            "INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,1,1)",
            [],
        )
        .unwrap();
        let before = store.create(CreateSession{id:"pdf-session".into(),scope:"pdf-chat".into(),domain_ref:Some("7".into()),title:Some("删除前标题".into()),cwd:None,header:json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-04T00:00:00Z","cwd":""})}).unwrap();
        let bytes = fs::read(store.path(&before.row).unwrap()).unwrap();
        db.execute("INSERT INTO ai_capture_fault VALUES('pdf-delete')", [])
            .unwrap();
        assert!(store
            .remove("pdf-session", &before.revision)
            .unwrap_err()
            .contains("pdf delete failure"));
        let marker = fs::read_dir(store.journal_dir())
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.extension().is_some_and(|v| v == "json"))
            .unwrap();
        let raw = fs::read(&marker).unwrap();
        let journal: Journal = serde_json::from_slice(&raw).unwrap();
        let backup = store
            .root
            .join("backup/ai-sessions")
            .join(format!("{}-{}", journal.staged_name, journal.file_name));
        let metadata = backup.with_file_name(format!(
            "{}.metadata.json",
            backup.file_name().unwrap().to_str().unwrap()
        ));
        let metadata_bytes = fs::read(&metadata).unwrap();
        db.execute_batch("DELETE FROM ai_capture_fault;DELETE FROM pdfs WHERE id=7;DELETE FROM chat_session WHERE id='pdf-session'").unwrap();
        let mut older: Value = serde_json::from_slice(&raw).unwrap();
        older.as_object_mut().unwrap().remove("previousRow");
        let older_bytes = serde_json::to_vec(&older).unwrap();
        fs::write(&marker, &older_bytes).unwrap();
        assert!(store.recover().unwrap_err().contains("缺少拥有者元数据"));
        assert_eq!(fs::read(&marker).unwrap(), older_bytes);
        assert_eq!(fs::read(&backup).unwrap(), bytes);
        fs::write(&marker, &raw).unwrap();
        store.recover().unwrap();
        let (record, file, saved_metadata): (String,String,String) = db.query_row("SELECT metadata_blob_id,backup_blob_id,backup_metadata_blob_id FROM chat_session_file_archives", [], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        let directory = crate::library_resources::directory(&store.root, "source");
        for (blob, original) in [
            (record, &raw),
            (file, &bytes),
            (saved_metadata, &metadata_bytes),
        ] {
            let manifest =
                crate::library_resources::read_manifest(&db, &format!("tau-resource:{blob}"))
                    .unwrap()
                    .unwrap();
            assert_eq!(
                fs::read(crate::replica_resource_files::file_path(
                    &directory, &manifest
                ))
                .unwrap(),
                *original
            );
        }
        assert_eq!(fs::read(backup).unwrap(), bytes);
        assert_eq!(fs::read(metadata).unwrap(), metadata_bytes);
        assert!(!store.has_pending_material().unwrap());
        assert!(store.row("pdf-session").is_err());
    }
    #[test]
    fn real_sqlite_session_cas_idempotency_and_branch_count() {
        let fixture = fixture_with_capture(true);
        let store = &fixture.0;
        assert_eq!(captured(store).len(), 1);
        let first = store.info("session-1").unwrap();
        let user = json!({"type":"message","id":"user-1","parentId":null,"timestamp":"2026-10-29T00:00:00Z","message":{"role":"user","content":[{"type":"text","text":"中文问题"}]}});
        let request = || CommitSession {
            session_id: "session-1".into(),
            operation_id: "run-1:user-1".into(),
            expected_revision: first.revision.clone(),
            entries: vec![user.clone()],
        };
        let second = store.commit(request()).unwrap();
        assert_eq!(second.row["messageCount"], 1);
        let after_commit = captured(store);
        assert_eq!(after_commit.len(), 2);
        assert_eq!(store.commit(request()).unwrap().revision, second.revision);
        assert_eq!(captured(store), after_commit);
        assert!(store
            .commit(CommitSession {
                session_id: "session-1".into(),
                operation_id: "bad".into(),
                expected_revision: first.revision,
                entries: vec![
                    json!({"type":"custom","customType":"bad","id":"bad-1","parentId":"user-1"})
                ]
            })
            .unwrap_err()
            .contains("REVISION_CONFLICT"));
        let omit = json!({"type":"context_edit","id":"omit-1","parentId":"user-1","targetId":"user-1","replacement":null,"timestamp":"2026-10-29T00:00:01Z"});
        let third = store
            .commit(CommitSession {
                session_id: "session-1".into(),
                operation_id: "operation-2".into(),
                expected_revision: second.revision,
                entries: vec![omit],
            })
            .unwrap();
        assert_eq!(third.row["messageCount"], 0);
        let chunk = store.read("session-1", 0).unwrap();
        assert!(chunk.eof);
        let decoded = crate::plugin_files::decode_chunk(&chunk.data).unwrap();
        assert!(String::from_utf8(decoded).unwrap().contains("中文问题"));
        assert!(store
            .patch("session-1", "old", json!({"title":"不应修改"}))
            .is_err());
        store
            .patch(
                "session-1",
                &third.revision,
                json!({"title":"保留分支","archived":true}),
            )
            .unwrap();
        let target = replay_catalog(store);
        let row = target
            .query_row(
                "SELECT title,archived,message_count FROM chat_session WHERE id='session-1'",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row, ("保留分支".into(), 1, 0));
        assert_eq!(store.sync_files().unwrap().len(), 1);
    }
    #[test]
    fn recovery_finishes_catalog_write_after_file_was_committed() {
        let fixture = fixture_with_capture(true);
        let store = &fixture.0;
        let before = store.info("session-1").unwrap();
        let target = store.path(&before.row).unwrap();
        let directory = store.journal_dir();
        fs::create_dir_all(&directory).unwrap();
        let stage = directory.join("recover-stage");
        fs::copy(&target, &stage).unwrap();
        let message = json!({"type":"message","id":"recover-user","parentId":null,"timestamp":"2026-10-29T00:00:00Z","message":{"role":"user","content":"待恢复"}});
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&stage)
            .unwrap();
        writeln!(file, "{message}").unwrap();
        file.sync_all().unwrap();
        let mut row = before.row;
        row["messageCount"] = json!(1);
        let journal = Journal {
            session_id: "session-1".into(),
            file_name: row["sessionFile"].as_str().unwrap().into(),
            staged_name: "recover-stage".into(),
            row: Some(row),
            expected_hash: Some(file_hash(&target).unwrap()),
            after_hash: Some(file_hash(&stage).unwrap()),
            previous_row: None,
        };
        serde_json::to_writer(
            File::create(directory.join("recover.json")).unwrap(),
            &journal,
        )
        .unwrap();
        fs::rename(&stage, &target).unwrap();
        assert_eq!(store.row("session-1").unwrap()["messageCount"], 0);
        store
            .connection()
            .unwrap()
            .execute(
                "UPDATE chat_session SET title='远端改名',title_dirty=1 WHERE id='session-1'",
                [],
            )
            .unwrap();
        let before_recovery = captured(store);
        store.recover().unwrap();
        assert_eq!(store.row("session-1").unwrap()["title"], "远端改名");
        assert_eq!(store.row("session-1").unwrap()["messageCount"], 1);
        let recovered = captured(store);
        assert_eq!(recovered.len(), before_recovery.len() + 1);
        assert_eq!(
            &recovered[..before_recovery.len()],
            before_recovery.as_slice()
        );
        store.recover().unwrap();
        assert_eq!(captured(store), recovered);
        assert_eq!(entries(&target).unwrap().len(), 2);
    }
    #[test]
    fn failed_capture_or_commit_keeps_file_journal_and_retries_without_duplicate_catalog_events() {
        // 文件已落位而目录事务失败时，原日志必须能补齐捕获，不能只恢复目录裸写。
        for (mode, expected) in [
            ("capture", "ai capture fault"),
            ("commit", "FOREIGN KEY constraint failed"),
        ] {
            let fixture = fixture_with_capture(true);
            let store = &fixture.0;
            let first = store.info("session-1").unwrap();
            let target = store.path(&first.row).unwrap();
            let original = fs::read(&target).unwrap();
            let queue = captured(store);
            store
                .connection()
                .unwrap()
                .execute("INSERT INTO ai_capture_fault VALUES(?1)", [mode])
                .unwrap();
            let message = json!({"type":"message","id":"retry-user","parentId":null,"timestamp":"2026-10-29T00:00:00Z","message":{"role":"user","content":"保留原输入"}});
            let request = || CommitSession {
                session_id: "session-1".into(),
                operation_id: "retry-operation".into(),
                expected_revision: first.revision.clone(),
                entries: vec![message.clone()],
            };
            assert!(store.commit(request()).unwrap_err().contains(expected));
            assert_eq!(store.row("session-1").unwrap(), first.row);
            assert_eq!(captured(store), queue);
            let committed_file = fs::read(&target).unwrap();
            assert!(committed_file.starts_with(&original));
            assert_eq!(entries(&target).unwrap()[1], message);
            assert!(fs::read_dir(store.journal_dir()).unwrap().any(|entry| entry
                .unwrap()
                .path()
                .extension()
                .is_some_and(|ext| ext == "json")));
            store
                .connection()
                .unwrap()
                .execute("DELETE FROM ai_capture_fault", [])
                .unwrap();
            store.recover().unwrap();
            assert_eq!(store.row("session-1").unwrap()["messageCount"], 1);
            let recovered = captured(store);
            assert_eq!(recovered.len(), queue.len() + 1);
            let revision = store.info("session-1").unwrap().revision;
            store.recover().unwrap();
            assert_eq!(store.commit(request()).unwrap().revision, revision);
            assert_eq!(captured(store), recovered);
            assert_eq!(fs::read(&target).unwrap(), committed_file);
            assert!(fs::read_dir(store.journal_dir()).unwrap().next().is_none());
        }
    }
    #[test]
    fn missing_files_do_not_become_empty_sync_manifests_and_delete_is_backed_up() {
        let fixture = fixture_with_capture(true);
        let store = &fixture.0;
        let info = store.info("session-1").unwrap();
        let target = store.path(&info.row).unwrap();
        fs::rename(&target, target.with_extension("saved")).unwrap();
        assert!(store.sync_files().unwrap_err().contains("FILE_MISSING"));
        fs::rename(target.with_extension("saved"), &target).unwrap();
        store.remove("session-1", &info.revision).unwrap();
        assert!(store.row("session-1").is_err());
        let target_catalog = replay_catalog(store);
        assert_eq!(
            target_catalog
                .query_row("SELECT count(*) FROM chat_session", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            fs::read_dir(store.root.join("backup/ai-sessions"))
                .unwrap()
                .count(),
            2
        );
        assert!(safe_id("../escape").is_err());
        assert!(safe_file("../file.jsonl").is_err());
        assert_ne!(
            session_dir(&store.root, "data.db").unwrap(),
            session_dir(&store.root, "data.db.db").unwrap()
        );
        assert!(session_dir(&store.root, ".db").is_err());
    }
    #[test]
    fn unchanged_digest_uses_cache_without_reading_file_body() {
        let fixture = fixture();
        let path = fixture.0.root.join("cached.jsonl");
        fs::write(&path, b"unchanged-body").unwrap();
        let expected = file_hash(&path).unwrap();
        let actual = file_hash_with(&path, |_| panic!("缓存命中时不得读取文件正文")).unwrap();
        assert_eq!(actual, expected);
    }
    #[test]
    fn same_length_rewrite_invalidates_digest_even_if_mtime_is_restored() {
        let fixture = fixture();
        let path = fixture.0.root.join("rewritten.jsonl");
        fs::write(&path, b"before").unwrap();
        #[cfg(unix)]
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let before = file_hash(&path).unwrap();
        fs::write(&path, b"after!").unwrap();
        #[cfg(unix)]
        File::open(&path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(modified))
            .unwrap();
        let after = file_hash(&path).unwrap();
        assert_ne!(after, before);
        assert_eq!(after, format!("{:x}", Sha256::digest(b"after!")));
    }
    #[test]
    fn atomic_replacement_deletion_and_restore_do_not_reuse_stale_digest() {
        let fixture = fixture();
        let path = fixture.0.root.join("replaced.jsonl");
        let backup = fixture.0.root.join("original.backup");
        let incoming = fixture.0.root.join("incoming.file");
        fs::write(&path, b"before").unwrap();
        #[cfg(unix)]
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let before = file_hash(&path).unwrap();
        fs::write(&incoming, b"after!").unwrap();
        #[cfg(unix)]
        File::open(&incoming)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(modified))
            .unwrap();
        fs::rename(&path, &backup).unwrap();
        fs::rename(&incoming, &path).unwrap();
        assert_eq!(
            file_hash(&path).unwrap(),
            format!("{:x}", Sha256::digest(b"after!"))
        );
        fs::remove_file(&path).unwrap();
        assert!(file_hash(&path).is_err());
        fs::rename(&backup, &path).unwrap();
        assert_eq!(file_hash(&path).unwrap(), before);
    }
    #[test]
    fn mutation_during_hash_is_detected_before_caching() {
        use std::cell::Cell;
        let fixture = fixture();
        let path = fixture.0.root.join("changing.jsonl");
        fs::write(&path, b"before").unwrap();
        let reads = Cell::new(0);
        let actual = file_hash_with(&path, |file| {
            let hash = hash_reader(file)?;
            reads.set(reads.get() + 1);
            if reads.get() == 1 {
                fs::write(&path, b"after!").unwrap();
            }
            Ok(hash)
        })
        .unwrap();
        assert_eq!(reads.get(), 2);
        assert_eq!(actual, format!("{:x}", Sha256::digest(b"after!")));
        assert_eq!(
            file_hash_with(&path, |_| panic!("不应缓存变化前的摘要")).unwrap(),
            actual
        );
    }
    #[test]
    fn digest_cache_is_bounded_and_retains_recently_used_entries() {
        let fixture = fixture();
        let fingerprint =
            FileFingerprint::of(&fs::metadata(fixture.0.root.join("data.db")).unwrap()).unwrap();
        let mut cache = HashCache::default();
        // 整轮扫描曾在超过 128 个会话时逐项驱逐下一轮需要的摘要。
        for index in 0..1000 {
            cache.insert(
                Path::new(&format!("sessions/{index}.jsonl")),
                fingerprint.clone(),
                index.to_string(),
            );
        }
        for index in 0..1000 {
            assert_eq!(
                cache.get(Path::new(&format!("sessions/{index}.jsonl")), &fingerprint),
                Some(index.to_string())
            );
        }
        let hot = Path::new("sessions/0.jsonl");
        let before = cache.bytes;
        cache.insert(hot, fingerprint.clone(), "0".into());
        assert_eq!(cache.bytes, before);
        let large = "x".repeat(HASH_CACHE_BYTES / 2);
        cache.insert(Path::new("older"), fingerprint.clone(), large.clone());
        assert_eq!(cache.get(hot, &fingerprint).as_deref(), Some("0"));
        cache.insert(Path::new("recent"), fingerprint.clone(), large);
        assert!(cache.bytes <= HASH_CACHE_BYTES);
        assert!(cache.get(Path::new("older"), &fingerprint).is_none());
        assert_eq!(cache.get(hot, &fingerprint).as_deref(), Some("0"));
        assert_eq!(cache.entries.len(), cache.order.len());
    }
}
