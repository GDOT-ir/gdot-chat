import CryptoKit
import Foundation
import Security

/// Errors surfaced to JS as `code: message`.
public struct HardwareKeyError: Error, CustomStringConvertible {
  public let code: String
  public let message: String
  public var description: String { "\(code): \(message)" }
}

/// Where key handles live. Production: the keychain (this-device-only). Tests: memory.
public protocol KeyBlobStorage {
  func read(_ alias: String) throws -> Data?
  func write(_ alias: String, _ data: Data) throws
  func delete(_ alias: String) throws
}

/// Keychain generic-password storage, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, never synced
/// or backed up. Secure Enclave handles stored here are useless on any other device.
public final class KeychainBlobStorage: KeyBlobStorage {
  private let service: String
  public init(service: String = "chat.gdot.hardware-keys") { self.service = service }

  public func read(_ alias: String) throws -> Data? {
    let q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: alias,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var out: CFTypeRef?
    let st = SecItemCopyMatching(q as CFDictionary, &out)
    if st == errSecItemNotFound { return nil }
    guard st == errSecSuccess, let data = out as? Data else {
      throw HardwareKeyError(code: "KeychainRead", message: "SecItemCopyMatching \(st)")
    }
    return data
  }

  public func write(_ alias: String, _ data: Data) throws {
    let q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: alias,
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      kSecAttrSynchronizable as String: false,
      kSecValueData as String: data,
    ]
    let st = SecItemAdd(q as CFDictionary, nil)
    if st != errSecSuccess {
      throw HardwareKeyError(code: "KeychainWrite", message: "SecItemAdd \(st)")
    }
  }

  public func delete(_ alias: String) throws {
    let q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: alias,
    ]
    let st = SecItemDelete(q as CFDictionary)
    if st != errSecSuccess && st != errSecItemNotFound {
      throw HardwareKeyError(code: "KeychainDelete", message: "SecItemDelete \(st)")
    }
  }
}

/// Secure Enclave keys for the gdot identity hierarchy (no Expo dependency, so it can be
/// type-checked and smoke-tested on a Mac with `swiftc`).
///
/// - Signing (DSK): `SecureEnclave.P256.Signing.PrivateKey` (accessible when unlocked, this
///   device only, `.privateKeyUsage`). The SE returns an opaque device-bound handle; the private
///   key never leaves the SE. Without an SE (simulator) → software P-256, reported "SOFTWARE".
/// - Wrap: `SecureEnclave.P256.KeyAgreement.PrivateKey`. wrap = ephemeral ECDH with its public
///   key → HKDF-SHA256(salt "gdot/hwwrap/v1", info eph||recipient) → AES-256-GCM(aad).
///   blob = 0x01 || ephemeral public (65, X9.63) || nonce(12) || ciphertext || tag(16).
public final class HardwareKeyStore: NativeWrapProvider {
  private static let wrapSalt = Data("gdot/hwwrap/v1".utf8)

  private struct Stored: Codable {
    let kind: String  // "sign" | "wrap"
    let level: String // "SE" | "SOFTWARE"
    let data: Data    // SE handle or software raw key
  }

  private let storage: KeyBlobStorage
  private let useSecureEnclave: Bool

  public init(storage: KeyBlobStorage, useSecureEnclave: Bool = SecureEnclave.isAvailable) {
    self.storage = storage
    self.useSecureEnclave = useSecureEnclave && SecureEnclave.isAvailable
  }

  public var bestAvailableLevel: String { useSecureEnclave ? "SE" : "SOFTWARE" }

  private func load(_ alias: String) throws -> Stored? {
    guard let d = try storage.read(alias) else { return nil }
    return try JSONDecoder().decode(Stored.self, from: d)
  }

  private func save(_ alias: String, _ s: Stored) throws {
    try storage.write(alias, try JSONEncoder().encode(s))
  }

  private func accessControl() throws -> SecAccessControl {
    var err: Unmanaged<CFError>?
    guard let ac = SecAccessControlCreateWithFlags(
      kCFAllocatorDefault, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .privateKeyUsage, &err
    ) else {
      throw HardwareKeyError(code: "AccessControl", message: String(describing: err?.takeRetainedValue()))
    }
    return ac
  }

  private func requireAbsent(_ alias: String) throws {
    if try load(alias) != nil { throw HardwareKeyError(code: "KeyExists", message: "key \(alias) already exists") }
  }

  // MARK: signing

  public func generateSigningKey(_ alias: String) throws -> (publicKey: Data, level: String) {
    try requireAbsent(alias)
    if useSecureEnclave {
      let k = try SecureEnclave.P256.Signing.PrivateKey(accessControl: try accessControl())
      try save(alias, Stored(kind: "sign", level: "SE", data: k.dataRepresentation))
      return (k.publicKey.x963Representation, "SE")
    }
    let k = P256.Signing.PrivateKey()
    try save(alias, Stored(kind: "sign", level: "SOFTWARE", data: k.rawRepresentation))
    return (k.publicKey.x963Representation, "SOFTWARE")
  }

