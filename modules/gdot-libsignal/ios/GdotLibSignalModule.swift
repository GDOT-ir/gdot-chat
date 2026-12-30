import ExpoModulesCore
import Foundation
#if canImport(LibSignalClient)
import LibSignalClient
#endif

private func gdotAddrKey(_ name: String, _ deviceId: UInt32) -> String {
  return "\(name):\(deviceId)"
}

private func gdotSenderKeyMapKey(_ name: String, _ deviceId: UInt32, _ distributionId: UUID) -> String {
  return "\(name):\(deviceId):\(distributionId.uuidString.lowercased())"
}

private func gdotDecodeBase64(_ value: Any?, field: String) throws -> Data {
  guard let str = value as? String, let data = Data(base64Encoded: str) else {
    throw NSError(
      domain: "GdotLibSignal",
      code: 10,
      userInfo: [NSLocalizedDescriptionKey: "Invalid or missing base64 field: \(field)"]
    )
  }
  return data
}

private func gdotRequireString(_ value: Any?, field: String) throws -> String {
  guard let str = value as? String, !str.isEmpty else {
    throw NSError(
      domain: "GdotLibSignal",
      code: 11,
      userInfo: [NSLocalizedDescriptionKey: "Missing string field: \(field)"]
    )
  }
  return str
}

private func gdotRequireUInt32(_ value: Any?, field: String) throws -> UInt32 {
  if let n = value as? NSNumber {
    let v = n.int64Value
    guard v >= 0 && v <= Int64(UInt32.max) else {
      throw NSError(domain: "GdotLibSignal", code: 12, userInfo: [NSLocalizedDescriptionKey: "Out of range UInt32: \(field)"])
    }
    return UInt32(v)
  }
  throw NSError(domain: "GdotLibSignal", code: 12, userInfo: [NSLocalizedDescriptionKey: "Missing numeric field: \(field)"])
}

private func gdotRequireUInt64(_ value: Any?, field: String) throws -> UInt64 {
  if let n = value as? NSNumber {
    let d = n.doubleValue
    guard d.isFinite && d >= 0 else {
      throw NSError(domain: "GdotLibSignal", code: 13, userInfo: [NSLocalizedDescriptionKey: "Out of range UInt64: \(field)"])
    }
    return UInt64(d)
  }
  throw NSError(domain: "GdotLibSignal", code: 13, userInfo: [NSLocalizedDescriptionKey: "Missing numeric field: \(field)"])
}

private func gdotRequireDict(_ value: Any?, field: String) throws -> [String: Any] {
  guard let dict = value as? [String: Any] else {
    throw NSError(domain: "GdotLibSignal", code: 14, userInfo: [NSLocalizedDescriptionKey: "Missing object field: \(field)"])
  }
  return dict
}

private func gdotStringMap(_ params: [String: Any], key: String) -> [String: String] {
  return (params[key] as? [String: String]) ?? [:]
}

private func gdotNotLinkedError(_ method: String? = nil) -> NSError {
  let msg = method.map {
    "iOS LibSignalClient native method '\($0)' requires Xcode build with LibSignalClient 0.109.3 XCFramework"
  } ?? "LibSignalClient not linked"
  return NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: msg])
}

