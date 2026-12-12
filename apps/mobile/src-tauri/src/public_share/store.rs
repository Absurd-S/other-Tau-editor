use std::collections::HashMap;
use std::fs;
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::public_share::api::{PreparePublishRequest, ShareSummary, SpaceUsage};
use crate::setting::resolve_app_dir;

static STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCredentials {
    pub device_id: String,
    pub secret: String,
    pub name: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingRecord {
    pub pairing_id: String,
    pub code: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOptions {
    pub upload_plugins: Vec<String>,
    pub force_custom: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPublishOp {
    pub operation_id: String,
    pub share_id: Option<String>,
    pub target_kind: String,
    pub target_id: i64,
    pub content_sha256: String,
    pub title: String,
    pub created_at: i64,
    #[serde(default)]
    pub publish_id: Option<String>,
    #[serde(default)]
    pub prepare_request: Option<PreparePublishRequest>,
    #[serde(default)]
    pub commit_ready: bool,
    #[serde(default)]
    pub options: Option<SnapshotOptions>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRecord {
    #[serde(default)]
    pub revision: u64,
    pub source_id: String,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub shares: Vec<ShareSummary>,
    #[serde(default)]
    pub usage: Option<SpaceUsage>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub pairing: Option<PendingPairingRecord>,
    #[serde(default)]
    pub pending_op: Option<PendingPublishOp>,
    #[serde(default)]
    pub last_published_digests: HashMap<String, String>,
    #[serde(default)]
    pub last_published_options: HashMap<String, SnapshotOptions>,
}

/// 独立于同步资料库的私有存储：全库覆盖同步不会丢失设备凭证或空间授权。
pub struct PublicShareStore {
    root: PathBuf,
}

impl PublicShareStore {
    pub fn for_app(app: &AppHandle) -> Result<Self, String> {
        Ok(Self::new(resolve_app_dir(app)?.join("public-share")))
    }

    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn device_path(&self) -> PathBuf {
        self.root.join("device.json")
    }

    fn source_path(&self, source_id: &str) -> Result<PathBuf, String> {
        if !is_safe_id(source_id) {
            return Err("PUBLIC_SHARE_INVALID_SOURCE: 资料库来源标识无效".into());
        }
        Ok(self.root.join("sources").join(format!("{source_id}.json")))
    }

    pub fn load_device(&self) -> Result<Option<DeviceCredentials>, String> {
        let _guard = STORE_LOCK.lock().map_err(|_| "公开分享存储锁不可用")?;
        read_json_optional(&self.device_path())
    }

    pub fn save_device(&self, creds: &DeviceCredentials) -> Result<(), String> {
        let _guard = STORE_LOCK.lock().map_err(|_| "公开分享存储锁不可用")?;
        write_json_atomic(&self.device_path(), creds, true)
    }

    pub fn load_source(&self, source_id: &str) -> Result<Option<SourceRecord>, String> {
        let _guard = STORE_LOCK.lock().map_err(|_| "公开分享存储锁不可用")?;
        let path = self.source_path(source_id)?;
        read_json_optional(&path)
    }

    pub fn update_source(
        &self,
        source_id: &str,
        mutate: impl FnOnce(&mut SourceRecord),
    ) -> Result<SourceRecord, String> {
        self.try_update_source(source_id, |record| {
            mutate(record);
            Ok(())
        })
    }

    pub fn try_update_source(
        &self,
        source_id: &str,
        mutate: impl FnOnce(&mut SourceRecord) -> Result<(), String>,
    ) -> Result<SourceRecord, String> {
        let _guard = STORE_LOCK.lock().map_err(|_| "公开分享存储锁不可用")?;
        let path = self.source_path(source_id)?;
        let mut record =
            read_json_optional::<SourceRecord>(&path)?.unwrap_or_else(|| SourceRecord {
                source_id: source_id.to_string(),
                ..Default::default()
            });
        record.source_id = source_id.to_string();
        mutate(&mut record)?;
        record.revision += 1;
        write_json_atomic(&path, &record, false)?;
        Ok(record)
    }
}

fn is_safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn read_json_optional<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("PUBLIC_SHARE_STORE_READ: {error}")),
    };
    match serde_json::from_slice(&bytes) {
        Ok(parsed) => Ok(Some(parsed)),
        Err(_) => Ok(None),
    }
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T, private: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("PUBLIC_SHARE_STORE_DIR: {e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("PUBLIC_SHARE_STORE_SERIALIZE: {e}"))?;
    let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    if private {
        options.mode(0o600);
    }
    let result = (|| -> Result<(), String> {
        let mut file = options
            .open(&temp)
            .map_err(|e| format!("PUBLIC_SHARE_STORE_OPEN: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("PUBLIC_SHARE_STORE_WRITE: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("PUBLIC_SHARE_STORE_SYNC: {e}"))?;
        fs::rename(&temp, path).map_err(|e| format!("PUBLIC_SHARE_STORE_RENAME: {e}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    let _ = private;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_and_source_records_round_trip_and_reject_traversal() {
        let dir = std::env::temp_dir().join(format!("tau-share-store-{}", uuid::Uuid::new_v4()));
        let store = PublicShareStore::new(dir.clone());
        assert!(store.load_device().unwrap().is_none());

        let creds = DeviceCredentials {
            device_id: "dev_1".into(),
            secret: "top-secret-token".into(),
            name: "Tau Mobile".into(),
            created_at: 1_700_000_000_000,
        };
        store.save_device(&creds).unwrap();
        let loaded = store.load_device().unwrap().unwrap();
        assert_eq!(loaded.device_id, "dev_1");
        assert_eq!(loaded.secret, "top-secret-token");

        let updated = store
            .update_source("source-uuid-123", |record| {
                record.space_id = Some("space_1".into());
                record
                    .last_published_digests
                    .insert("share_1".into(), "abc123".into());
            })
            .unwrap();
        assert_eq!(updated.space_id.as_deref(), Some("space_1"));
        assert_eq!(
            store
                .load_source("source-uuid-123")
                .unwrap()
                .unwrap()
                .last_published_digests
                .get("share_1")
                .map(String::as_str),
            Some("abc123")
        );
        assert!(store.load_source("../escape").is_err());

        let _ = fs::remove_dir_all(dir);
    }
}
