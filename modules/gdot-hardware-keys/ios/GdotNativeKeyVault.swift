import CryptoKit
import Darwin
import Foundation
import Security

/// Hardware wrap backend abstraction so GdotNativeKeyVault can be tested on macOS with swiftc.
public protocol NativeWrapProvider {
  var bestAvailableLevel: String { get }
  func ensureWrapKeyWithSelfTest(_ alias: String) throws -> String
  func wrap(_ alias: String, _ plaintext: Data, aad: Data) throws -> Data
  func unwrap(_ alias: String, _ blob: Data, aad: Data) throws -> Data
  func hasKey(_ alias: String) throws -> Bool
}

public enum VaultResult {
  case ok(
    vaultHandle: String,
    envelopeJson: String? = nil,
    usesArgon2: Bool = true,
    needsKdfUpgrade: Bool = false,
    backend: String = "native",
    duressMatched: Bool = false
  )
  case duress
  case wrongPin
  case deviceKeyGone(detail: String)
  case unsupportedBackend
  case duressPinInvalid
  case pinInvalid(message: String)
  case corrupt(message: String)
  case vaultMissing(message: String)

  public func toDictionary() -> [String: Any] {
    switch self {
    case let .ok(vaultHandle, envelopeJson, usesArgon2, needsKdfUpgrade, backend, duressMatched):
      var dict: [String: Any] = [
        "status": "ok",
        "vaultHandle": vaultHandle,
        "usesArgon2": usesArgon2,
        "needsKdfUpgrade": needsKdfUpgrade,
        "backend": backend,
        "duressMatched": duressMatched,
      ]
      if let envelopeJson = envelopeJson { dict["envelopeJson"] = envelopeJson }
      return dict
    case .duress: return ["status": "duress"]
    case .wrongPin: return ["status": "wrong_pin"]
    case let .deviceKeyGone(detail): return ["status": "device_key_gone", "detail": detail]
    case .unsupportedBackend: return ["status": "unsupported_backend"]
    case .duressPinInvalid: return ["status": "duress_pin_invalid"]
    case let .pinInvalid(message): return ["status": "pin_invalid", "message": message]
    case let .corrupt(message): return ["status": "corrupt", "message": message]
    case let .vaultMissing(message): return ["status": "vault_missing", "message": message]
    }
  }
}

public struct VaultKdfSpec {
  public let isArgon2: Bool
  public let m: Int
  public let t: Int
  public let n: Int
  public let r: Int
  public let p: Int
  public let dkLen: Int

  public init(isArgon2: Bool, m: Int = 0, t: Int = 0, n: Int = 0, r: Int = 0, p: Int = 1, dkLen: Int = 32) {
    self.isArgon2 = isArgon2; self.m = m; self.t = t; self.n = n; self.r = r; self.p = p; self.dkLen = dkLen
  }

  public func aadData() -> Data {
    let label = isArgon2 ? "argon2id:m=\(m):t=\(t):p=\(p)" : "scrypt:N=\(n):r=\(r):p=\(p)"
    return Data("gdot/local-key-env/v\(GdotNativeKeyVault.envelopeVersion):\(label)".utf8)
  }

  public func toDictionary() -> [String: Any] {
    if isArgon2 {
      return ["alg": "argon2id", "m": m, "t": t, "p": p, "dkLen": dkLen]
    }
    return ["N": n, "r": r, "p": p, "dkLen": dkLen]
  }
}

private final class VaultEntry {
  private let lock = NSLock()
  private var dbKey: Data
  private var pinKey: Data?

  init(dbKey: Data, pinKey: Data?) {
    self.dbKey = Data(dbKey)
    self.pinKey = pinKey.map { Data($0) }
  }

  func copyDbKey() -> Data {
    lock.lock(); defer { lock.unlock() }
    return Data(dbKey)
  }

  func copyPinKey() -> Data? {
    lock.lock(); defer { lock.unlock() }
    return pinKey.map { Data($0) }
  }

  func replacePinKey(_ next: Data) {
    lock.lock(); defer { lock.unlock() }
    if var old = pinKey { GdotNativeKeyVault.zeroData(&old) }
    pinKey = Data(next)
  }

