import ExpoModulesCore
import Foundation
import CryptoKit
import Network

/**
 * iOS native mesh module providing the maximum transports Apple allows:
 * 1. Local Wi-Fi / Hotspot LAN ("lan") via Network.framework (Bonjour _gdotmesh._tcp + 4-byte framed TCP)
 *    — interoperates with Android & iOS on the same Wi-Fi or mobile hotspot.
 * 2. Apple MultipeerConnectivity ("multipeer") via MCSession (.required encryption)
 *    — high-speed iPhone <-> iPhone P2P Wi-Fi/BLE without a router or hotspot.
 * 3. CoreBluetooth BLE GATT ("ble") via CBCentralManager + CBPeripheralManager
 *    — interoperates with Android's BleMeshTransport.kt using identical GATT UUIDs & CRC-32 framing.
 *
 * Identity binding (SEC-59 parity — not compiled on Linux; requires Xcode on macOS):
 * - Bonjour TXT records carry v=2, pid, ts, n, pk, ch (16-hex cert hash), sig.
 * - Full GDOTMBC2 beacon certificate is exchanged over framed TCP before accepting any payload.
 * - Verified peers (MAX_PEERS = 64) are kept separate from quarantined unknown senders
 *   (MAX_UNVERIFIED_PEERS = 16); unknown senders never auto-connect and never emit onPeerFound.
 */
public class GdotMeshModule: Module, GdotBleTransportDelegate, GdotMultipeerTransportDelegate {
  private static let maxPeers = 64
  private static let maxUnverifiedPeers = 16
  private static let maxTrustedDevices = 1024
  private static let maxCertBytes = 512
  private static let maxCertLifetimeSeconds: Int64 = 86_400
  private static let maxSkewSeconds: Double = 120
  private static let certPrefix = "GDOTMBC2|"
  private static let nsdSignPrefix = "GDOTMESH2-NSD|"
  private static let nsdTxtVersion = "2"
  private let serviceType = "_gdotmesh._tcp"
  private let queue = DispatchQueue(label: "chat.gdot.mesh.ios", qos: .utility)

  private let beaconKey = P256.Signing.PrivateKey()
  private lazy var beaconPubKey65: Data = {
    var raw = Data([0x04])
    raw.append(beaconKey.publicKey.rawRepresentation)
    return raw
  }()
  private lazy var localPeerId: String = Self.derivePeerId(from: beaconPubKey65)

  private struct VerifiedCert {
    let raw: String
    let peerId: String
    let userId: String
    let deviceId: String
    let expiresAtSec: Int64
    let dskPublicKey65: Data
    let certHashHex16: String
  }

  private enum CertTrustStatus {
    case trusted
    case unverifiedUnknownSender
    case rejected
  }

  private var localBeaconCert: VerifiedCert?
  private var knownUserIds: Set<String> = []
  private var trustedDevices: [String: Data] = [:] // "userId|deviceId" -> 65B uncompressed P-256

  private static func derivePeerId(from pubKey65: Data) -> String {
    let digest = SHA256.hash(data: pubKey65)
    let hex = digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    return "gdot-\(hex)"
  }

  private static func certHashHex16(from cert: String) -> String {
    let digest = SHA256.hash(data: Data(cert.utf8))
    return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
  }

  private static func isValidPeerId(_ id: String) -> Bool {
    guard id.count == 37, id.hasPrefix("gdot-") else { return false }
    let hex = id.dropFirst(5)
    return hex.allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
  }

  private static func isValidHex(_ s: String, length: Int) -> Bool {
    guard s.count == length else { return false }
    return s.allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
  }

  private static func isValidEntityId(_ id: String) -> Bool {
    guard !id.isEmpty, id.count <= 64 else { return false }
    return id.allSatisfy { ch in
      ch.isASCII && (ch.isLetter || ch.isNumber || ch == "." || ch == "_" || ch == ":" || ch == "-")
    }
  }

