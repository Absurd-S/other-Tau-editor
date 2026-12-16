use super::{main_connection::MainConnection, migrator, replica_registration};
use rusqlite::{ffi, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, WebviewWindow};

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ReplicaLibraryRequest {
    pub id: String,
    pub name: String,
    pub intent: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct CandidateMarker {
    format: String,
    version: u32,
    request: ReplicaLibraryRequest,
}

#[cfg(test)]
fn crash_at(stage: &str) {
    if std::env::var("TAU_NATIVE_CANDIDATE_CRASH").ok().as_deref() == Some(stage) {
        std::process::exit(95);
    }
}

pub(super) fn directory(path: &Path) -> Result<(), String> {
    match fs::create_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    if !fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .is_dir()
    {
        return Err("REPLICA_CANDIDATE_INVALID: 候选目录不能是链接或其他文件".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(super) fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    fs::File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|e| e.to_string())?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(super) fn claim_file(directory: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    claim_file_in(directory, name, bytes, directory)
}

pub(super) fn claim_file_in(
    directory: &Path,
    name: &str,
    bytes: &[u8],
    staging: &Path,
) -> Result<(), String> {
    let temporary = staging.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        let target = directory.join(name);
        // Android 沙盒拒绝硬链接。排他重命名保证并发认领不能覆盖原标记。
        #[cfg(target_os = "android")]
        {
            use rustix::fs::{renameat_with, RenameFlags, CWD};
            renameat_with(CWD, &temporary, CWD, &target, RenameFlags::NOREPLACE)?;
        }
        #[cfg(not(target_os = "android"))]
        fs::hard_link(&temporary, target)?;
        Ok::<_, std::io::Error>(())
    })();
    match result {
        Ok(()) => {
            #[cfg(not(target_os = "android"))]
            fs::remove_file(&temporary).map_err(|e| e.to_string())?;
        }
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(format!("REPLICA_CANDIDATE_IO: 无法写入配对标记：{error}"));
            }
        }
    }
    sync_directory(directory)
}

fn claim_ownership(directory: &Path, name: &str, id: &str) -> Result<(), String> {
    claim_file(directory, name, id.as_bytes())?;
    verify_ownership(directory, name, id)
}

fn verify_ownership(directory: &Path, name: &str, id: &str) -> Result<(), String> {
    let filename = directory.join(name);
    let ownership = fs::symlink_metadata(&filename).map_err(|e| e.to_string())?;
    if !ownership.is_file()
        || ownership.len() > 128
        || fs::read(filename).map_err(|e| e.to_string())? != id.as_bytes()
    {
        return Err("REPLICA_CANDIDATE_INVALID: 原候选文件归属无法确认".into());
    }
    Ok(())
}

pub(super) fn candidate_path(
    root: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<PathBuf, String> {
    if request.id.is_empty()
        || request.id.len() > 128
        || !request
            .id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        || request.name.len() > 512
        || crate::setting::normalize_database_name(&request.name)? != request.name
        || request.intent.len() != 64
        || !request
            .intent
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("REPLICA_CANDIDATE_INVALID: 配对候选身份无效".into());
    }
    Ok(root.join("replica-candidates").join(&request.id))
}

pub(super) fn verify_candidate(path: &Path, request: &ReplicaLibraryRequest) -> Result<(), String> {
    let filename = path.join("candidate.json");
    let info = fs::symlink_metadata(&filename).map_err(|e| e.to_string())?;
    if !info.is_file() || info.len() > 16 * 1024 {
        return Err("REPLICA_CANDIDATE_INVALID: 候选归属记录无效，原材料保留".into());
    }
    let actual: CandidateMarker =
        serde_json::from_slice(&fs::read(&filename).map_err(|e| e.to_string())?)
            .map_err(|_| "REPLICA_CANDIDATE_INVALID: 候选归属记录损坏，原材料保留")?;
    let expected = CandidateMarker {
        format: "tau-replica-candidate".into(),
        version: 1,
        request: request.clone(),
    };
    if actual != expected {
        return Err("REPLICA_CANDIDATE_CHANGED: 配对请求已变化，原候选与队列保留".into());
    }
    Ok(())
}

