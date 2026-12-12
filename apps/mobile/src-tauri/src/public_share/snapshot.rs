use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use url::Url;

use crate::plugins::SharePluginArtifact;
use crate::public_share::api::{
    CustomPluginFileDecl, PluginDeclaration, ResourceDeclaration, ShareSource,
};

pub const SHARE_PROTOCOL_VERSION: u32 = 1;
pub const SHARE_RESOURCE_SCHEME: &str = "tau-share-resource://";
pub const SHARE_OMITTED_NODE_TYPE: &str = "tau-share-omitted";
pub const SHARE_IMAGE_MAX_BYTES: usize = 2_000_000;
pub const SHARE_SNAPSHOT_MAX_BYTES: usize = 1_000_000;
const LOCAL_SERVER_PORT: u16 = 24678;

#[derive(Debug, Clone)]
pub struct ShareEntity {
    pub reference: ShareSource,
    pub content_type: String,
    pub title: String,
    pub snapshot_title: String,
    pub content: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSpec {
    pub path: String,
    pub kind: String,
    #[serde(default)]
    pub preview: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorPluginContext {
    pub id: String,
    pub version: String,
    pub main_hash: String,
    #[serde(default)]
    pub styles_hash: Option<String>,
    pub node_types: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareEditorContext {
    #[serde(default)]
    pub builtin_types: Vec<String>,
    #[serde(default)]
    pub plugins: Vec<EditorPluginContext>,
    #[serde(default)]
    pub declarations: HashMap<String, Vec<ResourceSpec>>,
}

#[derive(Debug, Clone)]
pub struct ShareObject {
    pub sha256: String,
    pub size: u64,
    pub media_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareUnsupportedView {
    pub label: String,
    pub kind: String,
    pub reason: String,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharePluginUsage {
    pub id: String,
    pub name: String,
    pub version: String,
    pub source: String,
    pub node_count: usize,
    pub included: bool,
    pub size: u64,
}

#[derive(Debug, Clone)]
pub struct BuiltShareSnapshot {
    pub snapshot_object: ShareObject,
    pub content_sha256: String,
    pub resources: Vec<ShareObject>,
    pub resource_declarations: Vec<ResourceDeclaration>,
    pub plugin_declarations: Vec<PluginDeclaration>,
    pub plugin_objects: Vec<ShareObject>,
    pub plugins: Vec<SharePluginUsage>,
    pub unsupported: Vec<ShareUnsupportedView>,
    pub external_count: usize,
    pub external_hosts: Vec<String>,
    pub missing_types: Vec<String>,
}

pub struct PluginCandidate {
    pub context: EditorPluginContext,
    pub artifact: SharePluginArtifact,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// 与 @tau/share-cloudflare/contracts customPluginFilesCanonical 保持字节一致。
pub fn custom_plugin_files_canonical(files: &[(&str, &str)]) -> String {
    let mut sorted = files.to_vec();
    sorted.sort_by(|left, right| left.0.encode_utf16().cmp(right.0.encode_utf16()));
    let mut output = String::new();
    for (path, digest) in sorted {
        output.push_str(path);
        output.push('\t');
        output.push_str(digest);
        output.push('\n');
    }
    output
}

/// 键排序后的 JSON，与桌面端 canonicalJson 保持一致。
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            let parts: Vec<String> = entries
                .into_iter()
                .map(|(k, v)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        canonical_json(v)
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Number(number) => {
            let mut buffer = ryu_js::Buffer::new();
            buffer.format(number.as_f64().unwrap_or(0.0)).to_string()
        }
        _ => serde_json::to_string(value).unwrap_or_else(|_| "null".into()),
    }
}

pub fn snapshot_content_digest(snapshot: &Value) -> String {
    let mut cloned = snapshot.clone();
    if let Some(map) = cloned.as_object_mut() {
        map.remove("createdAt");
    }
    sha256_hex(canonical_json(&cloned).as_bytes())
}

/// 只认文件头魔数，与服务端 / 桌面端 sniffImageType 一致。
pub fn sniff_image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] {
        return Some("image/png");
    }
    if bytes.len() >= 3 && bytes[..3] == [0xff, 0xd8, 0xff] {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    let head_len = bytes.len().min(4096);
    if let Ok(head) = std::str::from_utf8(&bytes[..head_len]) {
        let lower = head.to_ascii_lowercase();
        if let Some(pos) = lower.find("<svg") {
            let after = lower.as_bytes().get(pos + 4).copied();
            if matches!(after, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')) {
                return Some("image/svg+xml");
            }
        }
    }
    None
}

pub fn ensure_library_source_id(conn: &Connection) -> Result<String, String> {
    if let Some(source_id) = conn
        .query_row(
            "SELECT source_id FROM library_identity WHERE id = 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?
    {
        return Ok(source_id);
    }
    let now = chrono::Utc::now().timestamp_millis();
    let source_id = uuid::Uuid::new_v4().to_string();
    let baseline_id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT OR IGNORE INTO library_identity(id, source_id, baseline_id, create_time) VALUES (1, ?1, ?2, ?3)",
        params![source_id, baseline_id, now],
    )
    .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?;
    conn.query_row(
        "SELECT source_id FROM library_identity WHERE id = 1",
        [],
        |row| row.get::<_, String>(0),
    )
    .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))
}

fn ensure_entity_identity(
    conn: &Connection,
    entity_kind: &str,
    local_id: i64,
    created_at: i64,
) -> Result<String, String> {
    if let Some(entity_id) = conn
        .query_row(
            "SELECT entity_id FROM entity_identities WHERE entity_kind = ?1 AND local_id = ?2 AND created_at = ?3 AND retired_at IS NULL LIMIT 1",
            params![entity_kind, local_id, created_at],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?
    {
        return Ok(entity_id);
    }
    let entity_id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO entity_identities(entity_kind, entity_id, local_id, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![entity_kind, entity_id, local_id, created_at],
    )
    .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?;
    Ok(entity_id)
}

pub fn resolve_entity_for_share(
    conn: &Connection,
    kind: &str,
    local_id: i64,
) -> Result<ShareEntity, String> {
    let source_id = ensure_library_source_id(conn)?;
    match kind {
        "card" => {
            let (create_time, content_raw): (i64, String) = conn
                .query_row(
                    "SELECT c.create_time, ct.content
                     FROM cards c
                     JOIN content_snapshots ct ON ct.id = c.content_id
                     WHERE c.id = ?1",
                    [local_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?
                .ok_or_else(|| "PUBLIC_SHARE_NOT_FOUND: 卡片不存在".to_string())?;
            let entity_id = ensure_entity_identity(conn, "card", local_id, create_time)?;
            let content = parse_slate_content(&content_raw);
            let title = extract_first_line(&content, 60).unwrap_or_else(|| "未命名卡片".into());
            Ok(ShareEntity {
                reference: ShareSource {
                    kind: "card".into(),
                    source_id,
                    entity_id,
                },
                content_type: "card".into(),
                title,
                snapshot_title: String::new(),
                content,
            })
        }
        "article" => {
            let (title_raw, create_time, content_raw): (String, i64, String) = conn
                .query_row(
                    "SELECT coalesce(a.title, ''), a.create_time, ct.content
                     FROM articles a
                     JOIN content_snapshots ct ON ct.id = a.content_id
                     WHERE a.id = ?1",
                    [local_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?
                .ok_or_else(|| "PUBLIC_SHARE_NOT_FOUND: 文章不存在".to_string())?;
            let entity_id = ensure_entity_identity(conn, "article", local_id, create_time)?;
            let content = parse_slate_content(&content_raw);
            let trimmed = title_raw.trim().to_string();
            let title = if trimmed.is_empty() {
                "未命名文章".into()
            } else {
                trimmed.clone()
            };
            Ok(ShareEntity {
                reference: ShareSource {
                    kind: "article".into(),
                    source_id,
                    entity_id,
                },
                content_type: "article".into(),
                title,
                snapshot_title: trimmed,
                content,
            })
        }
        "project-item" => {
            let (title_raw, create_time, content_raw): (String, i64, String) = conn
                .query_row(
                    "SELECT coalesce(p.title, ''), p.create_time, ct.content
                     FROM project_item p
                     JOIN content_snapshots ct ON ct.id = p.content_id
                     WHERE p.id = ?1",
                    [local_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|e| format!("PUBLIC_SHARE_DB: {e}"))?
                .ok_or_else(|| "PUBLIC_SHARE_NOT_FOUND: 文档不存在".to_string())?;
            let entity_id = ensure_entity_identity(conn, "project-item", local_id, create_time)?;
            let content = parse_slate_content(&content_raw);
            let trimmed = title_raw.trim().to_string();
            let title = if trimmed.is_empty() {
                "未命名文档".into()
            } else {
                trimmed.clone()
            };
            Ok(ShareEntity {
                reference: ShareSource {
                    kind: "project-item".into(),
                    source_id,
                    entity_id,
                },
                content_type: "doc".into(),
                title,
                snapshot_title: trimmed,
                content,
            })
        }
        _ => Err(format!(
            "PUBLIC_SHARE_UNSUPPORTED_KIND: 不支持的内容类型 {kind}"
        )),
    }
}

fn parse_slate_content(raw: &str) -> Vec<Value> {
    serde_json::from_str::<Vec<Value>>(raw).unwrap_or_default()
}

fn collect_plain_text(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            if let Some(text) = map.get("text").and_then(Value::as_str) {
                out.push_str(text);
                return;
            }
            if let Some(children) = map.get("children").and_then(Value::as_array) {
                for child in children {
                    collect_plain_text(child, out);
                }
                if !out.ends_with('\n') {
                    out.push('\n');
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_plain_text(item, out);
            }
        }
        _ => {}
    }
}

fn extract_first_line(nodes: &[Value], max_chars: usize) -> Option<String> {
    let mut text = String::new();
    for node in nodes {
        collect_plain_text(node, &mut text);
    }
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(max_chars).collect())
}

fn builtin_resource_declarations() -> HashMap<String, Vec<ResourceSpec>> {
    let mut map = HashMap::new();
    map.insert(
        "image".into(),
        vec![ResourceSpec {
            path: "url".into(),
            kind: "image".into(),
            preview: Some("previewUrl".into()),
        }],
    );
    map.insert(
        "inline-image".into(),
        vec![ResourceSpec {
            path: "url".into(),
            kind: "image".into(),
            preview: None,
        }],
    );
    map.insert(
        "video-screenshot".into(),
        vec![ResourceSpec {
            path: "url".into(),
            kind: "image".into(),
            preview: None,
        }],
    );
    map.insert(
        "audio".into(),
        vec![ResourceSpec {
            path: "src".into(),
            kind: "audio".into(),
            preview: None,
        }],
    );
    map.insert(
        "video".into(),
        vec![ResourceSpec {
            path: "src".into(),
            kind: "video".into(),
            preview: None,
        }],
    );
    map.insert(
        "file-attachment".into(),
        vec![
            ResourceSpec {
                path: "filePath".into(),
                kind: "file".into(),
                preview: None,
            },
            ResourceSpec {
                path: "localFilePath".into(),
                kind: "file".into(),
                preview: None,
            },
        ],
    );
    map.insert(
        "bookmark".into(),
        vec![
            ResourceSpec {
                path: "meta.image".into(),
                kind: "image".into(),
                preview: None,
            },
            ResourceSpec {
                path: "meta.icon".into(),
                kind: "image".into(),
                preview: None,
            },
            ResourceSpec {
                path: "overrides.image".into(),
                kind: "image".into(),
                preview: None,
            },
        ],
    );
    map
}

fn label_of(url: &str) -> String {
    let raw = url.split(['?', '#']).next().unwrap_or(url);
    let normalized = raw.replace('\\', "/");
    let segment = normalized
        .rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or(raw);
    let decoded = percent_encoding::percent_decode_str(segment)
        .decode_utf8()
        .map(|value| value.into_owned())
        .unwrap_or_else(|_| segment.to_string());
    let chosen = if decoded.is_empty() { url } else { &decoded };
    chosen.chars().take(120).collect()
}

fn is_local_protocol(source: &str) -> bool {
    let lower = source.to_ascii_lowercase();
    if lower.starts_with("file:") || lower.starts_with("ltoh:") || lower.starts_with("local:") {
        return true;
    }
    let bytes = source.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn has_scheme(source: &str) -> bool {
    let Some((scheme, _)) = source.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    matches!(chars.next(), Some(ch) if ch.is_ascii_alphabetic())
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
}

#[derive(Debug)]
pub(crate) enum PathError {
    Missing,
    Outside,
    Unreadable,
}

/// 将本地资源引用解析到应用目录内的可读文件，拒绝目录穿越与私有子目录。
pub(crate) fn resolve_local_resource_path(
    app_root: &Path,
    source: &str,
) -> Result<PathBuf, PathError> {
    let normalized = source.trim().replace('\\', "/");
    let candidate = if let Some(rel) = normalized
        .strip_prefix("~/.editor/")
        .or_else(|| normalized.strip_prefix("~.editor/"))
    {
        app_root.join(rel)
    } else if let Some(rest) = normalized.strip_prefix("local://") {
        let stripped = rest.trim_start_matches('/');
        app_root.join(stripped)
    } else if normalized.to_ascii_lowercase().starts_with("file:") {
        Url::parse(&normalized)
            .ok()
            .and_then(|url| url.to_file_path().ok())
            .ok_or(PathError::Missing)?
    } else if normalized.to_ascii_lowercase().starts_with("http://")
        || normalized.to_ascii_lowercase().starts_with("https://")
    {
        let parsed = Url::parse(&normalized).map_err(|_| PathError::Missing)?;
        let path_part = percent_encoding::percent_decode_str(parsed.path().trim_start_matches('/'))
            .decode_utf8()
            .map_err(|_| PathError::Missing)?
            .into_owned();
        app_root.join(path_part)
    } else {
        let raw = PathBuf::from(&normalized);
        if raw.is_absolute() {
            raw
        } else {
            app_root.join(normalized.trim_start_matches("./"))
        }
    };

    let canonical_root = app_root.canonicalize().map_err(|_| PathError::Outside)?;
    let canonical = match candidate.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(PathError::Missing)
        }
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(PathError::Unreadable)
        }
        Err(_) => return Err(PathError::Missing),
    };
    let relative = canonical
        .strip_prefix(&canonical_root)
        .map_err(|_| PathError::Outside)?;
    let segments: Vec<String> = relative
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    if segments.len() < 2
        || matches!(
            segments[0].as_str(),
            "backup"
                | "databases"
                | "plugins"
                | "plugin-updates"
                | "portable-plugins"
                | "public-share"
                | "logs"
                | "sessions"
                | "pi"
                | "memory"
                | "index"
                | "feedback"
        )
        || (segments[0] == "collaboration" && segments[1] != "assets")
    {
        return Err(PathError::Outside);
    }
    if !canonical.is_file() {
        return Err(PathError::Unreadable);
    }
    Ok(canonical)
}

#[derive(Clone)]
enum Classified {
    Keep,
    External(String),
    Hosted(String),
    Unsupported(ShareUnsupportedView),
}

struct HostedEntry {
    object: ShareObject,
    references: usize,
}

fn omitted_node(kind: &str, label: &str) -> Value {
    json!({
        "type": SHARE_OMITTED_NODE_TYPE,
        "kind": kind,
        "label": label,
        "children": [{ "text": "" }]
    })
}

fn plugin_name(artifact: &SharePluginArtifact, fallback_id: &str) -> String {
    artifact
        .manifest
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(fallback_id)
        .to_string()
}

fn custom_plugin_files(artifact: &SharePluginArtifact) -> Vec<(String, ShareObject)> {
    let mut files = Vec::new();
    if let Some(entry) = artifact.manifest.get("main").and_then(Value::as_str) {
        let bytes = artifact.code.as_bytes().to_vec();
        let digest = sha256_hex(&bytes);
        let size = bytes.len() as u64;
        files.push((
            entry.to_string(),
            ShareObject {
                sha256: digest,
                size,
                media_type: "text/javascript".into(),
                bytes,
            },
        ));
    }
    if let (Some(styles_path), Some(css)) = (
        artifact.manifest.get("styles").and_then(Value::as_str),
        artifact.css.as_deref(),
    ) {
        let bytes = css.as_bytes().to_vec();
        let digest = sha256_hex(&bytes);
        let size = bytes.len() as u64;
        files.push((
            styles_path.to_string(),
            ShareObject {
                sha256: digest,
                size,
                media_type: "text/css".into(),
                bytes,
            },
        ));
    }
    files
}

struct SnapshotBuilder<'a> {
    app_root: &'a Path,
    declarations: HashMap<String, Vec<ResourceSpec>>,
    builtin_types: HashSet<String>,
    owners: HashMap<String, usize>,
    candidates: &'a [PluginCandidate],
    upload_plugins: &'a HashSet<String>,
    force_custom: &'a HashSet<String>,
    hosted: HashMap<String, HostedEntry>,
    cache: HashMap<(String, String), Classified>,
    unsupported: Vec<ShareUnsupportedView>,
    unsupported_keys: HashSet<String>,
    external_hosts: BTreeSet<String>,
    external_count: usize,
    usage: BTreeMap<String, (SharePluginUsage, usize)>,
    missing_types: BTreeSet<String>,
    omitted: Vec<Value>,
}

impl<'a> SnapshotBuilder<'a> {
    fn classify(&mut self, url: &str, kind: &str) -> Classified {
        let source = url.trim();
        if source.is_empty() || source.starts_with(SHARE_RESOURCE_SCHEME) {
            return Classified::Keep;
        }
        let lower = source.to_ascii_lowercase();
        if lower.starts_with("data:") {
            return Classified::Keep;
        }
        if let Some(rest) = source.strip_prefix("//") {
            let host = rest.split('/').next().unwrap_or("").to_string();
            return Classified::External(host);
        }
        let cache_key = (source.to_string(), kind.to_string());
        if let Some(cached) = self.cache.get(&cache_key) {
            return cached.clone();
        }
        let result = self.classify_uncached(source, kind);
        self.cache.insert(cache_key, result.clone());
        result
    }

    fn classify_uncached(&mut self, source: &str, kind: &str) -> Classified {
        let label = label_of(source);
        let unsupported_of = |reason: &str, size: Option<u64>| {
            Classified::Unsupported(ShareUnsupportedView {
                label: label.clone(),
                kind: kind.to_string(),
                reason: reason.to_string(),
                size,
            })
        };
        let lower = source.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            let Ok(parsed) = Url::parse(source) else {
                return Classified::Keep;
            };
            let host = parsed.host_str().unwrap_or("");
            if !matches!(host, "localhost" | "127.0.0.1" | "[::1]") {
                return Classified::External(host.to_string());
            }
            if parsed.port() != Some(LOCAL_SERVER_PORT) {
                return unsupported_of("local-server", None);
            }
        } else if lower.starts_with("blob:") {
            return unsupported_of("temporary", None);
        } else if has_scheme(source) && !is_local_protocol(source) {
            return Classified::Keep;
        }

        if kind != "image" {
            let size = resolve_local_resource_path(self.app_root, source)
                .ok()
                .and_then(|path| fs::metadata(path).ok())
                .map(|meta| meta.len());
            return unsupported_of(kind, size);
        }

        let path = match resolve_local_resource_path(self.app_root, source) {
            Ok(path) => path,
            Err(PathError::Missing) => return unsupported_of("missing", None),
            Err(PathError::Outside) => return unsupported_of("outside", None),
            Err(PathError::Unreadable) => return unsupported_of("unreadable", None),
        };
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(_) => return unsupported_of("unreadable", None),
        };
        if bytes.is_empty() {
            return unsupported_of("empty", Some(0));
        }
        let Some(media_type) = sniff_image_type(&bytes) else {
            return unsupported_of("format", Some(bytes.len() as u64));
        };
        if bytes.len() > SHARE_IMAGE_MAX_BYTES {
            return unsupported_of("too-large", Some(bytes.len() as u64));
        }
        let digest = sha256_hex(&bytes);
        let size = bytes.len() as u64;
        self.hosted.entry(digest.clone()).or_insert(HostedEntry {
            object: ShareObject {
                sha256: digest.clone(),
                size,
                media_type: media_type.to_string(),
                bytes,
            },
            references: 0,
        });
        Classified::Hosted(digest)
    }

    fn visit_value(&mut self, value: &mut Value) {
        match value {
            Value::Array(items) => {
                for item in items.iter_mut() {
                    if is_slate_element(item) {
                        *item = self.visit_element(item.clone());
                    } else {
                        self.visit_value(item);
                    }
                }
            }
            Value::Object(map) => {
                for child in map.values_mut() {
                    if is_slate_element(child) {
                        *child = self.visit_element(child.clone());
                    } else {
                        self.visit_value(child);
                    }
                }
            }
            _ => {}
        }
    }

    fn visit_element(&mut self, mut node: Value) -> Value {
        let Some(node_type) = node.get("type").and_then(Value::as_str).map(str::to_owned) else {
            return node;
        };

        if let Some(&candidate_idx) = self.owners.get(&node_type) {
            let candidate = &self.candidates[candidate_idx];
            let id = candidate.context.id.clone();
            let effective_source =
                if candidate.artifact.is_center && !self.force_custom.contains(&id) {
                    "center"
                } else {
                    "custom"
                };
            let entry = self.usage.entry(id.clone()).or_insert_with(|| {
                let included = effective_source == "center" || self.upload_plugins.contains(&id);
                let size = if effective_source == "custom" {
                    custom_plugin_files(&candidate.artifact)
                        .iter()
                        .map(|(_, file)| file.size)
                        .sum()
                } else {
                    0
                };
                (
                    SharePluginUsage {
                        id: id.clone(),
                        name: plugin_name(&candidate.artifact, &id),
                        version: candidate.context.version.clone(),
                        source: effective_source.to_string(),
                        node_count: 0,
                        included,
                        size,
                    },
                    candidate_idx,
                )
            });
            entry.0.node_count += 1;
            if !entry.0.included {
                let label = entry.0.name.clone();
                self.omitted
                    .push(json!({ "kind": "plugin", "label": label }));
                return omitted_node("plugin", &label);
            }
        } else if !self.builtin_types.is_empty() && !self.builtin_types.contains(&node_type) {
            self.missing_types.insert(node_type.clone());
        }

        if let Some(specs) = self.declarations.get(&node_type).cloned() {
            let mut blocked: Option<ShareUnsupportedView> = None;
            let mut rewrites: Vec<(Vec<PathStep>, String, String)> = Vec::new();
            for spec in &specs {
                let steps = parse_spec_path(&spec.path);
                let mut owners_found = Vec::new();
                collect_slot_owners(&node, &steps, 0, &mut Vec::new(), &mut owners_found);
                for (prefix, last_key) in owners_found {
                    let mut fields = vec![last_key];
                    if let Some(preview) = &spec.preview {
                        fields.push(preview.clone());
                    }
                    for field in fields {
                        let Some(val) = get_at_path(&node, &prefix)
                            .and_then(Value::as_object)
                            .and_then(|obj| obj.get(&field))
                            .and_then(Value::as_str)
                        else {
                            continue;
                        };
                        if val.is_empty() {
                            continue;
                        }
                        match self.classify(val, &spec.kind) {
                            Classified::Keep => {}
                            Classified::External(host) => {
                                self.external_count += 1;
                                if !host.is_empty() {
                                    self.external_hosts.insert(host);
                                }
                            }
                            Classified::Hosted(sha) => {
                                rewrites.push((prefix.clone(), field, sha));
                            }
                            Classified::Unsupported(view) => {
                                let key = format!("{}\0{}\0{}", view.kind, view.label, view.reason);
                                if self.unsupported_keys.insert(key) {
                                    self.unsupported.push(view.clone());
                                }
                                if blocked.is_none() {
                                    blocked = Some(view);
                                }
                            }
                        }
                    }
                }
            }
            if let Some(view) = blocked {
                self.omitted
                    .push(json!({ "kind": "media", "label": view.label }));
                return omitted_node("media", &view.label);
            }
            for (prefix, field, sha) in rewrites {
                if let Some(obj) =
                    get_at_path_mut(&mut node, &prefix).and_then(Value::as_object_mut)
                {
                    obj.insert(
                        field,
                        Value::String(format!("{SHARE_RESOURCE_SCHEME}{sha}")),
                    );
                    if let Some(entry) = self.hosted.get_mut(&sha) {
                        entry.references += 1;
                    }
                }
            }
        }

        if let Some(map) = node.as_object_mut() {
            for value in map.values_mut() {
                self.visit_value(value);
            }
        }
        node
    }
}

#[derive(Clone)]
enum PathStep {
    Key(String),
    Index(usize),
}

struct ParsedSegment {
    key: String,
    each: bool,
}

fn parse_spec_path(path: &str) -> Vec<ParsedSegment> {
    path.split('.')
        .map(|part| {
            if let Some(stripped) = part.strip_suffix("[]") {
                ParsedSegment {
                    key: stripped.to_string(),
                    each: true,
                }
            } else {
                ParsedSegment {
                    key: part.to_string(),
                    each: false,
                }
            }
        })
        .collect()
}

fn collect_slot_owners(
    current: &Value,
    segments: &[ParsedSegment],
    index: usize,
    prefix: &mut Vec<PathStep>,
    out: &mut Vec<(Vec<PathStep>, String)>,
) {
    let Some(obj) = current.as_object() else {
        return;
    };
    let Some(seg) = segments.get(index) else {
        return;
    };
    if index + 1 == segments.len() {
        out.push((prefix.clone(), seg.key.clone()));
        return;
    }
    let Some(next) = obj.get(&seg.key) else {
        return;
    };
    prefix.push(PathStep::Key(seg.key.clone()));
    if seg.each {
        if let Some(items) = next.as_array() {
            for (idx, item) in items.iter().enumerate() {
                prefix.push(PathStep::Index(idx));
                collect_slot_owners(item, segments, index + 1, prefix, out);
                prefix.pop();
            }
        }
    } else {
        collect_slot_owners(next, segments, index + 1, prefix, out);
    }
    prefix.pop();
}

fn get_at_path<'a>(mut current: &'a Value, steps: &[PathStep]) -> Option<&'a Value> {
    for step in steps {
        match step {
            PathStep::Key(key) => current = current.get(key)?,
            PathStep::Index(idx) => current = current.get(*idx)?,
        }
    }
    Some(current)
}

