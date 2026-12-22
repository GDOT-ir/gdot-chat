import Foundation
import Security

func assertEq<T: Equatable>(_ actual: T, _ expected: T, _ label: String) {
  if actual != expected {
    fputs("FAIL: \(label): expected \(expected), got \(actual)\n", stderr)
    exit(1)
  }
}

func assertTrue(_ cond: Bool, _ label: String) {
  if !cond {
    fputs("FAIL: \(label)\n", stderr)
    exit(1)
  }
}

let args = CommandLine.arguments
guard args.count >= 7 else {
  fputs("Usage: main <caDer> <caPin> <caNotAfterMs> <leafDer> <leafPin> <leafNotAfterMs>\n", stderr)
  exit(2)
}

let caDer = try Data(contentsOf: URL(fileURLWithPath: args[1]))
let expectedCaPin = args[2]
let expectedCaNotAfterMs = Int64(args[3])!
let leafDer = try Data(contentsOf: URL(fileURLWithPath: args[4]))
let expectedLeafPin = args[5]
let expectedLeafNotAfterMs = Int64(args[6])!

// 1. CA certificate metadata + SPKI pin
let caMeta = PinTable.extractCertificateMetadata(fromX509Der: caDer)
assertEq(caMeta.pin, expectedCaPin, "CA SPKI pin matches openssl")
assertTrue(caMeta.isCa, "CA cert BasicConstraints isCa == true")
assertTrue(caMeta.subject.contains("CN=GDOT Test Root CA"), "CA subject contains CN (\(caMeta.subject))")
assertTrue(caMeta.subject.contains("O=GDOT"), "CA subject contains O (\(caMeta.subject))")
assertTrue(caMeta.issuer.contains("CN=GDOT Test Root CA"), "CA issuer matches self-signed CN (\(caMeta.issuer))")
assertEq(caMeta.notAfter, expectedCaNotAfterMs, "CA notAfter epoch ms matches openssl")

// 2. Leaf certificate metadata + SPKI pin
let leafMeta = PinTable.extractCertificateMetadata(fromX509Der: leafDer)
assertEq(leafMeta.pin, expectedLeafPin, "Leaf SPKI pin matches openssl")
assertEq(leafMeta.isCa, false, "Leaf cert BasicConstraints isCa == false")
assertTrue(leafMeta.subject.contains("CN=chat.gdot.test"), "Leaf subject contains CN (\(leafMeta.subject))")
assertTrue(leafMeta.issuer.contains("CN=GDOT Test Root CA"), "Leaf issuer contains CA CN (\(leafMeta.issuer))")
assertEq(leafMeta.notAfter, expectedLeafNotAfterMs, "Leaf notAfter epoch ms matches openssl")

// 3. SecCertificate path (mirrors ProbeSessionDelegate)
guard let caCert = SecCertificateCreateWithData(nil, caDer as CFData),
      let leafCert = SecCertificateCreateWithData(nil, leafDer as CFData) else {
  fputs("FAIL: SecCertificateCreateWithData returned nil\n", stderr)
  exit(1)
}
assertEq(PinTable.certificateMetadata(for: caCert), caMeta, "SecCertificate CA metadata matches DER parser")
assertEq(PinTable.certificateMetadata(for: leafCert), leafMeta, "SecCertificate Leaf metadata matches DER parser")

// 4. PinTable lookup, normalization, failure store, clear
let table = PinTable()
let entriesJson = """
[
  { "host": "CHAT.GDOT.TEST ", "port": 443, "pins": ["\(expectedLeafPin)"], "mode": "leaf" },
  { "host": "anchor.gdot.test", "port": 8443, "pins": ["\(expectedCaPin)"], "mode": "anchor" },
  { "host": "empty.gdot.test", "port": 443, "pins": [], "mode": "leaf" }
]
"""
try table.setPinsJson(entriesJson)
assertEq(table.count(), 3, "PinTable count")
assertEq(table.lookup(host: "chat.gdot.test", port: 443)?.mode, "leaf", "Normalized lookup leaf")
assertEq(table.lookup(host: "anchor.gdot.test", port: 8443)?.mode, "anchor", "Port-scoped lookup anchor")
assertTrue(table.lookup(host: "anchor.gdot.test", port: 443) == nil, "Different port not pinned")

table.recordFailure(NativePinFailure(host: "CHAT.GDOT.TEST", port: 443, reason: "pin_mismatch", chainPins: ["abc"], at: 12345))
let failureJson = table.lastFailureJson(host: "chat.gdot.test") ?? ""
assertTrue(failureJson.contains("\"pin_mismatch\""), "lastFailureJson includes reason")

