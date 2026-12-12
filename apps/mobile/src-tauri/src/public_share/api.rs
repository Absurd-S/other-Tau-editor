use std::time::Duration;

use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

use crate::public_share::store::DeviceCredentials;

pub const DEFAULT_PUBLIC_SHARE_ORIGIN: &str = "https://share.taunote.app";
const API_PREFIX: &str = "/api/v1";
const MAX_SHARE_PAGES: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceBreakdown {
    pub snapshots: u64,
    pub images: u64,
    pub custom_plugins: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceUsage {
    pub quota_bytes: u64,
    pub used_bytes: u64,
    pub reserved_bytes: u64,
    pub reclaiming_bytes: u64,
    pub breakdown: SpaceBreakdown,
    pub over_quota: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareSource {
    pub kind: String,
    pub source_id: String,
    pub entity_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareModeration {
    pub state: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareDeviceRef {
    pub device_id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareSummary {
    pub share_id: String,
    pub url: String,
    pub content_type: String,
    pub title: String,
    pub source: ShareSource,
    pub revision: i64,
    pub author_state: String,
    pub moderation: ShareModeration,
    pub reclaiming: bool,
    pub created_at: i64,
    pub published_at: i64,
    pub published_by_device: ShareDeviceRef,
    pub exclusive_bytes: u64,
    pub shared_resource_count: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterDeviceResponse {
    pub device_id: String,
    pub secret: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupSpaceResponse {
    pub space_id: Option<String>,
    pub granted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimSpaceResponse {
    pub space_id: String,
    #[allow(dead_code)]
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePairingResponse {
    pub pairing_id: String,
    pub code: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingStatusResponse {
    pub pairing_id: String,
    pub state: String,
    #[serde(default)]
    pub space_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairing {
    pub pairing_id: String,
    pub device_name: String,
    pub code: String,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceDevice {
    pub device_id: String,
    pub name: String,
    pub granted_at: i64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    pub current: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSharesResponse {
    pub shares: Vec<ShareSummary>,
    pub usage: SpaceUsage,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceDeclaration {
    pub sha256: String,
    pub size: u64,
    pub media_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomPluginFileDecl {
    pub path: String,
    pub sha256: String,
    pub size: u64,
    pub media_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "camelCase")]
pub enum PluginDeclaration {
    #[serde(rename = "center", rename_all = "camelCase")]
    Center {
        id: String,
        version: String,
        main_sha256: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        styles_sha256: Option<String>,
        node_types: Vec<String>,
    },
    #[serde(rename = "custom", rename_all = "camelCase")]
    Custom {
        id: String,
        version: String,
        files: Vec<CustomPluginFileDecl>,
        entry: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        styles: Option<String>,
        node_types: Vec<String>,
        manifest: Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDecl {
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparePublishRequest {
    pub operation_id: String,
    pub share_id: Option<String>,
    pub base_revision: Option<i64>,
    pub source: ShareSource,
    pub content_type: String,
    pub title: String,
    pub snapshot: SnapshotDecl,
    pub resources: Vec<ResourceDeclaration>,
    pub plugins: Vec<PluginDeclaration>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnresolvedPlugin {
    pub id: String,
    pub version: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparePublishResponse {
    pub publish_id: String,
    pub missing: Vec<String>,
    #[allow(dead_code)]
    pub reserved_bytes: u64,
    #[allow(dead_code)]
    pub expires_at: i64,
    #[serde(default)]
    pub unresolved_plugins: Vec<UnresolvedPlugin>,
    pub usage: SpaceUsage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareReceipt {
    pub operation_id: String,
    pub share_id: String,
    pub url: String,
    pub revision: i64,
    pub published_at: i64,
    pub usage: SpaceUsage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationStatusResponse {
    pub operation_id: String,
    pub state: String,
    #[serde(default)]
    pub receipt: Option<ShareReceipt>,
    #[serde(default)]
    pub error: Option<OperationError>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelShareResponse {
    pub share_id: String,
    pub author_state: String,
    pub usage: SpaceUsage,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareApiError {
    pub status: u16,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    pub network: bool,
}

impl From<String> for ShareApiError {
    fn from(message: String) -> Self {
        Self::local(message)
    }
}

impl ShareApiError {
    pub fn network_error(message: impl Into<String>) -> Self {
        Self {
            status: 0,
            code: "NETWORK".into(),
            message: message.into(),
            details: None,
            network: true,
        }
    }

    pub fn local(message: impl Into<String>) -> Self {
        Self {
            status: 0,
            code: "LOCAL".into(),
            message: message.into(),
            details: None,
            network: false,
        }
    }
}

pub fn resolve_origin() -> Result<Url, ShareApiError> {
    let raw = if cfg!(debug_assertions) {
        std::env::var("TAU_PUBLIC_SHARE_API")
            .ok()
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| DEFAULT_PUBLIC_SHARE_ORIGIN.to_string())
    } else {
        DEFAULT_PUBLIC_SHARE_ORIGIN.to_string()
    };
    let parsed = Url::parse(&raw).map_err(|_| ShareApiError::local("公开分享服务地址无效"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ShareApiError::local("公开分享服务地址协议无效"));
    }
    Ok(parsed)
}

pub struct PublicShareApi {
    origin: Url,
    json_client: reqwest::Client,
    upload_client: reqwest::Client,
}

impl PublicShareApi {
    pub fn new() -> Result<Self, ShareApiError> {
        let origin = resolve_origin()?;
        Self::with_origin(origin)
    }

    pub(super) fn with_origin(origin: Url) -> Result<Self, ShareApiError> {
        let json_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| ShareApiError::local(e.to_string()))?;
        let upload_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| ShareApiError::local(e.to_string()))?;
        Ok(Self {
            origin,
            json_client,
            upload_client,
        })
    }

    fn url(&self, path: &str) -> Result<Url, ShareApiError> {
        self.origin
            .join(&format!("{API_PREFIX}{path}"))
            .map_err(|e| ShareApiError::local(e.to_string()))
    }

    fn auth_header(creds: &DeviceCredentials) -> String {
        format!("Bearer {}:{}", creds.device_id, creds.secret)
    }

    async fn request_json<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        creds: Option<&DeviceCredentials>,
        body: Option<Value>,
    ) -> Result<T, ShareApiError> {
        let url = self.url(path)?;
        let mut req = self.json_client.request(method, url);
        if let Some(creds) = creds {
            req = req.header(AUTHORIZATION, Self::auth_header(creds));
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let response = req
            .send()
            .await
            .map_err(|e| ShareApiError::network_error(format!("网络连接失败：{e}")))?;
        decode_envelope(response).await
    }

    pub async fn register_device(
        &self,
        name: &str,
    ) -> Result<RegisterDeviceResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::POST,
            "/devices",
            None,
            Some(json!({ "name": name })),
        )
        .await
    }

    pub async fn lookup_space(
        &self,
        creds: &DeviceCredentials,
        source_id: &str,
    ) -> Result<LookupSpaceResponse, ShareApiError> {
        let mut url = self.url("/spaces/lookup")?;
        url.query_pairs_mut().append_pair("sourceId", source_id);
        let response = self
            .json_client
            .get(url)
            .header(AUTHORIZATION, Self::auth_header(creds))
            .send()
            .await
            .map_err(|e| ShareApiError::network_error(format!("网络连接失败：{e}")))?;
        decode_envelope(response).await
    }

    pub async fn claim_space(
        &self,
        creds: &DeviceCredentials,
        source_id: &str,
    ) -> Result<ClaimSpaceResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::POST,
            "/spaces/claim",
            Some(creds),
            Some(json!({ "sourceId": source_id })),
        )
        .await
    }

    pub async fn list_all_shares(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
    ) -> Result<(Vec<ShareSummary>, SpaceUsage), ShareApiError> {
        let mut shares = Vec::new();
        let mut cursor: Option<String> = None;
        let mut usage: Option<SpaceUsage> = None;
        for _ in 0..MAX_SHARE_PAGES {
            let mut url = self.url(&format!("/spaces/{}/shares", encode_seg(space_id)))?;
            if let Some(ref value) = cursor {
                url.query_pairs_mut().append_pair("cursor", value);
            }
            let response = self
                .json_client
                .get(url)
                .header(AUTHORIZATION, Self::auth_header(creds))
                .send()
                .await
                .map_err(|e| ShareApiError::network_error(format!("网络连接失败：{e}")))?;
            let page: ListSharesResponse = decode_envelope(response).await?;
            usage = Some(page.usage);
            shares.extend(page.shares);
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        let usage = usage.ok_or_else(|| ShareApiError::local("服务端未返回空间用量"))?;
        Ok((shares, usage))
    }

    pub async fn create_pairing(
        &self,
        creds: &DeviceCredentials,
        source_id: &str,
    ) -> Result<CreatePairingResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::POST,
            "/pairings",
            Some(creds),
            Some(json!({ "sourceId": source_id })),
        )
        .await
    }

    pub async fn pairing_status(
        &self,
        creds: &DeviceCredentials,
        pairing_id: &str,
    ) -> Result<PairingStatusResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::GET,
            &format!("/pairings/{}", encode_seg(pairing_id)),
            Some(creds),
            None,
        )
        .await
    }

    pub async fn prepare_publish(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
        request: &PreparePublishRequest,
    ) -> Result<PreparePublishResponse, ShareApiError> {
        let body = serde_json::to_value(request)
            .map_err(|e| ShareApiError::local(format!("序列化发布请求失败：{e}")))?;
        self.request_json(
            reqwest::Method::POST,
            &format!("/spaces/{}/publishes", encode_seg(space_id)),
            Some(creds),
            Some(body),
        )
        .await
    }

    pub async fn upload_object(
        &self,
        creds: &DeviceCredentials,
        publish_id: &str,
        sha256: &str,
        media_type: &str,
        bytes: Vec<u8>,
    ) -> Result<(), ShareApiError> {
        let url = self.url(&format!(
            "/publishes/{}/objects/{}",
            encode_seg(publish_id),
            encode_seg(sha256)
        ))?;
        let response = self
            .upload_client
            .put(url)
            .header(AUTHORIZATION, Self::auth_header(creds))
            .header(CONTENT_TYPE, media_type)
            .body(bytes)
            .send()
            .await
            .map_err(|e| ShareApiError::network_error(format!("上传对象失败：{e}")))?;
        let _: Value = decode_envelope(response).await?;
        Ok(())
    }

    pub async fn commit_publish(
        &self,
        creds: &DeviceCredentials,
        publish_id: &str,
    ) -> Result<ShareReceipt, ShareApiError> {
        self.request_json(
            reqwest::Method::POST,
            &format!("/publishes/{}/commit", encode_seg(publish_id)),
            Some(creds),
            None,
        )
        .await
    }

    pub async fn abort_publish(
        &self,
        creds: &DeviceCredentials,
        publish_id: &str,
    ) -> Result<OperationStatusResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::DELETE,
            &format!("/publishes/{}", encode_seg(publish_id)),
            Some(creds),
            None,
        )
        .await
    }

    pub async fn operation_status(
        &self,
        creds: &DeviceCredentials,
        operation_id: &str,
    ) -> Result<OperationStatusResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::GET,
            &format!("/operations/{}", encode_seg(operation_id)),
            Some(creds),
            None,
        )
        .await
    }

    pub async fn cancel_share(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
        share_id: &str,
        observed_revision: i64,
    ) -> Result<CancelShareResponse, ShareApiError> {
        self.request_json(
            reqwest::Method::POST,
            &format!(
                "/spaces/{}/shares/{}/cancel",
                encode_seg(space_id),
                encode_seg(share_id)
            ),
            Some(creds),
            Some(json!({ "observedRevision": observed_revision })),
        )
        .await
    }

    pub async fn list_pairings(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
    ) -> Result<Vec<PendingPairing>, ShareApiError> {
        self.request_json(
            reqwest::Method::GET,
            &format!("/spaces/{}/pairings", encode_seg(space_id)),
            Some(creds),
            None,
        )
        .await
    }

    pub async fn decide_pairing(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
        pairing_id: &str,
        approve: bool,
        code: &str,
    ) -> Result<PairingStatusResponse, ShareApiError> {
        let action = if approve { "approve" } else { "reject" };
        let body = if approve {
            json!({ "code": code })
        } else {
            json!({})
        };
        self.request_json(
            reqwest::Method::POST,
            &format!(
                "/spaces/{}/pairings/{}/{}",
                encode_seg(space_id),
                encode_seg(pairing_id),
                action
            ),
            Some(creds),
            Some(body),
        )
        .await
    }

    pub async fn list_devices(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
    ) -> Result<Vec<SpaceDevice>, ShareApiError> {
        self.request_json(
            reqwest::Method::GET,
            &format!("/spaces/{}/devices", encode_seg(space_id)),
            Some(creds),
            None,
        )
        .await
    }

    pub async fn revoke_device(
        &self,
        creds: &DeviceCredentials,
        space_id: &str,
        device_id: &str,
    ) -> Result<Vec<SpaceDevice>, ShareApiError> {
        self.request_json(
            reqwest::Method::DELETE,
            &format!(
                "/spaces/{}/devices/{}",
                encode_seg(space_id),
                encode_seg(device_id)
            ),
            Some(creds),
            None,
        )
        .await
    }
}

fn encode_seg(segment: &str) -> String {
    percent_encoding::utf8_percent_encode(segment, percent_encoding::NON_ALPHANUMERIC).to_string()
}

async fn decode_envelope<T: DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, ShareApiError> {
    let status = response.status().as_u16();
    let text = response
        .text()
        .await
        .map_err(|e| ShareApiError::network_error(format!("读取响应失败：{e}")))?;
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        if let Some(data) = parsed.get("data") {
            return serde_json::from_value(data.clone())
                .map_err(|e| ShareApiError::local(format!("响应结构异常：{e}")));
        }
        return Err(ShareApiError::local("公开分享服务响应缺少 data 字段"));
    }
    let error = parsed.get("error");
    let code = error
        .and_then(|value| value.get("code"))
        .and_then(Value::as_str)
        .unwrap_or(if status >= 500 {
            "SERVICE_UNAVAILABLE"
        } else {
            "INVALID_INPUT"
        })
        .to_string();
    let message = error
        .and_then(|value| value.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("公开分享请求失败")
        .to_string();
    let details = error.and_then(|value| value.get("details")).cloned();
    Err(ShareApiError {
        status,
        code,
        message,
        details,
        network: false,
    })
}