#if canImport(LibSignalClient)
/// Stateless per-call store snapshot backed by TypeScript SQLCipher records.
/// Mirrors SnapshotSignalProtocolStore in GdotLibSignalModule.kt and records every
/// mutation so TypeScript can persist changes atomically after native completion.
private final class SnapshotSignalProtocolStore:
  IdentityKeyStore,
  PreKeyStore,
  SignedPreKeyStore,
  KyberPreKeyStore,
  SessionStore,
  SenderKeyStore
{
  private let lock = NSLock()
  private let localIdentityKeyPair: IdentityKeyPair
  private let localRegistrationId: UInt32
  private let trustOnFirstUse: Bool

  private var sessions: [String: SessionRecord] = [:]
  private var identities: [String: IdentityKey] = [:]
  private var preKeys: [UInt32: PreKeyRecord] = [:]
  private var signedPreKeys: [UInt32: SignedPreKeyRecord] = [:]
  private var kyberPreKeys: [UInt32: KyberPreKeyRecord] = [:]
  private var senderKeys: [String: SenderKeyRecord] = [:]

  private var updatedSessions: [String: String] = [:]
  private var updatedIdentities: [String: String] = [:]
  private var removedPreKeyIds: [Int] = []
  private var usedKyberPreKeys: [[String: Any]] = []
  private var updatedSenderKeys: [String: String] = [:]

  init(
    localIdentityKeyPair: IdentityKeyPair,
    localRegistrationId: UInt32,
    initialSessions: [String: String],
    initialIdentities: [String: String],
    initialPreKeys: [String: String],
    initialSignedPreKeys: [String: String],
    initialKyberPreKeys: [String: String],
    initialSenderKeys: [String: String],
    trustOnFirstUse: Bool
  ) throws {
    self.localIdentityKeyPair = localIdentityKeyPair
    self.localRegistrationId = localRegistrationId
    self.trustOnFirstUse = trustOnFirstUse

    for (k, v) in initialSessions {
      if let d = Data(base64Encoded: v) {
        sessions[k] = try SessionRecord(bytes: d)
      }
    }
    for (k, v) in initialIdentities {
      if let d = Data(base64Encoded: v) {
        identities[k] = try IdentityKey(bytes: d)
      }
    }
    for (k, v) in initialPreKeys {
      if let id = UInt32(k), let d = Data(base64Encoded: v) {
        preKeys[id] = try PreKeyRecord(bytes: d)
      }
    }
    for (k, v) in initialSignedPreKeys {
      if let id = UInt32(k), let d = Data(base64Encoded: v) {
        signedPreKeys[id] = try SignedPreKeyRecord(bytes: d)
      }
    }
    for (k, v) in initialKyberPreKeys {
      if let id = UInt32(k), let d = Data(base64Encoded: v) {
        kyberPreKeys[id] = try KyberPreKeyRecord(bytes: d)
      }
    }
    for (k, v) in initialSenderKeys {
      if let d = Data(base64Encoded: v) {
        senderKeys[k] = try SenderKeyRecord(bytes: d)
      }
    }
  }

  // MARK: - IdentityKeyStore

  func identityKeyPair(context: StoreContext) throws -> IdentityKeyPair {
    return localIdentityKeyPair
  }

  func localRegistrationId(context: StoreContext) throws -> UInt32 {
    return localRegistrationId
  }

  func saveIdentity(_ identity: IdentityKey, for address: ProtocolAddress, context: StoreContext) throws -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let key = gdotAddrKey(address.name, address.deviceId)
    let existing = identities[key]
    identities[key] = identity
    updatedIdentities[key] = Data(identity.serialize()).base64EncodedString()
    if let existing, existing != identity {
      return true // replaced existing
    }
    return false // new or unchanged
  }

  func isTrustedIdentity(
    _ identity: IdentityKey,
    for address: ProtocolAddress,
    direction: Direction,
    context: StoreContext
  ) throws -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let key = gdotAddrKey(address.name, address.deviceId)
    guard let existing = identities[key] else {
      return trustOnFirstUse
    }
    return existing == identity
  }

  func identity(for address: ProtocolAddress, context: StoreContext) throws -> IdentityKey? {
    lock.lock()
    defer { lock.unlock() }
    return identities[gdotAddrKey(address.name, address.deviceId)]
  }

  // MARK: - PreKeyStore

  func loadPreKey(id: UInt32, context: StoreContext) throws -> PreKeyRecord {
    lock.lock()
    defer { lock.unlock() }
    guard let rec = preKeys[id] else {
      throw NSError(domain: "GdotLibSignal", code: 20, userInfo: [NSLocalizedDescriptionKey: "PreKey not found: \(id)"])
    }
    return rec
  }

  func storePreKey(_ record: PreKeyRecord, id: UInt32, context: StoreContext) throws {
    lock.lock()
    defer { lock.unlock() }
    preKeys[id] = record
  }

  func removePreKey(id: UInt32, context: StoreContext) throws {
    lock.lock()
    defer { lock.unlock() }
    preKeys.removeValue(forKey: id)
    removedPreKeyIds.append(Int(id))
  }

  // MARK: - SignedPreKeyStore

  func loadSignedPreKey(id: UInt32, context: StoreContext) throws -> SignedPreKeyRecord {
    lock.lock()
    defer { lock.unlock() }
    guard let rec = signedPreKeys[id] else {
      throw NSError(domain: "GdotLibSignal", code: 21, userInfo: [NSLocalizedDescriptionKey: "SignedPreKey not found: \(id)"])
    }
    return rec
  }

  func storeSignedPreKey(_ record: SignedPreKeyRecord, id: UInt32, context: StoreContext) throws {
    lock.lock()
    defer { lock.unlock() }
    signedPreKeys[id] = record
  }

  // MARK: - KyberPreKeyStore

  func loadKyberPreKey(id: UInt32, context: StoreContext) throws -> KyberPreKeyRecord {
    lock.lock()
    defer { lock.unlock() }
    guard let rec = kyberPreKeys[id] else {
      throw NSError(domain: "GdotLibSignal", code: 22, userInfo: [NSLocalizedDescriptionKey: "KyberPreKey not found: \(id)"])
    }
    return rec
  }

  func storeKyberPreKey(_ record: KyberPreKeyRecord, id: UInt32, context: StoreContext) throws {
    lock.lock()
    defer { lock.unlock() }
    kyberPreKeys[id] = record
  }

  func markKyberPreKeyUsed(id: UInt32, signedPrekeyId: UInt32, baseKey: PublicKey, context: StoreContext) throws {
    lock.lock()
    defer { lock.unlock() }
    usedKyberPreKeys.append([
      "kyberPreKeyId": Int(id),
      "signedPreKeyId": Int(signedPrekeyId),
      "baseKeyBase64": Data(baseKey.serialize()).base64EncodedString(),
    ])
  }

  // MARK: - SessionStore

  func loadSession(for address: ProtocolAddress, context: StoreContext) throws -> SessionRecord? {
    lock.lock()
    defer { lock.unlock() }
    return sessions[gdotAddrKey(address.name, address.deviceId)]
  }

  func loadExistingSessions(for addresses: [ProtocolAddress], context: StoreContext) throws -> [SessionRecord] {
    lock.lock()
    defer { lock.unlock() }
    var out: [SessionRecord] = []
    for addr in addresses {
      let key = gdotAddrKey(addr.name, addr.deviceId)
      guard let rec = sessions[key] else {
        throw NSError(domain: "GdotLibSignal", code: 23, userInfo: [NSLocalizedDescriptionKey: "No session for \(key)"])
      }
      out.append(rec)
    }
    return out
  }

  func storeSession(_ record: SessionRecord, for address: ProtocolAddress, context: StoreContext) throws {
    lock.lock()
    defer { lock.unlock() }
    let key = gdotAddrKey(address.name, address.deviceId)
    sessions[key] = record
    updatedSessions[key] = Data(record.serialize()).base64EncodedString()
  }

  // MARK: - SenderKeyStore

  func storeSenderKey(
    from sender: ProtocolAddress,
    distributionId: UUID,
    record: SenderKeyRecord,
    context: StoreContext
  ) throws {
    lock.lock()
    defer { lock.unlock() }
    let key = gdotSenderKeyMapKey(sender.name, sender.deviceId, distributionId)
    senderKeys[key] = record
    updatedSenderKeys[key] = Data(record.serialize()).base64EncodedString()
  }

  func loadSenderKey(
    from sender: ProtocolAddress,
    distributionId: UUID,
    context: StoreContext
  ) throws -> SenderKeyRecord? {
    lock.lock()
    defer { lock.unlock() }
    return senderKeys[gdotSenderKeyMapKey(sender.name, sender.deviceId, distributionId)]
  }

  func mutationsMap() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return [
      "updatedSessions": updatedSessions,
      "updatedIdentities": updatedIdentities,
      "removedPreKeyIds": removedPreKeyIds,
      "usedKyberPreKeys": usedKyberPreKeys,
      "updatedSenderKeys": updatedSenderKeys,
    ]
  }
}

