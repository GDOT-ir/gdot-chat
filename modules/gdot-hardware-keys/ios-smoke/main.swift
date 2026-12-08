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
print("ALL OK")
