// ios/ShareExtension/ShareViewController.swift: D-190, the "Check before posting" share extension (Photos → Share).
// It accepts exactly one image (NSExtensionActivationRule in project.yml), copies the file's own bytes into the App
// Group container (Shared/SharedInbox.swift) and asks the user to open Strangers' Eyes, which picks the photo up into
// its normal import. No network, no model, no Firebase in this target: nothing is sent anywhere from here.
// A share extension cannot open its containing app on current iOS (extensionContext.open works only for widgets), so
// the screen says "Open Strangers' Eyes to check it" instead.
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
  private let status = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let button = UIButton(configuration: .borderedProminent())
  /// Set once the hand-over finished (written or failed). Until then the button is "Cancel": closing the sheet mid-copy
  /// must not look like a finished hand-over, and the half-written share is dropped (review 3e948e75).
  private var settled = false
  private let cancelled = CancelFlag()

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let title = UILabel()
    title.text = Strings.t("ui.share.title")
    title.font = .preferredFont(forTextStyle: .title2)
    title.adjustsFontForContentSizeCategory = true
    status.numberOfLines = 0
    status.font = .preferredFont(forTextStyle: .body)
    status.adjustsFontForContentSizeCategory = true
    status.text = Strings.t("ui.share.saving")
    status.accessibilityIdentifier = "shareStatus"
    button.setTitle(Strings.t("ui.share.cancel"), for: .normal)
    button.accessibilityIdentifier = "shareDone"
    button.addAction(UIAction { [weak self] _ in self?.close() }, for: .primaryActionTriggered)
    // No swipe-to-dismiss while the copy runs: the only way out is the Cancel button, which drops the share.
    isModalInPresentation = true
    spinner.startAnimating()
    let stack = UIStackView(arrangedSubviews: [title, spinner, status, button])
    stack.axis = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
    ])
    handOver()
  }

  private func finish(_ ok: Bool) {
    guard !cancelled.isSet else { return }
    settled = true
    isModalInPresentation = false
    spinner.stopAnimating()
    spinner.isHidden = true
    status.text = Strings.t(ok ? "ui.share.ready" : "ui.share.failed")
    button.setTitle(Strings.t("ui.share.done"), for: .normal)
  }

  private func close() {
    if settled { extensionContext?.completeRequest(returningItems: nil); return }
    // Cancelled mid-copy: a copy still running is not moved into place (SharedInbox.put checks the flag before the
    // move), and anything already written for THIS share is removed, so the app never imports a half-finished hand-over.
    cancelled.set()
    SharedInbox.appGroup()?.clear()
    extensionContext?.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
  }

  private func handOver() {
    let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
      .filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
    guard providers.count == 1, let provider = providers.first, let inbox = SharedInbox.appGroup() else { finish(false); return }
    // An older share still waiting is dropped first: if this one is interrupted, the app must not import the previous
    // photo as if it were this one (review 3e948e75).
    inbox.clear()
    let done: @Sendable (Bool) -> Void = { [weak self] ok in Task { @MainActor in self?.finish(ok) } }
    let box = ProviderBox(provider)
    let cancelled = self.cancelled
    // The file representation keeps the photo's own bytes (HEIC or JPEG with its orientation); the URL is valid only
    // inside the handler, so the copy happens there.
    provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
      if cancelled.isSet { return }
      if let url {
        do { try inbox.put(fileAt: url, cancelled: { cancelled.isSet }); done(true); return }
        // Over the cap: never load the same oversized photo into memory through the fallback (an extension has
        // ~120 MB; a large ProRAW file would get it killed before "couldn't hand over" shows) (review c6a90ebe).
        catch SharedInbox.PutError.tooLarge { done(false); return }
        catch {}
      }
      // Fallback for apps that only offer in-memory data.
      box.provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
        if cancelled.isSet { return }
        done(data.map { (try? inbox.put(data: $0, cancelled: { cancelled.isSet })) != nil } ?? false)
      }
    }
  }
}

/// Set on the main thread by Cancel, read from the item provider's background callbacks.
final class CancelFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false
  var isSet: Bool { lock.lock(); defer { lock.unlock() }; return value }
  func set() { lock.lock(); value = true; lock.unlock() }
}

/// NSItemProvider is thread-safe for loading but not marked Sendable; it is only used to start the fallback load.
private struct ProviderBox: @unchecked Sendable {
  let provider: NSItemProvider
  init(_ p: NSItemProvider) { provider = p }
}