  private func signing(_ alias: String) throws -> Stored {
    guard let s = try load(alias), s.kind == "sign" else {
      throw HardwareKeyError(code: "KeyNotFound", message: "no signing key \(alias)")
    }
    return s
  }

  /// Secure Enclave errors that mean "this key is gone for good" (CryptoTokenKit corrupted data /
  /// object or token not found — e.g. after the passcode was removed or the SE was reset).
  static func isInvalidatedSEError(_ error: Error) -> Bool {
    let ns = error as NSError
    return ns.domain == "CryptoTokenKit" && [-3, -6, -7].contains(ns.code)
  }

  /// Runs a Secure Enclave operation, reporting a permanently unusable key as "KeyInvalidated".
  private func seOp<T>(_ what: String, _ fn: () throws -> T) throws -> T {
    do { return try fn() } catch let e as HardwareKeyError { throw e } catch {
      if Self.isInvalidatedSEError(error) {
        throw HardwareKeyError(code: "KeyInvalidated", message: "secure enclave \(what) failed, key invalidated: \(error)")
      }
      throw error
    }
  }

  /// A Secure Enclave key blob that no longer restores (device passcode removed / SE reset):
  /// surfaced as "KeyInvalidated" so the app shows the screen-lock warning.
  private func restoreSigning(_ s: Stored, _ alias: String) throws -> SecureEnclave.P256.Signing.PrivateKey {
    do { return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: s.data) } catch {
      throw HardwareKeyError(code: "KeyInvalidated", message: "secure enclave key \(alias) can no longer be used: \(error)")
    }
  }

  private func restoreAgreement(_ s: Stored) throws -> SecureEnclave.P256.KeyAgreement.PrivateKey {
    do { return try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: s.data) } catch {
      throw HardwareKeyError(code: "KeyInvalidated", message: "secure enclave wrap key can no longer be used: \(error)")
    }
  }

  public func signingPublicKey(_ alias: String) throws -> Data? {
    guard let s = try load(alias), s.kind == "sign" else { return nil }
    if s.level == "SE" { return try restoreSigning(s, alias).publicKey.x963Representation }
    return try P256.Signing.PrivateKey(rawRepresentation: s.data).publicKey.x963Representation
  }

  /// ECDSA P-256 over SHA-256(data); returns 64-byte r||s.
  public func sign(_ alias: String, _ data: Data) throws -> Data {
    let s = try signing(alias)
    if s.level == "SE" {
      let k = try restoreSigning(s, alias)
      return try seOp("sign") { try k.signature(for: data).rawRepresentation }
    }
    return try P256.Signing.PrivateKey(rawRepresentation: s.data).signature(for: data).rawRepresentation
  }

  // MARK: wrapping

  public func generateWrapKey(_ alias: String) throws -> String {
    try requireAbsent(alias)
    if useSecureEnclave {
      let k = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: try accessControl())
      try save(alias, Stored(kind: "wrap", level: "SE", data: k.dataRepresentation))
      return "SE"
    }
    let k = P256.KeyAgreement.PrivateKey()
    try save(alias, Stored(kind: "wrap", level: "SOFTWARE", data: k.rawRepresentation))
    return "SOFTWARE"
  }

  public func ensureWrapKeyWithSelfTest(_ alias: String) throws -> String {
    if try hasKey(alias) { return try securityLevel(alias) ?? "SOFTWARE" }
    let level = try generateWrapKey(alias)
    var probe = GdotNativeKeyVault.randomBytes(32)
    let aad = GdotNativeKeyVault.randomBytes(8)
    var back = Data()
    defer {
      GdotNativeKeyVault.zeroData(&probe)
      GdotNativeKeyVault.zeroData(&back)
    }
    do {
      back = try unwrap(alias, try wrap(alias, probe, aad: aad), aad: aad)
      guard back == probe else {
        try? deleteKey(alias)
        throw HardwareKeyError(code: "SelfTestFailed", message: "wrap round-trip mismatch")
      }
      return level
    } catch {
      try? deleteKey(alias)
      throw error
    }
  }

  private func wrapKey(_ alias: String) throws -> Stored {
    guard let s = try load(alias), s.kind == "wrap" else {
      throw HardwareKeyError(code: "KeyNotFound", message: "no wrap key \(alias)")
    }
    return s
  }

  private func agreement(_ s: Stored) throws -> (pub: P256.KeyAgreement.PublicKey, ecdh: (P256.KeyAgreement.PublicKey) throws -> SharedSecret) {
    if s.level == "SE" {
      let k = try restoreAgreement(s)
      return (k.publicKey, { pub in try self.seOp("key agreement") { try k.sharedSecretFromKeyAgreement(with: pub) } })
    }
    let k = try P256.KeyAgreement.PrivateKey(rawRepresentation: s.data)
    return (k.publicKey, { try k.sharedSecretFromKeyAgreement(with: $0) })
  }

  private static func derive(_ shared: SharedSecret, _ eph: Data, _ recipient: Data) -> SymmetricKey {
    shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: wrapSalt, sharedInfo: eph + recipient, outputByteCount: 32)
  }

  public func wrap(_ alias: String, _ plaintext: Data, aad: Data) throws -> Data {
    let recipient = try agreement(try wrapKey(alias)).pub
    let eph = P256.KeyAgreement.PrivateKey()
    let shared = try eph.sharedSecretFromKeyAgreement(with: recipient)
    let key = Self.derive(shared, eph.publicKey.x963Representation, recipient.x963Representation)
    let sealed = try AES.GCM.seal(plaintext, using: key, authenticating: aad)
    guard let combined = sealed.combined else {
      throw HardwareKeyError(code: "WrapFailed", message: "AES-GCM combined form unavailable")
    }
    return Data([0x01]) + eph.publicKey.x963Representation + combined
  }

  public func unwrap(_ alias: String, _ blob: Data, aad: Data) throws -> Data {
    let s = try wrapKey(alias)
    guard blob.count > 1 + 65 + 12 + 16, blob.first == 0x01 else {
      throw HardwareKeyError(code: "InvalidBlob", message: "bad wrapped blob")
    }
    let b = Data(blob) // re-index from 0
    let ephPub = try P256.KeyAgreement.PublicKey(x963Representation: b.subdata(in: 1..<66))
    let a = try agreement(s)
    let key = Self.derive(try a.ecdh(ephPub), ephPub.x963Representation, a.pub.x963Representation)
    do {
      return try AES.GCM.open(try AES.GCM.SealedBox(combined: b.subdata(in: 66..<b.count)), using: key, authenticating: aad)
    } catch {
      throw HardwareKeyError(code: "UnwrapFailed", message: "authentication failed")
    }
  }

  // MARK: management

  public func hasKey(_ alias: String) throws -> Bool { try load(alias) != nil }
  public func securityLevel(_ alias: String) throws -> String? { try load(alias)?.level }
  public func deleteKey(_ alias: String) throws { try storage.delete(alias) }

  // MARK: SEC-09 Phase 2 biometric-bound raw-byte secret storage

  private static let bioService = "chat.gdot.bio.secret"
  private static func bioPresentKey(_ alias: String) -> String { "gdot.bio.present.\(alias)" }

  public func saveBiometricSecret(_ alias: String, secret: Data) throws {
    var mutableSecret = Data(secret)
    defer {
      if !mutableSecret.isEmpty {
        mutableSecret.resetBytes(in: 0..<mutableSecret.count)
      }
    }
    deleteBiometricSecret(alias)

    var err: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
      kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      .biometryCurrentSet,
      &err
    ) else {
      throw HardwareKeyError(code: "KeyGenFailed", message: "SecAccessControlCreateWithFlags failed")
    }

    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.bioService,
      kSecAttrAccount as String: alias,
      kSecValueData as String: mutableSecret,
      kSecAttrAccessControl as String: access,
      kSecAttrSynchronizable as String: false,
    ]
    let status = SecItemAdd(query as CFDictionary, nil)
    guard status == errSecSuccess else {
      throw HardwareKeyError(code: "WrapFailed", message: "Keychain SecItemAdd failed: \(status)")
    }
    UserDefaults.standard.set(true, forKey: Self.bioPresentKey(alias))
  }

  public func readBiometricSecret(_ alias: String, promptTitle: String) throws -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.bioService,
      kSecAttrAccount as String: alias,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
      kSecUseOperationPrompt as String: promptTitle,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound {
      return nil
    }
    if status == errSecUserCanceled {
      throw HardwareKeyError(code: "USER_CANCEL", message: "User canceled biometric prompt")
    }
    if status == errSecAuthFailed || status == errSecInteractionNotAllowed {
      throw HardwareKeyError(code: "AUTH_FAILED", message: "Biometric authentication failed: \(status)")
    }
    guard status == errSecSuccess, let data = item as? Data else {
      throw HardwareKeyError(code: "KeyInvalidated", message: "Biometric secret unreadable: \(status)")
    }
    return data
  }

  public func hasBiometricSecret(_ alias: String) -> Bool {
    return UserDefaults.standard.bool(forKey: Self.bioPresentKey(alias))
  }

  public func deleteBiometricSecret(_ alias: String) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.bioService,
      kSecAttrAccount as String: alias,
    ]
    SecItemDelete(query as CFDictionary)
    UserDefaults.standard.removeObject(forKey: Self.bioPresentKey(alias))
  }
}
