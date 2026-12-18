package expo.modules.gdotmesh

import android.content.Intent
import android.util.Base64
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID
import java.util.concurrent.Executors

class GdotMeshModule : Module(), MeshTransportListener {
  private val peerRegistry = MeshPeerRegistry()
  private val sendExecutor = Executors.newCachedThreadPool()

  private var localPeerId: String = "gdot-" + UUID.randomUUID().toString().replace("-", "").take(12)
  private var lanTransport: LanHotspotTransport? = null
  private var wifiDirectTransport: WifiDirectTransport? = null
  private var classicBtTransport: ClassicBtTransport? = null
  private var bleTransport: BleMeshTransport? = null
  @Volatile private var isRunning: Boolean = false

  override fun definition() = ModuleDefinition {
    Name("GdotMesh")

    Events(
      "onPeerFound",
      "onPeerLost",
      "onPacketReceived",
      "onPairStateChanged",
      "onTransportStatusChanged",
    )

    AsyncFunction("getCapabilities") { promise: Promise ->
      promise.resolve(
        mapOf(
          "platform" to "android",
          "supportedTransports" to listOf("lan", "wifi_direct", "classic_bt", "ble"),
          "unsupportedTransports" to mapOf(
            "multipeer" to "Apple MultipeerConnectivity is iOS-only",
          ),
          "supportsClassicPairing" to true,
          "lan" to true,
          "wifiDirect" to true,
          "multipeer" to false,
          "classicBt" to true,
          "ble" to true,
        ),
      )
    }

    AsyncFunction("start") { config: Map<String, Any?>, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val customId = config["localPeerId"] as? String
      if (!customId.isNullOrBlank()) {
        localPeerId = customId
      }
      val enableLan = (config["enableLanHotspot"] as? Boolean) ?: true
      val enableWifiDirect = (config["enableWifiDirect"] as? Boolean) ?: true
      val enableClassicBt = (config["enableClassicBt"] as? Boolean) ?: true
      val enableBle = (config["enableBle"] as? Boolean) ?: true

      try {
        stopInternal()

        try {
          val svcIntent = Intent(ctx, GdotMeshForegroundService::class.java)
          ContextCompat.startForegroundService(ctx, svcIntent)
        } catch (_: Throwable) {
          // Service may not start if notification/FGS permission is missing; transports still run in foreground.
        }

        if (enableLan) {
          lanTransport = LanHotspotTransport(ctx, localPeerId, peerRegistry, this@GdotMeshModule).also {
            it.start()
          }
        }
        if (enableWifiDirect) {
          wifiDirectTransport = WifiDirectTransport(ctx, localPeerId, peerRegistry, this@GdotMeshModule).also {
            it.start()
          }
        }
        if (enableClassicBt) {
          classicBtTransport = ClassicBtTransport(ctx, localPeerId, peerRegistry, this@GdotMeshModule).also {
            it.start()
          }
        }
        if (enableBle) {
          bleTransport = BleMeshTransport(ctx, localPeerId, peerRegistry, this@GdotMeshModule).also {
            it.start()
          }
        }

        isRunning = true
        emitStatus()
        promise.resolve(true)
      } catch (t: Throwable) {
        promise.reject("MESH_START_FAILED", t.message ?: "Failed to start mesh", t)
      }
    }

    AsyncFunction("stop") { promise: Promise ->
      stopInternal()
      emitStatus()
      promise.resolve(true)
    }

    AsyncFunction("getStatus") { promise: Promise ->
      promise.resolve(buildStatusMap())
    }

    AsyncFunction("getPeers") { promise: Promise ->
      promise.resolve(peerRegistry.listAll().map { it.toMap() })
    }

    AsyncFunction("sendPacket") {
      peerId: String,
      transport: String,
      base64Data: String,
      promise: Promise ->
      sendExecutor.execute {
        try {
          val bytes = Base64.decode(base64Data, Base64.DEFAULT)
          val ok = when (transport) {
            "lan" -> lanTransport?.sendPacket(peerId, bytes) ?: false
            "wifi_direct" -> wifiDirectTransport?.sendPacket(peerId, bytes) ?: false
            "classic_bt" -> classicBtTransport?.sendPacket(peerId, bytes) ?: false
            "ble" -> bleTransport?.sendPacket(peerId, bytes) ?: false
            else -> false
          }
          promise.resolve(ok)
        } catch (_: Throwable) {
          promise.resolve(false)
        }
      }
    }

    AsyncFunction("requestClassicPair") { peerId: String, promise: Promise ->
      val ok = classicBtTransport?.requestClassicPair(peerId) ?: run {
        val ctx = appContext.reactContext ?: return@run false
        ClassicBtTransport(ctx, localPeerId, peerRegistry, this@GdotMeshModule).requestClassicPair(peerId)
      }
      promise.resolve(ok)
    }

    AsyncFunction("makeDiscoverable") { seconds: Int, promise: Promise ->
      val ok = classicBtTransport?.makeDiscoverable(appContext.currentActivity, seconds) ?: false
      promise.resolve(ok)
    }
  }

  private fun stopInternal() {
    isRunning = false
    lanTransport?.stop()
    wifiDirectTransport?.stop()
    classicBtTransport?.stop()
    bleTransport?.stop()
    lanTransport = null
    wifiDirectTransport = null
    classicBtTransport = null
    bleTransport = null
    peerRegistry.clear()
    try {
      appContext.reactContext?.let { ctx ->
        ctx.stopService(Intent(ctx, GdotMeshForegroundService::class.java))
      }
    } catch (_: Throwable) {}
  }

  private fun buildStatusMap(): Map<String, Any?> {
    val active = mutableListOf<String>()
    if (lanTransport?.isRunning() == true) active.add("lan")
    if (wifiDirectTransport?.isRunning() == true) active.add("wifi_direct")
    if (classicBtTransport?.isRunning() == true) active.add("classic_bt")
    if (bleTransport?.isRunning() == true) active.add("ble")
    return mapOf(
      "running" to isRunning,
      "activeTransports" to active,
      "peerCount" to peerRegistry.listAll().size,
      "isHotspotHost" to (lanTransport?.isHotspotHost ?: false),
    )
  }

  private fun emitStatus() {
    try {
      sendEvent("onTransportStatusChanged", buildStatusMap())
    } catch (_: Throwable) {}
  }

  override fun onPeerUpserted(record: MeshPeerRecord) {
    try {
      sendEvent("onPeerFound", record.toMap())
    } catch (_: Throwable) {}
  }

  override fun onPeerTransportLost(peerId: String, transport: String) {
    val removedCompletely = peerRegistry.removeTransport(peerId, transport)
    if (removedCompletely) {
      try {
        sendEvent("onPeerLost", mapOf("peerId" to peerId))
      } catch (_: Throwable) {}
    } else {
      peerRegistry.get(peerId)?.let { onPeerUpserted(it) }
    }
  }

  override fun onPacketReceived(peerId: String, transport: String, data: ByteArray) {
    try {
      val b64 = Base64.encodeToString(data, Base64.NO_WRAP)
      sendEvent(
        "onPacketReceived",
        mapOf(
          "peerId" to peerId,
          "transport" to transport,
          "base64Data" to b64,
          "receivedAt" to System.currentTimeMillis(),
        ),
      )
    } catch (_: Throwable) {}
  }

  override fun onPairStateChanged(peerId: String, state: String, reason: String?) {
    try {
      sendEvent(
        "onPairStateChanged",
        mapOf(
          "peerId" to peerId,
          "state" to state,
          "reason" to reason,
        ),
      )
    } catch (_: Throwable) {}
  }
}
