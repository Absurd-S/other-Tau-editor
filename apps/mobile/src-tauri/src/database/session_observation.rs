use super::{guard_scope, SessionRequest, MISSING_RECORD_RESOURCE, PAGE};
use crate::ai::store::{FileFingerprint, Store};
use rusqlite::{types::ValueRef, Connection, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Budget {
    rows: usize,
    bytes: usize,
    files: usize,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            rows: 32768,
            bytes: 16 * 1024 * 1024,
            files: 4096,
        }
    }
}
fn field(hash: &mut Sha256, budget: &mut Budget, bytes: &[u8]) -> bool {
    if bytes.len() > budget.bytes {
        return false;
    }
    budget.bytes -= bytes.len();
    hash.update((bytes.len() as u64).to_be_bytes());
    hash.update(bytes);
    true
}
fn cell(hash: &mut Sha256, budget: &mut Budget, value: ValueRef<'_>) -> bool {
    match value {
        ValueRef::Null => field(hash, budget, b"null"),
        ValueRef::Integer(value) => {
            field(hash, budget, b"integer") && field(hash, budget, &value.to_be_bytes())
        }
        ValueRef::Real(value) => {
            field(hash, budget, b"real") && field(hash, budget, &value.to_bits().to_be_bytes())
        }
        ValueRef::Text(value) => field(hash, budget, b"text") && field(hash, budget, value),
        ValueRef::Blob(value) => field(hash, budget, b"blob") && field(hash, budget, value),
    }
}
fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/** 先只读取长度元数据；大行或大集合回到原分页，不为摘要整行申请无界内存。 */
fn table_rows(
    db: &Connection,
    table: &str,
    key: &str,
    hash: &mut Sha256,
    budget: &mut Budget,
) -> Result<bool, String> {
    let name = table;
    let table = quoted(name);
    hash.update(b"table");
    if !field(hash, budget, name.as_bytes()) {
        return Ok(false);
    }
    let description = db
        .prepare(&format!("SELECT * FROM {table} LIMIT 0"))
        .map_err(|e| e.to_string())?;
    if description.column_count() > 256 {
        return Ok(false);
    }
    let mut columns = Vec::new();
    for name in description.column_names() {
        if !field(hash, budget, name.as_bytes()) {
            return Ok(false);
        }
        columns.push(quoted(name));
    }
    drop(description);
    let definition: Vec<u8> = db
        .query_row(
            "SELECT CAST(sql AS BLOB) FROM sqlite_schema WHERE type='table' AND name=?1",
            [name],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !field(hash, budget, &definition) {
        return Ok(false);
    }
    let size = columns.iter().map(|name| format!("CASE typeof({name}) WHEN 'null' THEN 0 WHEN 'integer' THEN 8 WHEN 'real' THEN 8 ELSE octet_length({name}) END")).collect::<Vec<_>>().join("+");
    let limit = (budget.rows + 1) as i64;
    let (rows, bytes): (i64, i64) = db.query_row(&format!("SELECT count(*),COALESCE(sum(bytes),0) FROM(SELECT {size} AS bytes FROM {table} ORDER BY {} LIMIT ?1)", quoted(key)), [limit], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|e| e.to_string())?;
    if rows < 0
        || bytes < 0
        || rows as u64 > budget.rows as u64
        || bytes as u64 > budget.bytes as u64
    {
        return Ok(false);
    }
    if !field(hash, budget, &(rows as u64).to_be_bytes()) {
        return Ok(false);
    }
    let values = columns.iter().map(|name| format!("typeof({name}),CASE WHEN typeof({name}) IN('text','blob') THEN CAST({name} AS BLOB) ELSE {name} END")).collect::<Vec<_>>().join(",");
    let mut statement = db
        .prepare(&format!(
            "SELECT {values} FROM {table} ORDER BY {} LIMIT ?1",
            quoted(key)
        ))
        .map_err(|e| e.to_string())?;
    let mut cursor = statement.query([limit]).map_err(|e| e.to_string())?;
    while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
        if budget.rows == 0 {
            return Ok(false);
        }
        budget.rows -= 1;
        hash.update(b"row");
        for index in 0..columns.len() * 2 {
            if !cell(hash, budget, row.get_ref(index).map_err(|e| e.to_string())?) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
fn view_rows(
    db: &Connection,
    sql: &str,
    hash: &mut Sha256,
    budget: &mut Budget,
) -> Result<bool, String> {
    hash.update(b"view");
    if !field(hash, budget, sql.as_bytes()) {
        return Ok(false);
    }
    let mut statement = db.prepare(sql).map_err(|e| e.to_string())?;
    let columns = statement.column_count();
    let mut rows = statement.query(rusqlite::named_params!{":after": Option::<String>::None, ":history": true, ":limit": 32769}).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        if budget.rows == 0 {
            return Ok(false);
        }
        budget.rows -= 1;
        hash.update(b"row");
        for index in 0..columns {
            if !cell(hash, budget, row.get_ref(index).map_err(|e| e.to_string())?) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
fn pending(root: &Path, request: &SessionRequest) -> Result<bool, String> {
    Store {
        root: root.into(),
        database: request.scope.database.clone(),
    }
    .has_pending_material()
}
pub(super) fn observe(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
) -> Result<Option<String>, String> {
    if !cfg!(unix) {
        return Ok(None);
    }
    observe_with_budget(db, root, request, Budget::default())
}
#[derive(Clone, Copy)]
struct DatabaseProof {
    key: [u8; 32],
    limit: Budget,
    remaining: Budget,
    digest: Option<[u8; 32]>,
}

// 只复用同一连接和已提交水位的 SQL 部分，日志和文件指纹每次独立检查。
static PROOFS: std::sync::Mutex<std::collections::VecDeque<DatabaseProof>> =
    std::sync::Mutex::new(std::collections::VecDeque::new());

fn observe_rows(
    tx: &Transaction<'_>,
    before: &str,
    mut hash: Sha256,
    mut budget: Budget,
) -> Result<DatabaseProof, String> {
    let temp: i64 = tx
        .query_row("PRAGMA temp.schema_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let mut identity = hash.clone();
    identity.update(before.as_bytes());
    identity.update(temp.to_le_bytes());
    let key: [u8; 32] = identity.finalize().into();
    if let Ok(proofs) = PROOFS.lock() {
        if let Some(proof) = proofs
            .iter()
            .find(|proof| proof.key == key && proof.limit == budget)
        {
            return Ok(*proof);
        }
    }
    let limit = budget;
    // 超限只复用「仍需分页」这个结论，不签发不完整的见证。
    let exhausted = DatabaseProof {
        key,
        limit,
        remaining: budget,
        digest: None,
    };
    for table in ["chat_session", "chat_session_records"] {
        if !table_rows(tx, table, "id", &mut hash, &mut budget)? {
            return Ok(exhausted);
        }
    }
    if !view_rows(tx, PAGE, &mut hash, &mut budget)? {
        return Ok(exhausted);
    }
    // 就绪条件与实际投影共用同一谓词；无关资源或本机路径改名不重复巡视。
    let missing = format!("WITH sources AS({PAGE}) SELECT DISTINCT CAST(r.session_id AS BLOB) FROM sources s CROSS JOIN chat_session_records r ON r.session_id=CAST(s.id AS TEXT) WHERE {MISSING_RECORD_RESOURCE} ORDER BY r.session_id");
    if !view_rows(tx, &missing, &mut hash, &mut budget)? {
        return Ok(exhausted);
    }
    Ok(DatabaseProof {
        key,
        limit,
        remaining: budget,
        digest: Some(hash.finalize().into()),
    })
}

fn observe_with_budget(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    mut budget: Budget,
) -> Result<Option<String>, String> {
    let before = super::super::replica_commit::token(db)?;
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    guard_scope(&tx, request)?;
    if pending(root, request)? {
        return Ok(None);
    }
    let mut hash = Sha256::new();
    let encoding: String = tx
        .pragma_query_value(None, "encoding", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    for value in [
        request.source.as_bytes(),
        request.scope.database.as_bytes(),
        request.scope.generation.as_bytes(),
        encoding.as_bytes(),
    ] {
        if !field(&mut hash, &mut budget, value) {
            return Ok(None);
        }
    }
    let proof = observe_rows(&tx, &before, hash, budget)?;
    tx.commit().map_err(|e| e.to_string())?;
    if before != super::super::replica_commit::token(db)? {
        return Ok(None);
    }
    if let Ok(mut proofs) = PROOFS.lock() {
        proofs.retain(|item| item.key != proof.key);
        proofs.push_back(proof);
        if proofs.len() > 8 {
            proofs.pop_front();
        }
    }
    let Some(digest) = proof.digest else {
        return Ok(None);
    };
    let mut hash = Sha256::new_with_prefix(digest);
    budget = proof.remaining;
    let directory = crate::ai::store::session_dir(root, &request.scope.database)?;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => Some(entries),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.to_string()),
    };
    if !field(
        &mut hash,
        &mut budget,
        if entries.is_some() {
            b"present"
        } else {
            b"missing"
        },
    ) {
        return Ok(None);
    }
    if let Some(entries) = entries {
        let mut files = Vec::new();
        for entry in entries {
            if files.len() >= budget.files {
                return Ok(None);
            }
            let entry = entry.map_err(|e| e.to_string())?;
            files.push((entry.file_name(), entry.path()));
        }
        files.sort_by(|left, right| left.0.cmp(&right.0));
        hash.update(b"files");
        if !field(&mut hash, &mut budget, &(files.len() as u64).to_be_bytes()) {
            return Ok(None);
        }
        for (name, path) in files {
            let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Ok(None);
            }
            let fingerprint = FileFingerprint::of(&metadata)?;
            let Ok(bytes) = serde_json::to_vec(&fingerprint) else {
                return Ok(None);
            };
            if !field(&mut hash, &mut budget, name.as_encoded_bytes())
                || !field(&mut hash, &mut budget, &bytes)
            {
                return Ok(None);
            }
        }
    }
    if before != super::super::replica_commit::token(db)? || pending(root, request)? {
        return Ok(None);
    }
    Ok(Some(format!("{:x}", hash.finalize())))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::database::capture::{self, CaptureConfiguration};
    use serde_json::json;

    struct Directory(std::path::PathBuf);
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> (Connection, Directory, SessionRequest) {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);INSERT INTO chat_session(id,scope,session_file,cwd,title,create_time,update_time)VALUES('observed','main-chat','observed.jsonl','','title',1,1)").unwrap();
        let configuration = CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec![
                "chat_session".into(),
                "chat_session_records".into(),
                "resource_blobs".into(),
                "resource_local_files".into(),
            ],
        };
        capture::configure(&mut db, &configuration).unwrap();
        let root =
            std::env::temp_dir().join(format!("tau-session-observation-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("sessions/library")).unwrap();
        fs::write(root.join("sessions/library/observed.jsonl"),b"{\"type\":\"session\",\"version\":3,\"id\":\"observed\",\"timestamp\":\"2026-12-10T00:00:00Z\",\"cwd\":\"\"}\n").unwrap();
        let request = serde_json::from_value(json!({"scope":{"database":"library","generation":"generation"},"source":"source","capture":configuration,"request":{"action":"observe"}})).unwrap();
        (db, Directory(root), request)
    }
    #[test]
    #[ignore = "isolated SQLite instruction benchmark"]
    fn idle_observation_does_not_read_the_session_history_again() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let mut work = Vec::new();
        for count in [16, 128, 512] {
            let (mut db, root, request) = fixture();
            db.execute(
                "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?1)
                 INSERT INTO chat_session_records SELECT 'r'||i,'observed',json_object('kind','entry','line','item'||i) FROM ids",
                [count]
            ).unwrap();
            let steps = Arc::new(AtomicUsize::new(0));
            let counter = Arc::clone(&steps);
            db.progress_handler(
                1,
                Some(move || {
                    counter.fetch_add(1, Ordering::Relaxed);
                    false
                }),
            )
            .unwrap();
            let cold = observe(&db, &root.0, &request).unwrap().unwrap();
            let first = steps.swap(0, Ordering::Relaxed);
            assert_eq!(observe(&db, &root.0, &request).unwrap(), Some(cold.clone()));
            let second = steps.swap(0, Ordering::Relaxed);
            let record = |db: &Connection| {
                let tx = db.unchecked_transaction().unwrap();
                let token = super::super::records_token(&tx).unwrap();
                let result = super::super::record_state(&tx, &token, "observed").unwrap();
                tx.commit().unwrap();
                result
            };
            let previous = record(&db);
            let initial = steps.swap(0, Ordering::Relaxed);
            assert_eq!(record(&db), previous);
            let reused = steps.swap(0, Ordering::Relaxed);
            assert!(initial > reused);
            db.progress_handler(0, None::<fn() -> bool>).unwrap();
            db.execute("UPDATE chat_session_records SET material=json_object('kind','entry','line','changed') WHERE id='r1'",[]).unwrap();
            assert_ne!(record(&db).0, previous.0);
            assert_ne!(observe(&db, &root.0, &request).unwrap(), Some(cold));
            work.push((first, second));
        }
        eprintln!("session cold/idle: {work:?}");
        assert!(work[2].0 > work[0].0 * 4);
        assert!(work[0].1 > 0 && work[2].1 <= work[0].1 * 2);
    }

    #[test]
    fn witness_rechecks_typed_rows_file_replacement_readiness_journals_and_source() {
        let (db, root, request) = fixture();
        let stamp = crate::database::replica_commit::token(&db).unwrap();
        let first = observe(&db, &root.0, &request).unwrap();
        assert!(first.is_some());
        assert_eq!(observe(&db, &root.0, &request).unwrap(), first);
        assert_eq!(crate::database::replica_commit::token(&db).unwrap(), stamp);
        db.execute("UPDATE chat_session SET title=CAST(title AS BLOB)", [])
            .unwrap();
        assert_ne!(observe(&db, &root.0, &request).unwrap(), first);
        db.execute("UPDATE chat_session SET title=CAST(title AS TEXT)", [])
            .unwrap();
        assert_eq!(observe(&db, &root.0, &request).unwrap(), first);
        let id = "a".repeat(64);
        db.execute(
            "INSERT INTO chat_session_records VALUES('record','observed',?1)",
            [json!({"kind":"entry","line":{"blob":format!("tau-resource:{id}")}}).to_string()],
        )
        .unwrap();
        let missing = observe(&db, &root.0, &request).unwrap();
        db.execute(
            "INSERT INTO resource_blobs VALUES(?1,?2)",
            [&id, &json!({"rootHash":id}).to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO resource_local_files VALUES(?1,'old-container')",
            [&id],
        )
        .unwrap();
        let ready = observe(&db, &root.0, &request).unwrap();
        assert_ne!(ready, missing);
        db.execute(
            "UPDATE resource_local_files SET file_path='new-container'",
            [],
        )
        .unwrap();
        assert_eq!(observe(&db, &root.0, &request).unwrap(), ready);
        let unrelated = "b".repeat(64);
        db.execute(
            "INSERT INTO resource_blobs VALUES(?1,?2)",
            [&unrelated, &json!({"rootHash":unrelated}).to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO resource_local_files VALUES(?1,'unrelated')",
            [&unrelated],
        )
        .unwrap();
        assert_eq!(observe(&db, &root.0, &request).unwrap(), ready);
        let path = root.0.join("sessions/library/observed.jsonl");
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let bytes = fs::read(&path).unwrap();
        let mut replacement = bytes.clone();
        replacement[0] = b'[';
        fs::write(&path, replacement).unwrap();
        fs::File::open(&path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(modified))
            .unwrap();
        assert_ne!(observe(&db, &root.0, &request).unwrap(), ready);
        let journal = root.0.join("ai-journals/library");
        fs::create_dir_all(&journal).unwrap();
        fs::write(journal.join("retained.json"), b"retained material").unwrap();
        assert_eq!(observe(&db, &root.0, &request).unwrap(), None);
        assert_eq!(
            fs::read(journal.join("retained.json")).unwrap(),
            b"retained material"
        );
        db.execute(
            "UPDATE schema_meta SET value='replaced' WHERE key='local_generation'",
            [],
        )
        .unwrap();
        assert!(observe(&db, &root.0, &request)
            .unwrap_err()
            .contains("DATABASE_REPLACED"));
    }
    #[test]
    fn resource_reply_rejects_other_connection_commit_after_scope_validation() {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        for part in [None, Some(0)] {
            let (original, root, mut request) = fixture();
            let file = root.0.join("scoped-read.db");
            let (_, bytes) = crate::database::replica_commit::snapshot(&original).unwrap();
            fs::write(&file, bytes).unwrap();
            let mut db = Connection::open(&file).unwrap();
            db.pragma_update(None, "journal_mode", "WAL").unwrap();
            capture::configure(&mut db, request.capture.as_ref().unwrap()).unwrap();
            let committed = Arc::new(AtomicBool::new(false));
            let changed = committed.clone();
            db.authorizer(Some(move |context: AuthContext<'_>| {
                if matches!(
                    context.action,
                    AuthAction::Read {
                        table_name: "resource_blobs",
                        column_name: "manifest",
                        ..
                    }
                ) && !changed.swap(true, Ordering::SeqCst)
                {
                    let writer = Connection::open(&file).unwrap();
                    writer
                        .execute(
                            "UPDATE schema_meta SET value='replaced' WHERE key='local_generation'",
                            [],
                        )
                        .unwrap();
                }
                Authorization::Allow
            }))
            .unwrap();
            let reference = format!("tau-resource:{}", "a".repeat(64));
            request.request = super::super::Action::Resource { reference, part };
            let error = super::super::prepare(&db, &root.0, &request).unwrap_err();
            assert!(committed.load(Ordering::SeqCst));
            assert!(error.starts_with("REPLICA_READ_STALE:"), "{error}");
            db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
                .unwrap();
            let generation: String = db
                .query_row(
                    "SELECT value FROM schema_meta WHERE key='local_generation'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(generation, "replaced");
            assert!(db.is_autocommit());
        }
    }
    #[test]
    fn inline_lines_and_unfetched_attachments_do_not_block_projection() {
        let (db, root, mut request) = fixture();
        let line = json!({"type":"message","id":"entry"}).to_string();
        let reference = format!("tau-resource:{}", "b".repeat(64));
        db.execute(
            "INSERT INTO chat_session_records VALUES('record','observed',?1)",
            [
                json!({"kind":"entry","line":line,"assets":{"data.content.0.file":reference}})
                    .to_string(),
            ],
        )
        .unwrap();
        request.request = super::super::Action::Target {
            id: "observed".into(),
        };
        let reply = super::super::prepare(&db, &root.0, &request).unwrap();
        assert_eq!(reply["resourcesReady"], true);
    }
    #[test]
    fn oversized_rows_collections_and_file_sets_fall_back_without_a_partial_witness() {
        let (db, root, request) = fixture();
        assert_eq!(
            observe_with_budget(
                &db,
                &root.0,
                &request,
                Budget {
                    rows: 0,
                    ..Budget::default()
                }
            )
            .unwrap(),
            None
        );
        assert_eq!(
            observe_with_budget(
                &db,
                &root.0,
                &request,
                Budget {
                    files: 0,
                    ..Budget::default()
                }
            )
            .unwrap(),
            None
        );
        db.execute("UPDATE chat_session SET title=zeroblob(4096)", [])
            .unwrap();
        assert_eq!(
            observe_with_budget(
                &db,
                &root.0,
                &request,
                Budget {
                    bytes: 2048,
                    ..Budget::default()
                }
            )
            .unwrap(),
            None
        );
        let value: i64 = db
            .query_row("SELECT length(title)FROM chat_session", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(value, 4096);
        assert!(observe(&db, &root.0, &request).unwrap().is_some());
    }
}