  func wipe() {
    lock.lock(); defer { lock.unlock() }
    GdotNativeKeyVault.zeroData(&dbKey)
    if var old = pinKey { GdotNativeKeyVault.zeroData(&old) }
    pinKey = nil
  }
}

/// SEC-09 Phase 2 (D-03): Native DB-key vault for iOS.
/// Zero external dependencies; H, P, and K never leave native memory.
public final class GdotNativeKeyVault {
  public static let envelopeVersion = 4
  public static let localKeyWrapAlias = "gdot.localkey.v1"
  public static let localKekInfo = Data("gdot/local-kek/v3".utf8)
  public static let localHAad = Data("gdot/local-h/v1".utf8)
  public static let localHBytes = 32
  public static let localKekSaltBytes = 16
  public static let dbKeyBytes = 32
  public static let pinSaltBytes = 16
  public static let pinNonceBytes = 12

  public static let duressRecordVersion = 1
  public static let duressInfo = Data("gdot/duress/v1".utf8)
  public static let duressSaltBytes = 16
  public static let duressTagBytes = 32

  public static let profileDbSalt = Data("gdot/profile-db/v1".utf8)
  public static let defaultProfileId = "default"

  public static let authTokensVersion = 1
  public static let authTokensInfo = Data("gdot/auth-tokens/v1".utf8)
  public static let authTokensAad = Data("gdot/auth-tokens/v1".utf8)
  public static let authTokensSaltBytes = 16
  public static let authTokensNonceBytes = 12

  public static let wrapMagic: [UInt8] = [0x47, 0x48, 0x57, 0x01] // "GHW" + v1
  public static let backendNative: UInt8 = 0x01
  public static let backendSoftware: UInt8 = 0x02

  public static let argon2DefaultM = 64 * 1024
  public static let argon2FloorM = 32 * 1024
  public static let argon2MaxM = 256 * 1024
  public static let argon2DefaultT = 3
  public static let argon2MaxT = 10
  public static let argon2DefaultP = 1
  public static let argon2MaxP = 4
  public static let argon2SlowMs: Double = 1600

  public static let scryptFloorN = 1 << 15
  public static let scryptMaxN = 1 << 18
  public static let scryptFloorR = 8
  public static let scryptMaxR = 16
  public static let scryptFloorP = 1
  public static let scryptMaxP = 4
  public static let scryptMaxMemoryBytes: Int64 = 256 * 1024 * 1024

  public static let appPinMinLength = 8
  public static let appPinMaxLength = 128

  private static let registryLock = NSLock()
  private static var vaults: [String: VaultEntry] = [:]

  private static let hexTable: [UInt8] = Array("0123456789abcdef".utf8)

  public static func zeroData(_ data: inout Data) {
    if !data.isEmpty {
      data.withUnsafeMutableBytes { ptr in
        if let base = ptr.baseAddress {
          memset_s(base, ptr.count, 0, ptr.count)
        }
      }
    }
  }

  public static func randomBytes(_ count: Int) -> Data {
    var out = Data(count: count)
    let st = out.withUnsafeMutableBytes { ptr in
      SecRandomCopyBytes(kSecRandomDefault, count, ptr.baseAddress!)
    }
    precondition(st == errSecSuccess, "SecRandomCopyBytes failed: \(st)")
    return out
  }

  public static func toAsciiHexBytes(_ bytes: Data) -> Data {
    var out = Data(count: bytes.count * 2)
    bytes.withUnsafeBytes { inPtr in
      out.withUnsafeMutableBytes { outPtr in
        let src = inPtr.bindMemory(to: UInt8.self)
        let dst = outPtr.bindMemory(to: UInt8.self)
        for i in 0..<src.count {
          let v = src[i]
          dst[i * 2] = hexTable[Int(v >> 4)]
          dst[i * 2 + 1] = hexTable[Int(v & 0x0F)]
        }
      }
    }
    return out
  }

