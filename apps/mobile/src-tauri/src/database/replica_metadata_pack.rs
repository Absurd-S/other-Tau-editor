use super::replica_json;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const KEY: &str = "replica:metadata-pack";
const INVALID: &str = "REPLICA_UPGRADE_INVALID: 压页期间结构或捕获登记变化，原材料保留";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    catalog: String,
    cookie: i64,
    configuration: Option<String>,
    #[serde(default)]
    background: bool,
}

fn exists(db: &Connection, name: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [name],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

fn catalog(db: &Connection) -> Result<String, String> {
    let mut statement = db
        .prepare("SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok(serde_json::json!({
                "type":row.get::<_,String>(0)?,"name":row.get::<_,String>(1)?,
                "tbl_name":row.get::<_,String>(2)?,"sql":row.get::<_,Option<String>>(3)?
            }))
        })
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<Value>>>()
        .map_err(|error| error.to_string())?;
    String::from_utf8(replica_json::canonical_bytes(&Value::Array(rows))?)
        .map_err(|_| INVALID.into())
}

fn cookie(db: &Connection) -> Result<i64, String> {
    db.pragma_query_value(None, "schema_version", |row| row.get(0))
        .map_err(|error| error.to_string())
}

fn capture(db: &Connection) -> Result<Option<(String, i64)>, String> {
    if !exists(db, "replica_capture_state")? {
        return Ok(None);
    }
    db.query_row(
        "SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn rowids_preserved(db: &Connection) -> Result<bool, String> {
    let mut statement = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND wr=0 AND name NOT GLOB 'sqlite_*'").map_err(|error| error.to_string())?;
    let tables = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())?;
    for table in tables {
        let quoted = format!("\"{}\"", table.replace('"', "\"\""));
        if db
            .prepare(&format!("PRAGMA main.index_list({quoted})"))
            .map_err(|error| error.to_string())?
            .exists([])
            .map_err(|error| error.to_string())?
        {
            continue;
        }
        let mut columns = db
            .prepare(&format!("PRAGMA main.table_xinfo({quoted})"))
            .map_err(|error| error.to_string())?;
        let primary = columns
            .query_map([], |row| {
                Ok(row.get::<_, i64>(5)? > 0
                    && row.get::<_, String>(2)?.eq_ignore_ascii_case("INTEGER"))
            })
            .map_err(|error| error.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|error| error.to_string())?;
        if !primary.into_iter().any(|value| value) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn check(db: &Connection, intent: &Intent) -> Result<i64, String> {
    let current = cookie(db)?;
    if catalog(db)? != intent.catalog
        || capture(db)?.map(|value| value.0) != intent.configuration
        || (current != intent.cookie && Some(current) != intent.cookie.checked_add(1))
    {
        return Err(INVALID.into());
    }
    Ok(current)
}

fn checkpoint(db: &Connection) -> Result<(), String> {
    let mode: String = db
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if mode != "wal" {
        return Ok(());
    }
    let busy: i64 = db
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if busy != 0 {
        return Err("REPLICA_UPGRADE_STALE: 旧读取事务结束后可继续压页，原材料保留".into());
    }
    Ok(())
}

/** 与共用引擎沿用同一意图；VACUUM后的捕获回执失败可在原连接或冷开库续接。 */
pub(super) fn pack(db: &Connection, start: bool) -> Result<bool, String> {
    pack_with(db, start, |_| Ok(()))
}

#[cfg(test)]
pub(super) fn interrupt_receipt(db: &Connection) -> Result<bool, String> {
    pack_with(db, true, |_| Err("REPLICA_PACK_TEST_INTERRUPTED".into()))
}

fn pack_with(
    db: &Connection,
    start: bool,
    before_receipt: impl FnOnce(&Connection) -> Result<(), String>,
) -> Result<bool, String> {
    pack_background(db, start, None, before_receipt)
}
fn pack_background(
    db: &Connection,
    start: bool,
    activity: Option<u64>,
    before_receipt: impl FnOnce(&Connection) -> Result<(), String>,
) -> Result<bool, String> {
    if !db.is_autocommit() {
        return Err("REPLICA_UPGRADE_INVALID: 压页需要事务外边界".into());
    }
    if !exists(db, "schema_meta")? {
        return Ok(false);
    }
    let active: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key=?1)",
            [KEY],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !start && !active {
        return Ok(false);
    }
    // 独立连接的 OS 写锁跨越 VACUUM 的事务边界，进程退出即释放。
    let _lease = if let Some(path) = db.path().filter(|path| !path.is_empty()) {
        let lease = Connection::open_with_flags(
            std::path::Path::new(path).with_file_name(".tau-replica-pack.lock"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
                | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|e| e.to_string())?;
        lease
            .busy_timeout(std::time::Duration::ZERO)
            .map_err(|e| e.to_string())?;
        lease
            .execute_batch("BEGIN IMMEDIATE")
            .map_err(|error| match error {
                rusqlite::Error::SqliteFailure(ref code, _)
                    if matches!(
                        code.code,
                        rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                    ) =>
                {
                    "REPLICA_UPGRADE_STALE: 另一连接正在整理原库".to_owned()
                }
                _ => error.to_string(),
            })?;
        Some(lease)
    } else {
        None
    };
    let pending: Option<String> = db
        .query_row("SELECT value FROM schema_meta WHERE key=?1", [KEY], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| error.to_string())?;
    let intent = if let Some(raw) = pending {
        serde_json::from_str::<Intent>(&raw).map_err(|_| INVALID)?
    } else {
        if !start || db.path().is_none_or(str::is_empty) || !rowids_preserved(db)? {
            return Ok(false);
        }
        let cookie = cookie(db)?;
        let captured = capture(db)?;
        if captured.as_ref().is_some_and(|value| value.1 != cookie) {
            return Err(INVALID.into());
        }
        let intent = Intent {
            catalog: catalog(db)?,
            cookie,
            configuration: captured.map(|value| value.0),
            background: activity.is_some(),
        };
        let raw =
            replica_json::canonical_bytes(&serde_json::to_value(&intent).map_err(|_| INVALID)?)?;
        db.execute(
            "INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3)",
            params![
                KEY,
                String::from_utf8(raw).map_err(|_| INVALID)?,
                super::common::now_millis()
            ],
        )
        .map_err(|error| error.to_string())?;
        intent
    };
    if check(db, &intent)? == intent.cookie {
        if !start && intent.background {
            db.execute("DELETE FROM schema_meta WHERE key=?1", [KEY])
                .map_err(|e| e.to_string())?;
            return Ok(false);
        }
        if activity.is_some_and(|epoch| super::local_compaction::activity() != epoch) {
            return Err("REPLICA_COMPACTION_INTERRUPTED".into());
        }
        if intent.background {
            db.execute_batch("PRAGMA main.auto_vacuum=INCREMENTAL")
                .map_err(|e| e.to_string())?;
        }
        db.execute_batch("VACUUM main").map_err(|e| e.to_string())?;
    }
    if !intent.background {
        checkpoint(db)?;
    }
    before_receipt(db)?;
    let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    let current = check(&tx, &intent)?;
    if let Some(configuration) = &intent.configuration {
        let changed = tx.execute("UPDATE replica_capture_state SET schema_cookie=?1 WHERE id='main' AND configuration=?2 AND schema_cookie=?3", params![current,configuration,intent.cookie]).map_err(|error| error.to_string())?;
        if changed != 1 {
            return Err(INVALID.into());
        }
    }
    tx.execute("DELETE FROM schema_meta WHERE key=?1", [KEY])
        .map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())?;
    Ok(true)
}

fn number(db: &Connection, name: &str) -> Result<i64, String> {
    db.pragma_query_value(None, name, |row| row.get(0))
        .map_err(|e| e.to_string())
}
// 新编辑使内容水位变化，但不能让已经开始的空间回收丢失进度。
pub(super) fn resume_reclaim(db: &Connection, unchanged: bool) -> Result<bool, String> {
    Ok((unchanged || number(db, "auto_vacuum")? == 2) && needs_reclaim(db)?)
}
fn needs_reclaim(db: &Connection) -> Result<bool, String> {
    Ok(number(db, "auto_vacuum")? != 2
        || number(db, "freelist_count")?.saturating_mul(number(db, "page_size")?) >= 1024 * 1024)
}

#[cfg(unix)]
fn has_space(db: &Connection) -> Result<bool, String> {
    let Some(file) = db.path().filter(|p| !p.is_empty()) else {
        return Ok(false);
    };
    let space = rustix::fs::statvfs(file).map_err(|e| e.to_string())?;
    let bytes = number(db, "page_count")?.saturating_mul(number(db, "page_size")?) as u64;
    Ok(space.f_bavail.saturating_mul(space.f_frsize)
        >= bytes.saturating_mul(2).saturating_add(64 * 1024 * 1024))
}
#[cfg(not(unix))]
fn has_space(_: &Connection) -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
pub(super) fn compact_if_eligible(db: &Connection) -> Result<bool, String> {
    if pack(db, false)? {
        return Ok(true);
    }
    if !exists(db, "replica_state")? || !super::replica_reference_storage::completed(db)? {
        return Ok(false);
    }
    Ok(compact_idle(db, super::local_compaction::activity())? == "done")
}

pub(super) fn compact_idle(db: &Connection, epoch: u64) -> Result<&'static str, String> {
    let interrupted = || super::local_compaction::activity() != epoch;
    if interrupted() {
        return Ok("defer");
    }
    match number(db, "auto_vacuum")? {
        0 => {
            if !has_space(db)?
                || interrupted()
                || !pack_background(db, true, Some(epoch), |_| Ok(()))?
            {
                return Ok("defer");
            }
        }
        1 => db
            .execute_batch("PRAGMA main.auto_vacuum=INCREMENTAL")
            .map_err(|e| e.to_string())?,
        2 => {}
        _ => return Err(INVALID.into()),
    }
    if number(db, "auto_vacuum")? != 2 || interrupted() {
        return Ok("defer");
    }
    if needs_reclaim(db)? {
        let limit = (524288 / number(db, "page_size")?).clamp(1, 128);
        let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if interrupted() || !super::local_compaction::safe(&tx)? {
            return Ok("defer");
        }
        {
            let mut statement = tx
                .prepare(&format!("PRAGMA main.incremental_vacuum({limit})"))
                .map_err(|e| e.to_string())?;
            let mut rows = statement.query([]).map_err(|e| e.to_string())?;
            while rows.next().map_err(|e| e.to_string())?.is_some() {
                if interrupted() {
                    return Ok("defer");
                }
            }
        }
        if interrupted() {
            return Ok("defer");
        }
        tx.commit().map_err(|e| e.to_string())?;
        if needs_reclaim(db)? {
            return Ok("reclaim");
        }
    }
    if interrupted() {
        return Ok("defer");
    }
    checkpoint(db)?;
    Ok("done")
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::ffi;
    use std::ffi::{c_char, c_int, c_void, CStr};

    fn fixture() -> (std::path::PathBuf, Connection) {
        let directory =
            std::env::temp_dir().join(format!("tau-replica-pack-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let db = Connection::open(directory.join("main.db")).unwrap();
        db.execute_batch("CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);CREATE TABLE replica_capture_state(id TEXT PRIMARY KEY,configuration TEXT NOT NULL,schema_cookie INTEGER NOT NULL);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,value BLOB);CREATE TABLE keyed(value TEXT UNIQUE);INSERT INTO keyed(rowid,value)VALUES(7,'first'),(19,'last');INSERT INTO facts VALUES(42,X'00FF');WITH RECURSIVE n(i)AS(SELECT 43 UNION ALL SELECT i+1 FROM n WHERE i<106)INSERT INTO facts SELECT i,zeroblob(1024) FROM n;DELETE FROM facts WHERE id>42;INSERT INTO replica_capture_state VALUES('main','opaque-configuration',(SELECT schema_version FROM pragma_schema_version));").unwrap();
        (directory, db)
    }

    #[test]
    fn incremental_reclaim_resumes_without_changing_capture_or_losing_intervening_writes() {
        let (directory, db) = fixture();
        db.execute_batch("CREATE TABLE replica_install_context(id TEXT PRIMARY KEY,active INTEGER);
        INSERT INTO replica_install_context VALUES('main',0);
        CREATE TABLE replica_capture_batches(id INTEGER PRIMARY KEY);
        CREATE TABLE replica_capture_parts(id INTEGER PRIMARY KEY);
        CREATE TABLE content_document_intents(id INTEGER PRIMARY KEY);
        UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
        let epoch = super::super::local_compaction::activity();
        assert_eq!(compact_idle(&db, epoch).unwrap(), "done");
        assert_eq!(number(&db, "auto_vacuum").unwrap(), 2);
        let original = cookie(&db).unwrap();
        db.execute_batch(
            "INSERT INTO facts VALUES(200,zeroblob(5242880));DELETE FROM facts WHERE id=200",
        )
        .unwrap();
        let before = number(&db, "freelist_count").unwrap();
        assert_eq!(compact_idle(&db, epoch).unwrap(), "reclaim");
        let remaining = number(&db, "freelist_count").unwrap();
        assert!(remaining > 0 && remaining < before);
        drop(db);
        let db = Connection::open(directory.join("main.db")).unwrap();
        db.execute_batch("INSERT INTO facts VALUES(201,X'010203')")
            .unwrap();
        assert!(resume_reclaim(&db, false).unwrap());
        while compact_idle(&db, epoch).unwrap() == "reclaim" {
            assert!(number(&db, "freelist_count").unwrap() < remaining);
        }
        assert_eq!(cookie(&db).unwrap(), original);
        assert_eq!(capture(&db).unwrap().unwrap().1, original);
        assert_eq!(
            db.query_row("SELECT hex(value) FROM facts WHERE id=201", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "010203"
        );
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }

    unsafe extern "C" fn deny_commit(
        _: *mut c_void,
        action: c_int,
        value: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION
            && !value.is_null()
            && unsafe { CStr::from_ptr(value) }.to_bytes() == b"COMMIT"
        {
            ffi::SQLITE_DENY
        } else {
            ffi::SQLITE_OK
        }
    }

    #[test]
    fn vacuum_receipt_commit_failure_resumes_after_reopen_and_keeps_rowids_and_allocators() {
        let (directory, db) = fixture();
        let original = cookie(&db).unwrap();
        assert!(pack_with(&db, true, |db| {
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
            }
            Ok(())
        })
        .is_err());
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
        }
        assert_eq!(cookie(&db).unwrap(), original + 1);
        assert_eq!(capture(&db).unwrap().unwrap().1, original);
        drop(db);
        let db = Connection::open(directory.join("main.db")).unwrap();
        assert!(pack(&db, false).unwrap());
        assert!(!pack(&db, false).unwrap());
        assert_eq!(
            capture(&db).unwrap(),
            Some(("opaque-configuration".into(), original + 1))
        );
        assert_eq!(
            db.prepare("SELECT rowid FROM keyed ORDER BY rowid")
                .unwrap()
                .query_map([], |row| row.get::<_, i64>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap(),
            vec![7, 19]
        );
        assert_eq!(
            db.query_row("SELECT hex(value) FROM facts WHERE id=42", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "00FF"
        );
        db.execute("INSERT INTO facts(value)VALUES(X'80')", [])
            .unwrap();
        assert_eq!(db.last_insert_rowid(), 107);
        assert_eq!(
            db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn another_connection_cannot_resume_until_the_receipt_is_committed() {
        let (directory, db) = fixture();
        let second = Connection::open(directory.join("main.db")).unwrap();
        let before = cookie(&db).unwrap();
        assert!(pack_with(&db, true, |_| {
            assert!(pack(&second, false)
                .unwrap_err()
                .starts_with("REPLICA_UPGRADE_STALE:"));
            Ok(())
        })
        .unwrap());
        assert!(!pack(&second, false).unwrap());
        assert_eq!(cookie(&second).unwrap(), before + 1);
        drop(second);
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn real_ddl_or_configuration_changes_cannot_be_blessed_as_a_vacuum_cookie() {
        for change in [
            "CREATE TABLE unrelated(id INTEGER PRIMARY KEY)",
            "UPDATE replica_capture_state SET configuration='changed'",
        ] {
            let (directory, db) = fixture();
            let original = capture(&db).unwrap();
            assert!(pack_with(&db, true, |_| Err("interrupted".into())).is_err());
            db.execute_batch(change).unwrap();
            assert!(pack(&db, false).unwrap_err().contains("原材料保留"));
            assert_eq!(
                db.query_row(
                    "SELECT schema_cookie FROM replica_capture_state",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                original.unwrap().1
            );
            assert!(db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key=?1)",
                    [KEY],
                    |row| row.get::<_, bool>(0)
                )
                .unwrap());
            drop(db);
            std::fs::remove_dir_all(directory).unwrap();
        }
    }

    #[test]
    fn interrupted_background_intent_does_not_run_vacuum_on_open() {
        let (root, db) = fixture();
        let before = cookie(&db).unwrap();
        let stale = super::super::local_compaction::activity().wrapping_sub(1);
        assert!(pack_background(&db, true, Some(stale), |_| Ok(())).is_err());
        drop(db);
        let db = Connection::open(root.join("main.db")).unwrap();
        assert!(!pack(&db, false).unwrap());
        assert_eq!(cookie(&db).unwrap(), before);
        assert!(pack(&db, true).unwrap());
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unindexed_implicit_rowids_are_preserved_without_starting_a_pack() {
        let (directory, db) = fixture();
        db.execute_batch("CREATE TABLE sqlitex_custom(value TEXT);INSERT INTO sqlitex_custom(rowid,value)VALUES(7,'retained');UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
        let before = cookie(&db).unwrap();
        assert!(!pack(&db, true).unwrap());
        assert_eq!(cookie(&db).unwrap(), before);
        assert_eq!(
            db.query_row("SELECT rowid FROM sqlitex_custom", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            7
        );
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn pinned_wal_reader_keeps_its_view_and_pending_pack_resumes_without_another_vacuum() {
        let (directory, db) = fixture();
        db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA busy_timeout=0")
            .unwrap();
        let reader = Connection::open(directory.join("main.db")).unwrap();
        reader
            .execute_batch("BEGIN;SELECT count(*) FROM facts")
            .unwrap();
        let original = cookie(&db).unwrap();
        assert!(pack(&db, true)
            .unwrap_err()
            .starts_with("REPLICA_UPGRADE_STALE:"));
        assert_eq!(cookie(&db).unwrap(), original + 1);
        assert_eq!(capture(&db).unwrap().unwrap().1, original);
        assert_eq!(
            reader
                .query_row("SELECT hex(value) FROM facts WHERE id=42", [], |row| row
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
            "00FF"
        );
        reader.execute_batch("ROLLBACK").unwrap();
        drop(reader);
        assert!(pack(&db, false).unwrap());
        assert_eq!(cookie(&db).unwrap(), original + 1);
        assert_eq!(capture(&db).unwrap().unwrap().1, original + 1);
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
