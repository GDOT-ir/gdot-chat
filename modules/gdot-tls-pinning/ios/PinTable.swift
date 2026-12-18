import CryptoKit
import Foundation
import Security

/// Thread-safe pin table and failure store for iOS.
/// NOTE: Built and wired cleanly, but unverified on physical iOS hardware (no iPhone available).
struct NativePinEntry: Codable {
  let host: String
  let port: Int
  let pins: [String]
  let mode: String // "anchor" | "leaf"
}

struct NativePinFailure: Codable {
  let host: String
  let port: Int
  let reason: String // "pin_mismatch" | "chain_invalid" | "no_pins" | "hostname"
  let chainPins: [String]
  let at: Int64
}

final class PinTable {
  static let shared = PinTable()

  private let lock = NSLock()
  private var entries: [String: NativePinEntry] = [:]
  private var failures: [String: NativePinFailure] = [:]

  private func key(_ host: String, _ port: Int) -> String {
    let p = (port > 0 && port <= 65535) ? port : 443
    return "\(host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(p)"
  }

  func setPinsJson(_ json: String) throws {
    guard let data = json.data(using: .utf8) else { return }
    let list = try JSONDecoder().decode([NativePinEntry].self, from: data)
    var next: [String: NativePinEntry] = [:]
    for e in list {
      let h = e.host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if h.isEmpty { continue }
      let p = (e.port > 0 && e.port <= 65535) ? e.port : 443
      next[key(h, p)] = NativePinEntry(host: h, port: p, pins: e.pins, mode: e.mode == "leaf" ? "leaf" : "anchor")
    }
    lock.lock()
    entries = next
    lock.unlock()
  }

  func clear() {
    lock.lock()
    entries.removeAll()
    failures.removeAll()
    lock.unlock()
  }

  func count() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return entries.count
  }

  func lookup(host: String, port: Int) -> NativePinEntry? {
    lock.lock()
    defer { lock.unlock() }
    return entries[key(host, port)]
  }

  func recordFailure(_ failure: NativePinFailure) {
    lock.lock()
    failures[failure.host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] = failure
    lock.unlock()
  }

  func lastFailureJson(host: String) -> String? {
    lock.lock()
    let f = failures[host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    lock.unlock()
    guard let failure = f, let data = try? JSONEncoder().encode(failure) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// Extracts DER SubjectPublicKeyInfo directly from an X.509 certificate and returns base64(SHA-256(SPKI)).
  static func spkiPin(for cert: SecCertificate) -> String? {
    let der = SecCertificateCopyData(cert) as Data
    guard let spki = extractSpkiFromX509Der(der) else { return nil }
    let digest = SHA256.hash(data: spki)
    return Data(digest).base64EncodedString()
  }

  /// Minimal ASN.1 DER walker: Certificate SEQUENCE -> TBSCertificate SEQUENCE ->
  /// [0] version (optional), serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo.
  private static func extractSpkiFromX509Der(_ der: Data) -> Data? {
    func readTlv(_ data: Data, at offset: Int) -> (tag: UInt8, headerLen: Int, contentLen: Int, next: Int)? {
      guard offset + 2 <= data.count else { return nil }
      let tag = data[offset]
      let lenByte = data[offset + 1]
      var len = 0
      var headerLen = 2
      if (lenByte & 0x80) == 0 {
        len = Int(lenByte)
      } else {
        let numBytes = Int(lenByte & 0x7F)
        guard numBytes > 0 && numBytes <= 4 && offset + 2 + numBytes <= data.count else { return nil }
        for i in 0..<numBytes {
          len = (len << 8) | Int(data[offset + 2 + i])
        }
        headerLen = 2 + numBytes
      }
      let next = offset + headerLen + len
      guard next <= data.count else { return nil }
      return (tag, headerLen, len, next)
    }

    // Outer Certificate SEQUENCE
    guard let certSeq = readTlv(der, at: 0), certSeq.tag == 0x30 else { return nil }
    // TBSCertificate SEQUENCE
    let tbsStart = certSeq.headerLen
    guard let tbsSeq = readTlv(der, at: tbsStart), tbsSeq.tag == 0x30 else { return nil }
    var cursor = tbsStart + tbsSeq.headerLen
    let tbsEnd = tbsSeq.next

    // Optional [0] EXPLICIT version
    if cursor < tbsEnd, let first = readTlv(der, at: cursor), first.tag == 0xA0 {
      cursor = first.next
    }
    // Skip: serialNumber, signature, issuer, validity, subject (5 elements)
    for _ in 0..<5 {
      guard cursor < tbsEnd, let elem = readTlv(der, at: cursor) else { return nil }
      cursor = elem.next
    }
    // Next element is SubjectPublicKeyInfo SEQUENCE
    guard cursor < tbsEnd, let spki = readTlv(der, at: cursor), spki.tag == 0x30 else { return nil }
    return der.subdata(in: cursor..<spki.next)
  }
}
