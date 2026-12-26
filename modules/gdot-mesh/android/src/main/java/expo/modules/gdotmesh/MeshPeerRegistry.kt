package expo.modules.gdotmesh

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
  var certHashHex16: String? = null,
  var verifiedUserId: String? = null,
  var verifiedDeviceId: String? = null,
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
    "certHashHex16" to certHashHex16,
    "verifiedUserId" to verifiedUserId,
    "verifiedDeviceId" to verifiedDeviceId,
    "lastSeenAt" to lastSeenAt,
  )
}

interface MeshTransportListener {
  fun onPeerUpserted(record: MeshPeerRecord)
  fun onPeerTransportLost(peerId: String, transport: String)
  fun onPacketReceived(peerId: String, transport: String, data: ByteArray)
  fun onPairStateChanged(peerId: String, state: String, reason: String? = null)
}

/**
 * Holds MIK-verified peers (capped at MAX_PEERS = 64) separately from quarantined unverified
 * senders (capped at MAX_UNVERIFIED_PEERS = 16). Unverified peers never auto-connect and never
 * evict verified peers.
 */
class MeshPeerRegistry(
  private val maxPeers: Int = MAX_PEERS,
  private val maxUnverifiedPeers: Int = MAX_UNVERIFIED_PEERS,
) {
  companion object {
    const val MAX_PEERS = 64
    const val MAX_UNVERIFIED_PEERS = 16
  }

  private val peers = LinkedHashMap<String, MeshPeerRecord>()
  private val unverifiedPeers = LinkedHashMap<String, MeshPeerRecord>()

  @Synchronized
  fun upsert(
    peerId: String,
    transport: String,
    nowMs: Long = System.currentTimeMillis(),
    update: (MeshPeerRecord) -> Unit = {},
  ): MeshPeerRecord {
    val cap = maxPeers.coerceAtMost(MAX_PEERS)
    unverifiedPeers.remove(peerId)
    var record = peers[peerId]
    if (record == null) {
      if (peers.size >= cap) {
        evictOldest(peers)
      }
      record = MeshPeerRecord(peerId = peerId, lastSeenAt = nowMs)
      peers[peerId] = record
    } else {
      record.lastSeenAt = nowMs
    }
    record.transports.add(transport)
    update(record)
    return record
  }

  @Synchronized
  fun upsertUnverified(
    peerId: String,
    transport: String,
    nowMs: Long = System.currentTimeMillis(),
    update: (MeshPeerRecord) -> Unit = {},
  ): MeshPeerRecord {
    val cap = maxUnverifiedPeers.coerceAtMost(MAX_UNVERIFIED_PEERS)
    var record = unverifiedPeers[peerId]
    if (record == null) {
      if (unverifiedPeers.size >= cap) {
        evictOldest(unverifiedPeers)
      }
      record = MeshPeerRecord(peerId = peerId, lastSeenAt = nowMs)
      unverifiedPeers[peerId] = record
    } else {
      record.lastSeenAt = nowMs
    }
    record.transports.add(transport)
    update(record)
    return record
  }

  private fun evictOldest(map: LinkedHashMap<String, MeshPeerRecord>) {
    val oldest = map.entries.minByOrNull { it.value.lastSeenAt } ?: return
    map.remove(oldest.key)
  }

  @Synchronized
  fun removeUnverified(peerId: String) {
    unverifiedPeers.remove(peerId)
  }

  @Synchronized
  fun evictUnverifiedOrRevoked(predicate: (MeshPeerRecord) -> Boolean): List<String> {
    val removed = mutableListOf<String>()
    val it = peers.entries.iterator()
    while (it.hasNext()) {
      val entry = it.next()
      if (predicate(entry.value)) {
        removed.add(entry.key)
        it.remove()
      }
    }
    return removed
  }

  @Synchronized
  fun removeTransport(peerId: String, transport: String): Boolean {
    unverifiedPeers[peerId]?.let { uv ->
      uv.transports.remove(transport)
      if (uv.transports.isEmpty()) unverifiedPeers.remove(peerId)
    }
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
  fun getUnverified(peerId: String): MeshPeerRecord? = unverifiedPeers[peerId]

  @Synchronized
  fun findByClassicBtAddress(address: String): MeshPeerRecord? =
    peers.values.firstOrNull { it.classicBtAddress.equals(address, ignoreCase = true) }

  @Synchronized
  fun listAll(): List<MeshPeerRecord> = peers.values.toList()

  @Synchronized
  fun listUnverified(): List<MeshPeerRecord> = unverifiedPeers.values.toList()

  @Synchronized
  fun size(): Int = peers.size

  @Synchronized
  fun unverifiedSize(): Int = unverifiedPeers.size

  @Synchronized
  fun clear() {
    peers.clear()
    unverifiedPeers.clear()
  }
}
