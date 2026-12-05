use super::{
    capture, capture_exchange::CaptureScope, capture_registration, migrator, replica_bootstrap,
    replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{ffi, params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tauri::{AppHandle, WebviewWindow};

const MAX_IMAGE: i64 = 256 * 1024 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn required(db: &Connection) -> Result<bool, String> {
    if !migrator::needs_main_initialization(db)? {
        return Ok(false);
    }
    // 基线前的登记与孤立收件不改变普通迁移；已安装状态和捕获配置须按原布局接续。
    for table in ["replica_state", "replica_capture_state"] {
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
                [table],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists
            && db
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ready(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    let current = capture_registration::inspect(db, &scope.configuration)?;
    if current.configuration != scope.configuration || current.pending {
        return Err("REPLICA_CAPTURE_PENDING: 先按原规则确认旧捕获队列，未执行结构升级".into());
    }
    Ok(())
}

pub(crate) fn preview(db: &Connection, scope: &CaptureScope) -> Result<Value, String> {
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    ready(&tx, scope)?;
    let pages: i64 = tx
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let size: i64 = tx
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if pages.saturating_mul(size) > MAX_IMAGE {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级预检映像超过预算".into());
    }
    let expected = replica_commit::token(&tx)?;
    let candidate = Connection::open_in_memory().map_err(|e| e.to_string())?;
    // 同一原生SQLite复制一致性读事务，不把用户库落到临时目录。
    unsafe {
        let backup = ffi::sqlite3_backup_init(
            candidate.handle(),
            c"main".as_ptr(),
            tx.handle(),
            c"main".as_ptr(),
        );
        if backup.is_null() {
            return Err("REPLICA_UPGRADE_FAILED: 无法复制预检映像".into());
        }
        let copied = ffi::sqlite3_backup_step(backup, -1);
        let finished = ffi::sqlite3_backup_finish(backup);
        if copied != ffi::SQLITE_DONE || finished != ffi::SQLITE_OK {
            return Err("REPLICA_UPGRADE_FAILED: 预检映像复制失败，原材料保留".into());
        }
    }
    migrator::upgrade_main_schema(
        &candidate,
        |_| Ok(()),
        |tx| {
            // 副本的投影准备只观察新布局；原库捕获配置仍保持原值。
            tx.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",[]).map_err(|e|e.to_string())?;
            Ok(())
        },
    )?;
    let (_, image) = replica_commit::snapshot(&candidate)?;
    if image.len() as i64 > MAX_IMAGE {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级后映像超过预算".into());
    }
    Ok(json!({"expected":expected,"image":STANDARD.encode(image)}))
}

pub(crate) fn materials(
    db: &Connection,
    scope: &CaptureScope,
    profiles: &[String],
) -> Result<Value, String> {
    if serde_json::to_vec(profiles)
        .map_err(|e| e.to_string())?
        .len()
        > 65536
    {
        return Err("REPLICA_PROFILE_MATERIAL_CAPACITY: 规则路径超过读取预算".into());
    }
    let mut unique = std::collections::HashSet::new();
    if profiles.iter().any(|hash| {
        hash.len() != 64
            || !hash
                .bytes()
                .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
            || !unique.insert(hash)
    }) {
        return Err("REPLICA_PROFILE_MATERIAL_DAMAGED: 规则身份无效".into());
    }
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    capture_registration::inspect(&tx, &scope.configuration)?;
    let mut remaining = MAX_BYTES;
    let mut result = serde_json::Map::new();
    for hash in profiles {
        let definition = format!("replica:definition:{hash}");
        let compiled = format!("replica:compiled:{hash}");
        let (key, size): (String, i64) = tx.query_row(
            "SELECT key,length(CAST(value AS BLOB)) FROM schema_meta WHERE key IN (?1,?2) ORDER BY CASE key WHEN ?1 THEN 0 ELSE 1 END LIMIT 1",
            params![definition,compiled], |row| Ok((row.get(0)?,row.get(1)?))
        ).optional().map_err(|e| e.to_string())?.ok_or("REPLICA_PROFILE_MATERIAL_MISSING: 原规则见证缺失，原材料保留")?;
        if size <= 0 || size as u64 > remaining as u64 {
            return Err("REPLICA_PROFILE_MATERIAL_CAPACITY: 规则材料超过读取预算".into());
        }
        remaining -= size as usize;
        let value: String = tx
            .query_row(
                "SELECT value FROM schema_meta WHERE key=?1",
                [&key],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        result.insert(
            hash.clone(),
            json!({"kind":if key == definition {"definition"} else {"compiled"},"value":value}),
        );
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(Value::Object(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpgradeCommit {
    pub scope: CaptureScope,
    pub next: capture::CaptureConfiguration,
    pub expected: String,
    pub bytes: String,
    pub profile: Value,
    pub witness: String,
}

pub(crate) fn commit(db: &Connection, request: &UpgradeCommit) -> Result<String, String> {
    let previous = &request.scope.configuration;
    let next = &request.next;
    if previous.source_id != next.source_id
        || previous.generation != next.generation
        || previous.epoch != next.epoch
        || previous.actor != next.actor
        || !previous
            .tables
            .iter()
            .all(|name| next.tables.contains(name))
        || request.bytes.len() > MAX_BYTES.div_ceil(3) * 4
    {
        return Err("REPLICA_UPGRADE_INVALID: 升级不能换绑身份或缩小捕获范围".into());
    }
    if request.profile["hash"].as_str() != Some(next.profile_hash.as_str()) {
        return Err("REPLICA_UPGRADE_INVALID: 新规则身份不符".into());
    }
    let tables = request.profile["tables"]
        .as_array()
        .ok_or("REPLICA_UPGRADE_INVALID: 新规则范围缺失")?
        .iter()
        .map(|table| {
            table["name"]
                .as_str()
                .map(str::to_owned)
                .ok_or("REPLICA_UPGRADE_INVALID: 新规则表名缺失")
        })
        .collect::<Result<Vec<_>, _>>()?;
    if tables.is_empty() || !tables.iter().all(|name| next.tables.contains(name)) {
        return Err("REPLICA_UPGRADE_INVALID: 新规则超出捕获范围".into());
    }
    replica_bootstrap::join_tables(
        &replica_bootstrap::JoinBootstrap {
            tables,
            sequences: BTreeMap::new(),
            profile: request.witness.clone(),
        },
        next,
    )?;
    let bytes = STANDARD.decode(&request.bytes).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级提交超过预算".into());
    }
    let mut column_names = BTreeMap::new();
    for row in replica_native::inspect(&bytes)? {
        let table = row.table();
        if ![
            "replica_state",
            "replica_rows",
            "replica_inbox",
            "replica_identity",
            "replica_applications",
            "schema_meta",
        ]
        .contains(&table)
        {
            return Err("REPLICA_UPGRADE_INVALID: 升级安装不能覆盖用户事实或原发件".into());
        }
        if !column_names.contains_key(table) {
            let mut query = db
                .prepare(&format!("PRAGMA table_info(\"{table}\")"))
                .map_err(|e| e.to_string())?;
            let names = query
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            column_names.insert(table.to_string(), names);
        }
        let columns = column_names
            .get(table)
            .ok_or("REPLICA_UPGRADE_INVALID: 元数据列缺失")?;
        let updates_only = |allowed: &[&str]| {
            row.operation() == "update"
                && columns.iter().enumerate().all(|(index, name)| {
                    allowed.contains(&name.as_str()) || !row.changes_column(index)
                })
        };
        let allowed = match table {
            "replica_state" => updates_only(&["profile_hash", "revision", "materialized"]),
            "replica_rows" => updates_only(&["materialized"]),
            "replica_inbox" => updates_only(&["event_id", "status", "detail"]),
            "replica_identity" | "replica_applications" => true,
            "schema_meta" => {
                row.operation() != "delete"
                    && row.text_key(0).is_some_and(|key| {
                        key == "replica:profile-path"
                            || (row.operation() == "insert"
                                && key == format!("replica:definition:{}", next.profile_hash))
                    })
            }
            _ => false,
        };
        if !allowed {
            return Err("REPLICA_UPGRADE_INVALID: 升级安装不能覆盖原始材料".into());
        }
    }
    migrator::upgrade_main_schema(
        db,
        |tx| {
            ready(tx, &request.scope)?;
            if replica_commit::token(tx)? != request.expected {
                return Err("REPLICA_UPGRADE_STALE: 原库在规划后变化，原材料保留，可重试".into());
            }
            Ok(())
        },
        |tx| {
            replica_commit::apply_in_transaction(tx, &bytes, &BTreeMap::new(), &next.tables)?;
            let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)", params![next.source_id,next.epoch,next.actor,next.profile_hash], |row|row.get(0)).map_err(|e|e.to_string())?;
            if !valid {
                return Err("REPLICA_UPGRADE_INVALID: 升级后的复制身份不符".into());
            }
            capture::validate(tx, next).map_err(|e| e.to_string())?;
            let cookie: i64 = tx
                .pragma_query_value(None, "schema_version", |row| row.get(0))
                .map_err(|e| e.to_string())?;
            tx.execute("UPDATE replica_capture_state SET configuration=?1,schema_cookie=?2 WHERE id='main'", params![serde_json::to_string(next).map_err(|e|e.to_string())?,cookie]).map_err(|e|e.to_string())?;
            capture_registration::remember_profile(tx, next, &request.profile)?;
            Ok(())
        },
    )?;
    replica_commit::token(db)
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum UpgradeRequest {
    Observe,
    Preview {
        scope: CaptureScope,
    },
    Materials {
        scope: CaptureScope,
        profiles: Vec<String>,
    },
    Commit {
        request: Box<UpgradeCommit>,
    },
}

#[tauri::command]
pub async fn replica_upgrade(
    app: AppHandle,
    window: WebviewWindow,
    payload: UpgradeRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        match payload {
            UpgradeRequest::Observe => {
                let generation: String = db.query_row("SELECT value FROM schema_meta WHERE key='local_generation'",[],|row|row.get(0)).map_err(|_|"REPLICA_UPGRADE_INVALID: 原资料库代次缺失".to_string())?;
                Ok(json!({"database":db.database_name(),"observation":super::replica_registration::observe(&db,&generation)?}))
            }
            UpgradeRequest::Preview { scope } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                preview(&db,&scope)
            }
            UpgradeRequest::Materials { scope, profiles } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 原规则资料库已切换".into()); }
                materials(&db,&scope,&profiles)
            }
            UpgradeRequest::Commit { request } => {
                if db.database_name() != request.scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                Ok(json!({"token":commit(&db,&request)?}))
            }
        }
    }).await.map_err(|_|"REPLICA_UPGRADE_FAILED: 升级中断，原材料保留".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::session::Session;
    use sha2::{Digest, Sha256};
    use std::ffi::{c_char, c_int, c_void, CStr};

    fn fixture(old: bool) -> (Connection, CaptureScope) {
        let mut db = Connection::open_in_memory().unwrap();
        let sql = include_str!("../../../../../packages/db-schema/schema/main.sql");
        db.execute_batch(sql).unwrap();
        if old {
            db.execute_batch("DROP INDEX idx_pdf_annotation_key;ALTER TABLE pdf_annotations DROP COLUMN annotation_key").unwrap();
        }
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1),('main_schema_version','45',1);INSERT INTO home_panel_layout VALUES('original',9007199254740993,0,1)").unwrap();
        let configuration = capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["home_panel_layout".into()],
        };
        capture::configure(&mut db, &configuration).unwrap();
        db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',1,1,0,x'CAFE',x'BEEF')",[&configuration.profile_hash]).unwrap();
        db.execute_batch("INSERT INTO replica_events VALUES('unconfirmed','native',1,1,x'00FFCAFEBABE',0);INSERT INTO replica_outbox VALUES('unconfirmed');INSERT INTO replica_rows VALUES('row','home_panel_layout','original','birth',x'0001FF',x'0002FF')").unwrap();
        (
            db,
            CaptureScope {
                database: "library".into(),
                configuration,
            },
        )
    }
    #[test]
    fn profile_material_reads_keep_original_definition_and_reject_foreign_scope() {
        let (db, scope) = fixture(false);
        let hash = "b".repeat(64);
        db.execute(
            "INSERT INTO schema_meta VALUES(?1,'compiled',1)",
            [format!("replica:compiled:{hash}")],
        )
        .unwrap();
        let before = super::tests::material(&db);
        assert_eq!(
            materials(&db, &scope, std::slice::from_ref(&hash)).unwrap()[&hash],
            json!({"kind":"compiled","value":"compiled"})
        );
        db.execute(
            "INSERT INTO schema_meta VALUES(?1,'damaged original',1)",
            [format!("replica:definition:{hash}")],
        )
        .unwrap();
        assert_eq!(
            materials(&db, &scope, std::slice::from_ref(&hash)).unwrap()[&hash],
            json!({"kind":"definition","value":"damaged original"})
        );
        assert!(materials(&db, &scope, &[hash.clone(), hash.clone()]).is_err());
        assert!(materials(&db, &scope, &["local_generation".into()]).is_err());
        let mut other = scope.clone();
        other.configuration.actor = "another device".into();
        assert!(materials(&db, &other, &[hash]).is_err());
        assert_eq!(super::tests::material(&db), before);
    }

    fn material(db: &Connection) -> String {
        let mut output = Vec::new();
        for sql in [
            "SELECT hex(checkpoint),next_sequence,lamport,profile_hash FROM replica_state",
            "SELECT id,hex(payload) FROM replica_events ORDER BY id",
            "SELECT event_id FROM replica_outbox ORDER BY event_id",
            "SELECT row_key,hex(baseline),hex(materialized) FROM replica_rows ORDER BY row_key",
            "SELECT configuration,schema_cookie FROM replica_capture_state",
            "SELECT batch_id,part,hex(bytes) FROM replica_capture_parts ORDER BY batch_id,part",
        ] {
            let mut statement = db.prepare(sql).unwrap();
            let columns = statement.column_count();
            let values = statement
                .query_map([], |row| {
                    Ok((0..columns)
                        .map(|index| format!("{:?}", row.get_ref(index).unwrap()))
                        .collect::<Vec<_>>())
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            output.push(values);
        }
        format!("{output:?}")
    }
    fn has_new_column(db: &Connection) -> bool {
        db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('pdf_annotations') WHERE name='annotation_key')",[],|row|row.get(0)).unwrap()
    }
    fn request(db: &Connection, scope: CaptureScope) -> UpgradeCommit {
        let witness = json!({"version":1,"tables":[{"name":"home_panel_layout"}]}).to_string();
        let hash = format!("{:x}", Sha256::digest(witness.as_bytes()));
        let next = capture::CaptureConfiguration {
            profile_hash: hash.clone(),
            ..scope.configuration.clone()
        };
        let (plan, _) = fixture(false);
        let mut session = Session::new(&plan).unwrap();
        session.attach(Some("replica_state")).unwrap();
        session.attach(Some("replica_rows")).unwrap();
        plan.execute(
            "UPDATE replica_state SET profile_hash=?1,revision=revision+1",
            [&hash],
        )
        .unwrap();
        plan.execute_batch("UPDATE replica_rows SET materialized=x'FF00'")
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        UpgradeCommit {
            scope,
            next,
            expected: replica_commit::token(db).unwrap(),
            bytes: STANDARD.encode(bytes),
            profile: json!({"version":1,"hash":hash,"tables":[{"name":"home_panel_layout"}]}),
            witness,
        }
    }
    #[test]
    fn queued_capture_is_preserved_before_any_schema_upgrade() {
        let (db, scope) = fixture(true);
        assert!(required(&db).unwrap());
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE home_panel_layout SET sort=sort+1", [])
            .unwrap();
        tx.commit().unwrap();
        let original = material(&db);
        assert!(preview(&db, &scope)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert!(commit(&db, &request(&db, scope))
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
    }
    unsafe extern "C" fn deny_commit(
        _: *mut c_void,
        action: c_int,
        first: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION
            && !first.is_null()
            && CStr::from_ptr(first).to_bytes() == b"COMMIT"
        {
            ffi::SQLITE_DENY
        } else {
            ffi::SQLITE_OK
        }
    }
    #[test]
    fn schema_metadata_and_capture_switch_commit_together_and_retry_after_real_commit_failure() {
        let (db, scope) = fixture(true);
        let original = material(&db);
        let prepared = preview(&db, &scope).unwrap();
        assert!(prepared["image"]
            .as_str()
            .is_some_and(|image| !image.is_empty()));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
        let mut input = request(&db, scope.clone());
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
        }
        assert!(commit(&db, &input).unwrap_err().contains("not authorized"));
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
        }
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
        input.expected = replica_commit::token(&db).unwrap();
        db.execute_batch("CREATE TEMP TRIGGER reject_capture_upgrade BEFORE UPDATE ON replica_capture_state BEGIN SELECT RAISE(ABORT,'capture-upgrade-fault');END").unwrap();
        assert!(commit(&db, &input)
            .unwrap_err()
            .contains("capture-upgrade-fault"));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
        db.execute_batch("DROP TRIGGER reject_capture_upgrade")
            .unwrap();
        input.expected = replica_commit::token(&db).unwrap();
        commit(&db, &input).unwrap();
        assert!(has_new_column(&db));
        capture::verify_configuration(&db, &input.next).unwrap();
        // 仅SQL注释改变也会更新主库指纹，复制规则与原事件不应因此重写。
        db.execute(
            "UPDATE schema_meta SET value='previous-comments' WHERE key='main_schema_hash'",
            [],
        )
        .unwrap();
        assert!(required(&db).unwrap());
        let mut refresh = request(
            &db,
            CaptureScope {
                database: input.scope.database.clone(),
                configuration: input.next.clone(),
            },
        );
        refresh.bytes.clear();
        commit(&db, &refresh).unwrap();
        assert!(!required(&db).unwrap());
        capture::verify_configuration(&db, &input.next).unwrap();
        assert_eq!(db.query_row("SELECT hex(checkpoint)||':'||next_sequence||':'||hex(payload) FROM replica_state CROSS JOIN replica_events",[],|row|row.get::<_,String>(0)).unwrap(),"CAFE:1:00FFCAFEBABE");
        assert_eq!(
            db.query_row("SELECT hex(baseline) FROM replica_rows", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "0001FF"
        );
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE home_panel_layout SET sort=sort+1", [])
            .unwrap();
        tx.commit().unwrap();
        let configured: String = db
            .query_row(
                "SELECT configuration FROM replica_capture_batches",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<capture::CaptureConfiguration>(&configured).unwrap(),
            input.next
        );
    }
    #[test]
    fn stale_plans_and_attempts_to_rewrite_original_events_are_rejected() {
        let (db, scope) = fixture(true);
        let mut input = request(&db, scope);
        db.execute_batch("UPDATE home_panel_layout SET sort=sort+1")
            .unwrap();
        let original = material(&db);
        assert!(commit(&db, &input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_STALE"));
        assert_eq!(material(&db), original);
        let (plan, _) = fixture(false);
        let mut session = Session::new(&plan).unwrap();
        session.attach(Some("replica_events")).unwrap();
        plan.execute_batch("UPDATE replica_events SET payload=x'FF'")
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        input.bytes = STANDARD.encode(bytes);
        input.expected = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
    }
}
