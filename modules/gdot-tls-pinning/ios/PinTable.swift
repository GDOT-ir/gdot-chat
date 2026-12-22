import CryptoKit
import Foundation
import Security

/// Thread-safe pin table, failure store, and ASN.1 DER X.509 parser for iOS.
public struct NativePinEntry: Codable, Equatable {
  public let host: String
  public let port: Int
  public let pins: [String]
  public let mode: String // "anchor" | "leaf"

  public init(host: String, port: Int, pins: [String], mode: String) {
    self.host = host
    self.port = port
    self.pins = pins
    self.mode = mode
  }
}

public struct NativePinFailure: Codable, Equatable {
  public let host: String
  public let port: Int
  public let reason: String // "pin_mismatch" | "chain_invalid" | "no_pins" | "hostname"
  public let chainPins: [String]
  public let at: Int64

  public init(host: String, port: Int, reason: String, chainPins: [String], at: Int64) {
    self.host = host
    self.port = port
    self.reason = reason
    self.chainPins = chainPins
    self.at = at
  }
}

public struct NativeProbeCertMetadata: Equatable {
  public let pin: String
  public let subject: String
  public let issuer: String
  public let isCa: Bool
  public let notAfter: Int64

  public init(pin: String, subject: String, issuer: String, isCa: Bool, notAfter: Int64) {
    self.pin = pin
    self.subject = subject
    self.issuer = issuer
    self.isCa = isCa
    self.notAfter = notAfter
  }
}

public final class PinTable {
  public static let shared = PinTable()

  private let lock = NSLock()
  private var entries: [String: NativePinEntry] = [:]
  private var failures: [String: NativePinFailure] = [:]

  public init() {}

  private func key(_ host: String, _ port: Int) -> String {
    let p = (port > 0 && port <= 65535) ? port : 443
    return "\(host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(p)"
  }

  public func setPinsJson(_ json: String) throws {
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

  public func clear() {
    lock.lock()
    entries.removeAll()
    failures.removeAll()
    lock.unlock()
  }

  public func count() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return entries.count
  }

  public func lookup(host: String, port: Int) -> NativePinEntry? {
    lock.lock()
    defer { lock.unlock() }
    return entries[key(host, port)]
  }

  public func recordFailure(_ failure: NativePinFailure) {
    lock.lock()
    failures[failure.host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] = failure
    lock.unlock()
  }

