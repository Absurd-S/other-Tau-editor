use super::{
    capture, capture_exchange::CaptureScope, capture_registration, migrator, replica_bootstrap,
    replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{ffi, params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use tauri::{AppHandle, Manager, WebviewWindow};

const MAX_IMAGE: i64 = 256 * 1024 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn required(db: &Connection) -> Result<bool, String> {
    let needs_schema = migrator::needs_main_initialization(db)?;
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
            if needs_schema {
                return Ok(true);
            }
            if table == "replica_state" {
                let ready:bool = db.query_row("SELECT materialized=CAST('replica-rows-v3' AS BLOB) FROM replica_state WHERE id='main'",[],|row|row.get(0)).map_err(|e|e.to_string())?;
                if !ready || !super::replica_reference_storage::completed(db)? {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

pub(crate) fn ready(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    let current = capture_registration::inspect(db, &scope.configuration)?;
    if current.configuration != scope.configuration || current.pending {
        return Err("REPLICA_CAPTURE_PENDING: 先按原规则确认旧捕获队列，未执行结构升级".into());
    }
    Ok(())
}

pub(crate) fn prepare_file(db: &Connection) -> Result<(), String> {
    migrator::upgrade_main_schema(
        db,
        |_| Ok(()),
        |tx| {
            tx.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",[]).map_err(|e|e.to_string())?;
            Ok(())
        },
    )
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
    #[serde(default)]
    pub protocol_epoch: Option<u64>,
    #[serde(default)]
    pub reference_storage: Option<u8>,
    pub scope: CaptureScope,
    pub next: capture::CaptureConfiguration,
    pub expected: String,
    pub bytes: String,
    pub profile: Value,
    pub witness: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UpgradePlan {
    #[serde(rename = "protocolEpoch", default)]
    pub protocol_epoch: Option<u64>,
    #[serde(rename = "referenceStorage", default)]
    pub reference_storage: Option<u8>,
    pub next: capture::CaptureConfiguration,
    pub profile: Value,
    pub witness: String,
}

pub(crate) fn commit(db: &Connection, request: &UpgradeCommit) -> Result<String, String> {
    if request.bytes.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级提交超过预算".into());
    }
    let bytes = STANDARD.decode(&request.bytes).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级提交超过预算".into());
    }
    commit_changes(db, request, UpgradeChanges::Flat(&bytes))
}

pub(crate) fn commit_stream(
    db: &Connection,
    scope: &CaptureScope,
    expected: &str,
    plan: &UpgradePlan,
    changes: &mut replica_native::ChangesetSource<'_>,
) -> Result<String, String> {
    let request = UpgradeCommit {
        protocol_epoch: plan.protocol_epoch,
        reference_storage: plan.reference_storage,
        scope: scope.clone(),
        expected: expected.into(),
        bytes: String::new(),
        next: plan.next.clone(),
        profile: plan.profile.clone(),
        witness: plan.witness.clone(),
    };
    if changes.bytes == 0 {
        changes.read(|_| Ok(()))?;
        commit_changes(db, &request, UpgradeChanges::Flat(&[]))
    } else {
        commit_changes(db, &request, UpgradeChanges::Stream(changes))
    }
}

pub(super) fn row_basis(db: &Connection) -> Result<(Vec<u8>, String), String> {
    let checkpoint: Vec<u8> = db
        .query_row(
            "SELECT checkpoint FROM replica_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let checkpoint: Value =
        serde_json::from_slice(&checkpoint).map_err(|_| "REPLICA_STORAGE_DAMAGED: 原检查点损坏")?;
    let dictionary = checkpoint["id"]
        .as_str()
        .ok_or("REPLICA_STORAGE_DAMAGED: 原检查点身份缺失")?
        .as_bytes()
        .to_vec();
    let profile = checkpoint["profile"]
        .as_str()
        .ok_or("REPLICA_STORAGE_DAMAGED: 原检查点规则缺失")?
        .to_owned();
    Ok((dictionary, profile))
}

enum UpgradeChanges<'a, 'b> {
    Flat(&'a [u8]),
    Stream(&'a mut replica_native::ChangesetSource<'b>),
}
fn validate_metadata_changes(
    db: &Connection,
    request: &UpgradeCommit,
    tables: &[String],
    materializing_unknown: bool,
    changes: &mut UpgradeChanges<'_, '_>,
) -> Result<
    (
        super::replica_row_reencoding::RowOriginProofs,
        Option<String>,
        Option<super::replica_upgrade_unknown::UnknownReplay>,
    ),
    String,
> {
    let next = &request.next;
    let legacy:bool=db.query_row("SELECT materialized=CAST('replica-rows-v1' AS BLOB) FROM replica_state WHERE id='main'",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    let mut column_names = BTreeMap::new();
    let physical_tables: HashSet<&str> = request.profile["tables"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|table| table["appendOnly"] == true)
        .filter_map(|table| table["name"].as_str())
        .filter(|name| {
            request.profile["definition"]["policies"][*name]["rowSnapshot"].as_str()
                == Some("immutable-physical@1")
        })
        .collect();
    let mut original_basis: Option<(Vec<u8>, String)> = None;
    let origins = super::replica_row_reencoding::RowOriginProofs::new()?;
    let mut references = if super::replica_reference_storage::integer(db)? {
        Some(super::replica_reference_storage::ReferenceLookup::new(db)?)
    } else {
        None
    };
    let profile: Value = if materializing_unknown {
        serde_json::from_str(&request.witness)
            .map_err(|_| "REPLICA_UPGRADE_INVALID: 规则见证损坏")?
    } else {
        Value::Null
    };
    let mut replay = materializing_unknown
        .then(|| {
            super::replica_upgrade_unknown::UnknownReplay::load(
                db,
                &profile,
                &request.scope.configuration,
            )
        })
        .transpose()?;
    let mut validate = |row: replica_native::RowChange| {
        let table = row.table();
        if table == "replica_field_objects" {
            return super::replica_field_objects::Install::default().inspect(&row);
        }
        if !(materializing_unknown && tables.iter().any(|name| name == table))
            && ![
                "replica_state",
                "replica_rows",
                "replica_row_origins",
                "replica_reference_basis",
                "replica_inbox",
                "replica_identity",
                "replica_applications",
                "schema_meta",
                "replica_unknown_state",
                "replica_reference_index",
                "replica_reference_index_state",
            ]
            .contains(&table)
        {
            return Err("REPLICA_UPGRADE_INVALID: 升级安装不能覆盖用户事实或原发件".into());
        }
        if !column_names.contains_key(table) {
            let mut query = db
                .prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")
                .map_err(|e| e.to_string())?;
            let names = query
                .query_map([table], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            column_names.insert(table.to_string(), names);
        }
        let columns = column_names
            .get(table)
            .ok_or("REPLICA_UPGRADE_INVALID: 元数据列缺失")?;
        // 未知输入已由旧端按同代次核验；完整重放可按新表约束重新裁决旧操作。
        if let Some(proof) = replay.as_mut() {
            if tables.iter().any(|name| name == table) {
                let definition = profile["tables"]
                    .as_array()
                    .and_then(|tables| tables.iter().find(|t| t["name"] == table))
                    .ok_or("REPLICA_UPGRADE_INVALID: 业务表规则缺失")?;
                return proof.fact(&row, definition, columns);
            }
            if table == "replica_unknown_state" && row.operation() == "delete" {
                proof.remove(&row)?;
            }
            if table == "replica_applications"
                && (row.operation() != "update" || row.changes_column(1))
            {
                proof.outcome(&row)?;
            }
        }
        let updates_only = |allowed: &[&str]| {
            row.operation() == "update"
                && columns.iter().enumerate().all(|(index, name)| {
                    allowed.contains(&name.as_str()) || !row.changes_column(index)
                })
        };
        let allowed = match table {
            "replica_state" => updates_only(&["profile_hash", "revision", "materialized"]),
            "replica_rows" => {
                if materializing_unknown && row.operation() == "insert" {
                    columns
                        .iter()
                        .position(|name| name == "baseline")
                        .is_some_and(|index| row.new_is_null(index))
                } else if updates_only(&["materialized"]) {
                    true
                } else if updates_only(&["baseline", "materialized"]) {
                    let baseline = columns
                        .iter()
                        .position(|name| name == "baseline")
                        .ok_or("REPLICA_UPGRADE_INVALID: 原基线列缺失")?;
                    let reference: [String; 3] =
                        if let Some(index) = columns.iter().position(|name| name == "id") {
                            references
                                .as_mut()
                                .ok_or("REPLICA_UPGRADE_INVALID: 原行地址布局缺失")?
                                .reference(
                                    row.integer_key(index)
                                        .ok_or("REPLICA_UPGRADE_INVALID: 原行地址缺失")?,
                                )?
                        } else {
                            let key = columns
                                .iter()
                                .position(|name| name == "row_key")
                                .and_then(|index| row.text_key(index))
                                .ok_or("REPLICA_UPGRADE_INVALID: 原行身份缺失")?;
                            serde_json::from_str(key)
                                .map_err(|_| "REPLICA_UPGRADE_INVALID: 原行身份损坏")?
                        };
                    let (old, new) = row
                        .reencoded_bytes(baseline)
                        .ok_or("REPLICA_UPGRADE_INVALID: 基线转换缺少前后原值")?;
                    let new_witness = new.starts_with(&[0x54, 0x57]);
                    if !legacy && !new_witness && !old.starts_with(&[0x54, 0x57]) {
                        return Err(
                            "REPLICA_UPGRADE_INVALID: 原基线只能无损转换为已声明见证".into()
                        );
                    }
                    if original_basis.is_none() {
                        original_basis = Some(row_basis(db)?);
                    }
                    let (dictionary, _) =
                        original_basis.as_ref().ok_or("REPLICA_STORAGE_DAMAGED")?;
                    if let Some(proof) = super::replica_row_reencoding::preserves_row(
                        old,
                        new,
                        [&reference[0], &reference[1], &reference[2]],
                        dictionary,
                    )? {
                        if new_witness && !physical_tables.contains(reference[0].as_str()) {
                            return Err("REPLICA_UPGRADE_INVALID: 不可变行见证缺少显式声明".into());
                        }
                        origins.remember(proof)?;
                    }
                    true
                } else {
                    false
                }
            }
            "replica_inbox" => updates_only(&["event_id", "status", "detail"]),
            "replica_identity" => {
                !columns.iter().any(|name| name == "id")
                    || row.operation() == "insert"
                    || updates_only(&["local_key"])
            }
            "replica_applications" => true,
            "replica_reference_basis" => {
                if !updates_only(&["material"]) || row.text_key(0) != Some("main") {
                    false
                } else {
                    let index = columns
                        .iter()
                        .position(|name| name == "material")
                        .ok_or("REPLICA_UPGRADE_INVALID: 引用基准列缺失")?;
                    let (old, new) = row
                        .reencoded_bytes(index)
                        .ok_or("REPLICA_UPGRADE_INVALID: 引用基准完成标记缺少原值")?;
                    super::replica_reference_storage::validate_completion(old, new)?;
                    true
                }
            }
            "replica_row_origins" => row.operation() == "insert",
            "replica_unknown_state" => materializing_unknown && row.operation() == "delete",
            "replica_reference_index" | "replica_reference_index_state" => true,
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
        Ok(())
    };
    match changes {
        UpgradeChanges::Flat(bytes) => {
            for row in replica_native::inspect(bytes)? {
                validate(row)?;
            }
        }
        UpgradeChanges::Stream(source) => source.visit(&mut validate)?,
    }
    drop(validate);
    if let Some(replay) = replay.as_mut() {
        replay.prepare(db, &request.scope.configuration, &profile)?;
    }
    Ok((origins, original_basis.map(|(_, profile)| profile), replay))
}
fn commit_changes(
    db: &Connection,
    request: &UpgradeCommit,
    mut changes: UpgradeChanges<'_, '_>,
) -> Result<String, String> {
    let timing = std::time::Instant::now();
    let previous = &request.scope.configuration;
    upgrade_timing(timing, "started", previous);
    let next = &request.next;
    if request
        .reference_storage
        .is_some_and(|version| version != 2)
    {
        return Err("REPLICA_UPGRADE_INVALID: 本机引用表示不受支持，原材料保留".into());
    }
    if previous.source_id != next.source_id
        || previous.generation != next.generation
        || previous.epoch != next.epoch
        || previous.actor != next.actor
        || !previous
            .tables
            .iter()
            .all(|name| next.tables.contains(name))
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
            tables: tables.clone(),
            sequences: BTreeMap::new(),
            profile: request.witness.clone(),
            rollup: None,
        },
        next,
    )?;
    let epoch: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|e| e.to_string())?;
    let has_unknown: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_unknown_state')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut readable_epochs = vec![epoch["protocolEpoch"].clone()];
    if let Some(previous) = epoch["compatibleReadEpochs"].as_array() {
        readable_epochs.extend(previous.iter().cloned());
    }
    let readable_epochs = serde_json::to_string(&readable_epochs).map_err(|e| e.to_string())?;
    let materializing_unknown = request.protocol_epoch == epoch["protocolEpoch"].as_u64()
        && request.protocol_epoch.is_some()
        && has_unknown
        && db.query_row("SELECT EXISTS(SELECT 1 FROM replica_unknown_state) AND NOT EXISTS(SELECT 1 FROM replica_schema_versions WHERE protocol_epoch NOT IN(SELECT value FROM json_each(?1)))", [readable_epochs], |row| row.get::<_, bool>(0))
            .map_err(|e| e.to_string())?;
    let legacy:bool=db.query_row("SELECT materialized=CAST('replica-rows-v1' AS BLOB) FROM replica_state WHERE id='main'",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    let mut validation = if !materializing_unknown
        && (request.reference_storage != Some(2) || super::replica_reference_storage::integer(db)?)
    {
        Some(validate_metadata_changes(
            db,
            request,
            &tables,
            materializing_unknown,
            &mut changes,
        )?)
    } else {
        None
    };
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
            upgrade_timing(timing, "schema-ready", previous);
            if request.reference_storage == Some(2) {
                super::replica_reference_storage::migrate(tx)?;
            }
            upgrade_timing(timing, "references-ready", previous);
            let (origins, original_profile, replay) = match validation.take() {
                Some(validation) => validation,
                None => validate_metadata_changes(
                    db,
                    request,
                    &tables,
                    materializing_unknown,
                    &mut changes,
                )?,
            };
            upgrade_timing(timing, "metadata-validated", previous);
            match &mut changes {
                UpgradeChanges::Flat(bytes) => {
                    replica_commit::apply_in_transaction(tx, bytes, &BTreeMap::new(), &next.tables)?
                }
                UpgradeChanges::Stream(source) => replica_commit::apply_stream_in_transaction(
                    tx,
                    source,
                    &BTreeMap::new(),
                    &next.tables,
                )?,
            }
            if let Some(replay) = replay {
                replay.verify(
                    tx,
                    previous,
                    &serde_json::from_str(&request.witness)
                        .map_err(|_| "REPLICA_UPGRADE_INVALID: 规则见证损坏")?,
                )?;
            }
            upgrade_timing(timing, "changes-applied", previous);
            if let Some(profile) = &original_profile {
                origins.verify(tx, profile)?;
            }
            upgrade_timing(timing, "origins-verified", previous);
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
            if legacy {
                let ready:bool=tx.query_row("SELECT materialized IN(CAST('replica-rows-v2' AS BLOB),CAST('replica-rows-v3' AS BLOB)) FROM replica_state WHERE id='main'",[],|row|row.get(0)).map_err(|e|e.to_string())?;
                if !ready {
                    return Err("REPLICA_UPGRADE_INVALID: 旧行转换尚未完整提交".into());
                }
            }
            Ok(())
        },
    )?;
    upgrade_timing(timing, "committed", previous);
    if request.reference_storage == Some(2) {
        super::replica_metadata_pack::pack(db, true)?;
    }
    upgrade_timing(timing, "metadata-packed", previous);
    replica_commit::token(db)
}

fn upgrade_timing(
    started: std::time::Instant,
    phase: &'static str,
    configuration: &capture::CaptureConfiguration,
) {
    super::replica_diagnostics::upgrade_phase(configuration, phase, started.elapsed());
    #[cfg(test)]
    if std::env::var("TAU_NATIVE_UPGRADE_TIMING").ok().as_deref() == Some("1") {
        eprintln!(
            "TAU_NATIVE_UPGRADE_PHASE: {phase} {}",
            started.elapsed().as_millis()
        );
    }
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum UpgradeRequest {
    Observe,
    Resume {
        scope: CaptureScope,
    },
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
            UpgradeRequest::Resume { scope } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                let directory = app.path().app_cache_dir().map_err(|e|e.to_string())?.join("replica-changes");
                let token = super::replica_changeset_transfer::resume_upgrade(&db, &scope, &directory)?;
                Ok(json!({"resumed":token.is_some()}))
            }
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
    #[test]
    fn file_preview_migrates_only_owned_copy_and_refuses_unconfirmed_native_capture() {
        use super::super::replica_snapshot as snapshots;
        let _registry = snapshots::SNAPSHOT_TEST_LOCK.lock().unwrap();
        let (db, scope) = fixture(true);
        let before = material(&db);
        let directory =
            std::env::temp_dir().join(format!("tau-upgrade-file-{}", uuid::Uuid::new_v4()));
        let raw_scope = json!({"database":scope.database,"configuration":scope.configuration});
        let request =
            serde_json::from_value(json!({"scope":raw_scope,"purpose":"upgrade"})).unwrap();
        let observed = snapshots::open(&db, &request, &directory).unwrap();
        assert!(!has_new_column(&db));
        let prepared = snapshots::seal(observed).unwrap();
        let files = std::fs::read_dir(&directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 1);
        let copy =
            Connection::open_with_flags(&files[0], rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        assert!(has_new_column(&copy));
        assert_eq!(
            prepared["bytes"].as_u64().unwrap(),
            std::fs::metadata(&files[0]).unwrap().len()
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(payload) FROM replica_events WHERE id='unconfirmed'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FFCAFEBABE"
        );
        assert_eq!(material(&db), before);
        assert!(!has_new_column(&db));
        drop(copy);
        let release =
            serde_json::from_value(json!({"scope":raw_scope,"id":prepared["id"]})).unwrap();
        snapshots::release(&release).unwrap();
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE home_panel_layout SET hidden=1-hidden", [])
            .unwrap();
        tx.commit().unwrap();
        let queued = material(&db);
        assert!(snapshots::open(&db, &request, &directory)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert_eq!(material(&db), queued);
        assert!(!has_new_column(&db));
        std::fs::remove_dir(directory).unwrap();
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
            "UPDATE replica_state SET profile_hash=?1,revision=revision+1,materialized=CAST('replica-rows-v3' AS BLOB)",
            [&hash],
        )
        .unwrap();
        plan.execute_batch("UPDATE replica_rows SET materialized=x'FF00'")
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        UpgradeCommit {
            protocol_epoch: None,
            reference_storage: None,
            scope,
            next,
            expected: replica_commit::token(db).unwrap(),
            bytes: STANDARD.encode(bytes),
            profile: json!({"version":1,"hash":hash,"tables":[{"name":"home_panel_layout"}]}),
            witness,
        }
    }

    unsafe extern "C" fn deny_written_commit(
        context: *mut c_void,
        action: c_int,
        first: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION
            && !first.is_null()
            && CStr::from_ptr(first).to_bytes() == b"COMMIT"
            && ffi::sqlite3_txn_state(context.cast(), std::ptr::null()) == ffi::SQLITE_TXN_WRITE
        {
            ffi::SQLITE_DENY
        } else {
            ffi::SQLITE_OK
        }
    }

    #[test]
    fn sealed_upgrade_survives_failed_commit_and_reopen_but_refuses_changed_or_damaged_material() {
        let _registry = super::super::replica_snapshot::SNAPSHOT_TEST_LOCK
            .lock()
            .unwrap();
        use super::super::replica_changeset_transfer as transfer;
        for fault in [
            "none",
            "source",
            "stream",
            "manifest",
            "scope",
            "revision",
            "ambiguous",
        ] {
            let directory =
                std::env::temp_dir().join(format!("tau-upgrade-resume-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&directory).unwrap();
            let file = directory.join("main.db");
            let cache = directory.join("changes");
            let (original, scope) = fixture(true);
            let (_, image) = replica_commit::snapshot(&original).unwrap();
            std::fs::write(&file, image).unwrap();
            drop(original);
            let db = Connection::open(&file).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON")
                .unwrap();
            let input = request(&db, scope.clone());
            let bytes = STANDARD.decode(&input.bytes).unwrap();
            let sha256 = format!("{:x}", Sha256::digest(&bytes));
            let open = serde_json::from_value(json!({"command":"open","scope":scope,"expected":input.expected,"bytes":bytes.len(),"sha256":sha256,"target":{"kind":"upgrade","plan":{"next":input.next,"profile":input.profile,"witness":input.witness}}})).unwrap();
            let opened = transfer::execute(&db, open, &cache).unwrap();
            let id = opened["id"].as_str().unwrap();
            let write = serde_json::from_value(
                json!({"command":"write","scope":scope,"id":id,"offset":0,"bytes":input.bytes}),
            )
            .unwrap();
            transfer::execute(&db, write, &cache).unwrap();
            let before = material(&db);
            unsafe {
                ffi::sqlite3_set_authorizer(
                    db.handle(),
                    Some(deny_written_commit),
                    db.handle().cast(),
                );
            }
            let commit =
                serde_json::from_value(json!({"command":"commit","scope":scope,"id":id})).unwrap();
            let error = transfer::execute(&db, commit, &cache).unwrap_err();
            assert!(error.contains("not authorized"), "{error}");
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
            }
            assert_eq!(material(&db), before);
            assert!(!has_new_column(&db));
            transfer::release(&scope, Some(id)).unwrap();
            let manifest = std::fs::read_dir(&cache)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| path.extension().is_some_and(|ext| ext == "json"))
                .expect("failed commit must retain its sealed upgrade");
            let binary = manifest.with_extension("bin");
            assert_eq!(std::fs::read(&binary).unwrap(), bytes);
            drop(db);
            let db = Connection::open(&file).unwrap();
            db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
            assert_ne!(replica_commit::token(&db).unwrap(), input.expected);
            if fault == "source" {
                db.execute("UPDATE home_panel_layout SET sort=sort+1", [])
                    .unwrap();
            } else if fault == "stream" {
                let mut damaged = bytes.clone();
                damaged[0] ^= 1;
                std::fs::write(&binary, damaged).unwrap();
            } else if fault == "manifest" {
                let mut value: Value =
                    serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
                value["material"]["plan"]["witness"] = json!("damaged");
                std::fs::write(&manifest, serde_json::to_vec(&value).unwrap()).unwrap();
            } else if fault == "revision" || fault == "ambiguous" {
                let mut value: Value =
                    serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
                if fault == "revision" {
                    value["material"]["schemaRevision"] =
                        json!(migrator::main_schema_version() + 1);
                } else {
                    value["material"]["plan"]["protocolEpoch"] = json!(1);
                }
                value["sha256"] =
                    json!(super::super::replica_json::canonical_hash(&value["material"]).unwrap());
                let target = if fault == "revision" {
                    manifest.clone()
                } else {
                    let target = cache.join(format!("upgrade-{}.json", uuid::Uuid::new_v4()));
                    std::fs::copy(&binary, target.with_extension("bin")).unwrap();
                    target
                };
                std::fs::write(target, serde_json::to_vec(&value).unwrap()).unwrap();
            }
            let mut candidate = scope.clone();
            if fault == "scope" {
                candidate.configuration.actor = "another device".into();
            }
            let retained = material(&db);
            let resumed = transfer::resume_upgrade(&db, &candidate, &cache).unwrap();
            if fault == "none" {
                assert!(resumed.is_some());
                assert!(has_new_column(&db));
                capture::verify_configuration(&db, &input.next).unwrap();
                assert!(!manifest.exists() && !binary.exists());
                assert_eq!(db.query_row("SELECT hex(checkpoint)||':'||hex(payload) FROM replica_state CROSS JOIN replica_events",[],|row|row.get::<_,String>(0)).unwrap(),"CAFE:00FFCAFEBABE");
                assert_eq!(
                    db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                        .get::<_, String>(0))
                        .unwrap(),
                    "unconfirmed"
                );
                assert_eq!(
                    db.query_row("SELECT hex(baseline) FROM replica_rows", [], |row| row
                        .get::<_, String>(
                        0
                    ))
                    .unwrap(),
                    "0001FF"
                );
            } else {
                assert!(
                    resumed.is_none(),
                    "{fault} must not install a cached upgrade"
                );
                assert_eq!(material(&db), retained);
                assert!(!has_new_column(&db));
                assert!(manifest.exists() && binary.exists());
            }
            assert_eq!(
                db.pragma_query_value(None, "integrity_check", |row| row.get::<_, String>(0))
                    .unwrap(),
                "ok"
            );
            drop(db);
            std::fs::remove_dir_all(directory).unwrap();
        }
    }
    #[test]
    fn additive_unknown_materialization_is_atomic_and_never_rewrites_original_packets() {
        let (db, scope) = fixture(true);
        let mut input = request(&db, scope);
        let (plan, _) = fixture(false);
        let version: Value = serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/replication-version.json"
        ))
        .unwrap();
        let epoch = version["protocolEpoch"].as_u64().unwrap();
        let definition = json!({"version":1,"tables":[{"name":"home_panel_layout","primaryKey":["panel_id"],"columns":[{"name":"panel_id"},{"name":"sort"},{"name":"hidden"},{"name":"update_time"}],"fields":[{"id":"hidden","columns":["hidden"]}]}]});
        input.witness = super::super::replica_json::canonical_bytes(&definition)
            .map(|b| String::from_utf8(b).unwrap())
            .unwrap();
        input.next.profile_hash = format!("{:x}", Sha256::digest(input.witness.as_bytes()));
        input.profile = definition;
        input.profile["hash"] = json!(input.next.profile_hash);
        let field = json!({"kind":"values","values":[{"kind":"integer","value":"1"}]});
        let remote = json!({"id":"remote#1","source":"source","epoch":"epoch","protocol":1,"profile":input.next.profile_hash,"mutations":[{"kind":"update","row":{"table":"home_panel_layout","key":"global","birth":"birth"},"fields":{"hidden":field}}]});
        for connection in [&db, &plan] {
            connection
                .execute(
                    "INSERT INTO replica_schema_versions VALUES(?1,?2,52,x'CAFE')",
                    params![input.next.profile_hash, epoch],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_events VALUES('remote#1','remote',1,1,?1,0)",
                    [super::super::replica_json::canonical_bytes(&remote).unwrap()],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_applications VALUES('remote#1','applied','{}')",
                    [],
                )
                .unwrap();
            connection.execute("INSERT INTO replica_unknown_state VALUES('home_panel_layout','global','birth','hidden','remote#1',?1,?2)",params![input.next.profile_hash,super::super::replica_json::canonical_bytes(&field).unwrap()]).unwrap();
            let partial = json!({"kind":"update","row":{"table":"home_panel_layout","key":"global","birth":"birth"},"fields":{"hidden":field,"future":field}});
            let packet = json!({"protocol":1,"source":"source","epoch":"epoch","id":"remote#2","profile":input.next.profile_hash,"mutations":[partial]});
            connection
                .execute(
                    "INSERT INTO replica_events VALUES('remote#2','remote',2,2,?1,0)",
                    [super::super::replica_json::canonical_bytes(&packet).unwrap()],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_applications VALUES('remote#2','applied','{}')",
                    [],
                )
                .unwrap();
            connection.execute("INSERT INTO replica_unknown_state VALUES('home_panel_layout','global','birth','*','remote#2',?1,?2)",params![input.next.profile_hash,super::super::replica_json::canonical_bytes(&partial).unwrap()]).unwrap();
            connection
                .execute(
                    "UPDATE replica_rows SET global_key='global' WHERE row_key='row'",
                    [],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_identity VALUES('home_panel_layout','global','birth',?1)",
                    [br#"[{"kind":"text","value":"original"}]"#.as_slice()],
                )
                .unwrap();
        }
        let mut session = Session::new(&plan).unwrap();
        for table in [
            "replica_state",
            "replica_rows",
            "replica_unknown_state",
            "home_panel_layout",
        ] {
            session.attach(Some(table)).unwrap();
        }
        plan.execute(
            "UPDATE replica_state SET profile_hash=?1,revision=revision+1",
            [&input.next.profile_hash],
        )
        .unwrap();
        plan.execute_batch("UPDATE home_panel_layout SET hidden=1;DELETE FROM replica_unknown_state WHERE field_id='hidden'").unwrap();
        let logical = json!({"ref":{"table":"home_panel_layout","key":"global","birth":"birth"},"deleted":false,"lifecycleEvent":"init","fields":{"hidden":{"event":"remote#1","value":field}}});
        plan.execute(
            "UPDATE replica_rows SET materialized=?1",
            [super::super::replica_json::canonical_bytes(&logical).unwrap()],
        )
        .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        input.bytes = STANDARD.encode(bytes);
        input.expected = replica_commit::token(&db).unwrap();
        let original = material(&db);
        let install = |input: &UpgradeCommit| {
            let bytes = STANDARD.decode(&input.bytes).unwrap();
            let hash = format!("{:x}", Sha256::digest(&bytes));
            let mut reader = std::io::Cursor::new(bytes);
            let size = reader.get_ref().len() as u64;
            let mut changes =
                replica_native::ChangesetSource::new(&mut reader, size, &hash).unwrap();
            commit_stream(
                &db,
                &input.scope,
                &input.expected,
                &UpgradePlan {
                    protocol_epoch: input.protocol_epoch,
                    reference_storage: None,
                    next: input.next.clone(),
                    profile: input.profile.clone(),
                    witness: input.witness.clone(),
                },
                &mut changes,
            )
        };
        assert!(install(&input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        input.protocol_epoch = Some(epoch + 1);
        assert!(install(&input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        assert_eq!(material(&db), original);
        input.protocol_epoch = Some(epoch);
        let valid = input.bytes.clone();
        for (change, undo) in [
            (
                "UPDATE home_panel_layout SET hidden=7",
                "UPDATE home_panel_layout SET hidden=1",
            ),
            (
                "UPDATE home_panel_layout SET hidden=0",
                "UPDATE home_panel_layout SET hidden=1",
            ),
            (
                "INSERT INTO home_panel_layout VALUES('sibling',0,1,1)",
                "DELETE FROM home_panel_layout WHERE panel_id='sibling'",
            ),
            (
                "UPDATE home_panel_layout SET sort=sort+1",
                "UPDATE home_panel_layout SET sort=sort-1",
            ),
        ] {
            plan.execute_batch(change).unwrap();
            let mut unrelated = Vec::new();
            session.changeset_strm(&mut unrelated).unwrap();
            input.bytes = STANDARD.encode(unrelated);
            input.expected = replica_commit::token(&db).unwrap();
            assert!(install(&input)
                .unwrap_err()
                .contains("REPLICA_UPGRADE_INVALID"));
            assert_eq!(material(&db), original);
            plan.execute_batch(undo).unwrap();
        }
        plan.execute("DELETE FROM replica_unknown_state WHERE field_id='*'", [])
            .unwrap();
        let mut truncated = Vec::new();
        session.changeset_strm(&mut truncated).unwrap();
        input.bytes = STANDARD.encode(truncated);
        input.expected = replica_commit::token(&db).unwrap();
        assert!(install(&input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        input.bytes = valid;
        input.expected = replica_commit::token(&db).unwrap();
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
        }
        let error = install(&input).unwrap_err();
        assert!(error.contains("not authorized"), "{error}");
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
        }
        assert_eq!(material(&db), original);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_unknown_state WHERE field_id='hidden'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert!(!has_new_column(&db));
        input.expected = replica_commit::token(&db).unwrap();
        install(&input).unwrap();
        assert!(has_new_column(&db));
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_unknown_state WHERE field_id='*'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT hidden FROM home_panel_layout", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_unknown_state WHERE field_id='hidden'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT hex(baseline) FROM replica_rows", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "0001FF"
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(payload) FROM replica_events WHERE id='unconfirmed'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FFCAFEBABE"
        );
        assert_eq!(
            db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "unconfirmed"
        );
        capture::verify_configuration(&db, &input.next).unwrap();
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
    #[ignore = "requires the synthetic Node/WASM immutable witness corpus"]
    fn immutable_row_conversion_checks_shared_origins_and_retries_failed_native_commit() {
        fn bytes(value: &Value) -> Vec<u8> {
            value
                .as_str()
                .unwrap()
                .as_bytes()
                .chunks_exact(2)
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect()
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .canonicalize()
            .unwrap()
            .join("output/replica-business");
        let directory =
            std::path::PathBuf::from(std::env::var("TAU_ROW_WITNESS_CORPUS_DIRECTORY").unwrap())
                .canonicalize()
                .unwrap();
        assert!(directory.starts_with(root));
        let case: Value =
            serde_json::from_slice(&std::fs::read(directory.join("Node-0.json")).unwrap()).unwrap();
        for integer in [false, true] {
            for streamed in [false, true] {
                let install = |db: &Connection, input: &UpgradeCommit| {
                    if !streamed {
                        return commit(db, input);
                    }
                    let bytes = STANDARD.decode(&input.bytes).unwrap();
                    let hash = format!("{:x}", Sha256::digest(&bytes));
                    let mut reader = std::io::Cursor::new(bytes);
                    let length = reader.get_ref().len() as u64;
                    let mut changes =
                        replica_native::ChangesetSource::new(&mut reader, length, &hash).unwrap();
                    commit_stream(
                        db,
                        &input.scope,
                        &input.expected,
                        &UpgradePlan {
                            protocol_epoch: input.protocol_epoch,
                            reference_storage: input.reference_storage,
                            next: input.next.clone(),
                            profile: input.profile.clone(),
                            witness: input.witness.clone(),
                        },
                        &mut changes,
                    )
                };
                let table = case["ref"]["table"].as_str().unwrap();
                let key = serde_json::to_string(&[
                    table,
                    case["ref"]["key"].as_str().unwrap(),
                    case["ref"]["birth"].as_str().unwrap(),
                ])
                .unwrap();
                let (mut db, scope) = fixture(false);
                let (mut plan, _) = fixture(false);
                for connection in [&mut db, &mut plan] {
                    connection
                        .execute_batch(&format!("CREATE TABLE \"{table}\"(id INTEGER PRIMARY KEY)"))
                        .unwrap();
                    connection.execute_batch("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
                    connection.execute("UPDATE replica_state SET checkpoint=?1,materialized=CAST('replica-rows-v2' AS BLOB)",[serde_json::to_vec(&json!({"id":case["dictionary"],"profile":case["profile"]})).unwrap()]).unwrap();
                    connection.execute("UPDATE replica_rows SET row_key=?1,table_name=?2,global_key=?3,birth=?4,baseline=?5,materialized=NULL",params![key,table,case["ref"]["key"].as_str().unwrap(),case["ref"]["birth"].as_str().unwrap(),bytes(&case["binary"])]).unwrap();
                }
                let original = material(&db);
                let mut input = request(&db, scope);
                input.witness = json!({"version":1,"tables":[{"name":"home_panel_layout"},{"name":table,"appendOnly":true}]}).to_string();
                input.next.profile_hash = format!("{:x}", Sha256::digest(input.witness.as_bytes()));
                input.next.tables.push(table.to_owned());
                input.next.tables.sort();
                input.profile = json!({"version":1,"hash":input.next.profile_hash,"tables":[{"name":"home_panel_layout"},{"name":table,"appendOnly":true}],"definition":{"version":1,"catalog":[],"policies":{table:{"rowSnapshot":"immutable-physical@1"}}}});
                if integer {
                    let tx = plan.transaction().unwrap();
                    super::super::replica_reference_storage::migrate(&tx).unwrap();
                    tx.commit().unwrap();
                    input.reference_storage = Some(2);
                }
                let mut session = Session::new(&plan).unwrap();
                for name in [
                    "replica_rows",
                    "replica_row_origins",
                    "replica_state",
                    "replica_reference_basis",
                ] {
                    session.attach(Some(name)).unwrap();
                }
                plan.execute("UPDATE replica_state SET profile_hash=?1,revision=revision+1,materialized=CAST('replica-rows-v3' AS BLOB)",[&input.next.profile_hash]).unwrap();
                plan.execute(
                    "UPDATE replica_rows SET baseline=?1",
                    [bytes(&case["witness"])],
                )
                .unwrap();
                let origin = &case["origin"];
                plan.execute(
                    "INSERT INTO replica_row_origins VALUES(?1,?2,?3,?4,?5,?6)",
                    params![
                        origin["id"].as_str().unwrap().parse::<i64>().unwrap(),
                        origin["profile_hash"].as_str().unwrap(),
                        origin["event_id"].as_str().unwrap(),
                        "incorrect",
                        origin["clock"].as_str().unwrap(),
                        origin["sequence"].as_str().unwrap()
                    ],
                )
                .unwrap();
                let encoded = |session: &mut Session<'_>| {
                    let mut bytes = Vec::new();
                    session.changeset_strm(&mut bytes).unwrap();
                    STANDARD.encode(bytes)
                };
                if integer {
                    let tx = plan.unchecked_transaction().unwrap();
                    super::super::replica_reference_storage::finalize_baseline(&tx).unwrap();
                    tx.commit().unwrap();
                }
                input.bytes = encoded(&mut session);
                assert!(install(&db, &input)
                    .unwrap_err()
                    .contains("REPLICA_STORAGE_DAMAGED"));
                assert_eq!(material(&db), original);
                assert_eq!(
                    db.query_row("SELECT count(*) FROM replica_row_origins", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    0
                );
                plan.execute(
                    "UPDATE replica_row_origins SET actor=?1",
                    [origin["actor"].as_str().unwrap()],
                )
                .unwrap();
                input.bytes = encoded(&mut session);
                input.expected = replica_commit::token(&db).unwrap();
                unsafe {
                    ffi::sqlite3_set_authorizer(
                        db.handle(),
                        Some(deny_commit),
                        std::ptr::null_mut(),
                    );
                }
                let error = install(&db, &input).unwrap_err();
                assert!(error.contains("not authorized"), "{error}");
                unsafe {
                    ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
                }
                assert_eq!(material(&db), original);
                assert_eq!(
                    db.query_row("SELECT count(*) FROM replica_row_origins", [], |row| row
                        .get::<_, i64>(0))
                        .unwrap(),
                    0
                );
                input.expected = replica_commit::token(&db).unwrap();
                install(&db, &input).unwrap();
                assert_eq!(
                    db.query_row("SELECT baseline FROM replica_rows", [], |row| row
                        .get::<_, Vec<u8>>(0))
                        .unwrap(),
                    bytes(&case["witness"])
                );
                assert_eq!(
                    super::super::replica_reference_storage::integer(&db).unwrap(),
                    integer
                );
                assert_eq!(required(&db).unwrap(), !integer);
                assert_eq!(
            db.query_row(
                "SELECT hex(payload)||':'||event_id FROM replica_events CROSS JOIN replica_outbox",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FFCAFEBABE:unconfirmed"
        );
                assert_eq!(
                    db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                        .unwrap(),
                    "ok"
                );
                assert!(!db
                    .prepare("PRAGMA foreign_key_check")
                    .unwrap()
                    .exists([])
                    .unwrap());
            }
        }
    }
    #[test]
    fn schema_metadata_and_capture_switch_commit_together_and_retry_after_real_commit_failure() {
        for streamed in [false, true] {
            let install = |db: &Connection, input: &UpgradeCommit| {
                if !streamed {
                    return commit(db, input);
                }
                let bytes = STANDARD.decode(&input.bytes).unwrap();
                let hash = format!("{:x}", Sha256::digest(&bytes));
                let mut reader = std::io::Cursor::new(bytes);
                let length = reader.get_ref().len() as u64;
                let mut changes =
                    replica_native::ChangesetSource::new(&mut reader, length, &hash).unwrap();
                commit_stream(
                    db,
                    &input.scope,
                    &input.expected,
                    &UpgradePlan {
                        protocol_epoch: None,
                        reference_storage: None,
                        next: input.next.clone(),
                        profile: input.profile.clone(),
                        witness: input.witness.clone(),
                    },
                    &mut changes,
                )
            };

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
            assert!(install(&db, &input).unwrap_err().contains("not authorized"));
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
            }
            assert_eq!(material(&db), original);
            assert!(!has_new_column(&db));
            input.expected = replica_commit::token(&db).unwrap();
            db.execute_batch("CREATE TEMP TRIGGER reject_capture_upgrade BEFORE UPDATE ON replica_capture_state BEGIN SELECT RAISE(ABORT,'capture-upgrade-fault');END").unwrap();
            assert!(install(&db, &input)
                .unwrap_err()
                .contains("capture-upgrade-fault"));
            assert_eq!(material(&db), original);
            assert!(!has_new_column(&db));
            db.execute_batch("DROP TRIGGER reject_capture_upgrade")
                .unwrap();
            input.expected = replica_commit::token(&db).unwrap();
            install(&db, &input).unwrap();
            assert!(has_new_column(&db));
            capture::verify_configuration(&db, &input.next).unwrap();
            // 仅SQL注释改变也会更新主库指纹，复制规则与原事件不应因此重写。
            db.execute(
                "UPDATE schema_meta SET value='previous-comments' WHERE key='main_schema_hash'",
                [],
            )
            .unwrap();
            assert!(required(&db).unwrap());
            // 同结构版本新增本机控制表也须经原队列保全与原子升级，不能绕开SQL指纹。
            db.execute(
                "INSERT INTO replica_resource_gc_fences VALUES(?1,x'FF')",
                [[7u8; 32].as_slice()],
            )
            .unwrap();
            db.execute_batch("DROP TABLE replica_resource_gc_releases;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)")
                .unwrap();
            let before_refresh = material(&db);
            let mut refresh = request(
                &db,
                CaptureScope {
                    database: input.scope.database.clone(),
                    configuration: input.next.clone(),
                },
            );
            refresh.bytes.clear();
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
            }
            assert!(install(&db, &refresh)
                .unwrap_err()
                .contains("not authorized"));
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
            }
            assert_eq!(material(&db), before_refresh);
            assert!(!db
                .table_exists(None, "replica_resource_gc_releases")
                .unwrap());
            assert_eq!(
                db.query_row(
                    "SELECT hex(plan) FROM replica_resource_gc_fences",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
                "FF"
            );
            refresh.expected = replica_commit::token(&db).unwrap();
            install(&db, &refresh).unwrap();
            assert!(db.table_exists(None, "replica_resource_gc_fences").unwrap());
            assert!(db.table_exists(None, "replica_reference_targets").unwrap());
            assert!(db
                .table_exists(None, "replica_resource_gc_releases")
                .unwrap());
            assert_eq!(
                db.query_row(
                    include_str!(
                        "../../../../../packages/db-schema/schema/replica-resource-gc-held.sql"
                    ),
                    [],
                    |row| row.get::<_, bool>(0)
                )
                .unwrap(),
                true
            );
            assert!(!migrator::needs_main_initialization(&db).unwrap());
            assert!(required(&db).unwrap());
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
