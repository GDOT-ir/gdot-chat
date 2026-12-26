package expo.modules.gdotmesh

import android.content.Intent
import android.util.Base64
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

class GdotMeshModule : Module(), MeshTransportListener {
  private val peerRegistry = MeshPeerRegistry()
  private val trustedDevices = TrustedDeviceDirectory()
  private val sendExecutor = MeshExecutors.newBoundedExecutor(
    namePrefix = "gdot-mesh-send",
    coreThreads = 2,
    maxThreads = 4,
    queueCapacity = 32,
  )
  private val beaconSigner: BeaconSigner = EcP256BeaconSigner()

  // Full 37-char gdot-<32 hex> peerId cryptographically bound to SHA-256(beaconSigner.publicKeyBytes).
  private val localPeerId: String = beaconSigner.peerId
  @Volatile private var localBeaconCertRaw: String? = null
  @Volatile private var localBeaconCertExpiresAtSec: Long? = null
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

    OnDestroy {
      stopInternal()
      try {
        sendExecutor.shutdownNow()
      } catch (_: Throwable) {}
    }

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

    AsyncFunction("setBeaconCert") { cert: String?, promise: Promise ->
      if (cert == null) {
        localBeaconCertRaw = null
        localBeaconCertExpiresAtSec = null
        lanTransport?.setBeaconCert(null)
        emitStatus()
        promise.resolve(true)
        return@AsyncFunction
      }
      val nowSec = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis())
      val verified = MeshBeaconAuth.parseAndVerifyBeaconCert(
        raw = cert.toByteArray(Charsets.UTF_8),
        nowSec = nowSec,
        expectedPeerId = localPeerId,
        expectedBeaconPubKey = beaconSigner.publicKeyBytes,
      )
      if (verified == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      localBeaconCertRaw = cert
      localBeaconCertExpiresAtSec = verified.expiresAtSec
      lanTransport?.setBeaconCert(cert, nowSec)
      emitStatus()
      promise.resolve(true)
    }

    AsyncFunction("setTrustedDeviceKeys") {
      knownUserIds: List<String>,
      devices: List<Map<String, Any?>>,
      promise: Promise ->
      val parsed = ArrayList<TrustedDeviceKey>(devices.size)
      val activePairs = HashSet<String>()
      for (entry in devices) {
        val userId = entry["userId"] as? String ?: continue
        val deviceId = entry["deviceId"] as? String ?: continue
        val dskB64 = entry["dskPublicBase64Url"] as? String ?: continue
        val dskBytes = MeshBeaconAuth.base64UrlDecode(dskB64) ?: continue
        if (dskBytes.size != 65 || dskBytes[0] != 0x04.toByte()) continue
        parsed.add(TrustedDeviceKey(userId, deviceId, dskBytes))
        activePairs.add("$userId|$deviceId")
      }
      trustedDevices.replaceSnapshot(knownUserIds.toSet(), parsed)

      // Immediately evict any already-connected verified peer whose device was revoked/removed.
      val revokedPeerIds = peerRegistry.evictUnverifiedOrRevoked { rec ->
        val uid = rec.verifiedUserId
        val did = rec.verifiedDeviceId
        uid != null && did != null && !activePairs.contains("$uid|$did")
      }
      for (peerId in revokedPeerIds) {
        try {
          sendEvent("onPeerLost", mapOf("peerId" to peerId))
        } catch (_: Throwable) {}
      }
      emitStatus()
      promise.resolve(true)
    }

    AsyncFunction("getUnverifiedPeers") { promise: Promise ->
      promise.resolve(peerRegistry.listUnverified().map { it.toMap() })
    }

    AsyncFunction("verifyPeerHandshake") { peerId: String, promise: Promise ->
      try {
        sendExecutor.execute {
          val ok = lanTransport?.verifyPeerHandshake(peerId) ?: false
          promise.resolve(ok)
        }
      } catch (_: RejectedExecutionException) {
        promise.resolve(false)
      }
    }

    AsyncFunction("start") { config: Map<String, Any?>, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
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
          lanTransport = LanHotspotTransport(
            context = ctx,
            localPeerId = localPeerId,
            registry = peerRegistry,
            listener = this@GdotMeshModule,
            beaconSigner = beaconSigner,
            trustedDevices = trustedDevices,
          ).also {
            localBeaconCertRaw?.let { cert -> it.setBeaconCert(cert) }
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
      try {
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
      } catch (_: RejectedExecutionException) {
        promise.resolve(false)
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
    val nowSec = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis())
    val certExp = localBeaconCertExpiresAtSec?.takeIf { it > nowSec }
    return mapOf(
      "running" to isRunning,
      "activeTransports" to active,
      "peerCount" to peerRegistry.listAll().size,
      "unverifiedPeerCount" to peerRegistry.unverifiedSize(),
      "isHotspotHost" to (lanTransport?.isHotspotHost ?: false),
      "localPeerId" to localPeerId,
      "beaconPublicKey" to MeshBeaconAuth.base64UrlEncode(beaconSigner.publicKeyBytes),
      "hasValidBeaconCert" to (certExp != null),
      "beaconCertExpiresAt" to certExp,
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