fn candidate(root: &Path, request: &ReplicaLibraryRequest) -> Result<PathBuf, String> {
    let path = candidate_path(root, request)?;
    let parent = root.join("replica-candidates");
    directory(&parent)?;
    sync_directory(root)?;
    directory(&path)?;
    sync_directory(&parent)?;
    let filename = path.join("candidate.json");
    let expected = CandidateMarker {
        format: "tau-replica-candidate".into(),
        version: 1,
        request: request.clone(),
    };
    match fs::symlink_metadata(&filename) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if ["data.db", "database.created", "schema.ready"]
                .iter()
                .any(|name| fs::symlink_metadata(path.join(name)).is_ok())
            {
                return Err("REPLICA_CANDIDATE_INVALID: 原候选缺少归属记录，不能重新初始化".into());
            }
            claim_file(
                &path,
                "candidate.json",
                &serde_json::to_vec(&expected).map_err(|e| e.to_string())?,
            )?;
        }
        Err(error) => return Err(error.to_string()),
    }
    verify_candidate(&path, request)?;
    #[cfg(test)]
    crash_at("owned");
    Ok(path)
}

fn verify_files(directory: &Path) -> Result<(), String> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        match fs::symlink_metadata(directory.join(format!("data.db{suffix}"))) {
            Ok(info) if info.is_file() => {}
            Err(error) if !suffix.is_empty() && error.kind() == std::io::ErrorKind::NotFound => {}
            _ => {
                return Err("REPLICA_CANDIDATE_INVALID: 候选数据库及附属材料必须是普通文件".into())
            }
        }
    }
    Ok(())
}

pub(super) fn verify_initialized(db: &Connection, id: &str) -> Result<(), String> {
    if migrator::needs_main_initialization(db)? {
        return Err(
            "REPLICA_CANDIDATE_MIGRATION_REQUIRED: 原候选须显式升级，不能重新初始化".into(),
        );
    }
    verify_generation(db, id)
}

pub(super) fn verify_generation(db: &Connection, id: &str) -> Result<(), String> {
    let generation: Option<String> = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if generation.as_deref() != Some(id) {
        return Err("DATABASE_REPLACED: 原候选代次已变化，原资料与队列保留".into());
    }
    Ok(())
}

fn ready_path(root: &Path, request: &ReplicaLibraryRequest) -> Result<PathBuf, String> {
    let path = candidate_path(root, request)?;
    for directory in [root.join("replica-candidates"), path.clone()] {
        if !fs::symlink_metadata(directory)
            .map_err(|e| e.to_string())?
            .is_dir()
        {
            return Err("REPLICA_CANDIDATE_INVALID: 候选目录不能是链接或其他文件".into());
        }
    }
    verify_ready_directory(&path, request)?;
    Ok(path)
}

pub(super) fn verify_ready_directory(
    path: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<(), String> {
    verify_candidate(path, request)?;
    verify_ownership(path, "database.created", &request.id)?;
    verify_ownership(path, "schema.ready", &request.id)?;
    verify_files(path)?;
    if fs::metadata(path.join("data.db"))
        .map_err(|e| e.to_string())?
        .len()
        == 0
    {
        return Err("REPLICA_CANDIDATE_DAMAGED: 已初始化候选的结构缺失，不能重建空库".into());
    }
    Ok(())
}

fn assert_unpublished(root: &Path, request: &ReplicaLibraryRequest) -> Result<(), String> {
    candidate_path(root, request)?;
    if super::replica_library_publication::reservation(root, &request.name)?.is_some() {
        return Err(
            "REPLICA_CANDIDATE_PUBLISHING: 候选已进入固定目标发布，不能重新准备或安装".into(),
        );
    }
    super::replica_library_publication::assert_candidate_unpublished(root, request)
}

pub(crate) fn verify_connection(
    root: &Path,
    request: &ReplicaLibraryRequest,
    db: &MainConnection,
) -> Result<(), String> {
    assert_unpublished(root, request)?;
    ready_path(root, request)?;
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
        return Err("DATABASE_REPLACED: 原候选文件已移动或替换，租约不能接管新文件".into());
    }
    verify_initialized(db, &request.id)
}

