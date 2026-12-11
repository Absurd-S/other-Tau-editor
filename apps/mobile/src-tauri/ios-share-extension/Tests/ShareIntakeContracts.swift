import Foundation
import UniformTypeIdentifiers

private struct ContractFailure: Error { let message: String }
private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
  if !condition() { throw ContractFailure(message: message) }
}

@main
struct ShareIntakeContracts {
  static func main() throws {
    if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--hold-lease" {
      let lease = try ShareDirectoryLease(directory: URL(fileURLWithPath: CommandLine.arguments[2]))
      FileHandle.standardOutput.write(Data("locked\n".utf8))
      _ = readLine()
      lease.release()
      return
    }
    let link = NSItemProvider()
    link.suggestedName = "example.com"
    for type in [UTType.url, UTType.plainText] {
      link.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { completion in
        completion(Data("https://example.com/page".utf8), nil)
        return nil
      }
    }
    try require(ShareIntakeSupport.kind(of: link) == .webURL, "域名形式的名称不能把网页降为普通文件")
    let pdf = NSItemProvider()
    pdf.registerDataRepresentation(forTypeIdentifier: UTType.pdf.identifier, visibility: .all) { completion in
      completion(Data("%PDF-1.4".utf8), nil)
      return nil
    }
    try require(ShareIntakeSupport.kind(of: pdf) == .file(UTType.pdf.identifier), "只有 PDF representation 的文件仍可接收")
    let text = NSItemProvider(object: "caption" as NSString)
    try require(ShareIntakeSupport.kind(of: text) == .text, "纯文本应保留文本语义")

    let root = FileManager.default.temporaryDirectory.appendingPathComponent("tau-share-contract-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let active = root.appendingPathComponent("active")
    let expired = root.appendingPathComponent("expired")
    let fresh = root.appendingPathComponent("fresh")
    for directory in [active, expired, fresh] {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try Data("private content".utf8).write(to: directory.appendingPathComponent("source"))
    }
    // 扩展和主应用分属进程，不能只验证同一对象的锁状态。
    let reader = Process()
    let ready = Pipe()
    let release = Pipe()
    reader.executableURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TAU_SHARE_LEASE_READER"] ?? CommandLine.arguments[0])
    reader.arguments = ["--hold-lease", active.path]
    reader.standardOutput = ready
    reader.standardInput = release
    try reader.run()
    defer { if reader.isRunning { reader.terminate(); reader.waitUntilExit() } }
    let handshake = ready.fileHandleForReading.readData(ofLength: 7)
    try require(handshake == Data("locked\n".utf8), "读取进程未成功持有批次锁")
    let now = Date()
    for directory in [active, expired] {
      try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-3601)], ofItemAtPath: directory.path)
    }
    ShareIntakeSupport.pruneExpired(in: root, now: now)
    try require(FileManager.default.fileExists(atPath: active.appendingPathComponent("source").path), "过期清理不能删除仍由主应用读取的批次")
    try require(!FileManager.default.fileExists(atPath: expired.path), "再次使用扩展应清理过期未领取批次")
    try require(FileManager.default.fileExists(atPath: fresh.path), "未过期的批次必须保留")
    release.fileHandleForWriting.write(Data("\n".utf8))
    reader.waitUntilExit()
    try require(reader.terminationStatus == 0, "读取进程异常退出")
    ShareIntakeSupport.pruneExpired(in: root, now: now)
    try require(!FileManager.default.fileExists(atPath: active.path), "读取者释放后过期批次应能清理")
    print("Share intake provider and cross-process lease contracts passed")
  }
}
