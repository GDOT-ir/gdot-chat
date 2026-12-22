import Darwin
import ExpoModulesCore
import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Phase 2 round 3 (SEC-23): ms since boot including sleep, unaffected by clock changes.
private func continuousMs() -> Double {
  var info = mach_timebase_info_data_t()
  mach_timebase_info(&info)
  let ns = Double(mach_continuous_time()) * Double(info.numer) / Double(info.denom)
  return ns / 1_000_000
}

/// A new value on every boot (kern.bootsessionuuid).
private func bootSessionId() -> String {
  var size = 0
  guard sysctlbyname("kern.bootsessionuuid", nil, &size, nil, 0) == 0, size > 0 else { return "unknown" }
  var buf = [CChar](repeating: 0, count: size)
  guard sysctlbyname("kern.bootsessionuuid", &buf, &size, nil, 0) == 0 else { return "unknown" }
  return String(cString: buf)
}

#if canImport(UIKit)
/// Strongest screen-capture & screen-recording protection allowed by iOS:
/// 1. Covers the key window with an opaque privacy view while UIScreen.main.isCaptured == true.
/// 2. Hosts the window layer inside a secure UITextField canvas sublayer while blocked so
///    sensitive views (e.g. recovery codes) are blanked in screenshots and recordings.
/// 3. Emits onScreenshotTaken when UIApplication.userDidTakeScreenshotNotification fires while blocked.
private final class ScreenCaptureProtector {
  var onScreenshotTaken: ((Int64) -> Void)?

  private var isBlocked = false
  private var observers: [NSObjectProtocol] = []
  private weak var protectedWindow: UIWindow?
  private var recordingOverlay: UIView?
  private var secureField: UITextField?
  private weak var originalSuperlayer: CALayer?

  private func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    if let active = scenes.first(where: { $0.activationState == .foregroundActive }) {
      return active.windows.first(where: { $0.isKeyWindow }) ?? active.windows.first
    }
    return scenes.flatMap(\.windows).first(where: { $0.isKeyWindow }) ?? scenes.flatMap(\.windows).first
  }

  func setBlocked(_ blocked: Bool) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.isBlocked = blocked
      if blocked {
        self.installObserversIfNeeded()
        self.applySecureLayerIfPossible()
        self.updateRecordingOverlay()
      } else {
        self.removeRecordingOverlay()
        self.removeSecureLayer()
        self.removeObservers()
      }
    }
  }

  func teardown() {
    setBlocked(false)
  }

  private func installObserversIfNeeded() {
    guard observers.isEmpty else { return }
    let nc = NotificationCenter.default
    observers.append(
      nc.addObserver(forName: UIScreen.capturedDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
        self?.updateRecordingOverlay()
      }
    )
    observers.append(
      nc.addObserver(forName: UIApplication.userDidTakeScreenshotNotification, object: nil, queue: .main) { [weak self] _ in
        guard let self, self.isBlocked else { return }
        self.onScreenshotTaken?(Int64(Date().timeIntervalSince1970 * 1000))
      }
    )
    observers.append(
      nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        guard let self, self.isBlocked else { return }
        self.applySecureLayerIfPossible()
        self.updateRecordingOverlay()
      }
    )
  }

  private func removeObservers() {
    let nc = NotificationCenter.default
    for obs in observers {
      nc.removeObserver(obs)
    }
    observers.removeAll()
  }

  private func applySecureLayerIfPossible() {
    guard secureField == nil, let window = keyWindow(), let superlayer = window.layer.superlayer else {
      return
    }
    let field = UITextField()
    field.isSecureTextEntry = true
    field.isUserInteractionEnabled = false
    field.backgroundColor = .clear
    window.addSubview(field)
    window.layer.superlayer?.addSublayer(field.layer)
    guard let secureCanvasLayer = field.layer.sublayers?.last else {
      field.layer.removeFromSuperlayer()
      field.removeFromSuperview()
      return
    }
    originalSuperlayer = superlayer
    protectedWindow = window
    secureField = field
    window.layer.removeFromSuperlayer()
    secureCanvasLayer.addSublayer(window.layer)
  }

  private func removeSecureLayer() {
    guard let field = secureField else { return }
    if let window = protectedWindow, let orig = originalSuperlayer {
      window.layer.removeFromSuperlayer()
      orig.addSublayer(window.layer)
    }
    field.layer.removeFromSuperlayer()
    field.removeFromSuperview()
    secureField = nil
    protectedWindow = nil
    originalSuperlayer = nil
  }

  private func updateRecordingOverlay() {
    guard isBlocked, UIScreen.main.isCaptured else {
      removeRecordingOverlay()
      return
    }
    guard recordingOverlay == nil, let window = keyWindow() else {
      return
    }
    let overlay = UIView(frame: window.bounds)
    overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    overlay.backgroundColor = .systemBackground
    let label = UILabel()
    label.text = "Screen recording is blocked while viewing sensitive content."
    label.textColor = .secondaryLabel
    label.font = .preferredFont(forTextStyle: .callout)
    label.textAlignment = .center
    label.numberOfLines = 0
    label.translatesAutoresizingMaskIntoConstraints = false
    overlay.addSubview(label)
    NSLayoutConstraint.activate([
      label.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
      label.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
      label.leadingAnchor.constraint(greaterThanOrEqualTo: overlay.leadingAnchor, constant: 24),
      label.trailingAnchor.constraint(lessThanOrEqualTo: overlay.trailingAnchor, constant: -24),
    ])
    window.addSubview(overlay)
    recordingOverlay = overlay
  }

  private func removeRecordingOverlay() {
    recordingOverlay?.removeFromSuperview()
    recordingOverlay = nil
  }
}
#endif