  public static func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    var diff = a.count ^ b.count
    let ac = Array(a)
    let bc = Array(b)
    for i in 0..<ac.count {
      let bi: UInt8 = i < bc.count ? bc[i] : 0
      diff |= Int(ac[i] ^ bi)
    }
    return diff == 0
  }

  public static func hkdfSha256(ikm: Data, salt: Data, info: Data, length: Int) -> Data {
    let key = SymmetricKey(data: ikm)
    let derived = HKDF<SHA256>.deriveKey(inputKeyMaterial: key, salt: salt, info: info, outputByteCount: length)
    return derived.withUnsafeBytes { Data($0) }
  }

  public static func aesGcmEncrypt(key: Data, nonce: Data, plaintext: Data, aad: Data) throws -> Data {
    let gcmNonce = try AES.GCM.Nonce(data: nonce)
    let sealed = try AES.GCM.seal(plaintext, using: SymmetricKey(data: key), nonce: gcmNonce, authenticating: aad)
    return sealed.ciphertext + sealed.tag
  }

  public static func aesGcmDecrypt(key: Data, nonce: Data, ciphertextWithTag: Data, aad: Data) throws -> Data {
    guard ciphertextWithTag.count >= 16 else { throw HardwareKeyError(code: "InvalidBlob", message: "ciphertext too short") }
    let gcmNonce = try AES.GCM.Nonce(data: nonce)
    let bodyCount = ciphertextWithTag.count - 16
    let ct = ciphertextWithTag.prefix(bodyCount)
    let tag = ciphertextWithTag.suffix(16)
    let box = try AES.GCM.SealedBox(nonce: gcmNonce, ciphertext: ct, tag: tag)
    return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
  }

  private static func storeEntry(dbKey: Data, pinKey: Data?) -> String {
    let handle = UUID().uuidString.lowercased()
    registryLock.lock()
    vaults[handle] = VaultEntry(dbKey: dbKey, pinKey: pinKey)
    registryLock.unlock()
    return handle
  }

  public static func releaseVault(_ vaultHandle: String) {
    registryLock.lock()
    let entry = vaults.removeValue(forKey: vaultHandle)
    registryLock.unlock()
    entry?.wipe()
  }

  public static func clearAllVaults() {
    registryLock.lock()
    let entries = Array(vaults.values)
    vaults.removeAll()
    registryLock.unlock()
    for e in entries { e.wipe() }
  }

  public static func hasVault(_ vaultHandle: String) -> Bool {
    registryLock.lock(); defer { registryLock.unlock() }
    return vaults[vaultHandle] != nil
  }

  public static func copyPinKeyFromVault(_ vaultHandle: String) -> Data? {
    registryLock.lock()
    let entry = vaults[vaultHandle]
    registryLock.unlock()
    return entry?.copyPinKey()
  }

  private static func isValidProfileId(_ id: String) -> Bool {
    if id == defaultProfileId { return true }
    guard id.utf8.count == 32 else { return false }
    for byte in id.utf8 {
      let ok = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66)
      if !ok { return false }
    }
    return true
  }

  /// Returns a fresh 67-byte SQLCipher raw key x'<64 lowercase hex>' matching profileSqlCipherKeyBytes(K, profileId).
  /// Caller MUST zero the returned NSMutableData with memset_s immediately after sqlite3_key_v2.
  public static func deriveProfileDbKey(_ vaultHandle: String, profileId: String = defaultProfileId) -> NSMutableData? {
    registryLock.lock()
    let entry = vaults[vaultHandle]
    registryLock.unlock()
    guard let entry = entry else { return nil }
    let effective = profileId.isEmpty ? defaultProfileId : profileId
    guard isValidProfileId(effective) else { return nil }

    var k = entry.copyDbKey()
    defer { zeroData(&k) }
    var hexBytes = toAsciiHexBytes(k)
    if effective == defaultProfileId {
      let out = toSqlCipherRawKey(hexBytes)
      zeroData(&hexBytes)
      return out
    }
    defer { zeroData(&hexBytes) }
    var derived = hkdfSha256(ikm: hexBytes, salt: profileDbSalt, info: Data(effective.utf8), length: 32)
    defer { zeroData(&derived) }
    var derivedHex = toAsciiHexBytes(derived)
    let out = toSqlCipherRawKey(derivedHex)
    zeroData(&derivedHex)
    return out
  }

  private static func encodeJsonObject(_ dict: [String: Any]) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys])
    guard let str = String(data: data, encoding: .utf8) else {
      throw HardwareKeyError(code: "JsonError", message: "UTF-8 encode failed")
    }
    return str
  }

  public static func sealAuthTokens(_ vaultHandle: String, plaintextJson: String) throws -> String {
    registryLock.lock()
    let entry = vaults[vaultHandle]
    registryLock.unlock()
    guard let entry = entry else { throw HardwareKeyError(code: "VAULT_MISSING", message: "Unlock the app first.") }

    var k = entry.copyDbKey()
    var hexBytes = toAsciiHexBytes(k)
    zeroData(&k)
    let salt = randomBytes(authTokensSaltBytes)
    let nonce = randomBytes(authTokensNonceBytes)
    var encKey = hkdfSha256(ikm: hexBytes, salt: salt, info: authTokensInfo, length: 32)
    zeroData(&hexBytes)
    var plaintext = Data(plaintextJson.utf8)
    defer { zeroData(&encKey); zeroData(&plaintext) }
    let ct = try aesGcmEncrypt(key: encKey, nonce: nonce, plaintext: plaintext, aad: authTokensAad)
    return try encodeJsonObject([
      "v": authTokensVersion,
      "saltB64": salt.base64EncodedString(),
      "nonceB64": nonce.base64EncodedString(),
      "ciphertextB64": ct.base64EncodedString(),
    ])
  }

  public static func unsealAuthTokens(_ vaultHandle: String, sealedJson: String) throws -> String? {
    registryLock.lock()
    let entry = vaults[vaultHandle]
    registryLock.unlock()
    guard let entry = entry else { throw HardwareKeyError(code: "VAULT_MISSING", message: "Unlock the app first.") }

    guard let rawData = sealedJson.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any],
          let v = obj["v"] as? Int, v == authTokensVersion,
          let saltB64 = obj["saltB64"] as? String,
          let nonceB64 = obj["nonceB64"] as? String,
          let ctB64 = obj["ciphertextB64"] as? String,
          let salt = Data(base64Encoded: saltB64),
          let nonce = Data(base64Encoded: nonceB64),
          let ct = Data(base64Encoded: ctB64) else {
      return nil
    }
    var k = entry.copyDbKey()
    var hexBytes = toAsciiHexBytes(k)
    zeroData(&k)
    var encKey = hkdfSha256(ikm: hexBytes, salt: salt, info: authTokensInfo, length: 32)
    zeroData(&hexBytes)
    defer { zeroData(&encKey) }
    guard var plaintext = try? aesGcmDecrypt(key: encKey, nonce: nonce, ciphertextWithTag: ct, aad: authTokensAad) else {
      return nil
    }
    defer { zeroData(&plaintext) }
    return String(data: plaintext, encoding: .utf8)
  }

  private static func validatePinBytes(_ pinBytes: Data) -> String? {
    guard let str = String(data: pinBytes, encoding: .utf8) else { return "Invalid PIN encoding" }
    let len = str.utf16.count
    if len < appPinMinLength { return "App PIN must be at least \(appPinMinLength) characters" }
    if len > appPinMaxLength { return "App PIN must be at most \(appPinMaxLength) characters" }
    return nil
  }

  private static func strictInt(_ value: Any?) -> Int? {
    guard let num = value as? NSNumber else { return nil }
    if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
    let d = num.doubleValue
    if !d.isFinite || floor(d) != d { return nil }
    return num.intValue
  }

  private static func parseKdf(_ raw: Any?) -> VaultKdfSpec? {
    guard let map = raw as? [String: Any] else { return nil }
    if map.keys.contains("alg") {
      guard let alg = map["alg"] as? String, alg == "argon2id",
            let m = strictInt(map["m"]),
            let t = strictInt(map["t"]),
            let p = strictInt(map["p"]),
            let dkLen = strictInt(map["dkLen"]),
            m >= argon2FloorM, m <= argon2MaxM,
            t >= argon2DefaultT, t <= argon2MaxT,
            p >= 1, p <= argon2MaxP, dkLen == 32 else { return nil }
      return VaultKdfSpec(isArgon2: true, m: m, t: t, p: p, dkLen: dkLen)
    } else {
      guard let n = strictInt(map["N"]),
            let r = strictInt(map["r"]),
            let p = strictInt(map["p"]),
            let dkLen = strictInt(map["dkLen"]),
            n > 0, (n & (n - 1)) == 0,
            n >= scryptFloorN, n <= scryptMaxN,
            r >= scryptFloorR, r <= scryptMaxR,
            p >= scryptFloorP, p <= scryptMaxP,
            Int64(128) * Int64(n) * Int64(r) <= scryptMaxMemoryBytes,
            dkLen == 32 else { return nil }
      return VaultKdfSpec(isArgon2: false, n: n, r: r, p: p, dkLen: dkLen)
    }
  }

  private struct ParsedEnvelope {
    let kdf: VaultKdfSpec
    let pinSalt: Data
    let kekSalt: Data
    let hB64: String
    let nonce: Data
    let ciphertext: Data
  }

  private static func parseEnvelope(_ raw: String) -> ParsedEnvelope? {
    guard let data = raw.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let v = strictInt(obj["v"]), v == envelopeVersion,
          let kdf = parseKdf(obj["kdf"]),
          let pinSaltB64 = obj["pinSaltB64"] as? String,
          let kekSaltB64 = obj["kekSaltB64"] as? String,
          let hB64 = obj["hB64"] as? String,
          let nonceB64 = obj["nonceB64"] as? String,
          let ctB64 = obj["ciphertextB64"] as? String,
          let pinSalt = Data(base64Encoded: pinSaltB64), pinSalt.count == pinSaltBytes,
          let kekSalt = Data(base64Encoded: kekSaltB64), kekSalt.count == localKekSaltBytes,
          let nonce = Data(base64Encoded: nonceB64), nonce.count == pinNonceBytes,
          let ct = Data(base64Encoded: ctB64) else {
      return nil
    }
    return ParsedEnvelope(kdf: kdf, pinSalt: pinSalt, kekSalt: kekSalt, hB64: hB64, nonce: nonce, ciphertext: ct)
  }

  private static func parseDuress(_ raw: String?) -> (salt: Data, tag: Data)? {
    guard let raw = raw, !raw.isEmpty,
          let data = raw.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let v = strictInt(obj["v"]), v == duressRecordVersion,
          let saltB64 = obj["saltB64"] as? String,
          let tagB64 = obj["tagB64"] as? String,
          let salt = Data(base64Encoded: saltB64), salt.count == duressSaltBytes,
          let tag = Data(base64Encoded: tagB64), tag.count == duressTagBytes else {
      return nil
    }
    return (salt, tag)
  }

  public static func deriveLocalKek(h: Data, p: Data, kekSalt: Data) -> Data {
    var ikm = Data()
    ikm.reserveCapacity(h.count + p.count)
    ikm.append(h); ikm.append(p)
    defer { zeroData(&ikm) }
    return hkdfSha256(ikm: ikm, salt: kekSalt, info: localKekInfo, length: 32)
  }

  public static func deriveDuressTag(h: Data, p: Data, salt: Data) -> Data {
    var ikm = Data()
    ikm.reserveCapacity(h.count + p.count)
    ikm.append(h); ikm.append(p)
    defer { zeroData(&ikm) }
    return hkdfSha256(ikm: ikm, salt: salt, info: duressInfo, length: duressTagBytes)
  }

  private static func matchesDuress(_ record: (salt: Data, tag: Data)?, h: Data, p: Data) -> Bool {
    let rec = record ?? (randomBytes(duressSaltBytes), randomBytes(duressTagBytes))
    var tag = deriveDuressTag(h: h, p: p, salt: rec.salt)
    defer { zeroData(&tag) }
    return constantTimeEqual(tag, rec.tag)
  }

  private static func derivePinKey(pinBytes: Data, salt: Data, kdf: VaultKdfSpec) -> Data {
    if kdf.isArgon2 {
      return CArgon2id.derive(password: pinBytes, salt: salt, memoryKiB: kdf.m, passes: kdf.t, parallelism: kdf.p, dkLen: kdf.dkLen)
    }
    return NativeScrypt.derive(password: pinBytes, salt: salt, n: kdf.n, r: kdf.r, p: kdf.p, dkLen: kdf.dkLen)
  }

  private static func derivePinKeyCalibrated(pinBytes: Data, salt: Data, clockMs: () -> Double) -> (Data, VaultKdfSpec) {
    var spec = VaultKdfSpec(isArgon2: true, m: argon2DefaultM, t: argon2DefaultT, p: argon2DefaultP, dkLen: 32)
    let t0 = clockMs()
    var key = derivePinKey(pinBytes: pinBytes, salt: salt, kdf: spec)
    if clockMs() - t0 > argon2SlowMs && spec.m > argon2FloorM {
      zeroData(&key)
      spec = VaultKdfSpec(isArgon2: true, m: argon2FloorM, t: argon2DefaultT, p: argon2DefaultP, dkLen: 32)
      key = derivePinKey(pinBytes: pinBytes, salt: salt, kdf: spec)
    }
    return (key, spec)
  }

  private static func sealEnvelope(kdf: VaultKdfSpec, h: Data, p: Data, k: Data, pinSalt: Data, hB64: String) throws -> String {
    let kekSalt = randomBytes(localKekSaltBytes)
    let nonce = randomBytes(pinNonceBytes)
    var kek = deriveLocalKek(h: h, p: p, kekSalt: kekSalt)
    defer { zeroData(&kek) }
    let ct = try aesGcmEncrypt(key: kek, nonce: nonce, plaintext: k, aad: kdf.aadData())
    return try encodeJsonObject([
      "v": envelopeVersion,
      "kdf": kdf.toDictionary(),
      "pinSaltB64": pinSalt.base64EncodedString(),
      "kekSaltB64": kekSalt.base64EncodedString(),
      "hB64": hB64,
      "nonceB64": nonce.base64EncodedString(),
      "ciphertextB64": ct.base64EncodedString(),
    ])
  }

  private static func openEnvelope(_ env: ParsedEnvelope, h: Data, p: Data) throws -> Data {
    var kek = deriveLocalKek(h: h, p: p, kekSalt: env.kekSalt)
    defer { zeroData(&kek) }
    let k = try aesGcmDecrypt(key: kek, nonce: env.nonce, ciphertextWithTag: env.ciphertext, aad: env.kdf.aadData())
    guard k.count == dbKeyBytes else {
      var bad = k; zeroData(&bad)
      throw HardwareKeyError(code: "InvalidBlob", message: "bad DB key length")
    }
    return k
  }

  private enum UnwrapHOutcome {
    case ok(Data)
    case deviceKeyGone(String)
    case unsupportedBackend
  }

  private static func unwrapH(_ provider: NativeWrapProvider, _ env: ParsedEnvelope) -> UnwrapHOutcome {
    guard let blob = Data(base64Encoded: env.hB64), blob.count >= 6 else {
      return .deviceKeyGone("BAD_BLOB")
    }
    let bytes = [UInt8](blob)
    if bytes[0] != wrapMagic[0] || bytes[1] != wrapMagic[1] || bytes[2] != wrapMagic[2] || bytes[3] != wrapMagic[3] {
      return .deviceKeyGone("BAD_BLOB")
    }
    if bytes[4] == backendSoftware { return .unsupportedBackend }
    if bytes[4] != backendNative { return .deviceKeyGone("BAD_BLOB") }
    do {
      guard try provider.hasKey(localKeyWrapAlias) else { return .deviceKeyGone("KEY_NOT_FOUND") }
      let inner = Data(bytes[5..<bytes.count])
      let h = try provider.unwrap(localKeyWrapAlias, inner, aad: localHAad)
      guard h.count == localHBytes else {
        var bad = h; zeroData(&bad)
        return .deviceKeyGone("BAD_BLOB")
      }
      return .ok(h)
    } catch let e as HardwareKeyError {
      return .deviceKeyGone(e.code)
    } catch {
      return .deviceKeyGone("UNWRAP_FAILED")
    }
  }

  private static func wrapH(_ provider: NativeWrapProvider, _ h: Data) throws -> String {
    _ = try provider.ensureWrapKeyWithSelfTest(localKeyWrapAlias)
    let inner = try provider.wrap(localKeyWrapAlias, h, aad: localHAad)
    var out = Data(wrapMagic + [backendNative])
    out.append(inner)
    return out.base64EncodedString()
  }

  public static func sealNewEnvelope(
    provider: NativeWrapProvider,
    pinBytes: Data,
    clockMs: () -> Double = { ProcessInfo.processInfo.systemUptime * 1000 }
  ) -> VaultResult {
    if let err = validatePinBytes(pinBytes) { return .pinInvalid(message: err) }
    if provider.bestAvailableLevel == "SOFTWARE" { return .unsupportedBackend }
    var k = randomBytes(dbKeyBytes)
    var h = randomBytes(localHBytes)
    var p = Data()
    defer { zeroData(&k); zeroData(&h); zeroData(&p) }
    do {
      let hB64 = try wrapH(provider, h)
      let pinSalt = randomBytes(pinSaltBytes)
      let (derivedP, kdf) = derivePinKeyCalibrated(pinBytes: pinBytes, salt: pinSalt, clockMs: clockMs)
      p = derivedP
      let envJson = try sealEnvelope(kdf: kdf, h: h, p: p, k: k, pinSalt: pinSalt, hB64: hB64)
      let handle = storeEntry(dbKey: k, pinKey: p)
      return .ok(vaultHandle: handle, envelopeJson: envJson, usesArgon2: kdf.isArgon2, needsKdfUpgrade: false, backend: "native")
    } catch {
      return .deviceKeyGone(detail: "\(error)")
    }
  }

  public static func unlockWithPin(
    provider: NativeWrapProvider,
    pinBytes: Data,
    envelopeJson: String,
    duressJson: String?
  ) -> VaultResult {
    if let err = validatePinBytes(pinBytes) { return .pinInvalid(message: err) }
    guard let env = parseEnvelope(envelopeJson) else { return .corrupt(message: "Corrupt local key envelope") }
    var h: Data
    switch unwrapH(provider, env) {
    case let .ok(data): h = data
    case let .deviceKeyGone(detail): return .deviceKeyGone(detail: detail)
    case .unsupportedBackend: return .unsupportedBackend
    }
    var p = derivePinKey(pinBytes: pinBytes, salt: env.pinSalt, kdf: env.kdf)
    defer { zeroData(&h); zeroData(&p) }
    var k: Data? = try? openEnvelope(env, h: h, p: p)
    let isDuress = matchesDuress(parseDuress(duressJson), h: h, p: p)
    if var opened = k {
      defer { zeroData(&opened) }
      let handle = storeEntry(dbKey: opened, pinKey: p)
      return .ok(vaultHandle: handle, usesArgon2: env.kdf.isArgon2, needsKdfUpgrade: !env.kdf.isArgon2, backend: "native")
    }
    k = nil
    if isDuress { return .duress }
    return .wrongPin
  }

  public static func unlockWithPinKey(
    provider: NativeWrapProvider,
    pinKeyBytes: Data,
    envelopeJson: String
  ) -> VaultResult {
    guard let env = parseEnvelope(envelopeJson) else { return .corrupt(message: "Corrupt local key envelope") }
    var h: Data
    switch unwrapH(provider, env) {
    case let .ok(data): h = data
    case let .deviceKeyGone(detail): return .deviceKeyGone(detail: detail)
    case .unsupportedBackend: return .unsupportedBackend
    }
    defer { zeroData(&h) }
    guard var k = try? openEnvelope(env, h: h, p: pinKeyBytes) else { return .wrongPin }
    defer { zeroData(&k) }
    let handle = storeEntry(dbKey: k, pinKey: pinKeyBytes)
    return .ok(vaultHandle: handle, usesArgon2: env.kdf.isArgon2, needsKdfUpgrade: !env.kdf.isArgon2, backend: "native")
  }

  public static func rewrapEnvelope(
    provider: NativeWrapProvider,
    vaultHandle: String,
    newPinBytes: Data,
    envelopeJson: String,
    keepPinKdf: Bool,
    duressJson: String?,
    clockMs: () -> Double = { ProcessInfo.processInfo.systemUptime * 1000 }
  ) -> VaultResult {
    if let err = validatePinBytes(newPinBytes) { return .pinInvalid(message: err) }
    registryLock.lock()
    let entry = vaults[vaultHandle]
    registryLock.unlock()
    guard let entry = entry else { return .vaultMissing(message: "Unlock the app first.") }
    guard let env = parseEnvelope(envelopeJson) else { return .corrupt(message: "Corrupt local key envelope") }
    var h: Data
    switch unwrapH(provider, env) {
    case let .ok(data): h = data
    case let .deviceKeyGone(detail): return .deviceKeyGone(detail: detail)
    case .unsupportedBackend: return .unsupportedBackend
    }
    var k = entry.copyDbKey()
    var p = Data()
    defer { zeroData(&h); zeroData(&k); zeroData(&p) }
    do {
      let pinSalt: Data
      let kdf: VaultKdfSpec
      if keepPinKdf {
        pinSalt = env.pinSalt
        kdf = env.kdf
        p = derivePinKey(pinBytes: newPinBytes, salt: pinSalt, kdf: kdf)
      } else {
        pinSalt = randomBytes(pinSaltBytes)
        let (derivedP, chosen) = derivePinKeyCalibrated(pinBytes: newPinBytes, salt: pinSalt, clockMs: clockMs)
        p = derivedP
        kdf = chosen
      }
      let newEnvJson = try sealEnvelope(kdf: kdf, h: h, p: p, k: k, pinSalt: pinSalt, hB64: env.hB64)
      let duressRec = parseDuress(duressJson)
      let duressMatched = duressRec != nil && matchesDuress(duressRec, h: h, p: p)
      entry.replacePinKey(p)
      return .ok(
        vaultHandle: vaultHandle,
        envelopeJson: newEnvJson,
        usesArgon2: kdf.isArgon2,
        needsKdfUpgrade: false,
        backend: "native",
        duressMatched: duressMatched
      )
    } catch {
      return .corrupt(message: "\(error)")
    }
  }

  public static func sealDuressRecord(
    provider: NativeWrapProvider,
    duressPinBytes: Data,
    envelopeJson: String
  ) -> VaultResult {
    if let err = validatePinBytes(duressPinBytes) { return .pinInvalid(message: err) }
    guard let env = parseEnvelope(envelopeJson) else { return .corrupt(message: "Corrupt local key envelope") }
    var h: Data
    switch unwrapH(provider, env) {
    case let .ok(data): h = data
    case let .deviceKeyGone(detail): return .deviceKeyGone(detail: detail)
    case .unsupportedBackend: return .unsupportedBackend
    }
    var p = derivePinKey(pinBytes: duressPinBytes, salt: env.pinSalt, kdf: env.kdf)
    defer { zeroData(&h); zeroData(&p) }
    if var opened = try? openEnvelope(env, h: h, p: p) {
      zeroData(&opened)
      return .duressPinInvalid
    }
    let salt = randomBytes(duressSaltBytes)
    var tag = deriveDuressTag(h: h, p: p, salt: salt)
    defer { zeroData(&tag) }
    do {
      let json = try encodeJsonObject([
        "v": duressRecordVersion,
        "saltB64": salt.base64EncodedString(),
        "tagB64": tag.base64EncodedString(),
      ])
      return .ok(vaultHandle: "", envelopeJson: json)
    } catch {
      return .corrupt(message: "\(error)")
    }
  }
}

/// Objective-C runtime bridge discovered by expo-sqlite's SQLiteModule via NSClassFromString.
@objc(GdotNativeKeyVaultBridge)
public final class GdotNativeKeyVaultBridge: NSObject {
  @objc public static func deriveProfileDbKey(_ vaultHandle: String, profileId: String) -> NSMutableData? {
    return GdotNativeKeyVault.deriveProfileDbKey(vaultHandle, profileId: profileId)
  }
}
