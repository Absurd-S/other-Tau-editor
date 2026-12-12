//! 桌面小组件快照同步与系统快捷入口深链桥接。
//!
//! 职责边界：
//! - 解析并排队来自系统桌面小组件、锁屏微件、快捷磁贴与长按图标菜单的 `tau://action/...` 动作；
//! - 将前端聚合的只读 `WidgetSnapshot` 原子写入共享目录，并触发平台侧小组件刷新，避免小组件进程直接触碰 SQLite。

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "ios")]
const MAX_PENDING_ACTIONS: usize = 8;
const MAX_SNAPSHOT_BYTES: usize = 4 * 1024;
static SNAPSHOT_WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const MAX_AGENDA_ITEMS: usize = 3;
#[cfg(any(target_os = "android", target_os = "ios", test))]
const MAX_TARGET_ID_LEN: usize = 64;
#[cfg(target_os = "ios")]
const IOS_APP_GROUP_ID: &str = "group.com.txiong.tau-mobile";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickAction {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetAgendaItem {
    pub id: String,
    pub kind: String,
    pub time: String,
    pub title: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetFlashcardsSnapshot {
    pub due_count: u32,
    pub reviewed_today: u32,
    pub daily_goal: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_deck_id: Option<i64>,
    pub top_deck_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetTodosSnapshot {
    pub today_remaining: u32,
    pub overdue_count: u32,
    pub total_completed: u32,
    pub total_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetDiarySnapshot {
    pub written_today: bool,
    pub streak: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WidgetSnapshot {
    pub version: u32,
    pub date: String,
    pub updated_at: i64,
    pub theme_mode: String,
    pub summary_meta: String,
    pub flashcards: WidgetFlashcardsSnapshot,
    pub todos: WidgetTodosSnapshot,
    #[serde(default)]
    pub agenda: Vec<WidgetAgendaItem>,
    pub diary: WidgetDiarySnapshot,
}

#[derive(Default)]
pub struct PendingQuickActions(pub Mutex<VecDeque<QuickAction>>);

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn sanitize_target_id(raw: Option<String>) -> Option<String> {
    let trimmed = raw?.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > MAX_TARGET_ID_LEN {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_'))
    {
        Some(trimmed)
    } else {
        None
    }
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn sanitize_deck_id(raw: Option<String>) -> Option<String> {
    let trimmed = raw?.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > 20 {
        return None;
    }
    if trimmed
        .parse::<i64>()
        .is_ok_and(|id| id > 0 && id <= 9_007_199_254_740_991)
    {
        Some(trimmed)
    } else {
        None
    }
}

/// 解析受信的 `tau://action/...` 快捷入口 URI，拒绝任意未知 scheme/host/路径。
#[cfg(any(target_os = "android", target_os = "ios", test))]
pub fn parse_quick_action_uri(raw: &str) -> Option<QuickAction> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    if !parsed.scheme().eq_ignore_ascii_case("tau") {
        return None;
    }
    if !parsed
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("action"))
    {
        return None;
    }

    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let path = parsed.path().trim_matches('/').to_ascii_lowercase();
    let query_value = |key: &str| {
        parsed
            .query_pairs()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.into_owned())
    };

    match path.as_str() {
        "voice" => Some(QuickAction {
            action: "voice".to_string(),
            target_id: None,
        }),
        "capture" => Some(QuickAction {
            action: "capture".to_string(),
            target_id: None,
        }),
        "todo" | "todo/new" => Some(QuickAction {
            action: "todo".to_string(),
            target_id: None,
        }),
        "flashcard" | "flashcard/review" => Some(QuickAction {
            action: "flashcard".to_string(),
            target_id: sanitize_deck_id(query_value("deckId")),
        }),
        "agenda" => Some(QuickAction {
            action: "agenda".to_string(),
            target_id: sanitize_target_id(query_value("target")),
        }),
        _ => None,
    }
}

#[cfg(any(target_os = "ios", test))]
pub fn parse_ios_shortcut_type(shortcut_type: &str) -> Option<QuickAction> {
    let suffix = shortcut_type
        .trim()
        .strip_prefix("com.txiong.tau-mobile.action.")?;
    let action = match suffix {
        "voice" => "voice",
        "capture" => "capture",
        "todo" => "todo",
        "flashcard" => "flashcard",
        "agenda" => "agenda",
        _ => return None,
    };
    Some(QuickAction {
        action: action.to_string(),
        target_id: None,
    })
}

fn normalize_and_serialize_snapshot(mut snapshot: WidgetSnapshot) -> Result<String, String> {
    snapshot.version = 1;
    snapshot.theme_mode = if snapshot.theme_mode.eq_ignore_ascii_case("dark") {
        "dark".to_string()
    } else {
        "light".to_string()
    };
    snapshot.agenda.truncate(MAX_AGENDA_ITEMS);
    let json = serde_json::to_string(&snapshot)
        .map_err(|e| format!("WIDGET_SNAPSHOT_ENCODE_FAILED: {e}"))?;
    if json.len() > MAX_SNAPSHOT_BYTES {
        return Err("WIDGET_SNAPSHOT_TOO_LARGE: 小组件快照超出体积上限".to_string());
    }
    Ok(json)
}

fn write_snapshot_atomic(target: &Path, json: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("WIDGET_SNAPSHOT_WRITE_FAILED: {e}"))?;
    }
    let tmp = target.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("WIDGET_SNAPSHOT_WRITE_FAILED: {e}"))
}

#[cfg(target_os = "ios")]
fn enqueue_quick_action(app: &AppHandle, action: QuickAction) {
    let state = app.state::<PendingQuickActions>();
    if let Ok(mut guard) = state.0.lock() {
        if guard.back() != Some(&action) {
            while guard.len() >= MAX_PENDING_ACTIONS {
                guard.pop_front();
            }
            guard.push_back(action);
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.dispatchEvent(new Event('tau:quick-action'))");
    }
}

#[cfg(target_os = "ios")]
pub fn receive_ios_opened(app: &AppHandle, urls: &[url::Url]) {
    for url in urls {
        if let Some(action) = parse_quick_action_uri(url.as_str()) {
            enqueue_quick_action(app, action);
        }
    }
}

#[cfg(target_os = "ios")]
mod ios_native {
    use super::{enqueue_quick_action, parse_ios_shortcut_type, IOS_APP_GROUP_ID};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use std::ffi::{c_void, CStr, CString};
    use std::path::PathBuf;
    use std::sync::OnceLock;
    use tauri::AppHandle;

    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
    static PREVIOUS_HANDLER: OnceLock<Option<Imp>> = OnceLock::new();

    #[repr(C)]
    struct ObjCBlockLiteral {
        isa: *const c_void,
        flags: i32,
        reserved: i32,
        invoke: unsafe extern "C" fn(*mut c_void, Bool),
    }

    type PerformShortcutFn =
        unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut c_void);

    unsafe extern "C-unwind" fn handle_perform_shortcut(
        this: &AnyObject,
        cmd: Sel,
        application: *mut AnyObject,
        shortcut_item: *mut AnyObject,
        completion_handler: *mut c_void,
    ) {
        let mut handled = false;
        if !shortcut_item.is_null() {
            let item_type: *mut AnyObject = msg_send![shortcut_item, type];
            if !item_type.is_null() {
                let cstr: *const std::os::raw::c_char = msg_send![item_type, UTF8String];
                if !cstr.is_null() {
                    if let Ok(raw_type) = CStr::from_ptr(cstr).to_str() {
                        if let Some(action) = parse_ios_shortcut_type(raw_type) {
                            if let Some(app) = APP_HANDLE.get() {
                                enqueue_quick_action(app, action);
                                handled = true;
                            }
                        }
                    }
                }
            }
        }
        if !handled {
            if let Some(Some(previous)) = PREVIOUS_HANDLER.get() {
                let previous: PerformShortcutFn = std::mem::transmute(*previous);
                previous(this, cmd, application, shortcut_item, completion_handler);
                return;
            }
        }
        if !completion_handler.is_null() {
            let block = &*(completion_handler as *const ObjCBlockLiteral);
            (block.invoke)(completion_handler, Bool::new(handled));
        }
    }

    /// 挂接 iOS `UIApplicationDelegate` 的快捷入口回调，冷启动与热启动均可接住主屏长按菜单动作。
    pub fn install_shortcut_handler(app: &AppHandle) {
        if APP_HANDLE.set(app.clone()).is_err() {
            return;
        }
        unsafe {
            let shared: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
            if shared.is_null() {
                return;
            }
            let delegate: *mut AnyObject = msg_send![shared, delegate];
            if delegate.is_null() {
                return;
            }
            let delegate_class: &AnyClass = (*delegate).class();
            let imp: Imp = std::mem::transmute(handle_perform_shortcut as PerformShortcutFn);
            let previous = objc2::ffi::class_replaceMethod(
                delegate_class as *const AnyClass as *mut AnyClass,
                sel!(application:performActionForShortcutItem:completionHandler:),
                imp,
                c"v@:@@@?".as_ptr(),
            );
            let _ = PREVIOUS_HANDLER.set(previous);
            // UIKit 缓存 delegate 的可选方法响应能力，安装后重新登记同一实例。
            let _: () = msg_send![shared, setDelegate: delegate];
        }
    }

    pub fn app_group_dir() -> Option<PathBuf> {
        let group = CString::new(IOS_APP_GROUP_ID).ok()?;
        unsafe {
            let manager: *mut AnyObject = msg_send![class!(NSFileManager), defaultManager];
            if manager.is_null() {
                return None;
            }
            let ns_group: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: group.as_ptr()];
            let url: *mut AnyObject =
                msg_send![manager, containerURLForSecurityApplicationGroupIdentifier: ns_group];
            if url.is_null() {
                return None;
            }
            let path_ns: *mut AnyObject = msg_send![url, path];
            if path_ns.is_null() {
                return None;
            }
            let cstr: *const std::os::raw::c_char = msg_send![path_ns, UTF8String];
            if cstr.is_null() {
                return None;
            }
            let path_str = CStr::from_ptr(cstr).to_str().ok()?;
            Some(PathBuf::from(path_str))
        }
    }
}

