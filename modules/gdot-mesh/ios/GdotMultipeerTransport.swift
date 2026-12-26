import Foundation
import MultipeerConnectivity

protocol GdotMultipeerTransportDelegate: AnyObject {
  func multipeerDidConnectPeer(peerId: String)
  func multipeerDidDisconnectPeer(peerId: String)
  func multipeerDidReceivePacket(peerId: String, data: Data)
}

/**
 * Apple MultipeerConnectivity peer-to-peer Wi-Fi + BLE transport for high-speed
 * iPhone <-> iPhone offline mesh messaging and unlimited disk-streamed media
 * (no Wi-Fi router or hotspot required).
 *
 * - Service type: "gdot-mesh" (declared in Info.plist NSBonjourServices as _gdot-mesh._tcp)
 * - MCSession encryptionPreference: .required (in addition to GDOT's libsignal + AES-GCM E2EE)
 * - Deterministic invite tie-breaker (localPeerId < remotePeerId) prevents dual-invite races.
 * - 4-byte big-endian length-prefixed framing via MeshFraming supports unlimited 64 KiB media streams.
 */
final class GdotMultipeerTransport: NSObject, MCSessionDelegate, MCNearbyServiceAdvertiserDelegate, MCNearbyServiceBrowserDelegate {
  static let transportKind = "multipeer"
  static let serviceType = "gdot-mesh"
  static let maxPeers = 64

  weak var delegate: GdotMultipeerTransportDelegate?

  private let queue = DispatchQueue(label: "chat.gdot.mesh.ios.multipeer", qos: .utility)
  private var localPeerId: String = ""
  private var localMCPeerId: MCPeerID?
  private var session: MCSession?
  private var advertiser: MCNearbyServiceAdvertiser?
  private var browser: MCNearbyServiceBrowser?
  private(set) var isRunning = false

  private var peerIdByMC: [MCPeerID: String] = [:]
  private var mcByPeerId: [String: MCPeerID] = [:]
  private var rxBuffers: [String: Data] = [:]

  func start(localPeerId: String) {
    queue.async { [weak self] in
      guard let self = self else { return }
      if self.isRunning { return }
      self.localPeerId = localPeerId
      // Opaque ephemeral displayName (never a plaintext username).
      let displayName = String(localPeerId.prefix(40))
      let mcPeer = MCPeerID(displayName: displayName)
      let sess = MCSession(peer: mcPeer, securityIdentity: nil, encryptionPreference: .required)
      sess.delegate = self

      let adv = MCNearbyServiceAdvertiser(
        peer: mcPeer,
        discoveryInfo: ["pid": localPeerId],
        serviceType: Self.serviceType
      )
      adv.delegate = self

      let br = MCNearbyServiceBrowser(peer: mcPeer, serviceType: Self.serviceType)
      br.delegate = self

      self.localMCPeerId = mcPeer
      self.session = sess
      self.advertiser = adv
      self.browser = br
      self.isRunning = true

      adv.startAdvertisingPeer()
      br.startBrowsingForPeers()
    }
  }

  func stop() {
    queue.async { [weak self] in
      guard let self = self else { return }
      self.isRunning = false
      self.advertiser?.stopAdvertisingPeer()
      self.advertiser = nil
      self.browser?.stopBrowsingForPeers()
      self.browser = nil
      self.session?.disconnect()
      self.session = nil
      self.localMCPeerId = nil
      self.peerIdByMC.removeAll()
      self.mcByPeerId.removeAll()
      self.rxBuffers.removeAll()
    }
  }

  func sendPacket(peerId: String, payload: Data, completion: @escaping (Bool) -> Void) {
    queue.async { [weak self] in
      guard let self = self, self.isRunning, let sess = self.session else {
        completion(false)
        return
      }
      guard let target = self.mcByPeerId[peerId], sess.connectedPeers.contains(target) else {
        completion(false)
        return
      }
      guard let framed = MeshFraming.encodeLengthPrefixed(payload) else {
        completion(false)
        return
      }
      do {
        try sess.send(framed, toPeers: [target], with: .reliable)
        completion(true)
      } catch {
        completion(false)
      }
    }
  }

  // MARK: - MCNearbyServiceAdvertiserDelegate

