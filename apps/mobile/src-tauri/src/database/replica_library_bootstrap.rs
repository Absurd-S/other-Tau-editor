use super::{
    capture::CaptureConfiguration,
    main_connection::MainConnection,
    replica_bootstrap,
    replica_library::{self, ReplicaLibraryRequest},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, WebviewWindow};

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateBootstrapScope {
    pub candidate: ReplicaLibraryRequest,
    pub configuration: CaptureConfiguration,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateLease {
    pub lease: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateBootstrapRequest {
    pub lease: String,
    pub expected: String,
    pub bytes: String,
    pub join: replica_bootstrap::JoinBootstrap,
}

struct Lease {
    id: String,
    root: PathBuf,
    scope: CandidateBootstrapScope,
    db: MainConnection,
}

fn leases() -> &'static Mutex<BTreeMap<String, Lease>> {
    static LEASES: OnceLock<Mutex<BTreeMap<String, Lease>>> = OnceLock::new();
    LEASES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

pub(crate) fn acquire(
    root: &Path,
    owner: &str,
    scope: CandidateBootstrapScope,
) -> Result<String, String> {
    if scope.configuration.generation != scope.candidate.id {
        return Err("DATABASE_REPLACED: 基线候选代次与原登记不符".into());
    }
    let db = replica_library::open(root, &scope.candidate)?;
    let mut current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    if current.iter().any(|(window, lease)| {
        window != owner && lease.root == root && lease.scope.candidate.id == scope.candidate.id
    }) {
        return Err("REPLICA_CANDIDATE_BUSY: 候选仍由另一窗口持有".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    current.insert(
        owner.into(),
        Lease {
            id: id.clone(),
            root: root.into(),
            scope,
            db,
        },
    );
    Ok(id)
}

pub(super) fn with_lease<T>(
    root: &Path,
    owner: &str,
    id: &str,
    apply: impl FnOnce(&mut MainConnection, &CaptureConfiguration) -> Result<T, String>,
) -> Result<T, String> {
    let mut current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    let lease = current
        .get_mut(owner)
        .filter(|lease| lease.id == id && lease.root == root)
        .ok_or("REPLICA_CANDIDATE_CLOSED: 原候选租约已结束")?;
    replica_library::verify_connection(root, &lease.scope.candidate, &lease.db)?;
    apply(&mut lease.db, &lease.scope.configuration)
}

pub(crate) fn release(root: &Path, owner: &str, id: &str) -> Result<(), String> {
    let mut current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    if current.get(owner).is_some_and(|lease| lease.id == id) {
        if current[owner].root != root {
            return Err("DATABASE_REPLACED: 原候选租约归属已变化".into());
        }
        current.remove(owner);
    }
    Ok(())
}

pub(crate) fn release_window(owner: &str) -> Result<(), String> {
    leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?
        .remove(owner);
    Ok(())
}

pub(crate) fn observe(
    root: &Path,
    owner: &str,
    payload: &CandidateLease,
) -> Result<replica_bootstrap::BootstrapObservation, String> {
    with_lease(root, owner, &payload.lease, |db, configuration| {
        replica_bootstrap::observe(db, configuration)
    })
}

pub(crate) fn commit(
    root: &Path,
    owner: &str,
    payload: &CandidateBootstrapRequest,
) -> Result<Option<String>, String> {
    if payload.bytes.len() > super::capture_exchange::MAX_BYTES.div_ceil(3) * 4 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记候选超过预算".into());
    }
    let bytes = STANDARD.decode(&payload.bytes).map_err(|e| e.to_string())?;
    with_lease(root, owner, &payload.lease, |db, configuration| {
        replica_bootstrap::commit_join(db, configuration, &payload.expected, &bytes, &payload.join)
    })
}

#[tauri::command]
pub async fn replica_library_bootstrap_open(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateBootstrapScope,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        acquire(&crate::setting::resolve_app_dir(&app)?, &owner, payload)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选租约打开中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_bootstrap_close(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateLease,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        release(
            &crate::setting::resolve_app_dir(&app)?,
            &owner,
            &payload.lease,
        )
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选租约关闭中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_bootstrap_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateLease,
) -> Result<replica_bootstrap::BootstrapObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        observe(&crate::setting::resolve_app_dir(&app)?, &owner, &payload)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选基线读取中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_bootstrap_commit(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateBootstrapRequest,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        commit(&crate::setting::resolve_app_dir(&app)?, &owner, &payload)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选基线提交中断，原材料保留".to_string())?
}