pub(crate) fn open(root: &Path, request: &ReplicaLibraryRequest) -> Result<MainConnection, String> {
    assert_unpublished(root, request)?;
    open_prepared(root, request)
}

pub(super) fn open_prepared(
    root: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<MainConnection, String> {
    let path = ready_path(root, request)?;
    let db = MainConnection::open_existing(path.join("data.db")).map_err(|e| e.to_string())?;
    verify_initialized(&db, &request.id)?;
    Ok(db)
}

fn advance_candidate_revision(
    db: &mut MainConnection,
    directory: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<(), String> {
    verify_ready_directory(directory, request)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    verify_generation(&tx, &request.id)?;
    let current = migrator::main_schema_version();
    let previous =
        migrator::get_meta(&tx, "main_schema_version")?.and_then(|value| value.parse::<i64>().ok());
    if !previous.is_some_and(|version| version > 0 && version < current)
        || replica_registration::has_replica_material(&tx)?
        || migrator::get_meta(&tx, "replica_registration_generation")?.is_some()
        || tx
            .query_row("SELECT EXISTS(SELECT 1 FROM library_identity)", [], |row| {
                row.get::<_, bool>(0)
            })
            .map_err(|e| e.to_string())?
    {
        return Err(
            "REPLICA_CANDIDATE_MIGRATION_REQUIRED: 原候选须显式升级，不能重新初始化".into(),
        );
    }
    // 仅修订号变化时可续用未登记的候选，SQL 摘要或其他迁移检查不通过则回滚。
    migrator::set_meta(&tx, "main_schema_version", &current.to_string())?;
    verify_initialized(&tx, &request.id)?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn prepare(
    root: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<MainConnection, String> {
    assert_unpublished(root, request)?;
    let directory = candidate(root, request)?;
    let filename = directory.join("data.db");
    let allocated = directory.join("database.created");
    if fs::symlink_metadata(&filename).is_err() && fs::symlink_metadata(&allocated).is_ok() {
        return Err("REPLICA_CANDIDATE_MISSING: 原候选文件缺失，不能重建空库".into());
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&filename) {
        Ok(file) => {
            file.sync_all().map_err(|e| e.to_string())?;
            sync_directory(&directory)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    verify_files(&directory)?;
    claim_ownership(&directory, "database.created", &request.id)?;
    #[cfg(test)]
    crash_at("allocated");
    let mut db = MainConnection::open_existing(&filename).map_err(|e| e.to_string())?;
    let empty: bool = db
        .query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if empty {
        if fs::symlink_metadata(directory.join("schema.ready")).is_ok() {
            return Err("REPLICA_CANDIDATE_DAMAGED: 已初始化候选的结构缺失，不能重建空库".into());
        }
        migrator::initialize_replica_schema(&db, &request.id)?;
    } else {
        if migrator::needs_main_initialization(&db)? {
            advance_candidate_revision(&mut db, &directory, request)?;
        } else {
            verify_generation(&db, &request.id)?;
        }
        super::document_task_identities::prepare(&db)?;
    }
    claim_ownership(&directory, "schema.ready", &request.id)?;
    #[cfg(test)]
    crash_at("initialized");
    Ok(db)
}

#[tauri::command]
pub async fn replica_library_prepare(
    app: AppHandle,
    window: WebviewWindow,
    payload: ReplicaLibraryRequest,
) -> Result<replica_registration::RegistrationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::setting::resolve_app_dir(&app)?;
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let _ownership = super::replica_library_lock::acquire_candidate(&root, &payload)?;
        let db = prepare(&root, &payload)?;
        replica_registration::observe(&db, &payload.id)
    })
    .await
    .map_err(|_| "REPLICA_CANDIDATE_INTERRUPTED: 配对准备中断，原候选保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: ReplicaLibraryRequest,
) -> Result<replica_registration::RegistrationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        super::replica_library_bootstrap::observe_candidate(
            &crate::setting::resolve_app_dir(&app)?,
            &owner,
            &payload,
        )
    })
    .await
    .map_err(|_| "REPLICA_CANDIDATE_INTERRUPTED: 配对观察中断，原候选保留".to_string())?
}

#[cfg(test)]
#[path = "replica_library_tests.rs"]
mod tests;