private func buildStore(_ params: [String: Any]) throws -> SnapshotSignalProtocolStore {
  let pubBytes = try gdotDecodeBase64(params["localIdentityPublicKeyBase64"], field: "localIdentityPublicKeyBase64")
  let privBytes = try gdotDecodeBase64(params["localIdentityPrivateKeyBase64"], field: "localIdentityPrivateKeyBase64")
  let idPair = IdentityKeyPair(publicKey: try IdentityKey(bytes: pubBytes), privateKey: try PrivateKey(privBytes))
  let regId = try gdotRequireUInt32(params["localRegistrationId"], field: "localRegistrationId")
  let tofu = (params["trustOnFirstUse"] as? Bool) ?? true
  return try SnapshotSignalProtocolStore(
    localIdentityKeyPair: idPair,
    localRegistrationId: regId,
    initialSessions: gdotStringMap(params, key: "sessions"),
    initialIdentities: gdotStringMap(params, key: "identities"),
    initialPreKeys: gdotStringMap(params, key: "preKeys"),
    initialSignedPreKeys: gdotStringMap(params, key: "signedPreKeys"),
    initialKyberPreKeys: gdotStringMap(params, key: "kyberPreKeys"),
    initialSenderKeys: gdotStringMap(params, key: "senderKeys"),
    trustOnFirstUse: tofu
  )
}

private func parseAddress(_ raw: Any?, field: String) throws -> ProtocolAddress {
  let map = try gdotRequireDict(raw, field: field)
  let name = try gdotRequireString(map["name"], field: "\(field).name")
  let deviceId = try gdotRequireUInt32(map["deviceId"], field: "\(field).deviceId")
  return try ProtocolAddress(name: name, deviceId: deviceId)
}

private func parseInnerCiphertextMessage(type: UInt32, body: Data) throws -> CiphertextMessage {
  switch Int(type) {
  case 2: // WHISPER_TYPE
    let msg = try SignalMessage(bytes: body)
    return CiphertextMessage(from: msg)
  case 3: // PREKEY_TYPE
    let msg = try PreKeySignalMessage(bytes: body)
    return CiphertextMessage(from: msg)
  case 7: // SENDERKEY_TYPE
    let msg = try SenderKeyMessage(bytes: body)
    return CiphertextMessage(from: msg)
  default:
    throw NSError(
      domain: "GdotLibSignal",
      code: 30,
      userInfo: [NSLocalizedDescriptionKey: "Unsupported inner CiphertextMessage type: \(type)"]
    )
  }
}

