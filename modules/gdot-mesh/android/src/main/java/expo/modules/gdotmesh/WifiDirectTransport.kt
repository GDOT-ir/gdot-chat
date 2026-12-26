package expo.modules.gdotmesh

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.wifi.p2p.WifiP2pDevice
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Looper
import androidx.core.content.ContextCompat
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android Wi-Fi Direct (WifiP2pManager) peer-to-peer mesh transport.
 * Uses pure AOSP WifiP2pManager with zero Google Play Services.
 */
class WifiDirectTransport(
  private val context: Context,
  private val localPeerId: String,
  private val registry: MeshPeerRegistry,
  private val listener: MeshTransportListener,
) {
  companion object {
    const val TRANSPORT_KIND = "wifi_direct"
    const val P2P_TCP_PORT = 45455
  }

  private val running = AtomicBoolean(false)
  private var manager: WifiP2pManager? = null
  private var channel: WifiP2pManager.Channel? = null
  private var receiver: BroadcastReceiver? = null
  private var serverSocket: ServerSocket? = null
  private val peerAddresses = ConcurrentHashMap<String, String>()
  private var groupOwnerAddress: String? = null
  private var listenerExecutor = MeshExecutors.newBoundedExecutor("gdot-wfd-listen", coreThreads = 1, maxThreads = 1, queueCapacity = 2)
  private var ioExecutor = MeshExecutors.newBoundedExecutor("gdot-wfd-io", coreThreads = 2, maxThreads = 8, queueCapacity = 32)

  fun isRunning(): Boolean = running.get()

  private fun hasPermissions(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.NEARBY_WIFI_DEVICES,
      ) == PackageManager.PERMISSION_GRANTED
    } else {
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.ACCESS_FINE_LOCATION,
      ) == PackageManager.PERMISSION_GRANTED
    }
  }

  @SuppressLint("MissingPermission")
  fun start(): Boolean {
    if (!hasPermissions()) return false
    if (!running.compareAndSet(false, true)) return true
    if (listenerExecutor.isShutdown) {
      listenerExecutor = MeshExecutors.newBoundedExecutor("gdot-wfd-listen", coreThreads = 1, maxThreads = 1, queueCapacity = 2)
    }
    if (ioExecutor.isShutdown) {
      ioExecutor = MeshExecutors.newBoundedExecutor("gdot-wfd-io", coreThreads = 2, maxThreads = 8, queueCapacity = 32)
    }
    try {
      val mgr = context.applicationContext.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
        ?: run {
          running.set(false)
          return false
        }
      val ch = mgr.initialize(context.applicationContext, Looper.getMainLooper(), null)
      manager = mgr
      channel = ch

      val filter = IntentFilter().apply {
        addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
        addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
      }
      val rx = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
          when (intent.action) {
            WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
              if (hasPermissions()) {
                mgr.requestPeers(ch) { peerList ->
                  for (dev: WifiP2pDevice in peerList.deviceList) {
                    val pid = "p2p-" + dev.deviceAddress.replace(":", "").lowercase()
                    val rec = registry.upsert(pid, TRANSPORT_KIND) { r ->
                      r.displayHint = dev.deviceName?.take(16)
                    }
                    listener.onPeerUpserted(rec)
                  }
                }
              }
            }
            WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
              mgr.requestConnectionInfo(ch) { info: WifiP2pInfo? ->
                if (info != null && info.groupFormed) {
                  groupOwnerAddress = info.groupOwnerAddress?.hostAddress
                  if (info.isGroupOwner) {
                    startTcpServer()
                  }
                }
              }
            }
          }
        }
      }
      receiver = rx
      ContextCompat.registerReceiver(context.applicationContext, rx, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
      mgr.discoverPeers(ch, object : WifiP2pManager.ActionListener {
        override fun onSuccess() {}
        override fun onFailure(reason: Int) {}
      })
      startTcpServer()
      return true
    } catch (_: Throwable) {
      stop()
      return false
    }
  }

  fun stop() {
    if (!running.compareAndSet(true, false)) return
    try {
      receiver?.let { context.applicationContext.unregisterReceiver(it) }
    } catch (_: Throwable) {}
    receiver = null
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
    peerAddresses.clear()
    groupOwnerAddress = null
  }

  fun sendPacket(peerId: String, payload: ByteArray): Boolean {
    val host = peerAddresses[peerId] ?: groupOwnerAddress ?: return false
    return try {
      Socket().use { socket ->
        socket.connect(InetSocketAddress(host, P2P_TCP_PORT), 5_000)
        socket.soTimeout = 15_000
        val out = BufferedOutputStream(socket.getOutputStream())
        MeshFraming.writeLengthPrefixed(out, localPeerId.toByteArray(StandardCharsets.UTF_8))
        MeshFraming.writeLengthPrefixed(out, payload)
        true
      }
    } catch (_: Throwable) {
      false
    }
  }

  private fun startTcpServer() {
    if (serverSocket != null && !serverSocket!!.isClosed) return
    try {
      val srv = ServerSocket(P2P_TCP_PORT)
      srv.reuseAddress = true
      serverSocket = srv
      listenerExecutor.execute {
        while (running.get() && !srv.isClosed) {
          try {
            val client = srv.accept()
            MeshExecutors.executeOrClose(ioExecutor, client) { handleSocket(client) }
          } catch (_: Throwable) {
            if (!running.get()) break
          }
        }
      }
    } catch (_: Throwable) {}
  }

  private fun handleSocket(socket: Socket) {
    try {
      socket.use { s ->
        s.soTimeout = 15_000
        val input = BufferedInputStream(s.getInputStream())
        val peerIdBytes = MeshFraming.readLengthPrefixed(input) ?: return
        if (peerIdBytes.size > MeshBeaconAuth.MAX_PEER_ID_BYTES) return
        val remotePeerId = String(peerIdBytes, StandardCharsets.UTF_8)
        if (!MeshBeaconAuth.isValidTransportPeerId(remotePeerId) || remotePeerId == localPeerId) return
        val remoteIp = s.inetAddress?.hostAddress
        if (remoteIp != null && remotePeerId.isNotBlank()) {
          peerAddresses[remotePeerId] = remoteIp
          val rec = registry.upsert(remotePeerId, TRANSPORT_KIND)
          listener.onPeerUpserted(rec)
        }
        while (running.get()) {
          val packet = MeshFraming.readLengthPrefixed(input) ?: break
          if (remotePeerId.isNotBlank() && remotePeerId != localPeerId) {
            listener.onPacketReceived(remotePeerId, TRANSPORT_KIND, packet)
          }
        }
      }
    } catch (_: Throwable) {}
  }
}
