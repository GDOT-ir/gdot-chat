import ExpoModulesCore
import Foundation
#if canImport(LibSignalClient)
import LibSignalClient
#endif

/// GDOT-chat native libsignal Expo module for iOS.
/// Note: iOS compilation requires Xcode + LibSignalClient 0.109.3 XCFramework (not installed on current dev Mac).
public final class GdotLibSignalModule: Module {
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
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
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
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    AsyncFunction("xeddsaSign") { (privateKeyBase64: String, messageBase64: String) throws -> String in
      #if canImport(LibSignalClient)
      let priv = try PrivateKey(Data(base64Encoded: privateKeyBase64)!)
      let sig = priv.generateSignature(message: Data(base64Encoded: messageBase64)!)
      return Data(sig).base64EncodedString()
      #else
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    AsyncFunction("xeddsaVerify") { (publicKeyBase64: String, messageBase64: String, signatureBase64: String) throws -> Bool in
      #if canImport(LibSignalClient)
      let pub = try PublicKey(Data(base64Encoded: publicKeyBase64)!)
      return try pub.verifySignature(
        message: Data(base64Encoded: messageBase64)!,
        signature: Data(base64Encoded: signatureBase64)!
      )
      #else
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    AsyncFunction("generateSafetyNumber") { (params: [String: Any]) throws -> [String: String] in
      #if canImport(LibSignalClient)
      let iterations = params["iterations"] as! UInt32
      let version = params["version"] as! UInt32
      let localId = Data(base64Encoded: params["localIdentifierBase64"] as! String)!
      let localKey = try IdentityKey(bytes: Data(base64Encoded: params["localIdentityKeyBase64"] as! String)!)
      let remoteId = Data(base64Encoded: params["remoteIdentifierBase64"] as! String)!
      let remoteKey = try IdentityKey(bytes: Data(base64Encoded: params["remoteIdentityKeyBase64"] as! String)!)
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
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    AsyncFunction("createPreKeyRecord") { (keyId: Int, publicKeyBase64: String, privateKeyBase64: String) throws -> String in
      #if canImport(LibSignalClient)
      let pub = try PublicKey(Data(base64Encoded: publicKeyBase64)!)
      let priv = try PrivateKey(Data(base64Encoded: privateKeyBase64)!)
      let rec = try PreKeyRecord(id: UInt32(keyId), publicKey: pub, privateKey: priv)
      return Data(rec.serialize()).base64EncodedString()
      #else
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    AsyncFunction("createSignedPreKeyRecord") { (keyId: Int, timestamp: Double, publicKeyBase64: String, privateKeyBase64: String, signatureBase64: String) throws -> String in
      #if canImport(LibSignalClient)
      let pub = try PublicKey(Data(base64Encoded: publicKeyBase64)!)
      let priv = try PrivateKey(Data(base64Encoded: privateKeyBase64)!)
      let sig = Data(base64Encoded: signatureBase64)!
      let rec = try SignedPreKeyRecord(id: UInt32(keyId), timestamp: UInt64(timestamp), publicKey: pub, privateKey: priv, signature: sig)
      return Data(rec.serialize()).base64EncodedString()
      #else
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    AsyncFunction("createKyberPreKeyRecord") { (keyId: Int, timestamp: Double, identityPrivateKeyBase64: String) throws -> [String: String] in
      #if canImport(LibSignalClient)
      let kemPair = KEMKeyPair.generate()
      let idPriv = try PrivateKey(Data(base64Encoded: identityPrivateKeyBase64)!)
      let pubBytes = Data(kemPair.publicKey.serialize())
      let sig = Data(idPriv.generateSignature(message: pubBytes))
      let rec = try KyberPreKeyRecord(id: UInt32(keyId), timestamp: UInt64(timestamp), keyPair: kemPair, signature: sig)
      return [
        "recordBase64": Data(rec.serialize()).base64EncodedString(),
        "publicKeyBase64": pubBytes.base64EncodedString(),
        "signatureBase64": sig.base64EncodedString(),
      ]
      #else
      throw NSError(domain: "GdotLibSignal", code: 1, userInfo: [NSLocalizedDescriptionKey: "LibSignalClient not linked"])
      #endif
    }

    // Session, Group Sender Key, and Sealed Sender Swift bindings mirror GdotLibSignalModule.kt
    // and will be compiled & tested when an Xcode / macOS iOS build host is available.
    for methodName in [
      "processPreKeyBundle",
      "signalEncrypt",
      "signalDecrypt",
      "signalDecryptPreKey",
      "createSenderKeyDistributionMessage",
      "processSenderKeyDistributionMessage",
      "groupEncrypt",
      "groupDecrypt",
      "validateSenderCertificate",
      "sealedSenderEncryptMessage",
      "sealedSenderEncrypt",
      "sealedSenderMultiRecipientEncrypt",
      "sealedSenderDecryptMessage",
    ] {
      AsyncFunction(methodName) { (_: [String: Any]) throws -> [String: Any] in
        throw NSError(
          domain: "GdotLibSignal",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "iOS LibSignalClient native method requires Xcode build with LibSignalClient 0.109.3 XCFramework"]
        )
      }
    }
  }
}
