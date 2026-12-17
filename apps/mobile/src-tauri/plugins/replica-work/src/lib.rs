use tauri::{plugin::TauriPlugin, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_replica_work);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("replica-work")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin("app.tauri.replica_work", "ReplicaWorkPlugin")?;
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_replica_work)?;
            Ok(())
        })
        .build()
}
