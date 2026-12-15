pub mod api;
pub mod snapshot;
pub mod store;

use std::collections::HashSet;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::Mutex as AsyncMutex;

use crate::database::{connection_generation, open_active_database, ActiveConnection};
use crate::plugins::load_installed_plugin_for_share;
use crate::public_share::api::{
    OperationStatusResponse, PendingPairing, PreparePublishRequest, PublicShareApi, ShareApiError,
    ShareReceipt, ShareSource, ShareSummary, SnapshotDecl, SpaceDevice, SpaceUsage,
    UnresolvedPlugin,
};
use crate::public_share::snapshot::{
    build_share_snapshot, ensure_library_source_id, resolve_entity_for_share, BuiltShareSnapshot,
    PluginCandidate, ShareEditorContext, ShareEntity, ShareObject, SharePluginUsage,
    ShareUnsupportedView, SHARE_SNAPSHOT_MAX_BYTES,
};
use crate::public_share::store::{
    DeviceCredentials, PendingPairingRecord, PendingPublishOp, PublicShareStore, SnapshotOptions,
    SourceRecord,
};
use crate::setting::resolve_app_dir;

const CACHE_STALE_MS: i64 = 10 * 60_000;

static DEVICE_REG_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
static PUBLISH_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareScope {
    pub database: String,
    pub generation: String,
}

fn open_scoped_database(app: &AppHandle, scope: &ShareScope) -> Result<ActiveConnection, String> {
    let conn = open_active_database(app)?;
    if conn.database_name() != scope.database || connection_generation(&conn)? != scope.generation {
        return Err("DATABASE_REPLACED: 分享所属资料库已变化，请重新打开".into());
    }
    Ok(conn)
}

fn share_resource_resolver<'a>(
    app: &'a AppHandle,
    scope: &ShareScope,
    source_id: &str,
) -> impl Fn(&str) -> Result<Option<std::path::PathBuf>, String> + 'a {
    let scope = crate::library_resources::ResourceScope {
        expected_database_name: scope.database.clone(),
        expected_generation: scope.generation.clone(),
        expected_source_id: Some(source_id.to_owned()),
    };
    move |reference| crate::library_resources::resolve_local_file(app, &scope, reference)
}