private func parseContentHint(_ raw: Any?) -> UnidentifiedSenderMessageContent.ContentHint {
  guard let n = raw as? NSNumber else { return .default }
  switch n.intValue {
  case 0: return .default
  case 1: return .resendable
  case 2: return .implicit
  default: return .default
  }
}
#endif

/// GDOT-chat native libsignal Expo module for iOS.
/// Mirrors GdotLibSignalModule.kt request/response schemas and snapshot mutation semantics.
/// Serializes store-mutating operations to avoid concurrent state races across the bridge.
public final class GdotLibSignalModule: Module {
  private let mutationLock = NSLock()

  private func withMutationLock<T>(_ block: () throws -> T) throws -> T {
    mutationLock.lock()
    defer { mutationLock.unlock() }
    return try block()
  }

  public func definition() -> ModuleDefinition {
    Name("GdotLibSignal")

    Function("isAvailable") { () -> Bool in
      #if canImport(LibSignalClient)
      return true
      #else
      return false
      #endif
    }

    AsyncFunction("generateIdentityKeyPair") { () throws -> [String: String] in
      #if canImport(LibSignalClient)
      let pair = IdentityKeyPair.generate()
      return [
        "publicKeyBase64": Data(pair.publicKey.serialize()).base64EncodedString(),
        "privateKeyBase64": Data(pair.privateKey.serialize()).base64EncodedString(),
      ]
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("generateRegistrationId") { () -> Int in
      Int.random(in: 1...16380)
    }

    AsyncFunction("generateEcKeyPair") { () throws -> [String: String] in
      #if canImport(LibSignalClient)
      let priv = PrivateKey.generate()
      return [
        "publicKeyBase64": Data(priv.publicKey.serialize()).base64EncodedString(),
        "privateKeyBase64": Data(priv.serialize()).base64EncodedString(),
      ]
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("xeddsaSign") { (privateKeyBase64: String, messageBase64: String) throws -> String in
      #if canImport(LibSignalClient)
      let priv = try PrivateKey(try gdotDecodeBase64(privateKeyBase64, field: "privateKeyBase64"))
      let sig = priv.generateSignature(message: try gdotDecodeBase64(messageBase64, field: "messageBase64"))
      return Data(sig).base64EncodedString()
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("xeddsaVerify") { (publicKeyBase64: String, messageBase64: String, signatureBase64: String) throws -> Bool in
      #if canImport(LibSignalClient)
      let pub = try PublicKey(try gdotDecodeBase64(publicKeyBase64, field: "publicKeyBase64"))
      return try pub.verifySignature(
        message: try gdotDecodeBase64(messageBase64, field: "messageBase64"),
        signature: try gdotDecodeBase64(signatureBase64, field: "signatureBase64")
      )
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("generateSafetyNumber") { (params: [String: Any]) throws -> [String: String] in
      #if canImport(LibSignalClient)
      let iterations = try gdotRequireUInt32(params["iterations"], field: "iterations")
      let version = try gdotRequireUInt32(params["version"], field: "version")
      let localId = try gdotDecodeBase64(params["localIdentifierBase64"], field: "localIdentifierBase64")
      let localKey = try IdentityKey(bytes: try gdotDecodeBase64(params["localIdentityKeyBase64"], field: "localIdentityKeyBase64"))
      let remoteId = try gdotDecodeBase64(params["remoteIdentifierBase64"], field: "remoteIdentifierBase64")
      let remoteKey = try IdentityKey(bytes: try gdotDecodeBase64(params["remoteIdentityKeyBase64"], field: "remoteIdentityKeyBase64"))
      let fp = try Fingerprint(
        iterations: iterations,
        version: version,
        localIdentifier: localId,
        localKey: localKey.publicKey,
        remoteIdentifier: remoteId,
        remoteKey: remoteKey.publicKey
      )
      return [
        "displayable": fp.displayable.formatted,
        "scannableBase64": Data(fp.scannable.serialize()).base64EncodedString(),
      ]
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("createPreKeyRecord") { (keyId: Int, publicKeyBase64: String, privateKeyBase64: String) throws -> String in
      #if canImport(LibSignalClient)
      let pub = try PublicKey(try gdotDecodeBase64(publicKeyBase64, field: "publicKeyBase64"))
      let priv = try PrivateKey(try gdotDecodeBase64(privateKeyBase64, field: "privateKeyBase64"))
      let rec = try PreKeyRecord(id: UInt32(keyId), publicKey: pub, privateKey: priv)
      return Data(rec.serialize()).base64EncodedString()
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("createSignedPreKeyRecord") { (keyId: Int, timestamp: Double, publicKeyBase64: String, privateKeyBase64: String, signatureBase64: String) throws -> String in
      #if canImport(LibSignalClient)
      let pub = try PublicKey(try gdotDecodeBase64(publicKeyBase64, field: "publicKeyBase64"))
      let priv = try PrivateKey(try gdotDecodeBase64(privateKeyBase64, field: "privateKeyBase64"))
      let sig = try gdotDecodeBase64(signatureBase64, field: "signatureBase64")
      let rec = try SignedPreKeyRecord(id: UInt32(keyId), timestamp: UInt64(timestamp), publicKey: pub, privateKey: priv, signature: sig)
      return Data(rec.serialize()).base64EncodedString()
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("createKyberPreKeyRecord") { (keyId: Int, timestamp: Double, identityPrivateKeyBase64: String) throws -> [String: String] in
      #if canImport(LibSignalClient)
      let kemPair = KEMKeyPair.generate()
      let idPriv = try PrivateKey(try gdotDecodeBase64(identityPrivateKeyBase64, field: "identityPrivateKeyBase64"))
      let pubBytes = Data(kemPair.publicKey.serialize())
      let sig = Data(idPriv.generateSignature(message: pubBytes))
      let rec = try KyberPreKeyRecord(id: UInt32(keyId), timestamp: UInt64(timestamp), keyPair: kemPair, signature: sig)
      return [
        "recordBase64": Data(rec.serialize()).base64EncodedString(),
        "publicKeyBase64": pubBytes.base64EncodedString(),
        "signatureBase64": sig.base64EncodedString(),
      ]
      #else
      throw gdotNotLinkedError()
      #endif
    }

    /** Generate and sign the whole registration bundle in one bridge call. */
    AsyncFunction("generateRegistrationKeyBundle") { (oneTimeCount: Int, kyberCount: Int, timestamp: Double) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      guard (1...200).contains(oneTimeCount), (0...200).contains(kyberCount),
            timestamp.isFinite, timestamp >= 0, timestamp < Double(UInt64.max) else {
        throw NSError(
          domain: "GdotLibSignal",
          code: 14,
          userInfo: [NSLocalizedDescriptionKey: "Invalid registration key bundle parameters"]
        )
      }
      var secrets: [Data] = []
      defer {
        for i in secrets.indices {
          secrets[i].resetBytes(in: 0..<secrets[i].count)
        }
      }
      func secretBase64(_ bytes: Data) -> String {
        secrets.append(bytes)
        return bytes.base64EncodedString()
      }

      let identity = IdentityKeyPair.generate()
      let identityResult = [
        "publicKeyBase64": Data(identity.publicKey.serialize()).base64EncodedString(),
        "privateKeyBase64": secretBase64(Data(identity.privateKey.serialize())),
      ]
      let registrationId = Int.random(in: 1...16380)

      let signed = PrivateKey.generate()
      let signedPublic = Data(signed.publicKey.serialize())
      let signedSignature = Data(identity.privateKey.generateSignature(message: signedPublic))
      let signedPreKey: [String: Any] = [
        "keyId": 1,
        "publicKeyBase64": signedPublic.base64EncodedString(),
        "privateKeyBase64": secretBase64(Data(signed.serialize())),
        "signatureBase64": signedSignature.base64EncodedString(),
      ]

      var oneTime: [[String: Any]] = []
      oneTime.reserveCapacity(oneTimeCount)
      for i in 0..<oneTimeCount {
        let key = PrivateKey.generate()
        oneTime.append([
          "keyId": i + 1,
          "publicKeyBase64": Data(key.publicKey.serialize()).base64EncodedString(),
          "privateKeyBase64": secretBase64(Data(key.serialize())),
        ])
      }

      var kyber: [[String: Any]] = []
      kyber.reserveCapacity(kyberCount)
      for i in 0..<kyberCount {
        let keyId = i + 1
        let kemPair = KEMKeyPair.generate()
        let pubBytes = Data(kemPair.publicKey.serialize())
        let sig = Data(identity.privateKey.generateSignature(message: pubBytes))
        let rec = try KyberPreKeyRecord(id: UInt32(keyId), timestamp: UInt64(timestamp), keyPair: kemPair, signature: sig)
        kyber.append([
          "keyId": keyId,
          "isLastResort": i == 0,
          "recordBase64": secretBase64(Data(rec.serialize())),
          "publicKeyBase64": pubBytes.base64EncodedString(),
          "signatureBase64": sig.base64EncodedString(),
        ])
      }

      return [
        "identity": identityResult,
        "registrationId": registrationId,
        "signedPreKey": signedPreKey,
        "oneTimePreKeys": oneTime,
        "kyberPreKeys": kyber,
      ]
      #else
      throw gdotNotLinkedError()
      #endif
    }

    AsyncFunction("hasCurrentSessionState") { (recordBase64: String) -> Bool in
      #if canImport(LibSignalClient)
      guard !recordBase64.isEmpty, let data = Data(base64Encoded: recordBase64) else {
        return false
      }
      do {
        let rec = try SessionRecord(bytes: data)
        return try rec.hasCurrentState()
      } catch {
        return false
      }
      #else
      return false
      #endif
    }

    // MARK: - 1:1 Session & PQXDH

    AsyncFunction("processPreKeyBundle") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let remoteAddr = try parseAddress(params["remoteAddress"], field: "remoteAddress")
        let b = try gdotRequireDict(params["bundle"], field: "bundle")

        let registrationId = try gdotRequireUInt32(b["registrationId"], field: "bundle.registrationId")
        let deviceId = try gdotRequireUInt32(b["deviceId"], field: "bundle.deviceId")
        let preKeyId: UInt32? = (b["preKeyId"] as? NSNumber).map { UInt32($0.int64Value) }
        let preKeyPub: PublicKey? = try (b["preKeyPublicBase64"] as? String).map {
          try PublicKey(try gdotDecodeBase64($0, field: "bundle.preKeyPublicBase64"))
        }
        let signedPreKeyId = try gdotRequireUInt32(b["signedPreKeyId"], field: "bundle.signedPreKeyId")
        let signedPreKeyPub = try PublicKey(try gdotDecodeBase64(b["signedPreKeyPublicBase64"], field: "bundle.signedPreKeyPublicBase64"))
        let signedPreKeySig = try gdotDecodeBase64(b["signedPreKeySignatureBase64"], field: "bundle.signedPreKeySignatureBase64")
        let identityKey = try IdentityKey(bytes: try gdotDecodeBase64(b["identityKeyBase64"], field: "bundle.identityKeyBase64"))
        let kyberPreKeyId = try gdotRequireUInt32(b["kyberPreKeyId"], field: "bundle.kyberPreKeyId")
        let kyberPreKeyPub = try KEMPublicKey(try gdotDecodeBase64(b["kyberPreKeyPublicBase64"], field: "bundle.kyberPreKeyPublicBase64"))
        let kyberPreKeySig = try gdotDecodeBase64(b["kyberPreKeySignatureBase64"], field: "bundle.kyberPreKeySignatureBase64")

        let bundle = try PreKeyBundle(
          registrationId: registrationId,
          deviceId: deviceId,
          prekeyId: preKeyId,
          prekey: preKeyPub,
          signedPrekeyId: signedPreKeyId,
          signedPrekey: signedPreKeyPub,
          signedPrekeySignature: signedPreKeySig,
          identity: identityKey,
          kyberPrekeyId: kyberPreKeyId,
          kyberPrekey: kyberPreKeyPub,
          kyberPrekeySignature: kyberPreKeySig
        )
        let ctx = NullContext()
        try processPreKeyBundle(
          bundle,
          for: remoteAddr,
          sessionStore: store,
          identityStore: store,
          context: ctx
        )
        return store.mutationsMap()
      }
      #else
      throw gdotNotLinkedError("processPreKeyBundle")
      #endif
    }

    AsyncFunction("signalEncrypt") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let remoteAddr = try parseAddress(params["remoteAddress"], field: "remoteAddress")
        let plaintext = try gdotDecodeBase64(params["plaintextBase64"], field: "plaintextBase64")
        let ctx = NullContext()
        let ct = try signalEncrypt(
          message: plaintext,
          for: remoteAddr,
          sessionStore: store,
          identityStore: store,
          context: ctx
        )
        return [
          "type": Int(ct.messageType.rawValue),
          "bodyBase64": Data(ct.serialize()).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("signalEncrypt")
      #endif
    }

    AsyncFunction("signalDecrypt") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let remoteAddr = try parseAddress(params["remoteAddress"], field: "remoteAddress")
        let body = try gdotDecodeBase64(params["bodyBase64"], field: "bodyBase64")
        let msg = try SignalMessage(bytes: body)
        let ctx = NullContext()
        let pt = try signalDecrypt(
          message: msg,
          from: remoteAddr,
          sessionStore: store,
          identityStore: store,
          context: ctx
        )
        return [
          "plaintextBase64": Data(pt).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("signalDecrypt")
      #endif
    }

    AsyncFunction("signalDecryptPreKey") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let remoteAddr = try parseAddress(params["remoteAddress"], field: "remoteAddress")
        let body = try gdotDecodeBase64(params["bodyBase64"], field: "bodyBase64")
        let msg = try PreKeySignalMessage(bytes: body)
        let ctx = NullContext()
        let pt = try signalDecryptPreKey(
          message: msg,
          from: remoteAddr,
          sessionStore: store,
          identityStore: store,
          preKeyStore: store,
          signedPreKeyStore: store,
          kyberPreKeyStore: store,
          context: ctx
        )
        return [
          "plaintextBase64": Data(pt).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("signalDecryptPreKey")
      #endif
    }

    // MARK: - Group Sender Keys

    AsyncFunction("createSenderKeyDistributionMessage") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let senderAddr = try parseAddress(params["senderAddress"], field: "senderAddress")
        let distIdStr = try gdotRequireString(params["distributionId"], field: "distributionId")
        guard let distId = UUID(uuidString: distIdStr) else {
          throw NSError(domain: "GdotLibSignal", code: 24, userInfo: [NSLocalizedDescriptionKey: "Invalid distributionId UUID"])
        }
        let ctx = NullContext()
        let msg = try SenderKeyDistributionMessage.create(
          from: senderAddr,
          distributionId: distId,
          store: store,
          context: ctx
        )
        return [
          "messageBase64": Data(msg.serialize()).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("createSenderKeyDistributionMessage")
      #endif
    }

    AsyncFunction("processSenderKeyDistributionMessage") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let senderAddr = try parseAddress(params["senderAddress"], field: "senderAddress")
        let msgBytes = try gdotDecodeBase64(params["messageBase64"], field: "messageBase64")
        let msg = try SenderKeyDistributionMessage(bytes: msgBytes)
        let ctx = NullContext()
        try processSenderKeyDistributionMessage(
          msg,
          from: senderAddr,
          store: store,
          context: ctx
        )
        return store.mutationsMap()
      }
      #else
      throw gdotNotLinkedError("processSenderKeyDistributionMessage")
      #endif
    }

    AsyncFunction("groupEncrypt") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let senderAddr = try parseAddress(params["senderAddress"], field: "senderAddress")
        let distIdStr = try gdotRequireString(params["distributionId"], field: "distributionId")
        guard let distId = UUID(uuidString: distIdStr) else {
          throw NSError(domain: "GdotLibSignal", code: 24, userInfo: [NSLocalizedDescriptionKey: "Invalid distributionId UUID"])
        }
        let plaintext = try gdotDecodeBase64(params["plaintextBase64"], field: "plaintextBase64")
        let ctx = NullContext()
        let ct = try groupEncrypt(
          plaintext,
          from: senderAddr,
          distributionId: distId,
          store: store,
          context: ctx
        )
        return [
          "type": Int(ct.messageType.rawValue),
          "bodyBase64": Data(ct.serialize()).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("groupEncrypt")
      #endif
    }

    AsyncFunction("groupDecrypt") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let senderAddr = try parseAddress(params["senderAddress"], field: "senderAddress")
        let body = try gdotDecodeBase64(params["bodyBase64"], field: "bodyBase64")
        let ctx = NullContext()
        let pt = try groupDecrypt(
          body,
          from: senderAddr,
          store: store,
          context: ctx
        )
        return [
          "plaintextBase64": Data(pt).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("groupDecrypt")
      #endif
    }

    // MARK: - Sealed Sender

    AsyncFunction("validateSenderCertificate") { (certBase64: String, trustRootBase64: String, timestampMs: Double) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      let cert = try SenderCertificate(try gdotDecodeBase64(certBase64, field: "certBase64"))
      let trustRoot = try PublicKey(try gdotDecodeBase64(trustRootBase64, field: "trustRootBase64"))
      let valid = cert.validate(trustRoot: trustRoot, time: UInt64(max(0, timestampMs)))
      var out: [String: Any] = [
        "valid": valid,
        "senderUuid": cert.sender.serviceIdString,
        "senderDeviceId": Int(cert.deviceId),
        "senderIdentityKeyBase64": Data(cert.key.serialize()).base64EncodedString(),
        "expiration": Double(cert.expiration),
        "serverKeyId": Int(cert.serverCertificate.keyId),
      ]
      if let e164 = cert.sender.e164 {
        out["senderE164"] = e164
      } else {
        out["senderE164"] = NSNull()
      }
      return out
      #else
      throw gdotNotLinkedError("validateSenderCertificate")
      #endif
    }

    AsyncFunction("sealedSenderEncryptMessage") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let remoteAddr = try parseAddress(params["remoteAddress"], field: "remoteAddress")
        let cert = try SenderCertificate(try gdotDecodeBase64(params["senderCertificateBase64"], field: "senderCertificateBase64"))
        let plaintext = try gdotDecodeBase64(params["plaintextBase64"], field: "plaintextBase64")
        let ctx = NullContext()
        let inner = try signalEncrypt(
          message: plaintext,
          for: remoteAddr,
          sessionStore: store,
          identityStore: store,
          context: ctx
        )
        let usmc = try UnidentifiedSenderMessageContent(
          inner,
          from: cert,
          contentsHint: .default,
          groupId: []
        )
        let sealed = try sealedSenderEncrypt(
          message: usmc,
          for: remoteAddr,
          identityStore: store,
          context: ctx
        )
        return [
          "sealedBase64": Data(sealed).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("sealedSenderEncryptMessage")
      #endif
    }

    AsyncFunction("sealedSenderEncrypt") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let remoteAddr = try parseAddress(params["remoteAddress"], field: "remoteAddress")
        let cert = try SenderCertificate(try gdotDecodeBase64(params["senderCertificateBase64"], field: "senderCertificateBase64"))
        let innerType = try gdotRequireUInt32(params["innerType"], field: "innerType")
        let innerBody = try gdotDecodeBase64(params["innerBodyBase64"], field: "innerBodyBase64")
        let contentHint = parseContentHint(params["contentHint"])
        let groupId: Data = try (params["groupIdBase64"] as? String).map {
          try gdotDecodeBase64($0, field: "groupIdBase64")
        } ?? Data()
        let innerMsg = try parseInnerCiphertextMessage(type: innerType, body: innerBody)
        let usmc = try UnidentifiedSenderMessageContent(
          innerMsg,
          from: cert,
          contentsHint: contentHint,
          groupId: groupId
        )
        let ctx = NullContext()
        let sealed = try sealedSenderEncrypt(
          message: usmc,
          for: remoteAddr,
          identityStore: store,
          context: ctx
        )
        return [
          "sealedBase64": Data(sealed).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("sealedSenderEncrypt")
      #endif
    }

    AsyncFunction("sealedSenderMultiRecipientEncrypt") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        guard let rawRecipients = params["recipients"] as? [Any] else {
          throw NSError(domain: "GdotLibSignal", code: 25, userInfo: [NSLocalizedDescriptionKey: "Missing recipients array"])
        }
        let recipients = try rawRecipients.enumerated().map { idx, item in
          try parseAddress(item, field: "recipients[\(idx)]")
        }
        let cert = try SenderCertificate(try gdotDecodeBase64(params["senderCertificateBase64"], field: "senderCertificateBase64"))
        let innerType = try gdotRequireUInt32(params["innerType"], field: "innerType")
        let innerBody = try gdotDecodeBase64(params["innerBodyBase64"], field: "innerBodyBase64")
        let contentHint = parseContentHint(params["contentHint"])
        let groupId: Data = try (params["groupIdBase64"] as? String).map {
          try gdotDecodeBase64($0, field: "groupIdBase64")
        } ?? Data()
        let innerMsg = try parseInnerCiphertextMessage(type: innerType, body: innerBody)
        let usmc = try UnidentifiedSenderMessageContent(
          innerMsg,
          from: cert,
          contentsHint: contentHint,
          groupId: groupId
        )
        let ctx = NullContext()
        let multi = try sealedSenderMultiRecipientEncrypt(
          usmc,
          for: recipients,
          excludedRecipients: [],
          identityStore: store,
          sessionStore: store,
          context: ctx
        )
        return [
          "multiRecipientBase64": Data(multi).base64EncodedString(),
          "mutations": store.mutationsMap(),
        ]
      }
      #else
      throw gdotNotLinkedError("sealedSenderMultiRecipientEncrypt")
      #endif
    }

    AsyncFunction("sealedSenderDecryptMessage") { (params: [String: Any]) throws -> [String: Any] in
      #if canImport(LibSignalClient)
      return try self.withMutationLock {
        let store = try buildStore(params)
        let trustRoot = try PublicKey(try gdotDecodeBase64(params["trustRootBase64"], field: "trustRootBase64"))
        let timestampMs = try gdotRequireUInt64(params["timestampMs"], field: "timestampMs")
        let sealedBytes = try gdotDecodeBase64(params["sealedBase64"], field: "sealedBase64")
        let ctx = NullContext()
        guard let localUuid = UUID(uuidString: try gdotRequireString(params["localUuid"], field: "localUuid")) else {
          throw NSError(domain: "GdotLibSignal", code: 26, userInfo: [NSLocalizedDescriptionKey: "Invalid localUuid"])
        }
        let localDeviceId = try gdotRequireUInt32(params["localDeviceId"], field: "localDeviceId")
        let result = try sealedSenderDecryptMessage(
          message: sealedBytes,
          trustRoot: trustRoot,
          timestamp: timestampMs,
          localE164: nil,
          localAci: Aci(fromUUID: localUuid),
          localDeviceId: localDeviceId,
          identityStore: store,
          sessionStore: store,
          preKeyStore: store,
          signedPreKeyStore: store,
          kyberPreKeyStore: store,
          context: ctx
        )
        var out: [String: Any] = [
          "plaintextBase64": Data(result.message).base64EncodedString(),
          "senderUuid": result.senderAci.serviceIdString,
          "senderDeviceId": Int(result.deviceId),
          "ciphertextMessageType": Int(result.messageType.rawValue),
          "mutations": store.mutationsMap(),
        ]
        if let e164 = result.senderE164 {
          out["senderE164"] = e164
        } else {
          out["senderE164"] = NSNull()
        }
        if let gid = result.groupId, !gid.isEmpty {
          out["groupIdBase64"] = Data(gid).base64EncodedString()
        } else {
          out["groupIdBase64"] = NSNull()
        }
        return out
      }
      #else
      throw gdotNotLinkedError("sealedSenderDecryptMessage")
      #endif
    }
  }
}
