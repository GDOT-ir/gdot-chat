import Darwin
import ExpoModulesCore
import Foundation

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

/// Expo bridge for `HardwareKeyStore` (all bytes as base64).
public class GdotHardwareKeysModule: Module {
  private lazy var store = HardwareKeyStore(storage: KeychainBlobStorage())

  private func bytes(_ b64: String) throws -> Data {
    guard let d = Data(base64Encoded: b64) else { throw Exception(name: "InvalidParams", description: "not base64") }
    return d
  }

  private func run<T>(_ fn: () throws -> T) throws -> T {
    do { return try fn() } catch let e as HardwareKeyError {
      // The code is repeated in the message so JS can recognise it (e.g. "KeyInvalidated").
      throw Exception(name: e.code, description: "\(e.code): \(e.message)")
    }
  }

  public func definition() -> ModuleDefinition {
    Name("GdotHardwareKeys")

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

    // iOS cannot block screenshots; the recovery-code screen shows a warning instead.
    AsyncFunction("setScreenCaptureBlocked") { (_: Bool) in }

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
  }
}
