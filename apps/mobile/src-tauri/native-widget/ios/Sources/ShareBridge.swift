import Dispatch
import Foundation
#if canImport(UIKit)
import UIKit
#endif

@_cdecl("tau_ios_share_file")
public func shareExportFile(
    _ pathPtr: UnsafePointer<CChar>?,
    _ titlePtr: UnsafePointer<CChar>?
) -> Int32 {
    guard let pathPtr = pathPtr else {
        return -1
    }
    let path = String(cString: pathPtr)
    guard !path.isEmpty, FileManager.default.fileExists(atPath: path) else {
        return -1
    }
    let fileURL = URL(fileURLWithPath: path)
    _ = titlePtr.map { String(cString: $0) }

    #if canImport(UIKit)
    DispatchQueue.main.async {
        guard let presenter = topMostViewController() else {
            return
        }
        let controller = UIActivityViewController(
            activityItems: [fileURL],
            applicationActivities: nil
        )
        if let popover = controller.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: presenter.view.bounds.midX,
                y: presenter.view.bounds.maxY - 24,
                width: 1,
                height: 1
            )
            popover.permittedArrowDirections = []
        }
        presenter.present(controller, animated: true, completion: nil)
    }
    return 0
    #else
    return -1
    #endif
}

#if canImport(UIKit)
private func topMostViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
    let keyWindow = scenes
        .filter { $0.activationState == .foregroundActive }
        .flatMap { $0.windows }
        .first { $0.isKeyWindow }
        ?? scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
        ?? scenes.flatMap { $0.windows }.first
    guard var current = keyWindow?.rootViewController else {
        return nil
    }
    while let presented = current.presentedViewController {
        current = presented
    }
    return current
}
#endif
