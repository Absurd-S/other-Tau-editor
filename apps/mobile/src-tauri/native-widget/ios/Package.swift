// swift-tools-version:5.3
import PackageDescription

let package = Package(
    name: "TauWidgetBridge",
    platforms: [.iOS(.v13)],
    products: [.library(name: "TauWidgetBridge", type: .static, targets: ["TauWidgetBridge"])],
    targets: [.target(name: "TauWidgetBridge", path: "Sources")]
)
