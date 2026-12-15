use rusqlite::{named_params, Connection, TransactionBehavior};
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;

const IMMUTABLE: &str =
    include_str!("../../../../packages/db-schema/src/history-archive/immutable.sql");
const REQUIRED: &str =
    include_str!("../../../../packages/db-schema/src/history-archive/required.sql");
const RETIRE: &str = include_str!("../../../../packages/db-schema/src/history-archive/retire.sql");
const PRUNE: &str = include_str!("../../../../packages/db-schema/src/history-archive/prune.sql");
const HYDRATE: &str =
    include_str!("../../../../packages/db-schema/src/history-archive/hydrate.sql");
const REPLICA_RETIRE: &str =
    include_str!("../../../../packages/db-schema/src/history-archive/replica-retire.sql");
const NEXT: &str =
    include_str!("../../../../packages/db-schema/src/history-archive/retention-next.sql");

fn keep() -> rusqlite::Result<i64> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Policy {
        retained_records: i64,
    }
    serde_json::from_str::<Policy>(include_str!(
        "../../../../packages/db-schema/document-history-policy.json"
    ))
    .map(|p| p.retained_records)
    .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))
}

pub(crate) fn hydrate(conn: &Connection, document: &str) -> rusqlite::Result<()> {
    conn.execute(
        &format!("{REQUIRED}{HYDRATE}"),
        named_params! {"@document":document},
    )?;
    Ok(())
}

pub(crate) fn retain_document(
    conn: &Connection,
    document: &str,
) -> rusqlite::Result<(usize, usize)> {
    if conn.query_row(IMMUTABLE, named_params! {"@document": document}, |row| {
        row.get::<_, bool>(0)
    })? {
        if !crate::database::capture::replica_writes_allowed(conn, &["content_history_retirements"])
            .map_err(rusqlite::Error::InvalidParameterName)?
        {
            return Err(rusqlite::Error::InvalidParameterName(
                "CONTENT_HISTORY_MIGRATION_REQUIRED: 历史退役尚未接管旧复制日志".into(),
            ));
        }
        return Ok((
            conn.execute(
                REPLICA_RETIRE,
                named_params! {"@document":document,"@keep":keep()?},
            )?,
            0,
        ));
    }
    let retired = conn.execute(RETIRE, named_params! {"@document":document,"@keep":keep()?})?;
    let missing = conn.query_row(&format!("{REQUIRED}SELECT EXISTS(SELECT 1 FROM content_history_versions WHERE document_id=@document AND state IS NULL AND version_key IN (SELECT version_key FROM needed))"),named_params!{"@document":document},|r|r.get::<_,bool>(0))?;
    if missing {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
            Some("HISTORY_DEPENDENCY_MISSING: 历史版本缺少必要依赖，已停止清理".into()),
        ));
    }
    let pruned = conn.execute(
        &format!("{REQUIRED}{PRUNE}"),
        named_params! {"@document":document},
    )?;
    Ok((retired, pruned))
}

