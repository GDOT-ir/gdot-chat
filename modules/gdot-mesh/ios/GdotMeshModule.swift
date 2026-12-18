import ExpoModulesCore
import Foundation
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
 * Wi-Fi Direct (WifiP2p) and Classic Bluetooth RFCOMM (MFi-locked) are honestly reported
 * as unsupported on iOS due to Apple platform restrictions.
 * All 3 supported transports carry unlimited-size disk-streamed encrypted media (64 KiB chunks).
 */
public class GdotMeshModule: Module, GdotBleTransportDelegate, GdotMultipeerTransportDelegate {
  private let serviceType = "_gdotmesh._tcp"
  private let queue = DispatchQueue(label: "chat.gdot.mesh.ios", qos: .utility)

  private var localPeerId: String = "gdot-ios-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(8)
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
    var lastSeenAt: Double
  }

  private var peers: [String: PeerRecord] = [:]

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

    AsyncFunction("start") { (config: [String: Any]) -> Bool in
      if let customId = config["localPeerId"] as? String, !customId.isEmpty {
        self.localPeerId = customId
      }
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
        let endpoint: NWEndpoint? = self.queue.sync { self.peers[peerId]?.lanEndpoint }
        guard let target = endpoint else {
          promise.resolve(false)
          return
        }
        self.sendLanFramed(endpoint: target, payload: payload) { ok in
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
    do {
      let params = NWParameters.tcp
      params.includePeerToPeer = true
      let l = try NWListener(using: params)
      l.service = NWListener.Service(name: "gdot-\(localPeerId)", type: serviceType)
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
    }
  }

  private func handleBrowseResults(_ results: Set<NWBrowser.Result>) {
    var currentLanIds = Set<String>()
    let now = Date().timeIntervalSince1970 * 1000.0
    for result in results {
      if case let .service(name: name, type: _, domain: _, interface: _) = result.endpoint {
        guard name.hasPrefix("gdot-") else { continue }
        let peerId = String(name.dropFirst("gdot-".count))
        if peerId == localPeerId || peerId.isEmpty { continue }
        currentLanIds.insert(peerId)
        var rec = peers[peerId] ?? PeerRecord(
          peerId: peerId,
          transports: [],
          lanEndpoint: nil,
          rssi: nil,
          lastSeenAt: now
        )
        rec.transports.insert("lan")
        rec.lanEndpoint = result.endpoint
        rec.lastSeenAt = now
        peers[peerId] = rec
        sendEvent("onPeerFound", peerToMap(rec))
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
    readLengthPrefixed(conn) { [weak self] senderBytes in
      guard let self = self, let senderBytes = senderBytes,
            let senderId = String(data: senderBytes, encoding: .utf8), !senderId.isEmpty else {
        conn.cancel()
        return
      }
      self.readLengthPrefixed(conn) { payload in
        if let payload = payload {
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

  private func readLengthPrefixed(_ conn: NWConnection, completion: @escaping (Data?) -> Void) {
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
      guard len <= UInt32(MeshFraming.maxFrameBytes) else {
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

  private func sendLanFramed(endpoint: NWEndpoint, payload: Data, completion: @escaping (Bool) -> Void) {
    guard let senderFrame = MeshFraming.encodeLengthPrefixed(Data(localPeerId.utf8)),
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
      var rec = self.peers[peerId] ?? PeerRecord(
        peerId: peerId,
        transports: [],
        lanEndpoint: nil,
        rssi: rssi,
        lastSeenAt: now
      )
      rec.transports.insert("ble")
      rec.rssi = rssi
      rec.lastSeenAt = now
      self.peers[peerId] = rec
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
      var rec = self.peers[peerId] ?? PeerRecord(
        peerId: peerId,
        transports: [],
        lanEndpoint: nil,
        rssi: nil,
        lastSeenAt: now
      )
      rec.transports.insert("multipeer")
      rec.lastSeenAt = now
      self.peers[peerId] = rec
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
    if let rssi = entry.rssi {
      map["rssi"] = rssi
    }
    return map
  }

  private func buildStatusMap() -> [String: Any] {
    let count = queue.sync { peers.count }
    var active: [String] = []
    if isRunning {
      if enableLanFlag && listener != nil { active.append("lan") }
      if enableMultipeerFlag && (multipeerTransport?.isRunning ?? false) { active.append("multipeer") }
      if enableBleFlag && (bleTransport?.isActive() ?? false) { active.append("ble") }
    }
    return [
      "running": isRunning,
      "activeTransports": active,
      "peerCount": count,
      "isHotspotHost": false,
    ]
  }

  private func emitStatus() {
    sendEvent("onTransportStatusChanged", buildStatusMap())
  }
}