  func advertiser(
    _ advertiser: MCNearbyServiceAdvertiser,
    didReceiveInvitationFromPeer peerID: MCPeerID,
    withContext context: Data?,
    invitationHandler: @escaping (Bool, MCSession?) -> Void
  ) {
    queue.async { [weak self] in
      guard let self = self, self.isRunning, let sess = self.session else {
        invitationHandler(false, nil)
        return
      }
      let remoteId: String
      if let ctx = context, let decoded = String(data: ctx, encoding: .utf8), !decoded.isEmpty {
        remoteId = decoded
      } else {
        remoteId = peerID.displayName
      }
      guard !remoteId.isEmpty, remoteId.count <= 64, remoteId != self.localPeerId else {
        invitationHandler(false, nil)
        return
      }
      if self.peerIdByMC[peerID] == nil && self.peerIdByMC.count >= Self.maxPeers {
        invitationHandler(false, nil)
        return
      }
      self.peerIdByMC[peerID] = remoteId
      self.mcByPeerId[remoteId] = peerID
      invitationHandler(true, sess)
    }
  }

  func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
    // Non-fatal: LAN and BLE continue running independently.
  }

  // MARK: - MCNearbyServiceBrowserDelegate

  func browser(
    _ browser: MCNearbyServiceBrowser,
    foundPeer peerID: MCPeerID,
    withDiscoveryInfo info: [String: String]?
  ) {
    queue.async { [weak self] in
      guard let self = self, self.isRunning, let sess = self.session else { return }
      let remoteId = info?["pid"] ?? peerID.displayName
      guard remoteId != self.localPeerId, !remoteId.isEmpty, remoteId.count <= 64 else { return }
      if self.peerIdByMC[peerID] == nil && self.peerIdByMC.count >= Self.maxPeers { return }

      self.peerIdByMC[peerID] = remoteId
      self.mcByPeerId[remoteId] = peerID

      if sess.connectedPeers.contains(peerID) {
        return
      }

      // Deterministic tie-breaker to avoid dual-invite collisions.
      if self.localPeerId < remoteId {
        let ctx = Data(self.localPeerId.utf8)
        browser.invitePeer(peerID, to: sess, withContext: ctx, timeout: 15)
      }
    }
  }

  func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
    queue.async { [weak self] in
      guard let self = self else { return }
      if let sess = self.session, sess.connectedPeers.contains(peerID) {
        return
      }
      if let remoteId = self.peerIdByMC.removeValue(forKey: peerID) {
        self.mcByPeerId.removeValue(forKey: remoteId)
        self.rxBuffers.removeValue(forKey: remoteId)
        self.delegate?.multipeerDidDisconnectPeer(peerId: remoteId)
      }
    }
  }

  func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
    // Non-fatal: LAN and BLE continue running independently.
  }

  // MARK: - MCSessionDelegate

  func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
    queue.async { [weak self] in
      guard let self = self else { return }
      let remoteId = self.peerIdByMC[peerID] ?? peerID.displayName
      switch state {
      case .connected:
        self.peerIdByMC[peerID] = remoteId
        self.mcByPeerId[remoteId] = peerID
        self.delegate?.multipeerDidConnectPeer(peerId: remoteId)
      case .notConnected:
        self.rxBuffers.removeValue(forKey: remoteId)
        self.delegate?.multipeerDidDisconnectPeer(peerId: remoteId)
      case .connecting:
        break
      @unknown default:
        break
      }
    }
  }

  func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
    queue.async { [weak self] in
      guard let self = self else { return }
      let remoteId = self.peerIdByMC[peerID] ?? peerID.displayName
      var buf = self.rxBuffers[remoteId] ?? Data()
      buf.append(data)
      if let frames = MeshFraming.decodeLengthPrefixed(from: &buf) {
        self.rxBuffers[remoteId] = buf
        for frame in frames {
          self.delegate?.multipeerDidReceivePacket(peerId: remoteId, data: frame)
        }
      } else {
        self.rxBuffers[remoteId] = Data()
      }
    }
  }

  func session(
    _ session: MCSession,
    didReceive stream: InputStream,
    withName streamName: String,
    fromPeer peerID: MCPeerID
  ) {}

  func session(
    _ session: MCSession,
    didStartReceivingResourceWithName resourceName: String,
    fromPeer peerID: MCPeerID,
    with progress: Progress
  ) {}

  func session(
    _ session: MCSession,
    didFinishReceivingResourceWithName resourceName: String,
    fromPeer peerID: MCPeerID,
    at localURL: URL?,
    withError error: Error?
  ) {}
}
