package expo.modules.gdotmesh

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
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
 * Works identically on:
 * - Devices connected to the same Wi-Fi router, AND
 * - A phone running a mobile hotspot (even with mobile data OFF) + other phones
 *   connected to that hotspot — including the hotspot host phone itself as a full peer.
 *
 * Discovery combines Android NSD (_gdotmesh._tcp.) with UDP broadcast beacons
 * across every active non-loopback IPv4 NetworkInterface (including hotspot
 * interfaces like ap0, wlan1, swlan0, softap0). Data is exchanged over direct
 * framed TCP sockets.
 */
class LanHotspotTransport(
  private val context: Context,
  private val localPeerId: String,
  private val registry: MeshPeerRegistry,
  private val listener: MeshTransportListener,
) {
  companion object {
    const val TRANSPORT_KIND = "lan"
    const val NSD_SERVICE_TYPE = "_gdotmesh._tcp."
    const val UDP_DISCOVERY_PORT = 45454
    const val BEACON_PREFIX = "GDOTMESH1|"
    private val HOTSPOT_IFACE_PREFIXES = listOf("ap", "swlan", "softap", "wlan1", "rndis", "tether")
  }

  private val running = AtomicBoolean(false)
  private var serverSocket: ServerSocket? = null
  private var udpSocket: DatagramSocket? = null
  private var multicastLock: WifiManager.MulticastLock? = null
  private var nsdManager: NsdManager? = null
  private var registrationListener: NsdManager.RegistrationListener? = null
  private var discoveryListener: NsdManager.DiscoveryListener? = null

  private var ioExecutor = Executors.newCachedThreadPool()
  private var scheduler: ScheduledExecutorService? = null

  @Volatile var isHotspotHost: Boolean = false
    private set

  fun isRunning(): Boolean = running.get()

  fun start(): Boolean {
    if (!running.compareAndSet(false, true)) return true
    if (ioExecutor.isShutdown) {
      ioExecutor = Executors.newCachedThreadPool()
    }
    try {
      acquireMulticastLock()
      val srv = ServerSocket(0)
      srv.reuseAddress = true
      serverSocket = srv
      val listenPort = srv.localPort

      ioExecutor.execute { acceptLoop(srv) }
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
      if (multicastLock?.isHeld == true) {
        multicastLock?.release()
      }
    } catch (_: Throwable) {}
    multicastLock = null
    isHotspotHost = false
  }

  fun sendPacket(peerId: String, payload: ByteArray): Boolean {
    val peer = registry.get(peerId) ?: return false
    val host = peer.lanAddress ?: return false
    val port = peer.lanPort ?: return false
    return try {
      Socket().use { socket ->
        socket.connect(InetSocketAddress(host, port), 5_000)
        socket.soTimeout = 15_000
        val out = BufferedOutputStream(socket.getOutputStream())
        // Prefix sender peerId frame followed by the encrypted MeshEnvelope payload.
        val idBytes = localPeerId.toByteArray(StandardCharsets.UTF_8)
        MeshFraming.writeLengthPrefixed(out, idBytes)
        MeshFraming.writeLengthPrefixed(out, payload)
        true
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
        ioExecutor.execute { handleClientSocket(client) }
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
        val peerIdBytes = MeshFraming.readLengthPrefixed(input) ?: return
        val remotePeerId = String(peerIdBytes, StandardCharsets.UTF_8)
        val remoteIp = s.inetAddress?.hostAddress
        while (running.get()) {
          val packet = MeshFraming.readLengthPrefixed(input) ?: break
          if (remotePeerId.isNotEmpty() && remotePeerId != localPeerId) {
            if (remoteIp != null) {
              val rec = registry.upsert(remotePeerId, TRANSPORT_KIND) { r ->
                r.lanAddress = remoteIp
              }
              listener.onPeerUpserted(rec)
            }
            listener.onPacketReceived(remotePeerId, TRANSPORT_KIND, packet)
          }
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

      ioExecutor.execute {
        val buf = ByteArray(512)
        while (running.get() && !sock.isClosed) {
          try {
            val pkt = DatagramPacket(buf, buf.size)
            sock.receive(pkt)
            val msg = String(pkt.data, pkt.offset, pkt.length, StandardCharsets.UTF_8)
            handleBeacon(msg, pkt.address?.hostAddress)
          } catch (_: Throwable) {
            if (!running.get()) break
          }
        }
      }

      val sched = Executors.newSingleThreadScheduledExecutor()
      scheduler = sched
      sched.scheduleWithFixedDelay(
        { broadcastBeacon(sock, tcpPort) },
        0L,
        3_000L,
        TimeUnit.MILLISECONDS,
      )
    } catch (_: Throwable) {}
  }

  private fun handleBeacon(message: String, senderIp: String?) {
    if (senderIp.isNullOrBlank() || !message.startsWith(BEACON_PREFIX)) return
    val parts = message.split("|")
    if (parts.size < 4) return
    val remotePeerId = parts[1]
    val remotePort = parts[2].toIntOrNull() ?: return
    val remoteIsHotspotHost = parts[3] == "1"
    if (remotePeerId.isBlank() || remotePeerId == localPeerId) return

    val record = registry.upsert(remotePeerId, TRANSPORT_KIND) { r ->
      r.lanAddress = senderIp
      r.lanPort = remotePort
      r.isHotspotHost = remoteIsHotspotHost
    }
    listener.onPeerUpserted(record)
  }

  private fun broadcastBeacon(sock: DatagramSocket, tcpPort: Int) {
    if (!running.get() || sock.isClosed) return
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

    val payload = "$BEACON_PREFIX$localPeerId|$tcpPort|${if (detectedHotspot) "1" else "0"}"
      .toByteArray(StandardCharsets.UTF_8)

    for (target in targets) {
      try {
        sock.send(DatagramPacket(payload, payload.size, target, UDP_DISCOVERY_PORT))
      } catch (_: Throwable) {}
    }
  }

  private fun startNsd(tcpPort: Int) {
    try {
      val mgr = context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
        ?: return
      nsdManager = mgr

      val serviceInfo = NsdServiceInfo().apply {
        serviceName = "gdot-${localPeerId.take(12)}"
        serviceType = NSD_SERVICE_TYPE
        port = tcpPort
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
          if (service.serviceName.contains(localPeerId.take(12))) return
          @Suppress("DEPRECATION")
          mgr.resolveService(
            service,
            object : NsdManager.ResolveListener {
              override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
              override fun onServiceResolved(resolved: NsdServiceInfo) {
                @Suppress("DEPRECATION")
                val host = resolved.host?.hostAddress ?: return
                val peerId = resolved.serviceName.removePrefix("gdot-")
                if (peerId.isBlank() || peerId == localPeerId.take(12)) return
                val record = registry.upsert(peerId, TRANSPORT_KIND) { r ->
                  r.lanAddress = host
                  r.lanPort = resolved.port
                }
                listener.onPeerUpserted(record)
              }
            },
          )
        }
        override fun onServiceLost(service: NsdServiceInfo) {
          val peerId = service.serviceName.removePrefix("gdot-")
          if (peerId.isNotBlank()) {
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