/// Expo bridge for `HardwareKeyStore` and `GdotNativeKeyVault` (never exports H, P, or K).
public class GdotHardwareKeysModule: Module {
  private lazy var store = HardwareKeyStore(storage: KeychainBlobStorage())
  #if canImport(UIKit)
  private let captureProtector = ScreenCaptureProtector()
  #endif

  private func bytes(_ b64: String) throws -> Data {
    guard let d = Data(base64Encoded: b64) else { throw Exception(name: "InvalidParams", description: "not base64") }
    return d
  }

  private func run<T>(_ fn: () throws -> T) throws -> T {
    do { return try fn() } catch let e as HardwareKeyError {
      throw Exception(name: e.code, description: "\(e.code): \(e.message)")
    }
  }

  public func definition() -> ModuleDefinition {
    Name("GdotHardwareKeys")

    Events("onScreenshotTaken")

    OnCreate {
      #if canImport(UIKit)
      self.captureProtector.onScreenshotTaken = { [weak self] ts in
        self?.sendEvent("onScreenshotTaken", ["timestamp": ts])
      }
      #endif
    }

    OnDestroy {
      #if canImport(UIKit)
      self.captureProtector.onScreenshotTaken = nil
      self.captureProtector.teardown()
      #endif
    }

    AsyncFunction("bestAvailableLevel") { () -> String in self.store.bestAvailableLevel }

    Function("monotonicClock") { () -> [String: Any] in
      ["elapsedMs": continuousMs(), "bootId": bootSessionId()]
    }

    AsyncFunction("generateSigningKey") { (alias: String) -> [String: Any] in
      let r = try self.run { try self.store.generateSigningKey(alias) }
      return ["publicKey": r.publicKey.base64EncodedString(), "level": r.level]
    }

    AsyncFunction("getSigningPublicKey") { (alias: String) -> String? in
      try self.run { try self.store.signingPublicKey(alias)?.base64EncodedString() }
    }

    AsyncFunction("sign") { (alias: String, dataBase64: String) -> String in
      let d = try self.bytes(dataBase64)
      return try self.run { try self.store.sign(alias, d).base64EncodedString() }
    }

    AsyncFunction("generateWrapKey") { (alias: String) -> String in
      try self.run { try self.store.generateWrapKey(alias) }
    }

    AsyncFunction("wrap") { (alias: String, plaintextBase64: String, aadBase64: String) -> String in
      let p = try self.bytes(plaintextBase64)
      let a = try self.bytes(aadBase64)
      return try self.run { try self.store.wrap(alias, p, aad: a).base64EncodedString() }
    }

    AsyncFunction("unwrap") { (alias: String, blobBase64: String, aadBase64: String) -> String in
      let b = try self.bytes(blobBase64)
      let a = try self.bytes(aadBase64)
      return try self.run { try self.store.unwrap(alias, b, aad: a).base64EncodedString() }
    }

    AsyncFunction("hasKey") { (alias: String) -> Bool in try self.run { try self.store.hasKey(alias) } }

    AsyncFunction("securityLevel") { (alias: String) -> String? in try self.run { try self.store.securityLevel(alias) } }

    AsyncFunction("deleteKey") { (alias: String) in try self.run { try self.store.deleteKey(alias) } }

    AsyncFunction("setScreenCaptureBlocked") { (blocked: Bool) in
      #if canImport(UIKit)
      self.captureProtector.setBlocked(blocked)
      #endif
    }

    AsyncFunction("saveBiometricSecret") { (alias: String, secret: Data, _: String) in
      try self.run { try self.store.saveBiometricSecret(alias, secret: secret) }
    }

    AsyncFunction("readBiometricSecret") { (alias: String, promptTitle: String) -> Data? in
      try self.run { try self.store.readBiometricSecret(alias, promptTitle: promptTitle) }
    }

    AsyncFunction("hasBiometricSecret") { (alias: String) -> Bool in
      self.store.hasBiometricSecret(alias)
    }

    AsyncFunction("deleteBiometricSecret") { (alias: String) in
      self.store.deleteBiometricSecret(alias)
    }

    // --- D-03 / SEC-09 Phase 2: Native DB-Key Vault (H, P, K never leave native memory) ---

    AsyncFunction("sealNewEnvelope") { (pinBytes: Data) -> [String: Any] in
      var pin = Data(pinBytes)
      defer { GdotNativeKeyVault.zeroData(&pin) }
      return GdotNativeKeyVault.sealNewEnvelope(provider: self.store, pinBytes: pin).toDictionary()
    }

    AsyncFunction("unlockWithPin") { (pinBytes: Data, envelopeJson: String, duressJson: String?) -> [String: Any] in
      var pin = Data(pinBytes)
      defer { GdotNativeKeyVault.zeroData(&pin) }
      return GdotNativeKeyVault.unlockWithPin(provider: self.store, pinBytes: pin, envelopeJson: envelopeJson, duressJson: duressJson).toDictionary()
    }

    AsyncFunction("unlockWithLegacyPinKey") { (pinKeyBytes: Data, envelopeJson: String) -> [String: Any] in
      var pk = Data(pinKeyBytes)
      defer { GdotNativeKeyVault.zeroData(&pk) }
      return GdotNativeKeyVault.unlockWithPinKey(provider: self.store, pinKeyBytes: pk, envelopeJson: envelopeJson).toDictionary()
    }

    AsyncFunction("rewrapEnvelope") { (vaultHandle: String, newPinBytes: Data, envelopeJson: String, keepPinKdf: Bool, duressJson: String?) -> [String: Any] in
      var pin = Data(newPinBytes)
      defer { GdotNativeKeyVault.zeroData(&pin) }
      return GdotNativeKeyVault.rewrapEnvelope(
        provider: self.store,
        vaultHandle: vaultHandle,
        newPinBytes: pin,
        envelopeJson: envelopeJson,
        keepPinKdf: keepPinKdf,
        duressJson: duressJson
      ).toDictionary()
    }

    AsyncFunction("sealDuressRecord") { (vaultHandle: String, duressPinBytes: Data, envelopeJson: String) -> [String: Any] in
      var pin = Data(duressPinBytes)
      defer { GdotNativeKeyVault.zeroData(&pin) }
      guard GdotNativeKeyVault.hasVault(vaultHandle) else {
        return VaultResult.vaultMissing(message: "Unlock the app first.").toDictionary()
      }
      return GdotNativeKeyVault.sealDuressRecord(provider: self.store, duressPinBytes: pin, envelopeJson: envelopeJson).toDictionary()
    }

    AsyncFunction("saveVaultBiometricSecret") { (vaultHandle: String, alias: String, _: String) in
      guard var pinKey = GdotNativeKeyVault.copyPinKeyFromVault(vaultHandle), pinKey.count >= 32 else {
        throw Exception(name: "VAULT_MISSING", description: "No active vault PIN key to save")
      }
      defer { GdotNativeKeyVault.zeroData(&pinKey) }
      try self.run { try self.store.saveBiometricSecret(alias, secret: pinKey) }
    }

    AsyncFunction("unlockWithBiometric") { (alias: String, promptTitle: String, envelopeJson: String) -> [String: Any] in
      guard var pinKey = try self.run({ try self.store.readBiometricSecret(alias, promptTitle: promptTitle) }), pinKey.count >= 32 else {
        return ["status": "biometric_missing"]
      }
      defer { GdotNativeKeyVault.zeroData(&pinKey) }
      return GdotNativeKeyVault.unlockWithPinKey(provider: self.store, pinKeyBytes: pinKey, envelopeJson: envelopeJson).toDictionary()
    }

    AsyncFunction("sealAuthTokens") { (vaultHandle: String, plaintextJson: String) -> String in
      try self.run { try GdotNativeKeyVault.sealAuthTokens(vaultHandle, plaintextJson: plaintextJson) }
    }

    AsyncFunction("unsealAuthTokens") { (vaultHandle: String, sealedJson: String) -> String? in
      try self.run { try GdotNativeKeyVault.unsealAuthTokens(vaultHandle, sealedJson: sealedJson) }
    }

    // Synchronous so lock() / wipe() zero native memory before returning to JS.
    Function("releaseVault") { (vaultHandle: String) in
      GdotNativeKeyVault.releaseVault(vaultHandle)
    }

    Function("clearAllVaults") { () in
      GdotNativeKeyVault.clearAllVaults()
    }
  }
}