#[cfg(target_os = "ios")]
pub fn install_ios_shortcut_handler(app: &AppHandle) {
    ios_native::install_shortcut_handler(app);
}

#[cfg(target_os = "android")]
async fn take_android_quick_action_uri(app: &AppHandle) -> Result<Option<String>, String> {
    use jni::objects::JString;

    let Some(window) = app.get_webview_window("main") else {
        return Ok(None);
    };
    let (sender, receiver) = tokio::sync::oneshot::channel::<Option<String>>();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let uri = env
                    .call_method(activity, "takeQuickAction", "()Ljava/lang/String;", &[])
                    .and_then(|value| value.l())
                    .inspect_err(|_| {
                        let _ = env.exception_clear();
                    })
                    .ok()
                    .filter(|object| !object.is_null())
                    .and_then(|object| {
                        env.get_string(&JString::from(object))
                            .ok()
                            .map(String::from)
                    });
                let _ = sender.send(uri);
            });
        })
        .map_err(|e| format!("QUICK_ACTION_READ_FAILED: {e}"))?;
    receiver
        .await
        .map_err(|e| format!("QUICK_ACTION_READ_FAILED: {e}"))
}

#[cfg(target_os = "android")]
async fn refresh_android_widgets(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "WIDGET_SNAPSHOT_JNI_FAILED: main webview missing".to_string())?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let result = env
                    .call_method(activity, "refreshWidgets", "()V", &[])
                    .map(|_| ())
                    .map_err(|err| {
                        let _ = env.exception_clear();
                        format!("WIDGET_SNAPSHOT_JNI_FAILED: {err}")
                    });
                let _ = sender.send(result);
            });
        })
        .map_err(|e| format!("WIDGET_SNAPSHOT_JNI_FAILED: {e}"))?;
    receiver
        .await
        .map_err(|e| format!("WIDGET_SNAPSHOT_JNI_FAILED: {e}"))?
}

