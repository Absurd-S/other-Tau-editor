// swift-tools-version:5.3
import PackageDescription

let package = Package(
  name: "tauri-plugin-replica-work",
  platforms: [.iOS(.v13)],
  products: [.library(name: "tauri-plugin-replica-work", type: .static, targets: ["tauri-plugin-replica-work"])],
  dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
  targets: [.target(name: "tauri-plugin-replica-work", dependencies: [.byName(name: "Tauri")], path: "Sources")]
)
