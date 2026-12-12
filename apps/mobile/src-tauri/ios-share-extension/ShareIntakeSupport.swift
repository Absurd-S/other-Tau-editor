import Foundation
import UniformTypeIdentifiers
import Darwin

enum ShareProviderKind: Equatable {
  case fileURL
  case file(String)
  case webURL
  case text
  case unsupported
}

enum ShareIntakeSupport {
  static func kind(of provider: NSItemProvider) -> ShareProviderKind {
    if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) { return .fileURL }
    if let image = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }) {
      return .file(image)
    }
    // 域名也包含点号，不能以 suggestedName 的扩展名把 URL 的文本 representation 当文档。
    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) { return .webURL }
    let ext = provider.suggestedName.map { URL(fileURLWithPath: $0).pathExtension.lowercased() } ?? ""
    let namedTextDocument = ["md", "markdown", "mdown", "mkd", "mkdn"].contains(ext)
      || UTType(filenameExtension: ext)?.conforms(to: .text) == true
    if let file = provider.registeredTypeIdentifiers.first(where: { identifier in
      guard let type = UTType(identifier) else { return false }
      return type.conforms(to: .data) && !type.conforms(to: .url)
        && (!type.conforms(to: .text) || namedTextDocument || identifier.contains("markdown"))
    }) { return .file(file) }
    if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) { return .text }
    return .unsupported
  }

  static func pruneExpired(in root: URL, now: Date = Date()) {
    let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey, .contentModificationDateKey]
    guard let entries = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys)) else { return }
    for directory in entries {
      guard let values = try? directory.resourceValues(forKeys: keys),
        values.isDirectory == true, values.isSymbolicLink != true,
        let modified = values.contentModificationDate, now.timeIntervalSince(modified) > 3600,
        let lease = try? ShareDirectoryLease(directory: directory, nonBlocking: true)
      else { continue }
      defer { lease.release() }
      do { try FileManager.default.removeItem(at: directory) }
      catch { NSLog("[TauShare] Expired batch cleanup failed: %ld", (error as NSError).code) }
    }
  }
}

/// 与主应用 Rust 的 File::lock 共用 flock；进程回收自动释放，不会永久占用批次。
final class ShareDirectoryLease {
  private var descriptor: Int32 = -1

  init(directory: URL, nonBlocking: Bool = false) throws {
    let fd = open(directory.appendingPathComponent(".lease").path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    if flock(fd, LOCK_EX | (nonBlocking ? LOCK_NB : 0)) != 0 {
      let code = errno
      close(fd)
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
    }
    descriptor = fd
  }

  func release() {
    if descriptor >= 0 { close(descriptor); descriptor = -1 }
  }

  deinit { release() }
}
