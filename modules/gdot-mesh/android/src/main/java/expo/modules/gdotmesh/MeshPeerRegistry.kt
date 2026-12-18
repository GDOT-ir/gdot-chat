package expo.modules.gdotmesh

import java.util.concurrent.ConcurrentHashMap

data class MeshPeerRecord(
  val peerId: String,
  val transports: MutableSet<String> = mutableSetOf(),
  var displayHint: String? = null,
  var pairedClassicBt: Boolean = false,
  var classicBtAddress: String? = null,
  var rssi: Int? = null,
  var lanAddress: String? = null,
  var lanPort: Int? = null,
  var isHotspotHost: Boolean = false,
  var lastSeenAt: Long = System.currentTimeMillis(),
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "peerId" to peerId,
    "transports" to transports.toList(),
    "displayHint" to displayHint,
    "pairedClassicBt" to pairedClassicBt,
    "classicBtAddress" to classicBtAddress,
    "rssi" to rssi,
    "lanAddress" to lanAddress,
    "lanPort" to lanPort,
    "isHotspotHost" to isHotspotHost,
    "lastSeenAt" to lastSeenAt,
  )
}

interface MeshTransportListener {
  fun onPeerUpserted(record: MeshPeerRecord)
  fun onPeerTransportLost(peerId: String, transport: String)
  fun onPacketReceived(peerId: String, transport: String, data: ByteArray)
  fun onPairStateChanged(peerId: String, state: String, reason: String? = null)
}

class MeshPeerRegistry {
  private val peers = ConcurrentHashMap<String, MeshPeerRecord>()

  @Synchronized
  fun upsert(
    peerId: String,
    transport: String,
    update: (MeshPeerRecord) -> Unit = {},
  ): MeshPeerRecord {
    val existing = peers[peerId] ?: MeshPeerRecord(peerId = peerId).also { peers[peerId] = it }
    existing.transports.add(transport)
    existing.lastSeenAt = System.currentTimeMillis()
    update(existing)
    return existing
  }

  @Synchronized
  fun removeTransport(peerId: String, transport: String): Boolean {
    val existing = peers[peerId] ?: return false
    existing.transports.remove(transport)
    if (existing.transports.isEmpty()) {
      peers.remove(peerId)
      return true
    }
    return false
  }

  @Synchronized
  fun get(peerId: String): MeshPeerRecord? = peers[peerId]

  @Synchronized
  fun findByClassicBtAddress(address: String): MeshPeerRecord? =
    peers.values.firstOrNull { it.classicBtAddress.equals(address, ignoreCase = true) }

  @Synchronized
  fun listAll(): List<MeshPeerRecord> = peers.values.toList()

  @Synchronized
  fun clear() {
    peers.clear()
  }
}