fn get_at_path_mut<'a>(mut current: &'a mut Value, steps: &[PathStep]) -> Option<&'a mut Value> {
    for step in steps {
        match step {
            PathStep::Key(key) => current = current.get_mut(key)?,
            PathStep::Index(idx) => current = current.get_mut(*idx)?,
        }
    }
    Some(current)
}

fn is_slate_element(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| {
        obj.get("type").is_some_and(Value::is_string)
            && obj.get("children").is_some_and(Value::is_array)
    })
}

pub fn build_share_snapshot(
    entity: &ShareEntity,
    app_root: &Path,
    editor_context: Option<&ShareEditorContext>,
    candidates: &[PluginCandidate],
    upload_plugins: &HashSet<String>,
    force_custom: &HashSet<String>,
    now: i64,
) -> Result<BuiltShareSnapshot, String> {
    let mut declarations = builtin_resource_declarations();
    if let Some(ctx) = editor_context {
        for (node_type, specs) in &ctx.declarations {
            declarations.insert(node_type.clone(), specs.clone());
        }
    }
    let mut builtin_types: HashSet<String> = editor_context
        .map(|ctx| ctx.builtin_types.iter().cloned().collect())
        .unwrap_or_default();
    if !builtin_types.is_empty() {
        builtin_types.insert("project-card-list".into());
    }
    let mut owners = HashMap::new();
    for (idx, candidate) in candidates.iter().enumerate() {
        for node_type in &candidate.context.node_types {
            owners.insert(node_type.clone(), idx);
        }
    }

    let mut builder = SnapshotBuilder {
        app_root,
        declarations,
        builtin_types,
        owners,
        candidates,
        upload_plugins,
        force_custom,
        hosted: HashMap::new(),
        cache: HashMap::new(),
        unsupported: Vec::new(),
        unsupported_keys: HashSet::new(),
        external_hosts: BTreeSet::new(),
        external_count: 0,
        usage: BTreeMap::new(),
        missing_types: BTreeSet::new(),
        omitted: Vec::new(),
    };

    let mut content_value = Value::Array(entity.content.clone());
    builder.visit_value(&mut content_value);
    let content_array = match content_value {
        Value::Array(items) => items,
        _ => Vec::new(),
    };

    let mut resources = Vec::new();
    let mut resource_declarations = Vec::new();
    for entry in builder.hosted.into_values() {
        if entry.references == 0 {
            continue;
        }
        resource_declarations.push(ResourceDeclaration {
            sha256: entry.object.sha256.clone(),
            size: entry.object.size,
            media_type: entry.object.media_type.clone(),
        });
        resources.push(entry.object);
    }

    let mut locks = Vec::new();
    let mut plugin_declarations = Vec::new();
    let mut plugin_objects = Vec::new();
    let mut plugins = Vec::new();

    for (usage, candidate_idx) in builder.usage.into_values() {
        let included = usage.included;
        let source = usage.source.clone();
        plugins.push(usage.clone());
        if !included {
            continue;
        }
        let candidate = &candidates[candidate_idx];
        let manifest = &candidate.artifact.manifest;
        let integrity = manifest.get("integrity").and_then(Value::as_object);
        let main_path = manifest
            .get("main")
            .and_then(Value::as_str)
            .unwrap_or("main.js");
        let styles_path = manifest.get("styles").and_then(Value::as_str);

        if source == "center" {
            let main_sha256 = integrity
                .and_then(|map| map.get(main_path))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| sha256_hex(candidate.artifact.code.as_bytes()));
            let styles_sha256 = styles_path.and_then(|path| {
                integrity
                    .and_then(|map| map.get(path))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
            plugin_declarations.push(PluginDeclaration::Center {
                id: usage.id.clone(),
                version: usage.version.clone(),
                main_sha256: main_sha256.clone(),
                styles_sha256,
                node_types: candidate.context.node_types.clone(),
            });
            locks.push(json!({
                "source": "center",
                "id": usage.id,
                "version": usage.version,
                "mainSha256": main_sha256,
            }));
        } else {
            let files = custom_plugin_files(&candidate.artifact);
            let canonical_pairs: Vec<(&str, &str)> = files
                .iter()
                .map(|(path, obj)| (path.as_str(), obj.sha256.as_str()))
                .collect();
            let files_sha256 =
                sha256_hex(custom_plugin_files_canonical(&canonical_pairs).as_bytes());
            let has_styles = styles_path
                .filter(|path| files.iter().any(|(file_path, _)| file_path == path))
                .map(str::to_owned);
            let mut manifest_for_decl = manifest.clone();
            if has_styles.is_none() {
                if let Some(obj) = manifest_for_decl.as_object_mut() {
                    obj.remove("styles");
                }
            }
            plugin_declarations.push(PluginDeclaration::Custom {
                id: usage.id.clone(),
                version: usage.version.clone(),
                files: files
                    .iter()
                    .map(|(path, obj)| CustomPluginFileDecl {
                        path: path.clone(),
                        sha256: obj.sha256.clone(),
                        size: obj.size,
                        media_type: obj.media_type.clone(),
                    })
                    .collect(),
                entry: main_path.to_string(),
                styles: has_styles,
                node_types: candidate.context.node_types.clone(),
                manifest: manifest_for_decl,
            });
            locks.push(json!({
                "source": "custom",
                "id": usage.id,
                "version": usage.version,
                "filesSha256": files_sha256,
            }));
            for (_, obj) in files {
                plugin_objects.push(obj);
            }
        }
    }

    let mut snapshot_map = Map::new();
    snapshot_map.insert("version".into(), json!(SHARE_PROTOCOL_VERSION));
    snapshot_map.insert("contentType".into(), json!(entity.content_type));
    snapshot_map.insert("title".into(), json!(entity.snapshot_title));
    snapshot_map.insert("content".into(), Value::Array(content_array));
    snapshot_map.insert("plugins".into(), Value::Array(locks));
    snapshot_map.insert("contentStyles".into(), Value::Array(Vec::new()));
    snapshot_map.insert("omitted".into(), Value::Array(builder.omitted));
    snapshot_map.insert("createdAt".into(), json!(now));
    let snapshot_value = Value::Object(snapshot_map);

    let snapshot_bytes =
        serde_json::to_vec(&snapshot_value).map_err(|e| format!("PUBLIC_SHARE_SNAPSHOT: {e}"))?;
    let snapshot_sha = sha256_hex(&snapshot_bytes);
    let snapshot_size = snapshot_bytes.len() as u64;
    let content_sha256 = snapshot_content_digest(&snapshot_value);

    Ok(BuiltShareSnapshot {
        snapshot_object: ShareObject {
            sha256: snapshot_sha,
            size: snapshot_size,
            media_type: "application/json".into(),
            bytes: snapshot_bytes,
        },
        content_sha256,
        resources,
        resource_declarations,
        plugin_declarations,
        plugin_objects,
        plugins,
        unsupported: builder.unsupported,
        external_count: builder.external_count,
        external_hosts: builder.external_hosts.into_iter().collect(),
        missing_types: builder.missing_types.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_supported_image_magic_bytes_and_rejects_non_images() {
        assert_eq!(
            sniff_image_type(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
            Some("image/png")
        );
        assert_eq!(
            sniff_image_type(&[0xff, 0xd8, 0xff, 0xe0]),
            Some("image/jpeg")
        );
        assert_eq!(sniff_image_type(b"GIF89a..."), Some("image/gif"));
        assert_eq!(
            sniff_image_type(b"RIFF\x00\x00\x00\x00WEBP"),
            Some("image/webp")
        );
        assert_eq!(
            sniff_image_type(b"<svg viewBox=\"0 0 10 10\"></svg>"),
            Some("image/svg+xml")
        );
        assert_eq!(sniff_image_type(b"<html>not an image</html>"), None);
    }

    #[test]
    fn canonical_json_and_custom_plugin_manifest_match_contract() {
        let a = json!({ "b": 1, "a": { "d": 2, "c": 3 } });
        let b = json!({ "a": { "c": 3, "d": 2 }, "b": 1 });
        assert_eq!(canonical_json(&a), canonical_json(&b));
        assert_eq!(
            custom_plugin_files_canonical(&[("styles.css", "bbb"), ("main.js", "aaa")]),
            "main.js\taaa\nstyles.css\tbbb\n"
        );
    }

    #[test]
    fn canonical_numbers_and_utf16_keys_match_ecmascript() {
        for (input, expected) in [
            ("0.000001", "0.000001"),
            ("0.0000001", "1e-7"),
            ("1e20", "100000000000000000000"),
            ("1e21", "1e+21"),
            ("-0.0", "0"),
        ] {
            let value: Value = serde_json::from_str(input).unwrap();
            assert_eq!(canonical_json(&value), expected, "{input}");
        }
        assert_eq!(
            canonical_json(&json!({"\u{e000}": 1, "\u{10000}": 2})),
            "{\"\u{10000}\":2,\"\u{e000}\":1}"
        );
    }

    #[test]
    fn share_entities_read_current_blocks_when_legacy_snapshot_is_null() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE contents(id INTEGER PRIMARY KEY,create_time INTEGER,update_time INTEGER,content TEXT,count INTEGER,ref_count INTEGER);
            CREATE TABLE cards(id INTEGER,content_id INTEGER,create_time INTEGER);
            CREATE TABLE articles(id INTEGER,content_id INTEGER,create_time INTEGER,title TEXT);
            CREATE TABLE project_item(id INTEGER,content_id INTEGER,create_time INTEGER,title TEXT);
            CREATE TABLE library_identity(id INTEGER,source_id TEXT,baseline_id TEXT,create_time INTEGER);
            CREATE TABLE entity_identities(entity_kind TEXT,entity_id TEXT,local_id INTEGER,created_at INTEGER,retired_at INTEGER);").unwrap();
        conn.execute_batch(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../packages/db-schema/schema/main/13_content_blocks.sql"
        )))
        .unwrap();
        conn.execute_batch(
            "INSERT INTO contents VALUES(1,1,2,NULL,1,3);
            INSERT INTO cards VALUES(1,1,1);
            INSERT INTO articles VALUES(1,1,1,'文章');
            INSERT INTO project_item VALUES(1,1,1,'文档');",
        )
        .unwrap();
        let block = json!({"type":"paragraph","children":[{"text":"当前正文"}]});
        conn.execute(
            "INSERT INTO content_document_blocks VALUES(1,'block',0,?1,1)",
            [block.to_string()],
        )
        .unwrap();
        for kind in ["card", "article", "project-item"] {
            assert_eq!(
                resolve_entity_for_share(&conn, kind, 1).unwrap().content,
                vec![block.clone()]
            );
        }
    }

    #[test]
    fn snapshot_rewrites_local_images_keeps_external_and_omits_local_audio() {
        let root = std::env::temp_dir().join(format!("tau-share-snap-{}", uuid::Uuid::new_v4()));
        let res_dir = root.join("resources");
        fs::create_dir_all(&res_dir).unwrap();
        let png_bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
        fs::write(res_dir.join("photo.png"), &png_bytes).unwrap();
        fs::write(res_dir.join("voice.m4a"), b"fake-audio").unwrap();

        let entity = ShareEntity {
            reference: ShareSource {
                kind: "article".into(),
                source_id: "src-1".into(),
                entity_id: "ent-1".into(),
            },
            content_type: "article".into(),
            title: "Test".into(),
            snapshot_title: "Test".into(),
            content: vec![
                json!({ "type": "image", "url": "~/.editor/resources/photo.png", "children": [{ "text": "" }] }),
                json!({ "type": "image", "url": "https://cdn.example.com/pic.jpg", "children": [{ "text": "" }] }),
                json!({ "type": "audio", "src": "~/.editor/resources/voice.m4a", "children": [{ "text": "" }] }),
                json!({ "type": "image", "url": "~/.editor/public-share/device.json", "children": [{ "text": "" }] }),
            ],
        };

        let built = build_share_snapshot(
            &entity,
            &root,
            None,
            &[],
            &HashSet::new(),
            &HashSet::new(),
            200,
        )
        .unwrap();

        assert_eq!(built.resources.len(), 1);
        assert_eq!(built.resources[0].media_type, "image/png");
        assert_eq!(built.external_count, 1);
        assert_eq!(built.external_hosts, vec!["cdn.example.com".to_string()]);
        assert_eq!(built.unsupported.len(), 2);

        let snap: Value = serde_json::from_slice(&built.snapshot_object.bytes).unwrap();
        let expected_url = format!("{SHARE_RESOURCE_SCHEME}{}", sha256_hex(&png_bytes));
        assert_eq!(snap["content"][0]["url"], expected_url);
        assert_eq!(snap["content"][1]["url"], "https://cdn.example.com/pic.jpg");
        assert_eq!(snap["content"][2]["type"], SHARE_OMITTED_NODE_TYPE);
        assert_eq!(snap["content"][3]["type"], SHARE_OMITTED_NODE_TYPE);

        let _ = fs::remove_dir_all(root);
    }
}
