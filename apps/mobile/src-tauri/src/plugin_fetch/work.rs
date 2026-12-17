//! 系统撤销不依赖 WebView 消费事件。开请求和撤销共用网络锁，避免漏掉并发注册。
use super::network;
use serde::Deserialize;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Task {
    Foreground,
    Replica,
    Upload,
    System { id: String },
}

#[derive(Default)]
pub(crate) struct Gate {
    drain_until: Option<Instant>,
    replica_expired: bool,
    system: Option<(String, Instant)>,
}

impl Gate {
    pub(crate) fn allows(&self, task: Option<&Task>) -> bool {
        let now = Instant::now();
        match task {
            None => true,
            Some(Task::System { id }) => self
                .system
                .as_ref()
                .is_some_and(|(key, until)| key == id && now < *until),
            Some(Task::Foreground) => self.drain_until.is_none(),
            Some(Task::Replica) if self.replica_expired => false,
            Some(Task::Replica | Task::Upload) => self.drain_until.is_none_or(|until| now < until),
        }
    }
}

// 原生注册顺序固定为网络锁再取各传输表锁，避免登记与撤销之间出现空窗。
pub(crate) fn register<T>(
    task: Option<&Task>,
    start: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let state = network().lock().map_err(|_| "网络状态不可用")?;
    if !state.work.allows(task) {
        return Err("FETCH_CANCELLED:后台任务已结束".into());
    }
    start()
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
impl super::Network {
    fn revoke_expired(&mut self) {
        crate::plugin_socket::revoke_expired(&self.work);
        if !self.work.allows(Some(&Task::Upload)) {
            crate::collaboration_assets::transfer::close_all();
        }
        self.transfers.retain(|_, transfer| {
            if self.work.allows(transfer.task.as_ref()) {
                return true;
            }
            transfer.stop();
            false
        });
    }
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
pub(crate) fn update(event: &str, id: &str, millis: i64) {
    use std::time::Duration;
    let Ok(mut state) = network().lock() else {
        return;
    };
    state.revoke_expired();
    let gate = &mut state.work;
    let mut deadline = None;
    match event {
        "background" if gate.drain_until.is_none() => {
            deadline = Some(Instant::now() + Duration::from_secs(60));
            gate.drain_until = deadline;
        }
        "foreground" => *gate = Gate::default(),
        "expire" if gate.drain_until.is_some() => gate.replica_expired = true,
        "claim" if !id.is_empty() && millis > 0 && gate.drain_until.is_some() => {
            let until = Instant::now() + Duration::from_millis(millis.min(120_000) as u64);
            gate.system = Some((id.into(), until));
            deadline = Some(until);
        }
        "finish" if gate.system.as_ref().is_some_and(|(key, _)| key == id) => gate.system = None,
        _ => return,
    }
    state.revoke_expired();
    if let Some(until) = deadline {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep_until(until.into()).await;
            if let Ok(mut state) = network().lock() {
                state.revoke_expired();
            }
        });
    }
}

#[cfg(test)]
#[tokio::test]
async fn native_deadline_stops_collaboration_without_a_visibility_callback() {
    use crate::collaboration_assets::transfer::{start_batch, Transfer};
    let _guard = crate::plugin_transport::test_host("collaboration");
    let batch = Transfer::open(&start_batch(0, None).unwrap()).unwrap();
    update("background", "", 0);
    assert!(batch.check().is_ok());
    {
        let mut state = network().lock().unwrap();
        state.work.drain_until = Some(Instant::now());
        state.revoke_expired();
    }
    assert!(batch.check().is_err());
    assert!(start_batch(1, None).is_err());
    update("foreground", "", 0);
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_tauri_replica_1work_ReplicaNetwork_update<'a>(
    mut env: jni::JNIEnv<'a>,
    _this: jni::objects::JObject<'a>,
    event: jni::objects::JString<'a>,
    id: jni::objects::JString<'a>,
    millis: jni::sys::jlong,
) {
    if let (Ok(event), Ok(id)) = (env.get_string(&event), env.get_string(&id)) {
        update(&event.to_string_lossy(), &id.to_string_lossy(), millis);
    }
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub unsafe extern "C" fn tau_replica_network(
    event: *const std::ffi::c_char,
    id: *const std::ffi::c_char,
    millis: i64,
) {
    // Swift 在 withCString 闭包内同步调用，两串均非空指针。
    let event = unsafe { std::ffi::CStr::from_ptr(event) };
    let id = unsafe { std::ffi::CStr::from_ptr(id) };
    if let (Ok(event), Ok(id)) = (event.to_str(), id.to_str()) {
        update(event, id, millis);
    }
}
