// macOS smoke test of HardwareKeyStore (real Secure Enclave on Apple-silicon Macs, in-memory
// handle storage so nothing is written to the keychain). Run: modules/gdot-hardware-keys/ios-smoke/run.sh
import CryptoKit
import Foundation

final class MemoryStorage: KeyBlobStorage {
  var m: [String: Data] = [:]
  func read(_ a: String) throws -> Data? { m[a] }
  func write(_ a: String, _ d: Data) throws { m[a] = d }
  func delete(_ a: String) throws { m[a] = nil }
}

func check(_ c: Bool, _ what: String) { if !c { print("FAIL: \(what)"); exit(1) } else { print("ok   \(what)") } }

for useSE in [true, false] {
  let st = MemoryStorage()
  let s = HardwareKeyStore(storage: st, useSecureEnclave: useSE)
  let tag = useSE ? "[\(s.bestAvailableLevel)]" : "[SOFTWARE]"
  let (pub, level) = try s.generateSigningKey("dsk")
  check(pub.count == 65 && pub.first == 0x04, "\(tag) public key is 65-byte uncompressed (level \(level))")
  let msg = Data("gdot smoke".utf8)
  let sig = try s.sign("dsk", msg)
  check(sig.count == 64, "\(tag) signature is 64-byte r||s")
  let vk = try P256.Signing.PublicKey(x963Representation: pub)
  check(vk.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: sig), for: msg), "\(tag) signature verifies with CryptoKit")
  let hex = { (d: Data) in d.map { String(format: "%02x", $0) }.joined() }
  print("VECTOR \(level) \(hex(pub)) \(hex(msg)) \(hex(sig))")
  check(try s.signingPublicKey("dsk") == pub, "\(tag) public key readable again")
  do { _ = try s.generateSigningKey("dsk"); check(false, "\(tag) duplicate alias refused") } catch { check(true, "\(tag) duplicate alias refused") }
  _ = try s.generateWrapKey("wrap")
  let secret = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
  let aad = Data("gdot/idkey/v1".utf8)
  let blob = try s.wrap("wrap", secret, aad: aad)
  check(blob.count == 1 + 65 + 12 + 32 + 16, "\(tag) wrapped blob layout")
  check(try s.unwrap("wrap", blob, aad: aad) == secret, "\(tag) unwrap round-trips")
  do { _ = try s.unwrap("wrap", blob, aad: Data("other".utf8)); check(false, "\(tag) wrong aad rejected") } catch { check(true, "\(tag) wrong aad rejected") }
  var tampered = blob; tampered[tampered.count - 1] ^= 1
  do { _ = try s.unwrap("wrap", tampered, aad: aad); check(false, "\(tag) tampered blob rejected") } catch { check(true, "\(tag) tampered blob rejected") }
  try s.deleteKey("wrap")
  do { _ = try s.unwrap("wrap", blob, aad: aad); check(false, "\(tag) deleted key cannot unwrap") } catch { check(true, "\(tag) deleted key cannot unwrap") }
  check(try s.hasKey("wrap") == false && s.securityLevel("dsk") == level, "\(tag) hasKey/securityLevel")
  if level == "SE" {
    // An SE key handle that no longer restores (passcode removed / SE reset) → "KeyInvalidated".
    var obj = try JSONSerialization.jsonObject(with: st.m["dsk"]!) as! [String: Any]
    var raw = Data(base64Encoded: obj["data"] as! String)!
    raw[raw.count / 2] ^= 0xff
    obj["data"] = raw.base64EncodedString()
    st.m["dsk"] = try JSONSerialization.data(withJSONObject: obj)
    do { _ = try s.sign("dsk", msg); check(false, "\(tag) invalidated SE key reports KeyInvalidated") } catch let e as HardwareKeyError {
      check(e.code == "KeyInvalidated", "\(tag) invalidated SE key reports KeyInvalidated")
    }
  }
}
// C Argon2id and the vault that uses it.
let toHex = { (d: Data) in d.map { String(format: "%02x", $0) }.joined() }
let rfc = CArgon2id.derive(password: Data(repeating: 1, count: 32), salt: Data(repeating: 2, count: 16), memoryKiB: 32, passes: 3, parallelism: 4, dkLen: 32, secret: Data(repeating: 3, count: 8), associatedData: Data(repeating: 4, count: 12))
check(toHex(rfc) == "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659", "C Argon2id matches RFC 9106")
let pin = Data("12345678".utf8)
let pinSalt = Data((1...16).map { UInt8($0) })
check(CArgon2id.derive(password: pin, salt: pinSalt, memoryKiB: 1100, passes: 2, parallelism: 2, dkLen: 100)
  == NativeArgon2id.derive(password: pin, salt: pinSalt, memoryKiB: 1100, passes: 2, parallelism: 2, dkLen: 100), "C Argon2id matches Swift Argon2id")
check(toHex(CArgon2id.derive(password: pin, salt: pinSalt, memoryKiB: 32768, passes: 3, parallelism: 1, dkLen: 32))
  == "6cd7bfc66724328e03d8dd61060d34c9473e96889cad9070666ff956266d560b", "C Argon2id 32 MiB vector")
check(toHex(CArgon2id.derive(password: pin, salt: pinSalt, memoryKiB: 65536, passes: 3, parallelism: 1, dkLen: 32))
  == "ee67d88afb25ce546f2a0b39b9c508c6fdc7be85ef5b438627cf018e70e12b63", "C Argon2id 64 MiB vector")

final class FakeWrap: NativeWrapProvider {
  var bestAvailableLevel: String { "SE" }
  func ensureWrapKeyWithSelfTest(_ alias: String) throws -> String { "SE" }
  func wrap(_ alias: String, _ plaintext: Data, aad: Data) throws -> Data { plaintext }
  func unwrap(_ alias: String, _ blob: Data, aad: Data) throws -> Data { blob }
  func hasKey(_ alias: String) throws -> Bool { true }
}
guard case let .ok(handle, envJson?, _, _, _, _) = GdotNativeKeyVault.sealNewEnvelope(provider: FakeWrap(), pinBytes: pin, clockMs: { 0 }) else {
  print("FAIL: vault seal"); exit(1)
}
check(envJson.contains("65536"), "vault seals with 64 MiB Argon2id")
let defKey = String(decoding: GdotNativeKeyVault.deriveProfileDbKey(handle)! as Data, as: UTF8.self)
let profKey = String(decoding: GdotNativeKeyVault.deriveProfileDbKey(handle, profileId: "0123456789abcdef0123456789abcdef")! as Data, as: UTF8.self)
let rawKeyPattern = "^x'[0-9a-f]{64}'$"
check(defKey.range(of: rawKeyPattern, options: .regularExpression) != nil, "default DB key is a raw SQLCipher key")
check(profKey.range(of: rawKeyPattern, options: .regularExpression) != nil && profKey != defKey, "profile DB key is a distinct raw SQLCipher key")
guard case let .ok(handle2, _, _, _, _, _) = GdotNativeKeyVault.unlockWithPin(provider: FakeWrap(), pinBytes: pin, envelopeJson: envJson, duressJson: nil) else {
  print("FAIL: vault unlock"); exit(1)
}
check(String(decoding: GdotNativeKeyVault.deriveProfileDbKey(handle2)! as Data, as: UTF8.self) == defKey, "vault unlock returns the same DB key")
GdotNativeKeyVault.clearAllVaults()
print("ALL OK")