fn scoped_source_id(app: &AppHandle, scope: &ShareScope, expected: &str) -> Result<String, String> {
    let conn = open_scoped_database(app, scope)?;
    let source = ensure_library_source_id(&conn)?;
    if source != expected {
        return Err("DATABASE_REPLACED: 分享来源已变化，请重新打开".into());
    }
    Ok(source)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareSourcePayload {
    pub scope: ShareScope,
    pub source_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareTargetPayload {
    pub scope: ShareScope,
    pub kind: String,
    pub id: i64,
    pub editor_context: Option<ShareEditorContext>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareGetStatePayload {
    pub scope: ShareScope,
    pub kind: String,
    pub id: i64,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub editor_context: Option<ShareEditorContext>,
    #[serde(default)]
    pub upload_plugins: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSharePollPairingPayload {
    pub scope: ShareScope,
    pub source_id: String,
    pub pairing_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSharePublishPayload {
    pub scope: ShareScope,
    pub kind: String,
    pub id: i64,
    #[serde(default)]
    pub editor_context: Option<ShareEditorContext>,
    #[serde(default)]
    pub upload_plugins: Vec<String>,
    #[serde(default)]
    pub force_custom: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareCancelPayload {
    pub scope: ShareScope,
    pub source_id: String,
    pub share_id: String,
    pub observed_revision: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareCheckOpPayload {
    pub scope: ShareScope,
    pub source_id: String,
    pub operation_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareExistingView {
    pub share_id: String,
    pub url: String,
    pub revision: i64,
    pub published_at: i64,
    pub published_by_device_name: String,
    pub moderation_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moderation_reason: Option<String>,
    pub exclusive_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareContentStatusResponse {
    pub share: Option<PublicShareExistingView>,
    pub modified: bool,
    pub stale: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSharePreviewSummary {
    pub title: String,
    pub content_type: String,
    pub snapshot_bytes: u64,
    pub snapshot_too_large: bool,
    pub hosted_images_count: usize,
    pub hosted_bytes: u64,
    pub external_count: usize,
    pub external_hosts: Vec<String>,
    pub unsupported: Vec<ShareUnsupportedView>,
    pub plugins: Vec<SharePluginUsage>,
    pub missing_types: Vec<String>,
    pub content_sha256: String,
    pub modified: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareStateResponse {
    /// unlinked | ready | needs-pairing | pairing | revoked | offline | error
    pub status: String,
    pub source_id: String,
    pub space_id: Option<String>,
    pub usage: Option<SpaceUsage>,
    pub existing: Option<PublicShareExistingView>,
    pub pairing: Option<PendingPairingRecord>,
    pub pending_operation_id: Option<String>,
    pub preview: PublicSharePreviewSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ShareApiError>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn default_device_name() -> String {
    #[cfg(target_os = "ios")]
    {
        "Tau iOS".into()
    }
    #[cfg(target_os = "android")]
    {
        "Tau Android".into()
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        "Tau Mobile".into()
    }
}

fn same_source(share: &ShareSummary, reference: &ShareSource) -> bool {
    share.source.kind == reference.kind
        && share.source.source_id == reference.source_id
        && share.source.entity_id == reference.entity_id
}

fn active_share_for<'a>(
    shares: &'a [ShareSummary],
    reference: &ShareSource,
) -> Option<&'a ShareSummary> {
    shares
        .iter()
        .find(|share| share.author_state == "active" && same_source(share, reference))
}

fn to_existing_view(share: &ShareSummary) -> PublicShareExistingView {
    PublicShareExistingView {
        share_id: share.share_id.clone(),
        url: share.url.clone(),
        revision: share.revision,
        published_at: share.published_at,
        published_by_device_name: share.published_by_device.name.clone(),
        moderation_state: share.moderation.state.clone(),
        moderation_reason: share.moderation.reason.clone(),
        exclusive_bytes: share.exclusive_bytes,
    }
}

fn load_candidates(
    app: &AppHandle,
    editor_context: Option<&ShareEditorContext>,
) -> Vec<PluginCandidate> {
    let Some(ctx) = editor_context else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for plugin in &ctx.plugins {
        if let Ok(Some(artifact)) = load_installed_plugin_for_share(app, &plugin.id) {
            let integrity = artifact
                .manifest
                .get("integrity")
                .and_then(Value::as_object);
            let main_key = artifact.manifest.get("main").and_then(Value::as_str);
            let styles_key = artifact.manifest.get("styles").and_then(Value::as_str);
            let actual_main =
                main_key.and_then(|key| integrity.and_then(|m| m.get(key)).and_then(Value::as_str));
            let actual_styles = styles_key
                .and_then(|key| integrity.and_then(|m| m.get(key)).and_then(Value::as_str));
            if !plugin.main_hash.is_empty() && actual_main != Some(plugin.main_hash.as_str()) {
                continue;
            }
            if plugin.styles_hash.as_deref() != actual_styles {
                continue;
            }
            candidates.push(PluginCandidate {
                context: plugin.clone(),
                artifact,
            });
        }
    }
    candidates
}

fn build_preview(
    entity: &ShareEntity,
    built: &BuiltShareSnapshot,
    record: Option<&SourceRecord>,
    existing: Option<&ShareSummary>,
) -> PublicSharePreviewSummary {
    let hosted_bytes: u64 = built.resources.iter().map(|item| item.size).sum();
    let modified = existing
        .and_then(|share| {
            record
                .and_then(|rec| rec.last_published_digests.get(&share.share_id))
                .map(|digest| digest != &built.content_sha256)
        })
        .unwrap_or(false);
    PublicSharePreviewSummary {
        title: entity.title.clone(),
        content_type: entity.content_type.clone(),
        snapshot_bytes: built.snapshot_object.size,
        snapshot_too_large: built.snapshot_object.size as usize > SHARE_SNAPSHOT_MAX_BYTES,
        hosted_images_count: built.resources.len(),
        hosted_bytes,
        external_count: built.external_count,
        external_hosts: built.external_hosts.clone(),
        unsupported: built.unsupported.clone(),
        plugins: built.plugins.clone(),
        missing_types: built.missing_types.clone(),
        content_sha256: built.content_sha256.clone(),
        modified,
    }
}

async fn ensure_device(
    store: &PublicShareStore,
    api: &PublicShareApi,
) -> Result<DeviceCredentials, ShareApiError> {
    if let Some(existing) = store.load_device().map_err(ShareApiError::local)? {
        return Ok(existing);
    }
    let _guard = DEVICE_REG_LOCK
        .get_or_init(|| AsyncMutex::new(()))
        .lock()
        .await;
    if let Some(existing) = store.load_device().map_err(ShareApiError::local)? {
        return Ok(existing);
    }
    let name = default_device_name();
    let registered = api.register_device(&name).await?;
    let creds = DeviceCredentials {
        device_id: registered.device_id,
        secret: registered.secret,
        name,
        created_at: now_ms(),
    };
    store.save_device(&creds).map_err(ShareApiError::local)?;
    Ok(creds)
}

async fn refresh_space_shares(
    store: &PublicShareStore,
    api: &PublicShareApi,
    creds: &DeviceCredentials,
    source_id: &str,
    space_id: &str,
) -> Result<SourceRecord, ShareApiError> {
    let previous = store.load_source(source_id)?.unwrap_or_default();
    if previous
        .space_id
        .as_deref()
        .is_some_and(|id| id != space_id)
    {
        return Err(ShareApiError::local("PUBLIC_SHARE_SPACE_CHANGED"));
    }
    let (shares, usage) = api.list_all_shares(creds, space_id).await?;
    save_refreshed_shares(store, source_id, space_id, previous.revision, shares, usage)
}

fn save_refreshed_shares(
    store: &PublicShareStore,
    source_id: &str,
    space_id: &str,
    revision: u64,
    shares: Vec<ShareSummary>,
    usage: SpaceUsage,
) -> Result<SourceRecord, ShareApiError> {
    let now = now_ms();
    store
        .try_update_source(source_id, |record| {
            // 取消分享、配对或另一轮刷新已更新缓存时，不回写旧响应。
            check_revision(record, revision)?;
            record.space_id = Some(space_id.to_string());
            record.shares = shares;
            record.usage = Some(usage);
            record.updated_at = now;
            Ok(())
        })
        .or_else(|error| {
            if error == "PUBLIC_SHARE_SOURCE_CHANGED" {
                if let Some(latest) = store.load_source(source_id)? {
                    if latest.space_id.as_deref() == Some(space_id) && latest.pairing.is_none() {
                        return Ok(latest);
                    }
                }
            }
            Err(ShareApiError::local(error))
        })
}

#[tauri::command]
pub async fn public_share_content_status(
    app: AppHandle,
    payload: PublicShareTargetPayload,
) -> Result<PublicShareContentStatusResponse, String> {
    let entity = {
        let conn = open_scoped_database(&app, &payload.scope)?;
        resolve_entity_for_share(&conn, &payload.kind, payload.id)?
    };
    let store = PublicShareStore::for_app(&app)?;
    let record = store.load_source(&entity.reference.source_id)?;
    let Some(record) = record else {
        return Ok(PublicShareContentStatusResponse {
            share: None,
            modified: false,
            stale: false,
        });
    };
    let existing = active_share_for(&record.shares, &entity.reference);
    let stale = record.space_id.is_some() && now_ms() - record.updated_at > CACHE_STALE_MS;
    let Some(share) = existing else {
        return Ok(PublicShareContentStatusResponse {
            share: None,
            modified: false,
            stale,
        });
    };
    let modified = if let Some(saved_digest) = record.last_published_digests.get(&share.share_id) {
        let app_root = resolve_app_dir(&app)?;
        let options = record.last_published_options.get(&share.share_id);
        let uploads = options
            .map(|options| options.upload_plugins.iter().cloned().collect())
            .unwrap_or_default();
        let forced = options
            .map(|options| options.force_custom.iter().cloned().collect())
            .unwrap_or_default();
        let candidates = load_candidates(&app, payload.editor_context.as_ref());
        let built = build_share_snapshot(
            &entity,
            &app_root,
            &share_resource_resolver(&app, &payload.scope, &entity.reference.source_id),
            payload.editor_context.as_ref(),
            &candidates,
            &uploads,
            &forced,
            now_ms(),
        )?;
        built.content_sha256 != *saved_digest
    } else {
        false
    };
    Ok(PublicShareContentStatusResponse {
        share: Some(to_existing_view(share)),
        modified,
        stale,
    })
}

#[tauri::command]
pub async fn public_share_get_state(
    app: AppHandle,
    payload: PublicShareGetStatePayload,
) -> Result<PublicShareStateResponse, String> {
    let entity = {
        let conn = open_scoped_database(&app, &payload.scope)?;
        resolve_entity_for_share(&conn, &payload.kind, payload.id)?
    };
    let app_root = resolve_app_dir(&app)?;
    let candidates = load_candidates(&app, payload.editor_context.as_ref());
    let upload_set: HashSet<String> = payload.upload_plugins.into_iter().collect();
    let built = build_share_snapshot(
        &entity,
        &app_root,
        &share_resource_resolver(&app, &payload.scope, &entity.reference.source_id),
        payload.editor_context.as_ref(),
        &candidates,
        &upload_set,
        &HashSet::new(),
        now_ms(),
    )?;

    let store = PublicShareStore::for_app(&app)?;
    let source_id = entity.reference.source_id.clone();
    let mut record = store
        .load_source(&source_id)?
        .unwrap_or_else(|| SourceRecord {
            source_id: source_id.clone(),
            ..Default::default()
        });

    record = expire_pairing(&store, record)?;

    let api = match PublicShareApi::new() {
        Ok(api) => api,
        Err(error) => {
            let existing = active_share_for(&record.shares, &entity.reference);
            let preview = build_preview(&entity, &built, Some(&record), existing);
            return Ok(PublicShareStateResponse {
                status: "error".into(),
                source_id,
                space_id: record.space_id,
                usage: record.usage,
                existing: existing.map(to_existing_view),
                pairing: record.pairing,
                pending_operation_id: record.pending_op.map(|op| op.operation_id),
                preview,
                error: Some(error),
            });
        }
    };

    let should_refresh = payload.refresh
        || record.updated_at == 0
        || now_ms() - record.updated_at > CACHE_STALE_MS
        || record.space_id.is_none();

    if let Some(pairing) = record.pairing.clone() {
        let existing = active_share_for(&record.shares, &entity.reference);
        let preview = build_preview(&entity, &built, Some(&record), existing);
        return Ok(PublicShareStateResponse {
            status: "pairing".into(),
            source_id,
            space_id: record.space_id,
            usage: record.usage,
            existing: existing.map(to_existing_view),
            pairing: Some(pairing),
            pending_operation_id: record.pending_op.map(|op| op.operation_id),
            preview,
            error: None,
        });
    }

    let mut status = if record.space_id.is_some() {
        "ready".to_string()
    } else {
        "unlinked".to_string()
    };
    let mut last_error: Option<ShareApiError> = None;

    if should_refresh {
        match ensure_device(&store, &api).await {
            Ok(creds) => {
                if let Some(space_id) = record.space_id.clone() {
                    match refresh_space_shares(&store, &api, &creds, &source_id, &space_id).await {
                        Ok(updated) => {
                            record = updated;
                            status = "ready".into();
                        }
                        Err(err) if err.code == "GRANT_REVOKED" => {
                            status = "revoked".into();
                            last_error = Some(err);
                        }
                        Err(err) if err.code == "NOT_FOUND" => {
                            record = clear_missing_space(&store, &record)?;
                            status = "unlinked".into();
                        }
                        Err(err) if err.network => {
                            status = "offline".into();
                            last_error = Some(err);
                        }
                        Err(err) => {
                            status = "error".into();
                            last_error = Some(err);
                        }
                    }
                } else {
                    match api.lookup_space(&creds, &source_id).await {
                        Ok(found) => match (found.space_id, found.granted) {
                            (Some(space_id), true) => {
                                match refresh_space_shares(
                                    &store, &api, &creds, &source_id, &space_id,
                                )
                                .await
                                {
                                    Ok(updated) => {
                                        record = updated;
                                        status = "ready".into();
                                    }
                                    Err(err) if err.network => {
                                        status = "offline".into();
                                        last_error = Some(err);
                                    }
                                    Err(err) => {
                                        status = "error".into();
                                        last_error = Some(err);
                                    }
                                }
                            }
                            (Some(_), false) => {
                                status = "needs-pairing".into();
                            }
                            (None, _) => {
                                status = "unlinked".into();
                            }
                        },
                        Err(err) if err.network => {
                            status = "offline".into();
                            last_error = Some(err);
                        }
                        Err(err) => {
                            status = "error".into();
                            last_error = Some(err);
                        }
                    }
                }
            }
            Err(err) if err.network => {
                status = "offline".into();
                last_error = Some(err);
            }
            Err(err) => {
                status = "error".into();
                last_error = Some(err);
            }
        }
    }

    let existing = active_share_for(&record.shares, &entity.reference);
    let preview = build_preview(&entity, &built, Some(&record), existing);
    let pending_operation_id = record.pending_op.as_ref().map(|op| op.operation_id.clone());

    Ok(PublicShareStateResponse {
        status,
        source_id,
        space_id: record.space_id,
        usage: record.usage,
        existing: existing.map(to_existing_view),
        pairing: record.pairing,
        pending_operation_id,
        preview,
        error: last_error,
    })
}

#[tauri::command]
pub async fn public_share_start_pairing(
    app: AppHandle,
    payload: ShareSourcePayload,
) -> Result<PendingPairingRecord, String> {
    let source_id = scoped_source_id(&app, &payload.scope, &payload.source_id)?;
    let store = PublicShareStore::for_app(&app)?;
    let api = PublicShareApi::new().map_err(|e| e.message)?;
    let creds = ensure_device(&store, &api).await.map_err(|e| e.message)?;
    let created = api
        .create_pairing(&creds, &source_id)
        .await
        .map_err(|e| format!("{}: {}", e.code, e.message))?;
    let record = PendingPairingRecord {
        pairing_id: created.pairing_id,
        code: created.code,
        expires_at: created.expires_at,
    };
    scoped_source_id(&app, &payload.scope, &source_id)?;
    store.update_source(&source_id, |rec| {
        rec.pairing = Some(record.clone());
    })?;
    Ok(record)
}

#[tauri::command]
pub async fn public_share_poll_pairing(
    app: AppHandle,
    payload: PublicSharePollPairingPayload,
) -> Result<Value, String> {
    let source_id = scoped_source_id(&app, &payload.scope, &payload.source_id)?;
    let store = PublicShareStore::for_app(&app)?;
    check_pairing(
        &store.load_source(&source_id)?.unwrap_or_default(),
        &payload.pairing_id,
    )?;
    let api = PublicShareApi::new().map_err(|e| e.message)?;
    let creds = ensure_device(&store, &api).await.map_err(|e| e.message)?;
    let status = api
        .pairing_status(&creds, &payload.pairing_id)
        .await
        .map_err(|e| format!("{}: {}", e.code, e.message))?;
    scoped_source_id(&app, &payload.scope, &source_id)?;
    match status.state.as_str() {
        "approved" => {
            if let Some(space_id) = status.space_id.clone() {
                store.try_update_source(&source_id, |rec| {
                    check_pairing(rec, &payload.pairing_id)?;
                    rec.space_id = Some(space_id.clone());
                    rec.pairing = None;
                    Ok(())
                })?;
                let _ = refresh_space_shares(&store, &api, &creds, &source_id, &space_id).await;
            } else {
                clear_pairing(&store, &source_id, &payload.pairing_id)?;
            }
        }
        "rejected" | "expired" => {
            clear_pairing(&store, &source_id, &payload.pairing_id)?;
        }
        _ => {}
    }
    Ok(json!({
        "pairingId": status.pairing_id,
        "state": status.state,
        "spaceId": status.space_id,
    }))
}

#[tauri::command]
pub async fn public_share_cancel_pairing(
    app: AppHandle,
    payload: PublicSharePollPairingPayload,
) -> Result<(), String> {
    let source_id = scoped_source_id(&app, &payload.scope, &payload.source_id)?;
    let store = PublicShareStore::for_app(&app)?;
    clear_pairing(&store, &source_id, &payload.pairing_id)
}

fn check_pairing(record: &SourceRecord, pairing_id: &str) -> Result<(), String> {
    if !record
        .pairing
        .as_ref()
        .is_some_and(|pairing| pairing.pairing_id == pairing_id)
    {
        return Err("PUBLIC_SHARE_PAIRING_CHANGED: 配对请求已失效，请刷新".into());
    }
    Ok(())
}

fn clear_pairing(
    store: &PublicShareStore,
    source_id: &str,
    pairing_id: &str,
) -> Result<(), String> {
    store.try_update_source(source_id, |record| {
        check_pairing(record, pairing_id)?;
        record.pairing = None;
        Ok(())
    })?;
    Ok(())
}

#[tauri::command]
pub async fn public_share_publish(
    app: AppHandle,
    payload: PublicSharePublishPayload,
) -> Result<Value, String> {
    let _guard = PUBLISH_LOCK.lock().await;
    let entity = {
        let conn = open_scoped_database(&app, &payload.scope)?;
        resolve_entity_for_share(&conn, &payload.kind, payload.id)?
    };
    let app_root = resolve_app_dir(&app)?;
    let candidates = load_candidates(&app, payload.editor_context.as_ref());
    let options = SnapshotOptions {
        upload_plugins: payload.upload_plugins,
        force_custom: payload.force_custom,
    };
    let upload_set: HashSet<String> = options.upload_plugins.iter().cloned().collect();
    let force_custom: HashSet<String> = options.force_custom.iter().cloned().collect();
    let built = build_share_snapshot(
        &entity,
        &app_root,
        &share_resource_resolver(&app, &payload.scope, &entity.reference.source_id),
        payload.editor_context.as_ref(),
        &candidates,
        &upload_set,
        &force_custom,
        now_ms(),
    )?;
    if built.snapshot_object.size as usize > SHARE_SNAPSHOT_MAX_BYTES {
        return Ok(json!({
            "status": "error",
            "error": {
                "code": "LIMIT_EXCEEDED",
                "message": "正文快照超过 1 MB 上限，请精简后再分享",
                "network": false
            }
        }));
    }

    let store = PublicShareStore::for_app(&app)?;
    let api = match PublicShareApi::new() {
        Ok(api) => api,
        Err(error) => return Ok(json!({ "status": "error", "error": error })),
    };
    let creds = match ensure_device(&store, &api).await {
        Ok(creds) => creds,
        Err(error) => return Ok(json!({ "status": "error", "error": error })),
    };

    let source_id = entity.reference.source_id.clone();
    if let Some(pending) = store
        .load_source(&source_id)?
        .and_then(|record| record.pending_op)
    {
        return Ok(
            json!({ "status": "unknown", "operationId": pending.operation_id,
            "error": ShareApiError::local("请先恢复或确认上次发布结果") }),
        );
    }
    let initial_space_id = store.load_source(&source_id)?.and_then(|rec| rec.space_id);

    // 确保本资料库已绑定空间；若已有空间且本机未获授权，服务端返回 409 SPACE_REQUIRES_PAIRING。
    let space_id = if let Some(existing_space) = initial_space_id {
        existing_space
    } else {
        match api.claim_space(&creds, &source_id).await {
            Ok(claimed) => {
                store.update_source(&source_id, |rec| {
                    rec.space_id = Some(claimed.space_id.clone());
                })?;
                claimed.space_id
            }
            Err(err) if err.code == "SPACE_REQUIRES_PAIRING" => {
                return Ok(json!({ "status": "needs-pairing" }));
            }
            Err(err) if err.code == "SPACE_BANNED" => {
                return Ok(json!({ "status": "banned", "error": err }));
            }
            Err(err) => return Ok(json!({ "status": "error", "error": err })),
        }
    };

    // 发布前先拉取最新列表，拿到最新的 revision 避免无谓冲突。
    let record = match refresh_space_shares(&store, &api, &creds, &source_id, &space_id).await {
        Ok(updated) => updated,
        Err(err) if err.code == "GRANT_REVOKED" => {
            return Ok(json!({ "status": "revoked", "error": err }));
        }
        Err(err) if err.code == "SPACE_BANNED" => {
            return Ok(json!({ "status": "banned", "error": err }));
        }
        Err(err) => return Ok(json!({ "status": "error", "error": err })),
    };

    let existing = active_share_for(&record.shares, &entity.reference);
    if let Some(share) = existing {
        if share.moderation.state == "disabled" {
            return Ok(json!({
                "status": "disabled",
                "reason": share.moderation.reason,
                "existing": to_existing_view(share)
            }));
        }
    }

    let operation_id = uuid::Uuid::new_v4().to_string();
    let prepare_req = PreparePublishRequest {
        operation_id: operation_id.clone(),
        share_id: existing.map(|share| share.share_id.clone()),
        base_revision: existing.map(|share| share.revision),
        source: entity.reference.clone(),
        content_type: entity.content_type.clone(),
        title: entity.title.clone(),
        snapshot: SnapshotDecl {
            sha256: built.snapshot_object.sha256.clone(),
            size: built.snapshot_object.size,
        },
        resources: built.resource_declarations.clone(),
        plugins: built.plugin_declarations.clone(),
    };

    store.update_source(&source_id, |record| {
        record.pending_op = Some(PendingPublishOp {
            operation_id: operation_id.clone(),
            share_id: existing.map(|share| share.share_id.clone()),
            target_kind: payload.kind.clone(),
            target_id: payload.id,
            content_sha256: built.content_sha256.clone(),
            title: entity.title.clone(),
            created_at: now_ms(),
            publish_id: None,
            prepare_request: Some(prepare_req.clone()),
            commit_ready: false,
            options: Some(options),
        });
    })?;

    let prepared = match api.prepare_publish(&creds, &space_id, &prepare_req).await {
        Ok(prepared) => prepared,
        Err(err) if err.network || err.status >= 500 || err.code == "LOCAL" => {
            return Ok(json!({ "status": "unknown", "operationId": operation_id, "error": err }))
        }
        Err(err) => {
            clear_pending(&store, &source_id, &operation_id)?;
            return Ok(map_publish_error(err));
        }
    };

    store.update_source(&source_id, |record| {
        if let Some(pending) = &mut record.pending_op {
            pending.publish_id = Some(prepared.publish_id.clone());
        }
    })?;

    if !prepared.unresolved_plugins.is_empty() {
        api.abort_publish(&creds, &prepared.publish_id)
            .await
            .map_err(|error| error.message)?;
        clear_pending(&store, &source_id, &operation_id)?;
        let unresolved: Vec<UnresolvedPlugin> = prepared.unresolved_plugins;
        return Ok(json!({
            "status": "plugins-unresolved",
            "unresolvedPlugins": unresolved,
            "usage": prepared.usage
        }));
    }

    // 索引全部待上传对象（快照、图片、自定义插件文件）
    let mut objects_by_sha: std::collections::HashMap<&str, &ShareObject> =
        std::collections::HashMap::new();
    objects_by_sha.insert(&built.snapshot_object.sha256, &built.snapshot_object);
    for resource in &built.resources {
        objects_by_sha.insert(&resource.sha256, resource);
    }
    for file in &built.plugin_objects {
        objects_by_sha.insert(&file.sha256, file);
    }

    for sha in &prepared.missing {
        let Some(object) = objects_by_sha.get(sha.as_str()) else {
            let _ = api.abort_publish(&creds, &prepared.publish_id).await;
            return Ok(json!({
                "status": "error",
                "error": ShareApiError::local(format!("缺少待上传对象 {sha}"))
            }));
        };
        if let Err(err) = api
            .upload_object(
                &creds,
                &prepared.publish_id,
                &object.sha256,
                &object.media_type,
                object.bytes.clone(),
            )
            .await
        {
            let _ = api.abort_publish(&creds, &prepared.publish_id).await;
            return Ok(map_publish_error(err));
        }
    }

    store.update_source(&source_id, |record| {
        if let Some(pending) = &mut record.pending_op {
            pending.commit_ready = true;
        }
    })?;

    match api.commit_publish(&creds, &prepared.publish_id).await {
        Ok(receipt) => {
            finalize_receipt(
                &store,
                &api,
                &creds,
                &source_id,
                &space_id,
                &receipt,
                &built.content_sha256,
            )
            .await?;
            Ok(json!({
                "status": "published",
                "receipt": receipt
            }))
        }
        Err(err) if err.network || err.status >= 500 || err.code == "LOCAL" => Ok(json!({
            "status": "unknown",
            "operationId": operation_id,
            "error": err
        })),
        Err(err) => Ok(map_publish_error(err)),
    }
}

fn map_publish_error(err: ShareApiError) -> Value {
    match err.code.as_str() {
        "QUOTA_EXCEEDED" => json!({ "status": "quota", "error": err }),
        "REVISION_CONFLICT" => json!({ "status": "conflict", "error": err }),
        "SHARE_DISABLED" => json!({ "status": "disabled", "error": err }),
        "SPACE_BANNED" => json!({ "status": "banned", "error": err }),
        "GRANT_REVOKED" => json!({ "status": "revoked", "error": err }),
        "SPACE_REQUIRES_PAIRING" => json!({ "status": "needs-pairing", "error": err }),
        _ => json!({ "status": "error", "error": err }),
    }
}

async fn finalize_receipt(
    store: &PublicShareStore,
    api: &PublicShareApi,
    creds: &DeviceCredentials,
    source_id: &str,
    space_id: &str,
    receipt: &ShareReceipt,
    content_sha256: &str,
) -> Result<(), String> {
    store.update_source(source_id, |rec| {
        if let Some(pending) = rec
            .pending_op
            .as_ref()
            .filter(|pending| pending.operation_id == receipt.operation_id)
        {
            if let Some(options) = &pending.options {
                rec.last_published_options
                    .insert(receipt.share_id.clone(), options.clone());
            }
            rec.pending_op = None;
        }
        rec.usage = Some(receipt.usage.clone());
        rec.last_published_digests
            .insert(receipt.share_id.clone(), content_sha256.to_string());
    })?;
    let _ = refresh_space_shares(store, api, creds, source_id, space_id).await;
    Ok(())
}

fn clear_pending(
    store: &PublicShareStore,
    source_id: &str,
    operation_id: &str,
) -> Result<(), String> {
    store.update_source(source_id, |record| {
        if record
            .pending_op
            .as_ref()
            .is_some_and(|pending| pending.operation_id == operation_id)
        {
            record.pending_op = None;
        }
    })?;
    Ok(())
}

#[tauri::command]
pub async fn public_share_check_operation(
    app: AppHandle,
    payload: PublicShareCheckOpPayload,
) -> Result<Value, String> {
    let _guard = PUBLISH_LOCK.lock().await;
    let source_id = scoped_source_id(&app, &payload.scope, &payload.source_id)?;
    let store = PublicShareStore::for_app(&app)?;
    let record = store
        .load_source(&source_id)?
        .ok_or("PUBLIC_SHARE_NO_OPERATION: 没有待恢复的发布")?;
    let pending = record
        .pending_op
        .filter(|pending| pending.operation_id == payload.operation_id)
        .ok_or("PUBLIC_SHARE_NO_OPERATION: 发布操作已变化，请刷新")?;
    let space_id = record
        .space_id
        .ok_or("PUBLIC_SHARE_NO_SPACE: 分享空间不存在")?;
    let api = PublicShareApi::new().map_err(|e| e.message)?;
    let creds = ensure_device(&store, &api).await.map_err(|e| e.message)?;
    let status = recover_operation(&store, &api, &creds, &source_id, &space_id, &pending).await?;
    Ok(serde_json::to_value(status).map_err(|e| e.to_string())?)
}

async fn recover_operation(
    store: &PublicShareStore,
    api: &PublicShareApi,
    creds: &DeviceCredentials,
    source_id: &str,
    space_id: &str,
    pending: &PendingPublishOp,
) -> Result<OperationStatusResponse, String> {
    let mut status = match api.operation_status(creds, &pending.operation_id).await {
        Ok(status) => status,
        Err(error) if error.code == "NOT_FOUND" => OperationStatusResponse {
            operation_id: pending.operation_id.clone(),
            state: "pending".into(),
            receipt: None,
            error: None,
        },
        Err(error) => return Err(error.message),
    };
    if status.state == "pending" {
        let publish_id = match &pending.publish_id {
            Some(id) => id.clone(),
            None => match &pending.prepare_request {
                Some(request) => match api.prepare_publish(creds, space_id, request).await {
                    Ok(prepared) => prepared.publish_id,
                    Err(error) => {
                        if !error.network && error.status < 500 {
                            clear_pending(store, source_id, &pending.operation_id)?;
                        }
                        return Err(error.message);
                    }
                },
                None => {
                    clear_pending(store, source_id, &pending.operation_id)?;
                    return Ok(OperationStatusResponse {
                        state: "cancelled".into(),
                        ..status
                    });
                }
            },
        };
        if pending.commit_ready {
            let receipt = api
                .commit_publish(creds, &publish_id)
                .await
                .map_err(|error| error.message)?;
            status.state = "committed".into();
            status.receipt = Some(receipt);
        } else {
            // 未完成的上传没有可重放的正文对象，释放原预占后由用户重新发布。
            status = api
                .abort_publish(creds, &publish_id)
                .await
                .map_err(|error| error.message)?;
        }
    }
    if let Some(receipt) = &status.receipt {
        finalize_receipt(
            store,
            api,
            creds,
            source_id,
            space_id,
            receipt,
            &pending.content_sha256,
        )
        .await?;
    } else if matches!(status.state.as_str(), "failed" | "expired" | "cancelled") {
        clear_pending(store, source_id, &pending.operation_id)?;
    }
    Ok(status)
}

#[tauri::command]
pub async fn public_share_cancel(
    app: AppHandle,
    payload: PublicShareCancelPayload,
) -> Result<Value, String> {
    let source_id = scoped_source_id(&app, &payload.scope, &payload.source_id)?;
    let store = PublicShareStore::for_app(&app)?;
    let record = store
        .load_source(&source_id)?
        .ok_or_else(|| "PUBLIC_SHARE_NO_SPACE: 当前资料库未关联分享空间".to_string())?;
    let space_id = record
        .space_id
        .ok_or_else(|| "PUBLIC_SHARE_NO_SPACE: 当前资料库未关联分享空间".to_string())?;
    let api = PublicShareApi::new().map_err(|e| e.message)?;
    let creds = ensure_device(&store, &api).await.map_err(|e| e.message)?;
    let cancelled = api
        .cancel_share(
            &creds,
            &space_id,
            &payload.share_id,
            payload.observed_revision,
        )
        .await
        .map_err(|e| format!("{}: {}", e.code, e.message))?;
    let now = now_ms();
    scoped_source_id(&app, &payload.scope, &source_id)?;
    store.try_update_source(&source_id, |rec| {
        if rec.space_id.as_deref() != Some(space_id.as_str()) {
            return Err("PUBLIC_SHARE_SPACE_CHANGED".into());
        }
        for share in &mut rec.shares {
            if share.share_id == cancelled.share_id {
                share.author_state = cancelled.author_state.clone();
            }
        }
        rec.last_published_digests.remove(&cancelled.share_id);
        rec.last_published_options.remove(&cancelled.share_id);
        rec.usage = Some(cancelled.usage.clone());
        rec.updated_at = now;
        Ok(())
    })?;
    Ok(json!({
        "shareId": cancelled.share_id,
        "authorState": cancelled.author_state,
        "usage": cancelled.usage
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareOverviewPayload {
    pub scope: ShareScope,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareDecidePairingPayload {
    pub scope: ShareScope,
    pub source_id: String,
    pub space_id: String,
    pub pairing_id: String,
    pub approve: bool,
    #[serde(default)]
    pub code: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareListDevicesPayload {
    pub scope: ShareScope,
    pub source_id: String,
    pub space_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareRevokeDevicePayload {
    pub scope: ShareScope,
    pub source_id: String,
    pub space_id: String,
    pub device_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareManageItem {
    #[serde(flatten)]
    pub summary: ShareSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_id: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareOverviewResponse {
    /// unlinked | ready | needs-pairing | pairing | revoked | offline | error
    pub status: String,
    pub source_id: String,
    pub space_id: Option<String>,
    pub usage: Option<SpaceUsage>,
    pub shares: Vec<PublicShareManageItem>,
    pub pending_pairings: Vec<PendingPairing>,
    pub device_count: Option<usize>,
    pub pairing: Option<PendingPairingRecord>,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ShareApiError>,
}

fn check_revision(record: &SourceRecord, expected: u64) -> Result<(), String> {
    if record.revision != expected {
        return Err("PUBLIC_SHARE_SOURCE_CHANGED".into());
    }
    Ok(())
}

fn clear_missing_space(
    store: &PublicShareStore,
    previous: &SourceRecord,
) -> Result<SourceRecord, String> {
    store.try_update_source(&previous.source_id, |record| {
        check_revision(record, previous.revision)?;
        record.space_id = None;
        record.usage = None;
        record.updated_at = 0;
        record.shares.clear();
        record.last_published_digests.clear();
        record.last_published_options.clear();
        Ok(())
    })
}

fn expire_pairing(
    store: &PublicShareStore,
    previous: SourceRecord,
) -> Result<SourceRecord, String> {
    let now = now_ms();
    let Some(expired) = previous.pairing.as_ref().filter(|p| p.expires_at <= now) else {
        return Ok(previous);
    };
    store.update_source(&previous.source_id, |record| {
        if record
            .pairing
            .as_ref()
            .is_some_and(|p| p.pairing_id == expired.pairing_id && p.expires_at <= now)
        {
            record.pairing = None;
        }
    })
}

fn enrich_shares_with_local_ids(
    conn: &rusqlite::Connection,
    source_id: &str,
    shares: Vec<ShareSummary>,
) -> Result<Vec<PublicShareManageItem>, String> {
    let references: Vec<_> = shares.iter().map(|share| &share.source).collect();
    let input = serde_json::to_string(&references).map_err(|e| e.to_string())?;
    let mut items: Vec<_> = shares
        .into_iter()
        .map(|summary| PublicShareManageItem {
            summary,
            local_id: None,
        })
        .collect();
    if items.is_empty() {
        return Ok(items);
    }
    let mut statement = conn.prepare(
        "SELECT requested.key, identity.local_id
         FROM json_each(?1) requested
         JOIN entity_identities identity
           ON identity.entity_kind = json_extract(requested.value, '$.kind')
          AND identity.entity_id = json_extract(requested.value, '$.entityId')
         WHERE json_extract(requested.value, '$.sourceId') = ?2
           AND identity.retired_at IS NULL
           AND CASE identity.entity_kind
             WHEN 'card' THEN EXISTS (SELECT 1 FROM cards WHERE id = identity.local_id AND create_time = identity.created_at)
             WHEN 'article' THEN EXISTS (SELECT 1 FROM articles WHERE id = identity.local_id AND create_time = identity.created_at AND coalesce(is_delete, 0) = 0)
             WHEN 'project-item' THEN EXISTS (SELECT 1 FROM project_item WHERE id = identity.local_id AND create_time = identity.created_at)
           END"
    ).map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?;
    let rows = statement
        .query_map([input.as_str(), source_id], |row| {
            Ok((row.get::<_, usize>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?;
    for row in rows {
        let (index, id) = row.map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?;
        items[index].local_id = Some(id);
    }
    Ok(items)
}

async fn refresh_overview(
    store: &PublicShareStore,
    record: &mut SourceRecord,
    refresh: bool,
    pending: &mut Vec<PendingPairing>,
    device_count: &mut Option<usize>,
) -> Result<&'static str, ShareApiError> {
    if record.pairing.is_some() {
        return Ok("pairing");
    }
    if !refresh && record.space_id.is_none() {
        return Ok("unlinked");
    }
    let api = PublicShareApi::new()?;
    let creds = ensure_device(store, &api).await?;
    let space_id = match record.space_id.clone() {
        Some(id) => id,
        None => {
            let lookup = api.lookup_space(&creds, &record.source_id).await?;
            match (lookup.space_id, lookup.granted) {
                (Some(id), true) => id,
                (Some(_), false) => return Ok("needs-pairing"),
                (None, _) => return Ok("unlinked"),
            }
        }
    };
    if refresh || record.updated_at == 0 || now_ms() - record.updated_at > CACHE_STALE_MS {
        *record = refresh_space_shares(store, &api, &creds, &record.source_id, &space_id).await?;
    }
    // 配对寿命短于内容缓存，徽标每次查询都要单独获取待审批请求。
    *pending = api.list_pairings(&creds, &space_id).await?;
    if refresh {
        *device_count = Some(api.list_devices(&creds, &space_id).await?.len());
    }
    Ok("ready")
}

#[tauri::command]
pub async fn public_share_overview(
    app: AppHandle,
    payload: PublicShareOverviewPayload,
) -> Result<PublicShareOverviewResponse, ShareApiError> {
    let source_id = {
        let conn = open_scoped_database(&app, &payload.scope)?;
        ensure_library_source_id(&conn)?
    };
    let store = PublicShareStore::for_app(&app)?;
    let previous = store
        .load_source(&source_id)?
        .unwrap_or_else(|| SourceRecord {
            source_id: source_id.clone(),
            ..Default::default()
        });
    let mut record = expire_pairing(&store, previous)?;
    let mut pending_pairings = Vec::new();
    let mut device_count = None;
    let result = refresh_overview(
        &store,
        &mut record,
        payload.refresh,
        &mut pending_pairings,
        &mut device_count,
    )
    .await;
    let conn = open_scoped_database(&app, &payload.scope)?;
    // 等待配对和设备列表时，另一页面可能已经取消了分享。
    if let Some(latest) = store.load_source(&source_id)? {
        if latest.revision != record.revision {
            if latest.space_id != record.space_id || latest.pairing.is_some() {
                return Err(ShareApiError::local("PUBLIC_SHARE_SOURCE_CHANGED"));
            }
            if matches!(&result,Err(err) if err.code == "NOT_FOUND") {
                return Err(ShareApiError::local("PUBLIC_SHARE_SOURCE_CHANGED"));
            }
            record = latest;
        }
    }
    let (status, error) = match result {
        Ok(status) => (status, None),
        Err(err) if err.code == "GRANT_REVOKED" => ("revoked", Some(err)),
        Err(err) if err.code == "NOT_FOUND" && record.space_id.is_some() => {
            record = clear_missing_space(&store, &record)?;
            ("unlinked", None)
        }
        Err(err) if err.network => ("offline", Some(err)),
        Err(err) => ("error", Some(err)),
    };
    if status != "ready" {
        pending_pairings.clear();
    }
    let shares = enrich_shares_with_local_ids(&conn, &source_id, record.shares)?;
    Ok(PublicShareOverviewResponse {
        status: status.into(),
        source_id,
        space_id: record.space_id,
        usage: record.usage,
        shares,
        pending_pairings,
        device_count,
        pairing: record.pairing,
        updated_at: record.updated_at,
        error,
    })
}

fn linked_space(
    record: &SourceRecord,
    source_id: &str,
    expected: &str,
) -> Result<String, ShareApiError> {
    record
        .space_id
        .as_ref()
        .filter(|id| record.source_id == source_id && !id.is_empty() && id.as_str() == expected)
        .cloned()
        .ok_or_else(|| ShareApiError::local("PUBLIC_SHARE_SPACE_CHANGED"))
}

fn management_context(
    app: &AppHandle,
    scope: &ShareScope,
    source_id: &str,
    expected: &str,
) -> Result<(PublicShareApi, DeviceCredentials, String), ShareApiError> {
    let source_id = scoped_source_id(app, scope, source_id)?;
    let store = PublicShareStore::for_app(app)?;
    let record = store.load_source(&source_id)?.unwrap_or_default();
    let space_id = linked_space(&record, &source_id, expected)?;
    let creds = store
        .load_device()?
        .ok_or_else(|| ShareApiError::local("PUBLIC_SHARE_NO_DEVICE"))?;
    Ok((PublicShareApi::new()?, creds, space_id))
}

#[tauri::command]
pub async fn public_share_decide_pairing(
    app: AppHandle,
    payload: PublicShareDecidePairingPayload,
) -> Result<api::PairingStatusResponse, ShareApiError> {
    let (api, creds, space_id) =
        management_context(&app, &payload.scope, &payload.source_id, &payload.space_id)?;
    api.decide_pairing(
        &creds,
        &space_id,
        &payload.pairing_id,
        payload.approve,
        &payload.code,
    )
    .await
}

#[tauri::command]
pub async fn public_share_list_devices(
    app: AppHandle,
    payload: PublicShareListDevicesPayload,
) -> Result<Vec<SpaceDevice>, ShareApiError> {
    let (api, creds, space_id) =
        management_context(&app, &payload.scope, &payload.source_id, &payload.space_id)?;
    api.list_devices(&creds, &space_id).await
}

#[tauri::command]
pub async fn public_share_revoke_device(
    app: AppHandle,
    payload: PublicShareRevokeDevicePayload,
) -> Result<Vec<SpaceDevice>, ShareApiError> {
    let (api, creds, space_id) =
        management_context(&app, &payload.scope, &payload.source_id, &payload.space_id)?;
    api.revoke_device(&creds, &space_id, &payload.device_id)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn usage() -> Value {
        json!({"quotaBytes":10000000,"usedBytes":0,"reservedBytes":0,"reclaimingBytes":0,
            "breakdown":{"snapshots":0,"images":0,"customPlugins":0},"overQuota":false})
    }

    fn serve(
        responses: Vec<(&'static str, Value)>,
    ) -> (PublicShareApi, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin =
            url::Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let thread = std::thread::spawn(move || {
            for (expected, response) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut byte = [0];
                while !request.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                let header = String::from_utf8(request).unwrap();
                assert_eq!(header.lines().next().unwrap(), expected);
                let length = header
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|value| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                stream.read_exact(&mut vec![0; length]).unwrap();
                let body = json!({"data":response}).to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        (PublicShareApi::with_origin(origin).unwrap(), thread)
    }

    #[tokio::test]
    async fn lost_commit_response_recovers_the_original_operation() {
        let receipt = json!({"operationId":"op1","shareId":"share1","url":"https://share.taunote.app/share1","revision":1,"publishedAt":1,"usage":usage()});
        let (api, server) = serve(vec![
            (
                "GET /api/v1/operations/op1 HTTP/1.1",
                json!({"operationId":"op1","state":"pending"}),
            ),
            ("POST /api/v1/publishes/publish1/commit HTTP/1.1", receipt),
            (
                "GET /api/v1/spaces/space1/shares HTTP/1.1",
                json!({"shares":[],"usage":usage(),"nextCursor":null}),
            ),
        ]);
        let root = std::env::temp_dir().join(format!("tau-share-recover-{}", uuid::Uuid::new_v4()));
        let store = PublicShareStore::new(root.clone());
        let pending: PendingPublishOp = serde_json::from_value(json!({"operationId":"op1","publishId":"publish1","commitReady":true,
            "shareId":null,"targetKind":"card","targetId":1,"contentSha256":"digest","title":"title","createdAt":1})).unwrap();
        store
            .update_source("source1", |record| {
                record.pending_op = Some(pending.clone())
            })
            .unwrap();
        let creds = DeviceCredentials {
            device_id: "device1".into(),
            secret: "secret".into(),
            name: "test".into(),
            created_at: 1,
        };
        let status = recover_operation(&store, &api, &creds, "source1", "space1", &pending)
            .await
            .unwrap();
        assert_eq!(status.state, "committed");
        let record = store.load_source("source1").unwrap().unwrap();
        assert!(record.pending_op.is_none());
        assert_eq!(
            record
                .last_published_digests
                .get("share1")
                .map(String::as_str),
            Some("digest")
        );
        server.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn lost_prepare_response_reuses_operation_and_releases_incomplete_upload() {
        let (api, server) = serve(vec![
            (
                "GET /api/v1/operations/op1 HTTP/1.1",
                json!({"operationId":"op1","state":"pending"}),
            ),
            (
                "POST /api/v1/spaces/space1/publishes HTTP/1.1",
                json!({"publishId":"publish1","missing":["image"],"reservedBytes":1,"expiresAt":100,"unresolvedPlugins":[],"usage":usage()}),
            ),
            (
                "DELETE /api/v1/publishes/publish1 HTTP/1.1",
                json!({"operationId":"op1","state":"cancelled"}),
            ),
        ]);
        let root = std::env::temp_dir().join(format!("tau-share-recover-{}", uuid::Uuid::new_v4()));
        let store = PublicShareStore::new(root.clone());
        let pending: PendingPublishOp = serde_json::from_value(json!({"operationId":"op1","publishId":null,"commitReady":false,
            "shareId":null,"targetKind":"card","targetId":1,"contentSha256":"digest","title":"title","createdAt":1,
            "prepareRequest":{"operationId":"op1","shareId":null,"baseRevision":null,"source":{"kind":"card","sourceId":"source1","entityId":"entity1"},"contentType":"card","title":"title","snapshot":{"sha256":"digest","size":1},"resources":[],"plugins":[]}})).unwrap();
        store
            .update_source("source1", |record| {
                record.pending_op = Some(pending.clone())
            })
            .unwrap();
        let creds = DeviceCredentials {
            device_id: "device1".into(),
            secret: "secret".into(),
            name: "test".into(),
            created_at: 1,
        };
        let status = recover_operation(&store, &api, &creds, "source1", "space1", &pending)
            .await
            .unwrap();
        assert_eq!(status.state, "cancelled");
        assert!(store
            .load_source("source1")
            .unwrap()
            .unwrap()
            .pending_op
            .is_none());
        server.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    fn summary(kind: &str, source_id: &str, entity_id: &str) -> ShareSummary {
        serde_json::from_value(json!({
            "shareId":"share1","url":"https://share.taunote.app/share1","contentType":"card","title":"title",
            "source":{"kind":kind,"sourceId":source_id,"entityId":entity_id},"revision":1,"authorState":"active",
            "moderation":{"state":"allowed"},"reclaiming":false,"createdAt":1,"publishedAt":1,
            "publishedByDevice":{"deviceId":"d","name":"device"},"exclusiveBytes":1,"sharedResourceCount":0
        })).unwrap()
    }

    #[test]
    fn local_links_require_matching_library_and_live_entity_incarnation() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE entity_identities(entity_kind TEXT, entity_id TEXT, local_id INTEGER, created_at INTEGER, retired_at INTEGER);
            CREATE TABLE cards(id INTEGER, create_time INTEGER);
            CREATE TABLE articles(id INTEGER, create_time INTEGER, is_delete INTEGER);
            CREATE TABLE project_item(id INTEGER, create_time INTEGER);
            INSERT INTO cards VALUES (7, 100);
            INSERT INTO articles VALUES (8, 100, 1);
            INSERT INTO project_item VALUES (9, 200);
            INSERT INTO entity_identities VALUES ('card','c',7,100,NULL),('article','a',8,100,NULL),('project-item','p',9,100,NULL),('card','gone',10,100,NULL);").unwrap();
        let items = enrich_shares_with_local_ids(
            &conn,
            "local",
            vec![
                summary("card", "local", "c"),
                summary("card", "foreign", "c"),
                summary("article", "local", "a"),
                summary("project-item", "local", "p"),
                summary("card", "local", "gone"),
            ],
        )
        .unwrap();
        assert_eq!(
            items.iter().map(|item| item.local_id).collect::<Vec<_>>(),
            vec![Some(7), None, None, None, None]
        );
    }

    #[test]
    fn management_requires_linked_source_and_late_refresh_preserves_cancellation() {
        let root = std::env::temp_dir().join(format!("tau-share-refresh-{}", uuid::Uuid::new_v4()));
        let store = PublicShareStore::new(root.clone());
        let previous = store
            .update_source("source1", |record| {
                record.space_id = Some("space1".into());
                record.shares.push(summary("card", "source1", "c"));
            })
            .unwrap();
        assert!(linked_space(&previous, "source1", "space2").is_err());
        assert!(linked_space(&previous, "source2", "space1").is_err());
        store
            .update_source("source1", |record| {
                record.shares[0].author_state = "cancelled".into()
            })
            .unwrap();
        assert!(clear_missing_space(&store, &previous).is_err());
        let latest = save_refreshed_shares(
            &store,
            "source1",
            "space1",
            previous.revision,
            previous.shares,
            serde_json::from_value(usage()).unwrap(),
        )
        .unwrap();
        assert_eq!(latest.shares[0].author_state, "cancelled");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn revoke_returns_remaining_devices_and_silent_unlinked_read_never_registers() {
        let root = std::env::temp_dir().join(format!("tau-share-silent-{}", uuid::Uuid::new_v4()));
        let store = PublicShareStore::new(root);
        let status = refresh_overview(
            &store,
            &mut SourceRecord::default(),
            false,
            &mut Vec::new(),
            &mut None,
        )
        .await
        .unwrap();
        assert_eq!(status, "unlinked");
        assert!(store.load_device().unwrap().is_none());
        let (api, server) = serve(vec![(
            "DELETE /api/v1/spaces/space1/devices/other HTTP/1.1",
            json!([{"deviceId":"self","name":"phone","grantedAt":1,"lastUsedAt":null,"current":true}]),
        )]);
        let creds = DeviceCredentials {
            device_id: "self".into(),
            secret: "secret".into(),
            name: "phone".into(),
            created_at: 1,
        };
        let remaining = api.revoke_device(&creds, "space1", "other").await.unwrap();
        assert_eq!(remaining[0].device_id, "self");
        server.join().unwrap();
    }

    #[test]
    fn stale_pairing_cannot_clear_a_new_pairing_or_another_source() {
        let root = std::env::temp_dir().join(format!("tau-share-pairing-{}", uuid::Uuid::new_v4()));
        let store = PublicShareStore::new(root.clone());
        store
            .update_source("source1", |record| {
                record.pairing = Some(PendingPairingRecord {
                    pairing_id: "new".into(),
                    code: "123456".into(),
                    expires_at: 100,
                })
            })
            .unwrap();
        let stale = SourceRecord {
            source_id: "source1".into(),
            pairing: Some(PendingPairingRecord {
                pairing_id: "old".into(),
                code: "123456".into(),
                expires_at: 1,
            }),
            ..Default::default()
        };
        expire_pairing(&store, stale).unwrap();
        assert!(clear_pairing(&store, "source1", "old").is_err());
        assert!(clear_pairing(&store, "source2", "new").is_err());
        assert_eq!(
            store
                .load_source("source1")
                .unwrap()
                .unwrap()
                .pairing
                .unwrap()
                .pairing_id,
            "new"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
