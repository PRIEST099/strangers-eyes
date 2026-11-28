// ios/Shared/SharedInbox.swift: D-190, the local handoff between the "Check before posting" share extension and the app.
// Compiled into BOTH targets. The extension writes ONE photo (the file's own bytes, unchanged, so the app's import does
// orientation and the metadata strip exactly as for the photo picker) into the App Group container; the app takes it
// when it becomes active: read, then deleted at once. A newer share replaces an older one. Nothing here touches the
// network; the photo never leaves this device (invariant 2).
import Foundation

struct SharedInbox: Sendable {
  /// The App Group both targets declare in their entitlements (ios/Entitlements/*.entitlements).
  static let appGroup = "group.dev.strangerseyes.app"
  /// Larger files are refused (an extension has little memory, and no real photo is this big).
  static let maxBytes = 80 * 1024 * 1024
  static let fileName = "pending-share.img"

  let directory: URL

  /// The App Group container, or nil when the group is not available to this build.
  static func appGroup(fileManager: FileManager = .default) -> SharedInbox? {
    guard let base = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else { return nil }
    return SharedInbox(directory: base.appendingPathComponent("Inbox", isDirectory: true))
  }

  var fileURL: URL { directory.appendingPathComponent(Self.fileName) }

  enum PutError: Error { case tooLarge, empty, io, cancelled }

  /// Extension side: copy the shared file (or bytes) in, replacing any photo still waiting. Excluded from backups and
  /// written with complete file protection on both paths (readable only while the device is unlocked).
  /// `cancelled`: checked just before the finished copy is moved into place; a cancelled share is never handed over.
  func put(fileAt source: URL, cancelled: () -> Bool = { false }) throws {
    let size = (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard size > 0 else { throw PutError.empty }
    guard size <= Self.maxBytes else { throw PutError.tooLarge }
    try prepare()
    let tmp = directory.appendingPathComponent(UUID().uuidString + ".part")
    do {
      try FileManager.default.copyItem(at: source, to: tmp)
      try finish(tmp, cancelled: cancelled)
    } catch {
      try? FileManager.default.removeItem(at: tmp)
      throw (error as? PutError) == .cancelled ? PutError.cancelled : PutError.io
    }
  }

  func put(data: Data, cancelled: () -> Bool = { false }) throws {
    guard !data.isEmpty else { throw PutError.empty }
    guard data.count <= Self.maxBytes else { throw PutError.tooLarge }
    try prepare()
    let tmp = directory.appendingPathComponent(UUID().uuidString + ".part")
    do {
      try data.write(to: tmp, options: [.completeFileProtection])
      try finish(tmp, cancelled: cancelled)
    } catch {
      try? FileManager.default.removeItem(at: tmp)
      throw (error as? PutError) == .cancelled ? PutError.cancelled : PutError.io
    }
  }

  /// App side: the waiting photo's bytes, or nil. The file (and any leftover partial write) is deleted before this
  /// returns, whether or not it could be read. An oversized file is never read into memory.
  func take() -> Data? {
    defer { clear() }
    let size = (try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard size > 0, size <= Self.maxBytes else { return nil }
    guard let d = try? Data(contentsOf: fileURL), !d.isEmpty, d.count <= Self.maxBytes else { return nil }
    return d
  }

  var hasPending: Bool { FileManager.default.fileExists(atPath: fileURL.path) }

  func clear() {
    guard let items = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return }
    for u in items { try? FileManager.default.removeItem(at: u) }
  }

  private func prepare() throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  private func finish(_ tmp: URL, cancelled: () -> Bool) throws {
    var t = tmp
    var rv = URLResourceValues(); rv.isExcludedFromBackup = true
    try? t.setResourceValues(rv)
    // copyItem keeps the default class (complete until first user authentication): raise it to complete, as the data
    // path writes it, so the original photo (EXIF and GPS included) can't be read while the device is locked
    // (review 4f6e98d4). The Simulator does not enforce Data Protection; best effort there.
    try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: tmp.path)
    if cancelled() { throw PutError.cancelled }
    if FileManager.default.fileExists(atPath: fileURL.path) { try FileManager.default.removeItem(at: fileURL) }
    try FileManager.default.moveItem(at: tmp, to: fileURL)
  }
}