/// 取出一条待处理的系统快捷入口动作（小组件 / 锁屏微件 / 长按图标 / 快捷磁贴）。
#[tauri::command]
pub async fn quick_action_take(app: AppHandle) -> Result<Option<QuickAction>, String> {
    if let Some(pending) = {
        let state = app.state::<PendingQuickActions>();
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "QUICK_ACTION_READ_FAILED: state poisoned".to_string())?;
        guard.pop_front()
    } {
        return Ok(Some(pending));
    }

    #[cfg(target_os = "android")]
    {
        while let Some(raw_uri) = take_android_quick_action_uri(&app).await? {
            if let Some(action) = parse_quick_action_uri(&raw_uri) {
                return Ok(Some(action));
            }
        }
    }

    Ok(None)
}

/// 成功回执表示当前资料库的完整快照已写入，再请求平台刷新。
#[tauri::command]
pub async fn widget_snapshot_update(
    app: AppHandle,
    snapshot: WidgetSnapshot,
    database: String,
    generation: String,
) -> Result<(), String> {
    let json = normalize_and_serialize_snapshot(snapshot)?;
    let _writer = SNAPSHOT_WRITE_LOCK.lock().await;
    let owner = app.clone();
    let shared = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let conn = crate::database::open_active_database(&owner)?;
        if conn.database_name() != database
            || crate::database::connection_generation(&conn)? != generation
        {
            return Err("DATABASE_REPLACED: 小组件快照来源已失效".into());
        }
        #[cfg(target_os = "android")]
        {
            // Tauri 的 Android data dir 是应用沙盒根，原生 filesDir 是其 files 子目录。
            let target = owner
                .path()
                .app_data_dir()
                .map_err(|e| e.to_string())?
                .join("files")
                .join("widget-snapshot.json");
            write_snapshot_atomic(&target, &json)?;
            Ok(true)
        }
        #[cfg(target_os = "ios")]
        {
            if let Some(group_dir) = ios_native::app_group_dir() {
                write_snapshot_atomic(
                    &group_dir.join("WidgetSnapshot/widget-snapshot.json"),
                    &json,
                )?;
                Ok(true)
            } else {
                // 尚未配置 Widget Extension 的签名时，只保留主应用缓存。
                let target = owner
                    .path()
                    .app_cache_dir()
                    .map_err(|e| e.to_string())?
                    .join("widget-snapshot.json");
                write_snapshot_atomic(&target, &json)?;
                Ok(false)
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let target = owner
                .path()
                .app_cache_dir()
                .map_err(|e| e.to_string())?
                .join("widget-snapshot.json");
            write_snapshot_atomic(&target, &json)?;
            Ok(false)
        }
    })
    .await
    .map_err(|e| format!("WIDGET_SNAPSHOT_WRITE_FAILED: {e}"))??;
    #[cfg(target_os = "android")]
    if shared {
        refresh_android_widgets(&app).await?;
    }
    #[cfg(target_os = "ios")]
    if shared {
        unsafe extern "C" {
            fn tau_widget_reload_timelines();
        }
        unsafe {
            tau_widget_reload_timelines();
        }
    }
    let _ = shared;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_quick_action_uris_and_rejects_untrusted_inputs() {
        assert_eq!(
            parse_quick_action_uri("tau://action/voice"),
            Some(QuickAction {
                action: "voice".into(),
                target_id: None,
            })
        );
        assert_eq!(
            parse_quick_action_uri("tau://action/capture"),
            Some(QuickAction {
                action: "capture".into(),
                target_id: None,
            })
        );
        assert_eq!(
            parse_quick_action_uri("tau://action/todo/new"),
            Some(QuickAction {
                action: "todo".into(),
                target_id: None,
            })
        );
        assert_eq!(
            parse_quick_action_uri("tau://action/flashcard?deckId=12"),
            Some(QuickAction {
                action: "flashcard".into(),
                target_id: Some("12".into()),
            })
        );
        assert_eq!(
            parse_quick_action_uri("tau://action/agenda?target=cal:41"),
            Some(QuickAction {
                action: "agenda".into(),
                target_id: Some("cal:41".into()),
            })
        );
        // 非法 deckId / 含路径穿越字符的 target 均丢弃参数而不崩溃
        assert_eq!(
            parse_quick_action_uri("tau://action/flashcard?deckId=../../etc"),
            Some(QuickAction {
                action: "flashcard".into(),
                target_id: None,
            })
        );
        assert_eq!(
            parse_quick_action_uri("tau://action/agenda?target=../secret"),
            Some(QuickAction {
                action: "agenda".into(),
                target_id: None,
            })
        );
        // 拒绝非 tau scheme、非 action host 与未知动作
        assert_eq!(parse_quick_action_uri("https://example.com/voice"), None);
        assert_eq!(parse_quick_action_uri("tau://share?text=hello"), None);
        assert_eq!(parse_quick_action_uri("tau://action/eval"), None);
        assert_eq!(parse_quick_action_uri("tau://user@action/voice"), None);
        assert_eq!(parse_quick_action_uri("tau://action:80/voice"), None);
        assert_eq!(parse_quick_action_uri("tau://action/voice#extra"), None);
        assert_eq!(sanitize_deck_id(Some("9007199254740992".into())), None);
        assert_eq!(sanitize_deck_id(Some("-1".into())), None);
    }

    #[test]
    fn maps_ios_shortcut_types_and_bounds_snapshot_payload() {
        assert_eq!(
            parse_ios_shortcut_type("com.txiong.tau-mobile.action.voice"),
            Some(QuickAction {
                action: "voice".into(),
                target_id: None,
            })
        );
        assert_eq!(
            parse_ios_shortcut_type("com.txiong.tau-mobile.action.flashcard"),
            Some(QuickAction {
                action: "flashcard".into(),
                target_id: None,
            })
        );
        assert_eq!(parse_ios_shortcut_type("com.other.action.voice"), None);

        let snap = WidgetSnapshot {
            version: 99,
            date: "2026-12-12".into(),
            updated_at: 1_797_030_480_000,
            theme_mode: "DARK".into(),
            summary_meta: "今日待办余 3 项".into(),
            flashcards: WidgetFlashcardsSnapshot {
                due_count: 14,
                reviewed_today: 6,
                daily_goal: 20,
                top_deck_id: Some(3),
                top_deck_name: "系统设计".into(),
            },
            todos: WidgetTodosSnapshot {
                today_remaining: 3,
                overdue_count: 1,
                total_completed: 5,
                total_count: 8,
            },
            agenda: (0..6)
                .map(|i| WidgetAgendaItem {
                    id: format!("cal:{i}"),
                    kind: "calendar".into(),
                    time: "10:00".into(),
                    title: format!("事件 {i}"),
                    done: false,
                })
                .collect(),
            diary: WidgetDiarySnapshot {
                written_today: false,
                streak: 12,
            },
        };

        let encoded = normalize_and_serialize_snapshot(snap.clone()).expect("encode snapshot");
        let decoded: WidgetSnapshot = serde_json::from_str(&encoded).expect("decode snapshot");
        assert_eq!(decoded.version, 1);
        assert_eq!(decoded.theme_mode, "dark");
        assert_eq!(decoded.agenda.len(), MAX_AGENDA_ITEMS);
        let mut oversized = snap;
        oversized.summary_meta = "x".repeat(MAX_SNAPSHOT_BYTES);
        assert!(normalize_and_serialize_snapshot(oversized).is_err());
    }

    #[test]
    fn writes_snapshot_atomically_and_round_trips_json() {
        let dir = std::env::temp_dir().join(format!("tau-widget-test-{}", uuid::Uuid::new_v4()));
        let target = dir.join("widget-snapshot.json");
        let payload = r#"{"version":1,"date":"2026-12-12"}"#;
        write_snapshot_atomic(&target, payload).expect("atomic write");
        assert_eq!(fs::read_to_string(&target).expect("read back"), payload);
        assert!(!target.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