  public func lastFailureJson(host: String) -> String? {
    lock.lock()
    let f = failures[host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    lock.unlock()
    guard let failure = f, let data = try? JSONEncoder().encode(failure) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// Extracts DER SubjectPublicKeyInfo directly from an X.509 certificate and returns base64(SHA-256(SPKI)).
  public static func spkiPin(for cert: SecCertificate) -> String? {
    let der = SecCertificateCopyData(cert) as Data
    return spkiPin(fromX509Der: der)
  }

  public static func spkiPin(fromX509Der der: Data) -> String? {
    guard let spki = extractSpkiFromX509Der(der) else { return nil }
    let digest = SHA256.hash(data: spki)
    return Data(digest).base64EncodedString()
  }

  /// Extracts SPKI pin, RFC 4514 subject/issuer DNs, BasicConstraints CA flag, and notAfter (epoch ms).
  public static func certificateMetadata(for cert: SecCertificate) -> NativeProbeCertMetadata {
    let der = SecCertificateCopyData(cert) as Data
    let fallbackSubject = (SecCertificateCopySubjectSummary(cert) as String?) ?? ""
    return extractCertificateMetadata(fromX509Der: der, fallbackSubject: fallbackSubject)
  }

  public static func extractCertificateMetadata(fromX509Der der: Data, fallbackSubject: String = "") -> NativeProbeCertMetadata {
    let pin = spkiPin(fromX509Der: der) ?? ""
    guard let certSeq = readTlv(der, at: 0), certSeq.tag == 0x30 else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: "", isCa: false, notAfter: 0)
    }
    let tbsStart = certSeq.contentStart
    guard let tbsSeq = readTlv(der, at: tbsStart), tbsSeq.tag == 0x30 else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: "", isCa: false, notAfter: 0)
    }

    var cursor = tbsSeq.contentStart
    let tbsEnd = tbsSeq.next

    // Optional [0] EXPLICIT version
    if cursor < tbsEnd, let first = readTlv(der, at: cursor), first.tag == 0xA0 {
      cursor = first.next
    }
    // Skip serialNumber
    guard cursor < tbsEnd, let serial = readTlv(der, at: cursor) else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: "", isCa: false, notAfter: 0)
    }
    cursor = serial.next
    // Skip signature AlgorithmIdentifier
    guard cursor < tbsEnd, let sigAlg = readTlv(der, at: cursor) else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: "", isCa: false, notAfter: 0)
    }
    cursor = sigAlg.next

    // issuer Name SEQUENCE
    guard cursor < tbsEnd, let issuerTlv = readTlv(der, at: cursor), issuerTlv.tag == 0x30 else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: "", isCa: false, notAfter: 0)
    }
    let issuer = parseDistinguishedName(der, tlv: issuerTlv)
    cursor = issuerTlv.next

    // validity SEQUENCE (notBefore, notAfter)
    guard cursor < tbsEnd, let validityTlv = readTlv(der, at: cursor), validityTlv.tag == 0x30 else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: issuer, isCa: false, notAfter: 0)
    }
    let notAfter = parseNotAfterEpochMs(der, validityTlv: validityTlv)
    cursor = validityTlv.next

    // subject Name SEQUENCE
    guard cursor < tbsEnd, let subjectTlv = readTlv(der, at: cursor), subjectTlv.tag == 0x30 else {
      return NativeProbeCertMetadata(pin: pin, subject: fallbackSubject, issuer: issuer, isCa: false, notAfter: notAfter)
    }
    let parsedSubject = parseDistinguishedName(der, tlv: subjectTlv)
    let subject = parsedSubject.isEmpty ? fallbackSubject : parsedSubject
    cursor = subjectTlv.next

    // subjectPublicKeyInfo SEQUENCE
    guard cursor < tbsEnd, let spkiTlv = readTlv(der, at: cursor), spkiTlv.tag == 0x30 else {
      return NativeProbeCertMetadata(pin: pin, subject: subject, issuer: issuer, isCa: false, notAfter: notAfter)
    }
    cursor = spkiTlv.next

    // Scan remaining optional fields for [3] EXPLICIT extensions
    var isCa = false
    while cursor < tbsEnd, let elem = readTlv(der, at: cursor) {
      if elem.tag == 0xA3 {
        isCa = parseBasicConstraintsIsCa(der, extensionsWrapper: elem)
        break
      }
      cursor = elem.next
    }

    return NativeProbeCertMetadata(pin: pin, subject: subject, issuer: issuer, isCa: isCa, notAfter: notAfter)
  }

  /// Minimal ASN.1 DER walker: Certificate SEQUENCE -> TBSCertificate SEQUENCE ->
  /// [0] version (optional), serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo.
  public static func extractSpkiFromX509Der(_ der: Data) -> Data? {
    guard let certSeq = readTlv(der, at: 0), certSeq.tag == 0x30 else { return nil }
    let tbsStart = certSeq.contentStart
    guard let tbsSeq = readTlv(der, at: tbsStart), tbsSeq.tag == 0x30 else { return nil }
    var cursor = tbsSeq.contentStart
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
    return slice(der, start: cursor, end: spki.next)
  }

  // MARK: - ASN.1 DER helpers

  private struct DerTlv {
    let tag: UInt8
    let start: Int
    let contentStart: Int
    let contentLen: Int
    let next: Int
  }

  private static func readTlv(_ data: Data, at offset: Int) -> DerTlv? {
    let base = data.startIndex
    guard offset >= 0, offset + 2 <= data.count else { return nil }
    let tag = data[base + offset]
    let lenByte = data[base + offset + 1]
    var len = 0
    var headerLen = 2
    if (lenByte & 0x80) == 0 {
      len = Int(lenByte)
    } else {
      let numBytes = Int(lenByte & 0x7F)
      guard numBytes > 0 && numBytes <= 4 && offset + 2 + numBytes <= data.count else { return nil }
      for i in 0..<numBytes {
        len = (len << 8) | Int(data[base + offset + 2 + i])
      }
      headerLen = 2 + numBytes
    }
    let contentStart = offset + headerLen
    let next = contentStart + len
    guard len >= 0, next <= data.count else { return nil }
    return DerTlv(tag: tag, start: offset, contentStart: contentStart, contentLen: len, next: next)
  }

  private static func slice(_ data: Data, start: Int, end: Int) -> Data {
    let base = data.startIndex
    return data.subdata(in: (base + start)..<(base + end))
  }

  private static func decodeOid(_ bytes: Data) -> String {
    guard !bytes.isEmpty else { return "" }
    let arr = [UInt8](bytes)
    let first = Int(arr[0])
    var components: [UInt64] = []
    if first < 40 {
      components.append(0)
      components.append(UInt64(first))
    } else if first < 80 {
      components.append(1)
      components.append(UInt64(first - 40))
    } else {
      components.append(2)
      components.append(UInt64(first - 80))
    }
    var i = 1
    while i < arr.count {
      var val: UInt64 = 0
      var overflow = false
      while i < arr.count {
        let b = arr[i]
        i += 1
        if val > (UInt64.max >> 7) {
          overflow = true
          break
        }
        val = (val << 7) | UInt64(b & 0x7F)
        if (b & 0x80) == 0 {
          break
        }
      }
      if overflow { return "" }
      components.append(val)
    }
    return components.map(String.init).joined(separator: ".")
  }

  private static func rdnAttributeName(for oid: String) -> String {
    switch oid {
    case "2.5.4.3": return "CN"
    case "2.5.4.6": return "C"
    case "2.5.4.7": return "L"
    case "2.5.4.8": return "ST"
    case "2.5.4.9": return "STREET"
    case "2.5.4.10": return "O"
    case "2.5.4.11": return "OU"
    case "0.9.2342.19200300.100.1.25": return "DC"
    case "1.2.840.113549.1.9.1": return "E"
    default: return oid
    }
  }

  private static func decodeAsn1String(_ data: Data, tlv: DerTlv) -> String {
    let raw = slice(data, start: tlv.contentStart, end: tlv.next)
    switch tlv.tag {
    case 0x1E: // BMPString (UTF-16BE)
      return String(data: raw, encoding: .utf16BigEndian) ?? ""
    case 0x1C: // UniversalString (UTF-32BE)
      return String(data: raw, encoding: .utf32BigEndian) ?? ""
    default: // UTF8String, PrintableString, IA5String, TeletexString
      return String(data: raw, encoding: .utf8) ?? String(data: raw, encoding: .isoLatin1) ?? ""
    }
  }

  private static func parseDistinguishedName(_ data: Data, tlv: DerTlv) -> String {
    var rdns: [String] = []
    var cursor = tlv.contentStart
    while cursor < tlv.next, let rdnSet = readTlv(data, at: cursor), rdnSet.tag == 0x31 {
      var attrCursor = rdnSet.contentStart
      var parts: [String] = []
      while attrCursor < rdnSet.next, let atvSeq = readTlv(data, at: attrCursor), atvSeq.tag == 0x30 {
        if let oidTlv = readTlv(data, at: atvSeq.contentStart), oidTlv.tag == 0x06,
           oidTlv.next < atvSeq.next,
           let valTlv = readTlv(data, at: oidTlv.next) {
          let oid = decodeOid(slice(data, start: oidTlv.contentStart, end: oidTlv.next))
          let name = rdnAttributeName(for: oid)
          let val = decodeAsn1String(data, tlv: valTlv)
          if !name.isEmpty {
            parts.append("\(name)=\(escapeRdnValue(val))")
          }
        }
        attrCursor = atvSeq.next
      }
      if !parts.isEmpty {
        rdns.append(parts.joined(separator: "+"))
      }
      cursor = rdnSet.next
    }
    // RFC 4514 reverses order relative to DER encoding (matches Android X500Principal.name).
    return rdns.reversed().joined(separator: ",")
  }

  private static func escapeRdnValue(_ value: String) -> String {
    var out = ""
    for ch in value {
      if ch == "," || ch == "+" || ch == "\"" || ch == "\\" || ch == "<" || ch == ">" || ch == ";" {
        out.append("\\")
      }
      out.append(ch)
    }
    return out
  }

  private static func parseNotAfterEpochMs(_ data: Data, validityTlv: DerTlv) -> Int64 {
    guard let notBefore = readTlv(data, at: validityTlv.contentStart),
          notBefore.next < validityTlv.next,
          let notAfter = readTlv(data, at: notBefore.next) else {
      return 0
    }
    let raw = slice(data, start: notAfter.contentStart, end: notAfter.next)
    guard let str = String(data: raw, encoding: .ascii) else { return 0 }
    if notAfter.tag == 0x17 {
      return parseAsn1Time(str, isGeneralized: false)
    } else if notAfter.tag == 0x18 {
      return parseAsn1Time(str, isGeneralized: true)
    }
    return 0
  }

  private static func parseAsn1Time(_ text: String, isGeneralized: Bool) -> Int64 {
    let chars = Array(text)
    let minLen = isGeneralized ? 15 : 13
    guard chars.count >= minLen, chars[minLen - 1] == "Z" else { return 0 }

    func digits(_ range: Range<Int>) -> Int? {
      let s = String(chars[range])
      guard s.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
      return Int(s)
    }

    let offset: Int
    let year: Int
    if isGeneralized {
      guard let y = digits(0..<4) else { return 0 }
      year = y
      offset = 4
    } else {
      guard let yy = digits(0..<2) else { return 0 }
      // RFC 5280 section 4.1.2.5.1 pivot
      year = yy >= 50 ? (1900 + yy) : (2000 + yy)
      offset = 2
    }

    guard let month = digits(offset..<(offset + 2)),
          let day = digits((offset + 2)..<(offset + 4)),
          let hour = digits((offset + 4)..<(offset + 6)),
          let minute = digits((offset + 6)..<(offset + 8)),
          let second = digits((offset + 8)..<(offset + 10)) else {
      return 0
    }

    var comps = DateComponents()
    comps.calendar = Calendar(identifier: .gregorian)
    comps.timeZone = TimeZone(secondsFromGMT: 0)
    comps.year = year
    comps.month = month
    comps.day = day
    comps.hour = hour
    comps.minute = minute
    comps.second = second
    guard let date = comps.date else { return 0 }
    return Int64((date.timeIntervalSince1970 * 1000.0).rounded())
  }

  private static func parseBasicConstraintsIsCa(_ data: Data, extensionsWrapper: DerTlv) -> Bool {
    // [3] EXPLICIT -> SEQUENCE OF Extension
    guard let extSeq = readTlv(data, at: extensionsWrapper.contentStart), extSeq.tag == 0x30 else {
      return false
    }
    var cursor = extSeq.contentStart
    while cursor < extSeq.next, let ext = readTlv(data, at: cursor), ext.tag == 0x30 {
      var field = ext.contentStart
      guard let oidTlv = readTlv(data, at: field), oidTlv.tag == 0x06 else {
        cursor = ext.next
        continue
      }
      let oidBytes = slice(data, start: oidTlv.contentStart, end: oidTlv.next)
      // OID 2.5.29.19 (BasicConstraints) == [0x55, 0x1D, 0x13]
      if oidBytes == Data([0x55, 0x1D, 0x13]) {
        field = oidTlv.next
        if field < ext.next, let maybeBool = readTlv(data, at: field), maybeBool.tag == 0x01 {
          field = maybeBool.next
        }
        guard field < ext.next, let octet = readTlv(data, at: field), octet.tag == 0x04 else {
          return false
        }
        guard let bcSeq = readTlv(data, at: octet.contentStart), bcSeq.tag == 0x30 else {
          return false
        }
        // Optional BOOLEAN cA DEFAULT FALSE
        if bcSeq.contentStart < bcSeq.next,
           let caTlv = readTlv(data, at: bcSeq.contentStart),
           caTlv.tag == 0x01,
           caTlv.contentLen == 1 {
          return data[data.startIndex + caTlv.contentStart] != 0x00
        }
        return false
      }
      cursor = ext.next
    }
    return false
  }
}