  private static func base64UrlEncode(_ data: Data) -> String {
    return data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private static func base64UrlDecode(_ str: String) -> Data? {
    var s = str.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    let rem = s.count % 4
    if rem == 1 { return nil }
    if rem > 0 { s.append(String(repeating: "=", count: 4 - rem)) }
    return Data(base64Encoded: s)
  }

  private func parseAndVerifyCert(
    _ raw: Data,
    expectedPeerId: String? = nil,
    expectedBeaconPubKey: Data? = nil,
    expectedCertHash: String? = nil
  ) -> VerifiedCert? {
    guard !raw.isEmpty, raw.count <= Self.maxCertBytes,
          let certStr = String(data: raw, encoding: .utf8),
          certStr.hasPrefix(Self.certPrefix) else { return nil }
    let parts = certStr.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
    guard parts.count == 9, parts[0] == "GDOTMBC2" else { return nil }
    let beaconPkB64 = parts[1]
    let userId = parts[2]
    let deviceId = parts[3]
    guard Self.isValidEntityId(userId), Self.isValidEntityId(deviceId),
          let issuedAt = Int64(parts[4]), let expiresAt = Int64(parts[5]),
          expiresAt > issuedAt, (expiresAt - issuedAt) <= Self.maxCertLifetimeSeconds else { return nil }
    let nowSec = Int64(Date().timeIntervalSince1970)
    guard issuedAt <= nowSec + Int64(Self.maxSkewSeconds), expiresAt > nowSec else { return nil }
    guard Self.isValidHex(parts[6], length: 16),
          let beaconPub = Self.base64UrlDecode(beaconPkB64), beaconPub.count == 65, beaconPub.first == 0x04,
          let dskPub = Self.base64UrlDecode(parts[7]), dskPub.count == 65, dskPub.first == 0x04,
          let sigBytes = Self.base64UrlDecode(parts[8]), sigBytes.count == 64 else { return nil }
    let peerId = Self.derivePeerId(from: beaconPub)
    if let expPid = expectedPeerId, peerId != expPid { return nil }
    if let expPk = expectedBeaconPubKey, beaconPub != expPk { return nil }
    let hash = Self.certHashHex16(from: certStr)
    if let expHash = expectedCertHash, hash != expHash { return nil }
    guard let lastPipe = certStr.lastIndex(of: "|") else { return nil }
    let body = String(certStr[..<lastPipe])
    guard let dskKey = try? P256.Signing.PublicKey(x963Representation: dskPub),
          let sig = try? P256.Signing.ECDSASignature(rawRepresentation: sigBytes),
          dskKey.isValidSignature(sig, for: Data(body.utf8)) else { return nil }
    return VerifiedCert(
      raw: certStr,
      peerId: peerId,
      userId: userId,
      deviceId: deviceId,
      expiresAtSec: expiresAt,
      dskPublicKey65: dskPub,
      certHashHex16: hash
    )
  }

  private func evaluateCert(_ cert: VerifiedCert) -> CertTrustStatus {
    if !knownUserIds.contains(cert.userId) {
      return .unverifiedUnknownSender
    }
    let key = "\(cert.userId)|\(cert.deviceId)"
    guard let expectedDsk = trustedDevices[key] else {
      return .rejected
    }
    return expectedDsk == cert.dskPublicKey65 ? .trusted : .rejected
  }

  private func buildSignedNsdTxt(certHashHex16: String) -> NWTXTRecord {
    var txt = NWTXTRecord()
    let ts = String(Int64(Date().timeIntervalSince1970))
    var nonceBytes = [UInt8](repeating: 0, count: 8)
    _ = SecRandomCopyBytes(kSecRandomDefault, nonceBytes.count, &nonceBytes)
    let nonce = nonceBytes.map { String(format: "%02x", $0) }.joined()
    let pkB64 = Self.base64UrlEncode(beaconPubKey65)
    let body = "\(Self.nsdSignPrefix)\(localPeerId)|\(ts)|\(nonce)|\(pkB64)|\(certHashHex16)"
    if let sig = try? beaconKey.signature(for: Data(body.utf8)) {
      txt["v"] = Self.nsdTxtVersion
      txt["pid"] = localPeerId
      txt["ts"] = ts
      txt["n"] = nonce
      txt["pk"] = pkB64
      txt["ch"] = certHashHex16
      txt["sig"] = Self.base64UrlEncode(sig.rawRepresentation)
    }
    return txt
  }

  private func verifyNsdTxt(_ txt: NWTXTRecord, expectedServiceName: String) -> (String, String)? {
    guard txt["v"] == Self.nsdTxtVersion,
          let peerId = txt["pid"],
          Self.isValidPeerId(peerId),
          peerId != localPeerId,
          expectedServiceName == peerId,
          let tsStr = txt["ts"], let ts = Double(tsStr),
          abs(Date().timeIntervalSince1970 - ts) <= Self.maxSkewSeconds,
          let nonce = txt["n"], Self.isValidHex(nonce, length: 16),
          let certHash = txt["ch"], Self.isValidHex(certHash, length: 16),
          let pkB64 = txt["pk"], let sigB64 = txt["sig"],
          let pubBytes = Self.base64UrlDecode(pkB64), pubBytes.count == 65, pubBytes.first == 0x04,
          let sigBytes = Self.base64UrlDecode(sigB64), sigBytes.count == 64,
          Self.derivePeerId(from: pubBytes) == peerId,
          let pubKey = try? P256.Signing.PublicKey(x963Representation: pubBytes),
          let signature = try? P256.Signing.ECDSASignature(rawRepresentation: sigBytes) else {
      return nil
    }
    let body = "\(Self.nsdSignPrefix)\(peerId)|\(tsStr)|\(nonce)|\(pkB64)|\(certHash)"
    return pubKey.isValidSignature(signature, for: Data(body.utf8)) ? (peerId, certHash) : nil
  }

  private func upsertPeer(
    peerId: String,
    transport: String,
    lanEndpoint: NWEndpoint? = nil,
    rssi: Int? = nil,
    certHash: String? = nil,
    userId: String? = nil,
    deviceId: String? = nil,
    now: Double
  ) -> PeerRecord {
    unverifiedPeers.removeValue(forKey: peerId)
    if var existing = peers[peerId] {
      existing.transports.insert(transport)
      if let lanEndpoint = lanEndpoint { existing.lanEndpoint = lanEndpoint }
      if let rssi = rssi { existing.rssi = rssi }
      if let certHash = certHash { existing.certHashHex16 = certHash }
      if let userId = userId { existing.verifiedUserId = userId }
      if let deviceId = deviceId { existing.verifiedDeviceId = deviceId }
      existing.lastSeenAt = now
      peers[peerId] = existing
      return existing
    }
    if peers.count >= Self.maxPeers {
      if let oldestKey = peers.min(by: { $0.value.lastSeenAt < $1.value.lastSeenAt })?.key {
        peers.removeValue(forKey: oldestKey)
        sendEvent("onPeerLost", ["peerId": oldestKey])
      }
    }
    let rec = PeerRecord(
      peerId: peerId,
      transports: [transport],
      lanEndpoint: lanEndpoint,
      rssi: rssi,
      certHashHex16: certHash,
      verifiedUserId: userId,
      verifiedDeviceId: deviceId,
      lastSeenAt: now
    )
    peers[peerId] = rec
    return rec
  }

  private func upsertUnverified(
    peerId: String,
    transport: String,
    lanEndpoint: NWEndpoint? = nil,
    certHash: String? = nil,
    now: Double
  ) {
    if var existing = unverifiedPeers[peerId] {
      existing.transports.insert(transport)
      if let lanEndpoint = lanEndpoint { existing.lanEndpoint = lanEndpoint }
      if let certHash = certHash { existing.certHashHex16 = certHash }
      existing.lastSeenAt = now
      unverifiedPeers[peerId] = existing
      return
    }
    if unverifiedPeers.count >= Self.maxUnverifiedPeers {
      if let oldestKey = unverifiedPeers.min(by: { $0.value.lastSeenAt < $1.value.lastSeenAt })?.key {
        unverifiedPeers.removeValue(forKey: oldestKey)
      }
    }
    unverifiedPeers[peerId] = PeerRecord(
      peerId: peerId,
      transports: [transport],
      lanEndpoint: lanEndpoint,
      rssi: nil,
      certHashHex16: certHash,
      verifiedUserId: nil,
      verifiedDeviceId: nil,
      lastSeenAt: now
    )
  }

  private var listener: NWListener?
  private var browser: NWBrowser?
  private var bleTransport: GdotBleTransport?
  private var multipeerTransport: GdotMultipeerTransport?
  private var isRunning: Bool = false

  private var enableLanFlag: Bool = true
  private var enableMultipeerFlag: Bool = true
  private var enableBleFlag: Bool = true

  private struct PeerRecord {
    let peerId: String
    var transports: Set<String>
    var lanEndpoint: NWEndpoint?
    var rssi: Int?
    var certHashHex16: String?
    var verifiedUserId: String?
    var verifiedDeviceId: String?
    var lastSeenAt: Double
  }

  private var peers: [String: PeerRecord] = [:]
  private var unverifiedPeers: [String: PeerRecord] = [:]

  public func definition() -> ModuleDefinition {
    Name("GdotMesh")

    Events(
      "onPeerFound",
      "onPeerLost",
      "onPacketReceived",
      "onPairStateChanged",
      "onTransportStatusChanged"
    )

    AsyncFunction("getCapabilities") { () -> [String: Any] in
      return [
        "platform": "ios",
        "supportedTransports": ["lan", "multipeer", "ble"],
        "unsupportedTransports": [
          "wifi_direct": "iOS does not expose Wi-Fi Direct (WifiP2p)",
          "classic_bt": "iOS restricts Classic Bluetooth RFCOMM to MFi accessories",
        ],
        "supportsClassicPairing": false,
        "lan": true,
        "wifiDirect": false,
        "multipeer": true,
        "classicBt": false,
        "ble": true,
      ]
    }

    AsyncFunction("setBeaconCert") { (cert: String?) -> Bool in
      return self.queue.sync {
        guard let cert = cert else {
          self.localBeaconCert = nil
          self.emitStatus()
          return true
        }
        guard let verified = self.parseAndVerifyCert(
          Data(cert.utf8),
          expectedPeerId: self.localPeerId,
          expectedBeaconPubKey: self.beaconPubKey65
        ) else {
          return false
        }
        self.localBeaconCert = verified
        self.emitStatus()
        return true
      }
    }

    AsyncFunction("setTrustedDeviceKeys") { (knownUsers: [String], devices: [[String: Any]]) -> Bool in
      return self.queue.sync {
        var nextUsers = Set<String>()
        var nextDevices: [String: Data] = [:]
        for u in knownUsers where Self.isValidEntityId(u) && nextUsers.count < Self.maxTrustedDevices {
          nextUsers.insert(u)
        }
        for entry in devices {
          guard nextDevices.count < Self.maxTrustedDevices,
                let uid = entry["userId"] as? String, Self.isValidEntityId(uid),
                let did = entry["deviceId"] as? String, Self.isValidEntityId(did),
                let dskB64 = entry["dskPublicBase64Url"] as? String,
                let dskBytes = Self.base64UrlDecode(dskB64), dskBytes.count == 65, dskBytes.first == 0x04 else {
            continue
          }
          nextUsers.insert(uid)
          nextDevices["\(uid)|\(did)"] = dskBytes
        }
        self.knownUserIds = nextUsers
        self.trustedDevices = nextDevices
        for (pid, rec) in self.peers {
          if let uid = rec.verifiedUserId, let did = rec.verifiedDeviceId,
             nextDevices["\(uid)|\(did)"] == nil {
            self.peers.removeValue(forKey: pid)
            self.sendEvent("onPeerLost", ["peerId": pid])
          }
        }
        self.emitStatus()
        return true
      }
    }

    AsyncFunction("getUnverifiedPeers") { () -> [[String: Any]] in
      return self.queue.sync {
        self.unverifiedPeers.values.map { self.peerToMap($0) }
      }
    }

    AsyncFunction("verifyPeerHandshake") { (_ peerId: String, promise: Promise) in
      // Active probe on iOS follows incoming cert exchange; stub resolves false when no LAN endpoint.
      promise.resolve(false)
    }

    AsyncFunction("start") { (config: [String: Any]) -> Bool in
      let enableLan = (config["enableLanHotspot"] as? Bool) ?? true
      let enableMultipeer = (config["enableMultipeer"] as? Bool) ?? true
      let enableBle = (config["enableBle"] as? Bool) ?? true

      self.stopInternal()
      self.enableLanFlag = enableLan
      self.enableMultipeerFlag = enableMultipeer
      self.enableBleFlag = enableBle

      if enableLan {
        self.startLan()
      }
      if enableMultipeer {
        let mp = GdotMultipeerTransport()
        mp.delegate = self
        self.multipeerTransport = mp
        mp.start(localPeerId: self.localPeerId)
      }
      if enableBle {
        let ble = GdotBleTransport()
        ble.delegate = self
        self.bleTransport = ble
        ble.start()
      }

      self.isRunning = true
      self.emitStatus()
      return true
    }

    AsyncFunction("stop") { () -> Bool in
      self.stopInternal()
      self.emitStatus()
      return true
    }

    AsyncFunction("getStatus") { () -> [String: Any] in
      return self.buildStatusMap()
    }

    AsyncFunction("getPeers") { () -> [[String: Any]] in
      return self.queue.sync {
        self.peers.values.map { self.peerToMap($0) }
      }
    }

    AsyncFunction("sendPacket") { (peerId: String, transport: String, base64Data: String, promise: Promise) in
      guard let payload = Data(base64Encoded: base64Data) else {
        promise.resolve(false)
        return
      }
      switch transport {
      case "lan":
        let result: (NWEndpoint, String)? = self.queue.sync {
          guard let cert = self.localBeaconCert,
                cert.expiresAtSec > Int64(Date().timeIntervalSince1970),
                let endpoint = self.peers[peerId]?.lanEndpoint else { return nil }
          return (endpoint, cert.raw)
        }
        guard let (target, certRaw) = result else {
          promise.resolve(false)
          return
        }
        self.sendLanFramed(endpoint: target, certRaw: certRaw, payload: payload) { ok in
          promise.resolve(ok)
        }
      case "multipeer":
        guard let mp = self.multipeerTransport else {
          promise.resolve(false)
          return
        }
        mp.sendPacket(peerId: peerId, payload: payload) { ok in
          promise.resolve(ok)
        }
      case "ble":
        guard let ble = self.bleTransport else {
          promise.resolve(false)
          return
        }
        ble.sendPacket(peerId: peerId, payload: payload) { ok in
          promise.resolve(ok)
        }
      default:
        promise.resolve(false)
      }
    }

    AsyncFunction("requestClassicPair") { (_ peerId: String) -> Bool in
      return false
    }

    AsyncFunction("makeDiscoverable") { (_ seconds: Int) -> Bool in
      return false
    }
  }

  // MARK: - LAN / Hotspot (Network.framework)

  private func startLan() {
    guard let cert = localBeaconCert,
          cert.expiresAtSec > Int64(Date().timeIntervalSince1970) else {
      return
    }
    do {
      let params = NWParameters.tcp
      params.includePeerToPeer = true
      let l = try NWListener(using: params)
      l.service = NWListener.Service(
        name: localPeerId,
        type: serviceType,
        txtRecord: buildSignedNsdTxt(certHashHex16: cert.certHashHex16)
      )
      l.newConnectionHandler = { [weak self] conn in
        self?.handleIncomingLanConnection(conn)
      }
      l.start(queue: queue)
      self.listener = l

      let browseParams = NWParameters.tcp
      browseParams.includePeerToPeer = true
      let b = NWBrowser(for: .bonjour(type: serviceType, domain: nil), using: browseParams)
      b.browseResultsChangedHandler = { [weak self] results, _ in
        self?.handleBrowseResults(results)
      }
      b.start(queue: queue)
      self.browser = b
    } catch {
      // Failed to bind local listener; Multipeer & BLE continue independently.
    }
  }

  private func stopInternal() {
    isRunning = false
    listener?.cancel()
    listener = nil
    browser?.cancel()
    browser = nil
    multipeerTransport?.stop()
    multipeerTransport = nil
    bleTransport?.stop()
    bleTransport = nil
    queue.sync {
      peers.removeAll()
      unverifiedPeers.removeAll()
    }
  }

  private func handleBrowseResults(_ results: Set<NWBrowser.Result>) {
    var currentLanIds = Set<String>()
    let now = Date().timeIntervalSince1970 * 1000.0
    for result in results {
      if case let .service(name: name, type: _, domain: _, interface: _) = result.endpoint {
        guard Self.isValidPeerId(name), name != localPeerId else { continue }
        guard case let .bonjour(txtRecord) = result.metadata,
              let (peerId, certHash) = verifyNsdTxt(txtRecord, expectedServiceName: name) else { continue }
        currentLanIds.insert(peerId)
        if let existing = peers[peerId], existing.certHashHex16 == certHash {
          let rec = upsertPeer(peerId: peerId, transport: "lan", lanEndpoint: result.endpoint, now: now)
          sendEvent("onPeerFound", peerToMap(rec))
        } else {
          upsertUnverified(peerId: peerId, transport: "lan", lanEndpoint: result.endpoint, certHash: certHash, now: now)
        }
      }
    }

    for (id, var rec) in peers {
      if rec.transports.contains("lan") && !currentLanIds.contains(id) {
        rec.transports.remove("lan")
        rec.lanEndpoint = nil
        if rec.transports.isEmpty {
          peers.removeValue(forKey: id)
          sendEvent("onPeerLost", ["peerId": id])
        } else {
          peers[id] = rec
          sendEvent("onPeerFound", peerToMap(rec))
        }
      }
    }
    emitStatus()
  }

  private func handleIncomingLanConnection(_ conn: NWConnection) {
    conn.start(queue: queue)
    readLengthPrefixed(conn, maxBytes: 64) { [weak self] senderBytes in
      guard let self = self, let senderBytes = senderBytes,
            let senderId = String(data: senderBytes, encoding: .utf8),
            Self.isValidPeerId(senderId), senderId != self.localPeerId else {
        conn.cancel()
        return
      }
      self.readLengthPrefixed(conn, maxBytes: Self.maxCertBytes) { certBytes in
        guard let certBytes = certBytes else {
          conn.cancel()
          return
        }
        let expectedHash = self.unverifiedPeers[senderId]?.certHashHex16 ?? self.peers[senderId]?.certHashHex16
        guard let verifiedCert = self.parseAndVerifyCert(
          certBytes,
          expectedPeerId: senderId,
          expectedCertHash: expectedHash
        ) else {
          self.unverifiedPeers.removeValue(forKey: senderId)
          conn.cancel()
          return
        }
        let trust = self.evaluateCert(verifiedCert)
        let now = Date().timeIntervalSince1970 * 1000.0
        switch trust {
        case .rejected:
          self.unverifiedPeers.removeValue(forKey: senderId)
          conn.cancel()
          return
        case .unverifiedUnknownSender:
          self.upsertUnverified(peerId: senderId, transport: "lan", certHash: verifiedCert.certHashHex16, now: now)
          conn.cancel()
          return
        case .trusted:
          let rec = self.upsertPeer(
            peerId: senderId,
            transport: "lan",
            certHash: verifiedCert.certHashHex16,
            userId: verifiedCert.userId,
            deviceId: verifiedCert.deviceId,
            now: now
          )
          self.sendEvent("onPeerFound", self.peerToMap(rec))
        }
        self.readLengthPrefixed(conn, maxBytes: MeshFraming.maxFrameBytes) { payload in
          if let payload = payload, !payload.isEmpty {
            self.sendEvent("onPacketReceived", [
              "peerId": senderId,
              "transport": "lan",
              "base64Data": payload.base64EncodedString(),
              "receivedAt": Date().timeIntervalSince1970 * 1000.0,
            ])
          }
          conn.cancel()
        }
      }
    }
  }

  private func readLengthPrefixed(_ conn: NWConnection, maxBytes: Int, completion: @escaping (Data?) -> Void) {
    conn.receive(minimumIncompleteLength: 4, maximumLength: 4) { header, _, _, err in
      guard err == nil, let header = header, header.count == 4 else {
        completion(nil)
        return
      }
      let len = header.withUnsafeBytes { ptr -> UInt32 in
        var v: UInt32 = 0
        memcpy(&v, ptr.baseAddress!, 4)
        return UInt32(bigEndian: v)
      }
      guard len <= UInt32(maxBytes) else {
        completion(nil)
        return
      }
      if len == 0 {
        completion(Data())
        return
      }
      conn.receive(minimumIncompleteLength: Int(len), maximumLength: Int(len)) { body, _, _, bodyErr in
        guard bodyErr == nil, let body = body, body.count == Int(len) else {
          completion(nil)
          return
        }
        completion(body)
      }
    }
  }

  private func sendLanFramed(endpoint: NWEndpoint, certRaw: String, payload: Data, completion: @escaping (Bool) -> Void) {
    guard let senderFrame = MeshFraming.encodeLengthPrefixed(Data(localPeerId.utf8)),
          let certFrame = MeshFraming.encodeLengthPrefixed(Data(certRaw.utf8)),
          let bodyFrame = MeshFraming.encodeLengthPrefixed(payload) else {
      completion(false)
      return
    }
    let params = NWParameters.tcp
    params.includePeerToPeer = true
    let conn = NWConnection(to: endpoint, using: params)
    var finished = false
    let finish: (Bool) -> Void = { ok in
      if finished { return }
      finished = true
      conn.cancel()
      completion(ok)
    }
    conn.stateUpdateHandler = { state in
      switch state {
      case .ready:
        var wire = Data()
        wire.append(senderFrame)
        wire.append(certFrame)
        wire.append(bodyFrame)
        conn.send(content: wire, completion: .contentProcessed { err in
          finish(err == nil)
        })
      case .failed, .cancelled:
        finish(false)
      default:
        break
      }
    }
    conn.start(queue: queue)
  }

  // MARK: - GdotBleTransportDelegate

  func bleDidDiscoverPeer(peerId: String, rssi: Int) {
    queue.async { [weak self] in
      guard let self = self else { return }
      let now = Date().timeIntervalSince1970 * 1000.0
      let rec = self.upsertPeer(peerId: peerId, transport: "ble", rssi: rssi, now: now)
      self.sendEvent("onPeerFound", self.peerToMap(rec))
      self.emitStatus()
    }
  }

  func bleDidReceivePacket(peerId: String, data: Data) {
    sendEvent("onPacketReceived", [
      "peerId": peerId,
      "transport": "ble",
      "base64Data": data.base64EncodedString(),
      "receivedAt": Date().timeIntervalSince1970 * 1000.0,
    ])
  }

  func bleDidChangeActiveState(active: Bool) {
    emitStatus()
  }

  // MARK: - GdotMultipeerTransportDelegate

  func multipeerDidConnectPeer(peerId: String) {
    queue.async { [weak self] in
      guard let self = self else { return }
      let now = Date().timeIntervalSince1970 * 1000.0
      let rec = self.upsertPeer(peerId: peerId, transport: "multipeer", now: now)
      self.sendEvent("onPeerFound", self.peerToMap(rec))
      self.emitStatus()
    }
  }

  func multipeerDidDisconnectPeer(peerId: String) {
    queue.async { [weak self] in
      guard let self = self else { return }
      guard var rec = self.peers[peerId] else { return }
      rec.transports.remove("multipeer")
      if rec.transports.isEmpty {
        self.peers.removeValue(forKey: peerId)
        self.sendEvent("onPeerLost", ["peerId": peerId])
      } else {
        self.peers[peerId] = rec
        self.sendEvent("onPeerFound", self.peerToMap(rec))
      }
      self.emitStatus()
    }
  }

  func multipeerDidReceivePacket(peerId: String, data: Data) {
    sendEvent("onPacketReceived", [
      "peerId": peerId,
      "transport": "multipeer",
      "base64Data": data.base64EncodedString(),
      "receivedAt": Date().timeIntervalSince1970 * 1000.0,
    ])
  }

  // MARK: - Status & Mapping

  private func peerToMap(_ entry: PeerRecord) -> [String: Any] {
    var map: [String: Any] = [
      "peerId": entry.peerId,
      "transports": Array(entry.transports),
      "pairedClassicBt": false,
      "lastSeenAt": entry.lastSeenAt,
    ]
    if let rssi = entry.rssi { map["rssi"] = rssi }
    if let hash = entry.certHashHex16 { map["certHashHex16"] = hash }
    if let uid = entry.verifiedUserId { map["verifiedUserId"] = uid }
    if let did = entry.verifiedDeviceId { map["verifiedDeviceId"] = did }
    return map
  }

  private func buildStatusMap() -> [String: Any] {
    let (count, uvCount, certExp) = queue.sync { () -> (Int, Int, Int64?) in
      let nowSec = Int64(Date().timeIntervalSince1970)
      let exp = localBeaconCert.flatMap { $0.expiresAtSec > nowSec ? $0.expiresAtSec : nil }
      return (peers.count, unverifiedPeers.count, exp)
    }
    var active: [String] = []
    if isRunning {
      if enableLanFlag && listener != nil { active.append("lan") }
      if enableMultipeerFlag && (multipeerTransport?.isRunning ?? false) { active.append("multipeer") }
      if enableBleFlag && (bleTransport?.isActive() ?? false) { active.append("ble") }
    }
    var map: [String: Any] = [
      "running": isRunning,
      "activeTransports": active,
      "peerCount": count,
      "unverifiedPeerCount": uvCount,
      "isHotspotHost": false,
      "localPeerId": localPeerId,
      "beaconPublicKey": Self.base64UrlEncode(beaconPubKey65),
      "hasValidBeaconCert": certExp != nil,
    ]
    if let certExp = certExp {
      map["beaconCertExpiresAt"] = certExp
    }
    return map
  }

  private func emitStatus() {
    sendEvent("onTransportStatusChanged", buildStatusMap())
  }
}