// 5. Redirect guard
assertTrue(
  PinnedURLSessionDelegate.isAllowedRedirect(
    from: URL(string: "https://chat.gdot.test/a"),
    to: URL(string: "https://chat.gdot.test/b"),
    pinTable: table
  ),
  "Same-origin HTTPS redirect allowed"
)
assertEq(
  PinnedURLSessionDelegate.isAllowedRedirect(
    from: URL(string: "https://chat.gdot.test/a"),
    to: URL(string: "http://chat.gdot.test/b"),
    pinTable: table
  ),
  false,
  "Downgrade to HTTP redirect blocked"
)
assertEq(
  PinnedURLSessionDelegate.isAllowedRedirect(
    from: URL(string: "https://chat.gdot.test/a"),
    to: URL(string: "https://evil.example/b"),
    pinTable: table
  ),
  false,
  "Cross-host redirect from pinned host blocked"
)
assertTrue(
  PinnedURLSessionDelegate.isAllowedRedirect(
    from: URL(string: "https://unpinned.example/a"),
    to: URL(string: "https://other.example/b"),
    pinTable: table
  ),
  "Unpinned host redirect allowed"
)

// 6. Real SecTrust evaluation (fresh SecTrust per TLS handshake simulation)
func makeTrust(host: String = "chat.gdot.test") -> SecTrust {
  var t: SecTrust?
  let policy = SecPolicyCreateSSL(true, host as CFString)
  let status = SecTrustCreateWithCertificates([leafCert, caCert] as CFArray, policy, &t)
  assertEq(status, errSecSuccess, "SecTrustCreateWithCertificates succeeded")
  return t!
}

// Valid leaf pin
assertTrue(
  PinnedURLSessionDelegate.evaluateTrust(makeTrust(), host: "chat.gdot.test", port: 443, pinTable: table),
  "Valid leaf pin accepted by evaluateTrust"
)
// Empty pins -> fail closed (no_pins)
assertEq(
  PinnedURLSessionDelegate.evaluateTrust(makeTrust(), host: "empty.gdot.test", port: 443, pinTable: table),
  false,
  "Empty pins fail closed"
)
let emptyFailure = table.lastFailureJson(host: "empty.gdot.test") ?? ""
assertTrue(emptyFailure.contains("\"no_pins\""), "Empty pins recorded no_pins reason")
// Wrong pin -> fail closed (pin_mismatch)
try table.setPinsJson("[{\"host\":\"chat.gdot.test\",\"port\":443,\"pins\":[\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\"],\"mode\":\"leaf\"}]")
assertEq(
  PinnedURLSessionDelegate.evaluateTrust(makeTrust(), host: "chat.gdot.test", port: 443, pinTable: table),
  false,
  "Wrong leaf pin rejected"
)
let mismatchFailure = table.lastFailureJson(host: "chat.gdot.test") ?? ""
assertTrue(mismatchFailure.contains("\"pin_mismatch\""), "Wrong pin recorded pin_mismatch reason")
// Valid CA anchor pin
try table.setPinsJson("[{\"host\":\"chat.gdot.test\",\"port\":443,\"pins\":[\"\(expectedCaPin)\"],\"mode\":\"anchor\"}]")
assertTrue(
  PinnedURLSessionDelegate.evaluateTrust(makeTrust(), host: "chat.gdot.test", port: 443, pinTable: table),
  "Valid CA anchor pin accepted by evaluateTrust (failure: \(table.lastFailureJson(host: "chat.gdot.test") ?? "none"))"
)
// Hostname mismatch rejected even with valid CA anchor pin
try table.setPinsJson("[{\"host\":\"other.gdot.test\",\"port\":443,\"pins\":[\"\(expectedCaPin)\"],\"mode\":\"anchor\"}]")
assertEq(
  PinnedURLSessionDelegate.evaluateTrust(makeTrust(host: "other.gdot.test"), host: "other.gdot.test", port: 443, pinTable: table),
  false,
  "Hostname mismatch rejected even when CA anchor matches"
)

// 7. Malformed DER does not crash
let garbage = Data([0x30, 0x05, 0x01, 0x02])
let badMeta = PinTable.extractCertificateMetadata(fromX509Der: garbage, fallbackSubject: "fallback")
assertEq(badMeta.subject, "fallback", "Malformed DER returns fallback subject")
assertEq(badMeta.isCa, false, "Malformed DER returns isCa false")
assertEq(badMeta.notAfter, 0, "Malformed DER returns notAfter 0")

table.clear()
assertEq(table.count(), 0, "PinTable clear empties entries")

print("OK: gdot-tls-pinning ios-smoke passed all assertions")
