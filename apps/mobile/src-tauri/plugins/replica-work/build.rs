fn main() {
    tauri_plugin::Builder::new(&[
        "configure",
        "diagnose",
        "claim",
        "finish",
        "register_listener",
        "remove_listener",
    ])
    .android_path("../../native-replica/android")
    .ios_path("../../native-replica/ios")
    .build();
}
