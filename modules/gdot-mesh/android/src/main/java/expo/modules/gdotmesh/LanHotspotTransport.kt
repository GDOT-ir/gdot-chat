package expo.modules.gdotmesh

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.InputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Local Wi-Fi / Hotspot LAN mesh transport.
 *
 * Discovery uses Android NSD (_gdotmesh._tcp.) with signed TXT records and
 * GDOTMESH2 signed UDP broadcast beacons carrying a 16-hex SHA-256 cert hash
 * (<= 512 bytes, ECDSA P-256, timestamp + nonce replay protection, per-IP rate
 * limiting, strict port/peerId validation).
 *
 * Identity binding (SEC-59):
 * - Full GDOTMBC2 beacon certificate (beacon key -> DSK -> MIK-signed device list)
 *   is exchanged at TCP handshake before any payload is accepted.
 * - Unknown senders (no pinned offline device list for userId) are placed in the
 *   separate capped unverifiedPeers bucket (MAX_UNVERIFIED_PEERS = 16): no auto-connect,
 *   no gossip, no traffic accepted, and never evicting verified peers.
 * - Known accounts with revoked/removed/pending devices or DSK mismatch, or any
 *   invalid/expired/mismatched cert, are rejected immediately.
 */
class LanHotspotTransport(
  private val context: Context,
  private val localPeerId: String,
  private val registry: MeshPeerRegistry,
  private val listener: MeshTransportListener,
  private val beaconSigner: BeaconSigner = EcP256BeaconSigner(),
  private val trustedDevices: TrustedDeviceDirectory = TrustedDeviceDirectory(),
  internal val rateLimiter: IpTokenBucketLimiter = IpTokenBucketLimiter(),
  internal val replayCache: BeaconReplayCache = BeaconReplayCache(),
) {
  companion object {
    const val TRANSPORT_KIND = "lan"
    const val NSD_SERVICE_TYPE = "_gdotmesh._tcp."
    const val UDP_DISCOVERY_PORT = 45454
    const val BEACON_PREFIX = MeshBeaconAuth.BEACON_PREFIX
    private val HOTSPOT_IFACE_PREFIXES = listOf("ap", "swlan", "softap", "wlan1", "rndis", "tether")

    /** Reads a length-prefixed frame bounded strictly to maxBytes BEFORE allocation (pre-auth DoS guard). */
    internal fun readBoundedFrame(input: InputStream, maxBytes: Int): ByteArray? {
      val dis = DataInputStream(input)
      val len = try {
        dis.readInt()
      } catch (_: EOFException) {
        return null
      }
      if (len < 0 || len > maxBytes) return null
      val buf = ByteArray(len)
      dis.readFully(buf)
      return buf
    }

    /**
     * Validates a GDOTMESH2 UDP beacon (DoS-first: rate limit -> size -> format -> timestamp -> crypto -> replay).
     *
     * A beacon alone NEVER promotes an unknown or uncertified peer into verified peers:
     * - If the peer is already MIK-verified with the exact same certHashHex16, refreshes its LAN endpoint.
     * - Otherwise places it in the capped unverifiedPeers quarantine bucket without emitting onPeerFound
     *   or auto-connecting. Full cert verification happens at TCP handshake.
     */
    internal fun processBeaconPacket(
      raw: ByteArray,
      senderIp: String?,
      localPeerId: String,
      registry: MeshPeerRegistry,
      listener: MeshTransportListener,
      rateLimiter: IpTokenBucketLimiter,
      replayCache: BeaconReplayCache,
      nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
      if (senderIp.isNullOrBlank()) return false
      if (!rateLimiter.tryAcquire(senderIp, nowMs)) return false
      if (raw.isEmpty() || raw.size > MeshBeaconAuth.MAX_BEACON_BYTES) return false

      val nowSec = TimeUnit.MILLISECONDS.toSeconds(nowMs)
      val verified = MeshBeaconAuth.parseAndVerifyBeacon(raw, localPeerId, nowSec, replayCache)
        ?: return false

      val existingVerified = registry.get(verified.peerId)
      if (existingVerified != null && existingVerified.certHashHex16 == verified.certHashHex16) {
        val updated = registry.upsert(verified.peerId, TRANSPORT_KIND, nowMs) { r ->
          r.lanAddress = senderIp
          r.lanPort = verified.port
          r.isHotspotHost = verified.isHotspotHost
        }
        listener.onPeerUpserted(updated)
      } else {
        // Cert hash unknown or rotated -> quarantine until full GDOTMBC2 handshake verifies it.
        registry.upsertUnverified(verified.peerId, TRANSPORT_KIND, nowMs) { r ->
          r.lanAddress = senderIp
          r.lanPort = verified.port
          r.isHotspotHost = verified.isHotspotHost
          r.certHashHex16 = verified.certHashHex16
        }
      }
      return true
    }

    /**
     * Evaluates an inbound handshake identity frame (remotePeerId + GDOTMBC2 cert) against
     * the offline MIK-authorized device list snapshot and any previously advertised beacon cert hash.
     */
    internal fun verifyHandshakeIdentity(
      remotePeerId: String,
      certBytes: ByteArray,
      localPeerId: String,
      registry: MeshPeerRegistry,
      trustedDevices: TrustedDeviceDirectory,
      nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis()),
    ): Pair<CertTrustStatus, VerifiedBeaconCert?> {
      if (!MeshBeaconAuth.isValidPeerId(remotePeerId) || remotePeerId == localPeerId) {
        return CertTrustStatus.REJECTED to null
      }
      val expectedHash = registry.getUnverified(remotePeerId)?.certHashHex16
        ?: registry.get(remotePeerId)?.certHashHex16
      val cert = MeshBeaconAuth.parseAndVerifyBeaconCert(
        raw = certBytes,
        nowSec = nowSec,
        expectedPeerId = remotePeerId,
        expectedCertHashHex16 = expectedHash,
      ) ?: return CertTrustStatus.REJECTED to null

      val status = trustedDevices.evaluate(cert)
      return status to cert
    }

    internal fun formatNsdServiceName(peerId: String): String {
      require(MeshBeaconAuth.isValidPeerId(peerId)) {
        "NSD peerId must match full gdot-<32 hex> format"
      }
      val bytes = peerId.toByteArray(StandardCharsets.UTF_8)
      require(bytes.size <= MeshBeaconAuth.MAX_DNS_SD_LABEL_BYTES) {
        "NSD service name exceeds DNS-SD label limit"
      }
      return peerId
    }
  }

  private val running = AtomicBoolean(false)
  private var serverSocket: ServerSocket? = null
  private var udpSocket: DatagramSocket? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var nsdManager: NsdManager? = null
  private var registrationListener: NsdManager.RegistrationListener? = null
  private var discoveryListener: NsdManager.DiscoveryListener? = null

  private var listenerExecutor = MeshExecutors.newBoundedExecutor("gdot-lan-listen", coreThreads = 2, maxThreads = 2, queueCapacity = 4)
  private var ioExecutor = MeshExecutors.newBoundedExecutor("gdot-lan-io", coreThreads = 2, maxThreads = 8, queueCapacity = 32)
  private var scheduler: ScheduledExecutorService? = null

  @Volatile private var localBeaconCert: VerifiedBeaconCert? = null

  @Volatile var isHotspotHost: Boolean = false
    private set

  fun isRunning(): Boolean = running.get()

  /**
   * Installs or clears the DSK-signed GDOTMBC2 beacon certificate.
   * Rejects certs that are expired, malformed, or do not bind to this device's beaconSigner key.
   */
  fun setBeaconCert(cert: String?, nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis())): Boolean {
    if (cert == null) {
      localBeaconCert = null
      return true
    }
    val verified = MeshBeaconAuth.parseAndVerifyBeaconCert(
      raw = cert.toByteArray(StandardCharsets.UTF_8),
      nowSec = nowSec,
      expectedPeerId = localPeerId,
      expectedBeaconPubKey = beaconSigner.publicKeyBytes,
    ) ?: return false
    localBeaconCert = verified
    return true
  }

  fun getActiveBeaconCertExpiry(nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis())): Long? {
    val cert = localBeaconCert ?: return null
    return if (cert.expiresAtSec > nowSec) cert.expiresAtSec else null
  }

  private fun getValidLocalCert(nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis())): VerifiedBeaconCert? {
    val cert = localBeaconCert ?: return null
    return if (cert.expiresAtSec > nowSec) cert else null
  }

  fun start(): Boolean {
    if (!running.compareAndSet(false, true)) return true
    if (listenerExecutor.isShutdown) {
      listenerExecutor = MeshExecutors.newBoundedExecutor("gdot-lan-listen", coreThreads = 2, maxThreads = 2, queueCapacity = 4)
    }
    if (ioExecutor.isShutdown) {
      ioExecutor = MeshExecutors.newBoundedExecutor("gdot-lan-io", coreThreads = 2, maxThreads = 8, queueCapacity = 32)
    }
    try {
      acquireMulticastLock()
      val srv = ServerSocket(0)
      srv.reuseAddress = true
      serverSocket = srv
      val listenPort = srv.localPort

      listenerExecutor.execute { acceptLoop(srv) }
      startUdpDiscovery(listenPort)
      startNsd(listenPort)
      return true
    } catch (_: Throwable) {
      stop()
      return false
    }
  }

  fun stop() {
    if (!running.compareAndSet(true, false)) return
    try {
      scheduler?.shutdownNow()
    } catch (_: Throwable) {}
    scheduler = null

    try {
      registrationListener?.let { nsdManager?.unregisterService(it) }
    } catch (_: Throwable) {}
    try {
      discoveryListener?.let { nsdManager?.stopServiceDiscovery(it) }
    } catch (_: Throwable) {}
    registrationListener = null
    discoveryListener = null

    try {
      udpSocket?.close()
    } catch (_: Throwable) {}
    udpSocket = null

    try {
      serverSocket?.close()
    } catch (_: Throwable) {}
    serverSocket = null

    try {
      ioExecutor.shutdownNow()
    } catch (_: Throwable) {}
    try {
      listenerExecutor.shutdownNow()
    } catch (_: Throwable) {}

    try {
      if (multicastLock?.isHeld == true) {
        multicastLock?.release()
      }
    } catch (_: Throwable) {}
    multicastLock = null
    isHotspotHost = false
  }

  /**
   * Sends a payload ONLY to a MIK-verified peer, attaching our valid GDOTMBC2 certificate.
   */
  fun sendPacket(peerId: String, payload: ByteArray): Boolean {
    val cert = getValidLocalCert() ?: return false
    val peer = registry.get(peerId) ?: return false
    val host = peer.lanAddress ?: return false
    val port = peer.lanPort ?: return false
    if (!MeshBeaconAuth.isValidPort(port)) return false
    return try {
      Socket().use { socket ->
        socket.connect(InetSocketAddress(host, port), 5_000)
        socket.soTimeout = 15_000
        val out = BufferedOutputStream(socket.getOutputStream())
        MeshFraming.writeLengthPrefixed(out, localPeerId.toByteArray(StandardCharsets.UTF_8))
        MeshFraming.writeLengthPrefixed(out, cert.raw.toByteArray(StandardCharsets.UTF_8))
        MeshFraming.writeLengthPrefixed(out, payload)
        true
      }
    } catch (_: Throwable) {
      false
    }
  }

  /**
   * Explicit (never automatic) cert-exchange probe for an unverified peer endpoint.
   * Exchanges GDOTMBC2 certs with a zero-length marker frame and promotes the peer ONLY if
   * its cert chains to an ACTIVE device in the offline MIK-signed device list.
   */
  fun verifyPeerHandshake(peerId: String): Boolean {
    val cert = getValidLocalCert() ?: return false
    val candidate = registry.getUnverified(peerId) ?: registry.get(peerId) ?: return false
    val host = candidate.lanAddress ?: return false
    val port = candidate.lanPort ?: return false
    if (!MeshBeaconAuth.isValidPort(port)) return false
    return try {
      Socket().use { socket ->
        socket.connect(InetSocketAddress(host, port), 5_000)
        socket.soTimeout = 5_000
        val out = BufferedOutputStream(socket.getOutputStream())
        val input = BufferedInputStream(socket.getInputStream())
        MeshFraming.writeLengthPrefixed(out, localPeerId.toByteArray(StandardCharsets.UTF_8))
        MeshFraming.writeLengthPrefixed(out, cert.raw.toByteArray(StandardCharsets.UTF_8))
        MeshFraming.writeLengthPrefixed(out, ByteArray(0))

        val remoteIdBytes = readBoundedFrame(input, MeshBeaconAuth.MAX_PEER_ID_BYTES) ?: return false
        val remoteCertBytes = readBoundedFrame(input, MeshBeaconAuth.MAX_CERT_BYTES) ?: return false
        val remotePeerId = String(remoteIdBytes, StandardCharsets.UTF_8)
        if (remotePeerId != peerId) return false
        val (status, verifiedCert) = verifyHandshakeIdentity(
          remotePeerId = remotePeerId,
          certBytes = remoteCertBytes,
          localPeerId = localPeerId,
          registry = registry,
          trustedDevices = trustedDevices,
        )
        if (status == CertTrustStatus.TRUSTED && verifiedCert != null) {
          val rec = registry.upsert(remotePeerId, TRANSPORT_KIND) { r ->
            r.lanAddress = host
            r.lanPort = port
            r.certHashHex16 = verifiedCert.certHashHex16
            r.verifiedUserId = verifiedCert.userId
            r.verifiedDeviceId = verifiedCert.deviceId
          }
          listener.onPeerUpserted(rec)
          true
        } else {
          if (status == CertTrustStatus.REJECTED) {
            registry.removeUnverified(remotePeerId)
          }
          false
        }
      }
    } catch (_: Throwable) {
      false
    }
  }

  private fun acquireMulticastLock() {
    try {
      val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      val lock = wifi?.createMulticastLock("gdot_mesh_lan")
      lock?.setReferenceCounted(false)
      lock?.acquire()
      multicastLock = lock
    } catch (_: Throwable) {}
  }

  private fun acceptLoop(srv: ServerSocket) {
    while (running.get() && !srv.isClosed) {
      try {
        val client = srv.accept()
        MeshExecutors.executeOrClose(ioExecutor, client) { handleClientSocket(client) }
      } catch (_: Throwable) {
        if (!running.get()) break
      }
    }
  }

  private fun handleClientSocket(socket: Socket) {
    try {
      socket.use { s ->
        s.soTimeout = 15_000
        val input = BufferedInputStream(s.getInputStream())
        val remoteIp = s.inetAddress?.hostAddress
        if (remoteIp != null && !rateLimiter.tryAcquire(remoteIp)) return

        val peerIdBytes = readBoundedFrame(input, MeshBeaconAuth.MAX_PEER_ID_BYTES) ?: return
        val remotePeerId = String(peerIdBytes, StandardCharsets.UTF_8)
        val certBytes = readBoundedFrame(input, MeshBeaconAuth.MAX_CERT_BYTES) ?: return

        val (status, verifiedCert) = verifyHandshakeIdentity(
          remotePeerId = remotePeerId,
          certBytes = certBytes,
          localPeerId = localPeerId,
          registry = registry,
          trustedDevices = trustedDevices,
        )

        when (status) {
          CertTrustStatus.REJECTED -> {
            registry.removeUnverified(remotePeerId)
            return
          }
          CertTrustStatus.UNVERIFIED_UNKNOWN_SENDER -> {
            // Quarantine: no auto-connect, no traffic accepted, never emit onPeerFound.
            if (remoteIp != null && verifiedCert != null) {
              registry.upsertUnverified(remotePeerId, TRANSPORT_KIND) { r ->
                r.lanAddress = remoteIp
                r.certHashHex16 = verifiedCert.certHashHex16
              }
            }
            return
          }
          CertTrustStatus.TRUSTED -> {
            if (verifiedCert == null) return
            val rec = registry.upsert(remotePeerId, TRANSPORT_KIND) { r ->
              if (remoteIp != null) r.lanAddress = remoteIp
              r.certHashHex16 = verifiedCert.certHashHex16
              r.verifiedUserId = verifiedCert.userId
              r.verifiedDeviceId = verifiedCert.deviceId
            }
            listener.onPeerUpserted(rec)
          }
        }

        while (running.get()) {
          val packet = MeshFraming.readLengthPrefixed(input) ?: break
          if (packet.isEmpty()) {
            // Zero-length cert-exchange probe: respond with our own identity + cert if valid.
            val localCert = getValidLocalCert() ?: break
            val out = BufferedOutputStream(s.getOutputStream())
            MeshFraming.writeLengthPrefixed(out, localPeerId.toByteArray(StandardCharsets.UTF_8))
            MeshFraming.writeLengthPrefixed(out, localCert.raw.toByteArray(StandardCharsets.UTF_8))
            break
          }
          listener.onPacketReceived(remotePeerId, TRANSPORT_KIND, packet)
        }
      }
    } catch (_: Throwable) {}
  }

  private fun startUdpDiscovery(tcpPort: Int) {
    try {
      val sock = DatagramSocket(null).apply {
        reuseAddress = true
        broadcast = true
        bind(InetSocketAddress(UDP_DISCOVERY_PORT))
      }
      udpSocket = sock

      listenerExecutor.execute {
        val buf = ByteArray(MeshBeaconAuth.MAX_BEACON_BYTES + 1)
        while (running.get() && !sock.isClosed) {
          try {
            val pkt = DatagramPacket(buf, buf.size)
            sock.receive(pkt)
            if (pkt.length > MeshBeaconAuth.MAX_BEACON_BYTES) continue
            val raw = pkt.data.copyOfRange(pkt.offset, pkt.offset + pkt.length)
            handleBeacon(raw, pkt.address?.hostAddress)
          } catch (_: Throwable) {
            if (!running.get()) break
          }
        }
      }

      val sched = Executors.newSingleThreadScheduledExecutor { r ->
        java.lang.Thread(r, "gdot-lan-beacon").apply { isDaemon = true }
      }
      scheduler = sched
      sched.scheduleWithFixedDelay(
        { broadcastBeacon(sock, tcpPort) },
        0L,
        3_000L,
        TimeUnit.MILLISECONDS,
      )
    } catch (_: Throwable) {}
  }

  internal fun handleBeacon(
    raw: ByteArray,
    senderIp: String?,
    nowMs: Long = System.currentTimeMillis(),
  ): Boolean = processBeaconPacket(
    raw = raw,
    senderIp = senderIp,
    localPeerId = localPeerId,
    registry = registry,
    listener = listener,
    rateLimiter = rateLimiter,
    replayCache = replayCache,
    nowMs = nowMs,
  )

  private fun broadcastBeacon(sock: DatagramSocket, tcpPort: Int) {
    if (!running.get() || sock.isClosed || !MeshBeaconAuth.isValidPort(tcpPort)) return
    val cert = getValidLocalCert() ?: return // Never broadcast uncertified beacons.
    var detectedHotspot = false
    val targets = LinkedHashSet<InetAddress>()
    try {
      val ifaces = NetworkInterface.getNetworkInterfaces()
      while (ifaces != null && ifaces.hasMoreElements()) {
        val iface = ifaces.nextElement()
        if (!iface.isUp || iface.isLoopback) continue
        val nameLower = iface.name.lowercase()
        if (HOTSPOT_IFACE_PREFIXES.any { nameLower.startsWith(it) }) {
          detectedHotspot = true
        }
        for (addr in iface.interfaceAddresses) {
          val inet = addr.address
          if (inet !is Inet4Address || inet.isLoopbackAddress) continue
          val bcast = addr.broadcast
          if (bcast != null) {
            targets.add(bcast)
          }
        }
      }
    } catch (_: Throwable) {}

    isHotspotHost = detectedHotspot
    try {
      targets.add(InetAddress.getByName("255.255.255.255"))
    } catch (_: Throwable) {}

    val payload = try {
      MeshBeaconAuth.buildSignedBeacon(beaconSigner, tcpPort, detectedHotspot, cert.certHashHex16)
        .toByteArray(StandardCharsets.UTF_8)
    } catch (_: Throwable) {
      return
    }

    for (target in targets) {
      try {
        sock.send(DatagramPacket(payload, payload.size, target, UDP_DISCOVERY_PORT))
      } catch (_: Throwable) {}
    }
  }

  private fun startNsd(tcpPort: Int) {
    val cert = getValidLocalCert() ?: return
    try {
      val mgr = context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
        ?: return
      nsdManager = mgr

      val serviceName = try {
        formatNsdServiceName(localPeerId)
      } catch (_: Throwable) {
        return
      }

      val serviceInfo = NsdServiceInfo().apply {
        this.serviceName = serviceName
        serviceType = NSD_SERVICE_TYPE
        port = tcpPort
        val txt = MeshBeaconAuth.buildSignedNsdTxt(beaconSigner, cert.certHashHex16)
        for ((k, v) in txt) {
          setAttribute(k, v)
        }
      }
      val regListener = object : NsdManager.RegistrationListener {
        override fun onServiceRegistered(info: NsdServiceInfo) {}
        override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {}
        override fun onServiceUnregistered(info: NsdServiceInfo) {}
        override fun onUnregistrationFailed(info: NsdServiceInfo, errorCode: Int) {}
      }
      registrationListener = regListener
      mgr.registerService(serviceInfo, NsdManager.PROTOCOL_DNS_SD, regListener)

      val discListener = object : NsdManager.DiscoveryListener {
        override fun onDiscoveryStarted(regType: String) {}
        override fun onServiceFound(service: NsdServiceInfo) {
          if (!service.serviceType.contains("_gdotmesh")) return
          if (service.serviceName == localPeerId) return
          if (!MeshBeaconAuth.isValidPeerId(service.serviceName)) return
          @Suppress("DEPRECATION")
          mgr.resolveService(
            service,
            object : NsdManager.ResolveListener {
              override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
              override fun onServiceResolved(resolved: NsdServiceInfo) {
                @Suppress("DEPRECATION")
                val host = resolved.host?.hostAddress ?: return
                if (!rateLimiter.tryAcquire(host)) return
                if (!MeshBeaconAuth.isValidPort(resolved.port)) return
                val attrs = resolved.attributes.mapValues { (_, v) ->
                  String(v, StandardCharsets.UTF_8)
                }
                val verified = MeshBeaconAuth.verifyNsdTxt(
                  attrs = attrs,
                  expectedServiceName = resolved.serviceName,
                  localPeerId = localPeerId,
                ) ?: return
                val existingVerified = registry.get(verified.peerId)
                if (existingVerified != null && existingVerified.certHashHex16 == verified.certHashHex16) {
                  val record = registry.upsert(verified.peerId, TRANSPORT_KIND) { r ->
                    r.lanAddress = host
                    r.lanPort = resolved.port
                  }
                  listener.onPeerUpserted(record)
                } else {
                  registry.upsertUnverified(verified.peerId, TRANSPORT_KIND) { r ->
                    r.lanAddress = host
                    r.lanPort = resolved.port
                    r.certHashHex16 = verified.certHashHex16
                  }
                }
              }
            },
          )
        }
        override fun onServiceLost(service: NsdServiceInfo) {
          val peerId = service.serviceName
          if (MeshBeaconAuth.isValidPeerId(peerId) && peerId != localPeerId) {
            listener.onPeerTransportLost(peerId, TRANSPORT_KIND)
          }
        }
        override fun onDiscoveryStopped(serviceType: String) {}
        override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {}
        override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
      }
      discoveryListener = discListener
      mgr.discoverServices(NSD_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discListener)
    } catch (_: Throwable) {}
  }
}
