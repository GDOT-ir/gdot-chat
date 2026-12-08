import ExpoModulesCore
import Foundation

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
  }
}