fn retain_page(conn: &Connection, after: &mut Option<String>) -> rusqlite::Result<bool> {
    let (document, next): (Option<String>, Option<String>) = conn.query_row(
        NEXT,
        named_params! {"@keep":keep()?, "@after": after.as_deref()},
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let Some(document) = document else {
        *after = next;
        return Ok(false);
    };
    let tx =
        crate::database::capture::transaction_with_behavior(conn, TransactionBehavior::Immediate)?;
    retain_document(&tx, &document)?;
    tx.commit()?;
    *after = Some(document);
    Ok(true)
}

#[cfg(test)]
pub(crate) fn retain(conn: &Connection) -> rusqlite::Result<bool> {
    let mut after = None;
    loop {
        let processed = retain_page(conn, &mut after)?;
        if processed || after.is_none() {
            return Ok(processed);
        }
    }
}

pub(crate) fn nonblocking<T>(
    conn: &Connection,
    operation: impl FnOnce() -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let timeout = conn.pragma_query_value(None, "busy_timeout", |row| row.get::<_, u64>(0))?;
    conn.busy_timeout(std::time::Duration::ZERO)?;
    let result = operation();
    conn.busy_timeout(std::time::Duration::from_millis(timeout))?;
    result
}
pub(crate) fn busy(error: &rusqlite::Error) -> bool {
    matches!(error,rusqlite::Error::SqliteFailure(code,_) if matches!(code.code,rusqlite::ErrorCode::DatabaseBusy|rusqlite::ErrorCode::DatabaseLocked))
}

#[derive(Default)]
struct Scheduler {
    pending: Option<(AppHandle, String)>,
    running: bool,
}
static SCHEDULER: OnceLock<Mutex<Scheduler>> = OnceLock::new();

fn run(app: &AppHandle, name: &str) -> Result<(), String> {
    let mut after = None;
    loop {
        let conn = crate::database::open_active_database(app)?;
        if conn.database_name() != name || !conn.is_autocommit() {
            return Ok(());
        }
        match nonblocking(&conn, || retain_page(&conn, &mut after)) {
            Ok(_) if after.is_some() => {
                drop(conn);
                std::thread::yield_now();
            }
            Ok(_) => return Ok(()),
            Err(error) if busy(&error) => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
}

pub(crate) fn request(app: AppHandle, name: String) {
    let scheduler = SCHEDULER.get_or_init(|| Mutex::new(Scheduler::default()));
    let Ok(mut state) = scheduler.lock() else {
        return;
    };
    state.pending = Some((app, name));
    if state.running {
        return;
    }
    state.running = true;
    drop(state);
    tauri::async_runtime::spawn_blocking(move || loop {
        let job = {
            let Ok(mut state) = scheduler.lock() else {
                return;
            };
            match state.pending.take() {
                Some(job) => job,
                None => {
                    state.running = false;
                    return;
                }
            }
        };
        if let Err(error) = run(&job.0, &job.1) {
            crate::logger::warn(format!("[history] 历史条数清理未完成，事务已回滚: {error}"));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    #[test]
    fn replicated_retirement_is_captured_atomically_and_keeps_material_and_legacy_gate() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(1,1,1,'[]',0,1);INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(1,'document',4,'[]','revision')").unwrap();
        // 早于目标的连续空页不得吞掉后续文档的退休事实。
        db.execute_batch(
            "WITH RECURSIVE ids(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM ids WHERE i<40)
             INSERT INTO contents(id,create_time,update_time,content,count,ref_count) SELECT i,1,1,'[]',0,1 FROM ids;
             INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)
               SELECT id,'a-'||id,4,'[]','revision' FROM contents WHERE id>1;
             INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
               SELECT json_array(document_id,'z'),document_id,0,'z',1,json_object('kind','baseline'),x'01'
               FROM content_documents WHERE document_id LIKE 'a-%';",
        )
        .unwrap();
        for index in 0..=125 {
            let key = format!("v{index:04}");
            let previous = if index == 0 {
                None
            } else {
                Some(format!("v{:04}", index - 1))
            };
            db.execute("INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state)VALUES(json_array('document',?1),'document',?2,?1,CASE WHEN ?3 IS NOT NULL THEN json_array('document',?3) END,?4,?5,x'0102')",
                params![key,index,previous,index==0,serde_json::json!({"kind":if index==0{"baseline"}else{"edit"},"time":index,"sealed":true}).to_string()]).unwrap();
        }
        let material = |db: &Connection| {
            db.prepare(
                "SELECT id,metadata,hex(state),retired FROM content_history_versions ORDER BY id",
            )
            .unwrap()
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
        };
        let before = material(&db);
        let configuration = crate::database::capture::CaptureConfiguration {
            source_id: "library".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["content_history_retirements".into()],
        };
        crate::database::capture::configure(&mut db, &configuration).unwrap();
        db.execute_batch("INSERT INTO replica_state VALUES('main','library','epoch','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','native',0,0,0,'{}','row-storage@1');CREATE TEMP TRIGGER fail_retirement BEFORE INSERT ON main.content_history_retirements WHEN NEW.version_key='v0005' BEGIN SELECT RAISE(ABORT,'retirement fault');END").unwrap();
        assert!(retain(&db)
            .unwrap_err()
            .to_string()
            .contains("retirement fault"));
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM content_history_retirements",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(material(&db), before);
        db.execute_batch("DROP TRIGGER fail_retirement").unwrap();
        assert!(retain(&db).unwrap());
        assert!(!retain(&db).unwrap());
        assert_eq!(material(&db), before);
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let first:String=db.query_row("SELECT min(v.version_key) FROM content_history_versions v WHERE v.retired=0 AND NOT EXISTS(SELECT 1 FROM content_history_retirements r WHERE r.version_id=v.id)",[],|r|r.get(0)).unwrap();
        assert_eq!(first, "v0026");
        db.execute("DELETE FROM replica_capture_state", []).unwrap();
        assert!(retain_document(&db, "document")
            .unwrap_err()
            .to_string()
            .contains("MIGRATION_REQUIRED"));
    }
}
