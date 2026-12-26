package expo.modules.gdotmesh

import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.concurrent.TimeUnit

data class VerifiedBeacon(
  val peerId: String,
  val port: Int,
  val isHotspotHost: Boolean,
  val timestampSec: Long,
  val nonceHex: String,
  val publicKeyBytes: ByteArray,
  val certHashHex16: String,
)

data class VerifiedBeaconCert(
  val raw: String,
  val beaconPublicKeyBytes: ByteArray,
  val peerId: String,
  val userId: String,
  val deviceId: String,
  val issuedAtSec: Long,
  val expiresAtSec: Long,
  val serialHex: String,
  val dskPublicKeyBytes: ByteArray,
  val certHashHex16: String,
)

data class TrustedDeviceKey(
  val userId: String,
  val deviceId: String,
  val dskPublicKeyBytes: ByteArray,
)

enum class CertTrustStatus {
  /** Cert chain verified to an ACTIVE device in a pinned MIK-authorized device list. */
  TRUSTED,
  /** Cert is DSK-signed and well-formed, but we have no pinned device list for userId offline. */
  UNVERIFIED_UNKNOWN_SENDER,
  /** Invalid/expired cert, revoked/removed device, or DSK mismatch for a known account. */
  REJECTED,
}

interface BeaconSigner {
  val publicKeyBytes: ByteArray
  val peerId: String
  fun sign(message: ByteArray): ByteArray
}

/**
 * ECDSA P-256 (secp256r1) signer for GDOTMESH2 signed LAN beacons and NSD TXT records.
 * Private keys stay inside native memory; peerId is cryptographically bound to
 * SHA-256(uncompressedPubKey65)[0..15] (32 lowercase hex chars).
 */
class EcP256BeaconSigner(
  private val keyPair: KeyPair = generateKeyPair(),
) : BeaconSigner {
  companion object {
    fun generateKeyPair(): KeyPair {
      val gen = KeyPairGenerator.getInstance("EC")
      gen.initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
      return gen.generateKeyPair()
    }
  }

  override val publicKeyBytes: ByteArray = encodeUncompressedPoint(keyPair.public as ECPublicKey)
  override val peerId: String = MeshBeaconAuth.derivePeerId(publicKeyBytes)

  override fun sign(message: ByteArray): ByteArray {
    val sig = Signature.getInstance("SHA256withECDSA")
    sig.initSign(keyPair.private)
    sig.update(message)
    return MeshBeaconAuth.derToRawP256(sig.sign())
  }

  private fun encodeUncompressedPoint(pub: ECPublicKey): ByteArray {
    val w = pub.w
    val out = ByteArray(65)
    out[0] = 0x04
    val x = MeshBeaconAuth.bigIntToFixed32(w.affineX)
    val y = MeshBeaconAuth.bigIntToFixed32(w.affineY)
    System.arraycopy(x, 0, out, 1, 32)
    System.arraycopy(y, 0, out, 33, 32)
    return out
  }
}

/**
 * Bounded in-memory snapshot of MIK-verified ACTIVE device signing keys pushed by JS from
 * SQLCipher (own_identity + contact_trust + device_lists).
 *
 * Distinction between unknown senders and revoked devices:
 * - If userId is in knownUserIds and (userId, deviceId) is absent or DSK mismatches -> REJECTED.
 * - If userId is NOT in knownUserIds -> UNVERIFIED_UNKNOWN_SENDER (quarantined, no auto-connect).
 */
class TrustedDeviceDirectory(
  private val maxDevices: Int = MAX_TRUSTED_DEVICES,
) {
  companion object {
    const val MAX_TRUSTED_DEVICES = 1024
  }

  private val knownUserIds = HashSet<String>()
  private val devicesByKey = LinkedHashMap<String, ByteArray>()

  @Synchronized
  fun replaceSnapshot(knownUsers: Set<String>, devices: List<TrustedDeviceKey>) {
    knownUserIds.clear()
    devicesByKey.clear()
    val cap = maxDevices.coerceAtMost(MAX_TRUSTED_DEVICES)
    for (u in knownUsers) {
      if (knownUserIds.size >= cap) break
      if (MeshBeaconAuth.isValidEntityId(u)) knownUserIds.add(u)
    }
    for (d in devices) {
      if (devicesByKey.size >= cap) break
      if (!MeshBeaconAuth.isValidEntityId(d.userId) || !MeshBeaconAuth.isValidEntityId(d.deviceId)) continue
      if (d.dskPublicKeyBytes.size != 65 || d.dskPublicKeyBytes[0] != 0x04.toByte()) continue
      knownUserIds.add(d.userId)
      devicesByKey[keyOf(d.userId, d.deviceId)] = d.dskPublicKeyBytes.copyOf()
    }
  }

  @Synchronized
  fun evaluate(cert: VerifiedBeaconCert): CertTrustStatus {
    if (!knownUserIds.contains(cert.userId)) {
      return CertTrustStatus.UNVERIFIED_UNKNOWN_SENDER
    }
    val expectedDsk = devicesByKey[keyOf(cert.userId, cert.deviceId)]
      ?: return CertTrustStatus.REJECTED // known account, device revoked/removed/pending
    return if (MessageDigest.isEqual(expectedDsk, cert.dskPublicKeyBytes)) {
      CertTrustStatus.TRUSTED
    } else {
      CertTrustStatus.REJECTED // DSK mismatch against MIK-authorized device list
    }
  }

  @Synchronized
  fun size(): Int = devicesByKey.size

  @Synchronized
  fun clear() {
    knownUserIds.clear()
    devicesByKey.clear()
  }

  private fun keyOf(userId: String, deviceId: String): String = "$userId|$deviceId"
}

/**
 * Bounded per-sender-IP token bucket rate limiter to prevent beacon floods (SEC-59).
 */
class IpTokenBucketLimiter(
  private val maxIps: Int = MAX_RATE_LIMIT_IPS,
  private val burst: Double = RATE_LIMIT_BURST,
  private val refillPerSecond: Double = RATE_LIMIT_REFILL_PER_SEC,
) {
  companion object {
    const val MAX_RATE_LIMIT_IPS = 256
    const val RATE_LIMIT_BURST = 10.0
    const val RATE_LIMIT_REFILL_PER_SEC = 2.0
  }

  private data class Bucket(var tokens: Double, var lastRefillMs: Long)

  private val buckets = object : LinkedHashMap<String, Bucket>(64, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Bucket>?): Boolean {
      return size > maxIps
    }
  }

  @Synchronized
  fun tryAcquire(senderIp: String, nowMs: Long = System.currentTimeMillis()): Boolean {
    if (senderIp.isBlank() || senderIp.length > 64) return false
    val bucket = buckets[senderIp] ?: Bucket(burst, nowMs).also { buckets[senderIp] = it }
    val elapsedMs = (nowMs - bucket.lastRefillMs).coerceAtLeast(0L)
    if (elapsedMs > 0L) {
      val added = (elapsedMs / 1000.0) * refillPerSecond
      bucket.tokens = (bucket.tokens + added).coerceAtMost(burst)
      bucket.lastRefillMs = nowMs
    }
    return if (bucket.tokens >= 1.0) {
      bucket.tokens -= 1.0
      true
    } else {
      false
    }
  }

  @Synchronized
  fun trackedIpCount(): Int = buckets.size

  @Synchronized
  fun clear() {
    buckets.clear()
  }
}

/**
 * Bounded replay cache tracking (peerId, nonce) pairs inside the beacon skew window.
 */
class BeaconReplayCache(
  private val maxEntries: Int = MAX_SEEN_NONCES,
  private val windowSeconds: Long = MeshBeaconAuth.MAX_SKEW_SECONDS * 2,
) {
  companion object {
    const val MAX_SEEN_NONCES = 512
  }

  private val seen = object : LinkedHashMap<String, Long>(64, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean {
      return size > maxEntries
    }
  }

  @Synchronized
  fun checkAndRecord(peerId: String, nonceHex: String, nowSec: Long): Boolean {
    pruneExpired(nowSec)
    val key = "$peerId|$nonceHex"
    val prev = seen[key]
    if (prev != null && kotlin.math.abs(nowSec - prev) <= windowSeconds) {
      return false
    }
    seen[key] = nowSec
    return true
  }

  private fun pruneExpired(nowSec: Long) {
    val it = seen.entries.iterator()
    while (it.hasNext()) {
      val entry = it.next()
      if (nowSec - entry.value > windowSeconds) {
        it.remove()
      }
    }
  }

  @Synchronized
  fun clear() {
    seen.clear()
  }
}

/**
 * Validation, signing, and verification for GDOTMESH2 signed LAN beacons, NSD TXT records,
 * and GDOTMBC2 MIK-chained mesh beacon certificates (DSK -> MIK-signed device list).
 * Old unsigned GDOTMESH1 beacons and uncertified beacons are strictly rejected.
 */
object MeshBeaconAuth {
  const val BEACON_VERSION = "GDOTMESH2"
  const val BEACON_PREFIX = "GDOTMESH2|"
  const val CERT_VERSION = "GDOTMBC2"
  const val CERT_PREFIX = "GDOTMBC2|"
  const val NSD_SIGN_PREFIX = "GDOTMESH2-NSD|"
  const val NSD_TXT_VERSION = "2"
  const val MAX_BEACON_BYTES = 512
  const val MAX_CERT_BYTES = 512
  const val MAX_CERT_LIFETIME_SECONDS = 86_400L // 24 hours
  const val MIN_PORT = 1024
  const val MAX_PORT = 65535
  const val MAX_SKEW_SECONDS = 120L
  const val MAX_DNS_SD_LABEL_BYTES = 63
  const val MAX_PEER_ID_BYTES = 64

  val PEER_ID_REGEX = Regex("^gdot-[0-9a-f]{32}$")
  private val NONCE_REGEX = Regex("^[0-9a-f]{16}$")
  private val CERT_HASH_REGEX = Regex("^[0-9a-f]{16}$")
  private val ENTITY_ID_REGEX = Regex("^[A-Za-z0-9._:-]{1,64}$")
  private val PORT_REGEX = Regex("^[0-9]{4,5}$")
  private val TIMESTAMP_REGEX = Regex("^[0-9]{1,12}$")
  private val B64URL_REGEX = Regex("^[A-Za-z0-9_-]+$")
  private val rng = SecureRandom()

  private val p256Params: ECParameterSpec by lazy {
    val params = AlgorithmParameters.getInstance("EC")
    params.init(ECGenParameterSpec("secp256r1"))
    params.getParameterSpec(ECParameterSpec::class.java)
  }

  fun isValidPeerId(peerId: String): Boolean = PEER_ID_REGEX.matches(peerId)

  fun isValidPort(port: Int): Boolean = port in MIN_PORT..MAX_PORT

  fun isValidCertHash(hash: String): Boolean = CERT_HASH_REGEX.matches(hash)

  fun isValidEntityId(id: String): Boolean = ENTITY_ID_REGEX.matches(id)

  fun isValidTransportPeerId(peerId: String): Boolean {
    if (peerId.isBlank() || peerId.length > MAX_PEER_ID_BYTES) return false
    return peerId.all { it.code in 0x21..0x7e }
  }

  fun derivePeerId(uncompressedPubKey65: ByteArray): String {
    require(uncompressedPubKey65.size == 65 && uncompressedPubKey65[0] == 0x04.toByte()) {
      "Public key must be a 65-byte uncompressed P-256 point"
    }
    val digest = MessageDigest.getInstance("SHA-256").digest(uncompressedPubKey65)
    val hex = StringBuilder(32)
    for (i in 0 until 16) {
      hex.append("%02x".format(digest[i]))
    }
    return "gdot-$hex"
  }

  fun certHashHex16(cert: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(cert.toByteArray(StandardCharsets.UTF_8))
    val hex = StringBuilder(16)
    for (i in 0 until 8) {
      hex.append("%02x".format(digest[i]))
    }
    return hex.toString()
  }

  fun randomNonceHex(): String {
    val bytes = ByteArray(8)
    rng.nextBytes(bytes)
    return bytes.joinToString("") { "%02x".format(it) }
  }

  /**
   * Builds a GDOTMBC2 certificate signed by the device's DSK signer.
   * Format: GDOTMBC2|<beaconPubB64Url>|<userId>|<deviceId>|<issuedAt>|<expiresAt>|<serialHex16>|<dskPubB64Url>|<dskSigB64Url>
   */
  fun buildSignedBeaconCert(
    dskSigner: BeaconSigner,
    beaconPublicKeyBytes: ByteArray,
    userId: String,
    deviceId: String,
    issuedAtSec: Long,
    expiresAtSec: Long,
    serialHex: String = randomNonceHex(),
  ): String {
    require(beaconPublicKeyBytes.size == 65 && beaconPublicKeyBytes[0] == 0x04.toByte()) {
      "beaconPublicKeyBytes must be 65-byte uncompressed P-256 point"
    }
    require(isValidEntityId(userId) && isValidEntityId(deviceId)) { "Invalid userId/deviceId" }
    require(expiresAtSec > issuedAtSec && expiresAtSec - issuedAtSec <= MAX_CERT_LIFETIME_SECONDS) {
      "Cert lifetime must be 1..$MAX_CERT_LIFETIME_SECONDS seconds"
    }
    require(NONCE_REGEX.matches(serialHex)) { "Serial must be 16 lowercase hex chars" }

    val beaconPkB64 = base64UrlEncode(beaconPublicKeyBytes)
    val dskPkB64 = base64UrlEncode(dskSigner.publicKeyBytes)
    val body = "$CERT_PREFIX$beaconPkB64|$userId|$deviceId|$issuedAtSec|$expiresAtSec|$serialHex|$dskPkB64"
    val sigRaw = dskSigner.sign(body.toByteArray(StandardCharsets.UTF_8))
    require(sigRaw.size == 64) { "DSK signature must be 64-byte raw r||s" }
    val cert = "$body|${base64UrlEncode(sigRaw)}"
    require(cert.toByteArray(StandardCharsets.UTF_8).size <= MAX_CERT_BYTES) {
      "Beacon cert exceeded MAX_CERT_BYTES"
    }
    return cert
  }

  /**
   * Parses and verifies a GDOTMBC2 certificate's format, validity window (<=24h, unexpired),
   * optional binding to expectedPeerId / expectedBeaconPubKey / expectedCertHash, and DSK signature.
   */
  fun parseAndVerifyBeaconCert(
    raw: ByteArray,
    nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis()),
    expectedPeerId: String? = null,
    expectedBeaconPubKey: ByteArray? = null,
    expectedCertHashHex16: String? = null,
  ): VerifiedBeaconCert? {
    if (raw.isEmpty() || raw.size > MAX_CERT_BYTES) return null
    val certStr = try {
      String(raw, StandardCharsets.UTF_8)
    } catch (_: Throwable) {
      return null
    }
    if (!certStr.startsWith(CERT_PREFIX)) return null

    val parts = certStr.split("|")
    if (parts.size != 9 || parts[0] != CERT_VERSION) return null

    val beaconPkB64 = parts[1]
    val userId = parts[2]
    val deviceId = parts[3]
    val issuedStr = parts[4]
    val expiresStr = parts[5]
    val serialHex = parts[6]
    val dskPkB64 = parts[7]
    val sigB64 = parts[8]

    if (!isValidEntityId(userId) || !isValidEntityId(deviceId)) return null
    if (!TIMESTAMP_REGEX.matches(issuedStr) || !TIMESTAMP_REGEX.matches(expiresStr)) return null
    val issuedAtSec = issuedStr.toLongOrNull() ?: return null
    val expiresAtSec = expiresStr.toLongOrNull() ?: return null
    if (expiresAtSec <= issuedAtSec || expiresAtSec - issuedAtSec > MAX_CERT_LIFETIME_SECONDS) return null
    if (issuedAtSec > nowSec + MAX_SKEW_SECONDS) return null
    if (expiresAtSec <= nowSec) return null
    if (!NONCE_REGEX.matches(serialHex)) return null
    if (!B64URL_REGEX.matches(beaconPkB64) || !B64URL_REGEX.matches(dskPkB64) || !B64URL_REGEX.matches(sigB64)) {
      return null
    }

    val beaconPub = base64UrlDecode(beaconPkB64) ?: return null
    val dskPub = base64UrlDecode(dskPkB64) ?: return null
    val sigRaw = base64UrlDecode(sigB64) ?: return null
    if (beaconPub.size != 65 || beaconPub[0] != 0x04.toByte()) return null
    if (dskPub.size != 65 || dskPub[0] != 0x04.toByte()) return null
    if (sigRaw.size != 64) return null

    val peerId = try {
      derivePeerId(beaconPub)
    } catch (_: Throwable) {
      return null
    }
    if (expectedPeerId != null && peerId != expectedPeerId) return null
    if (expectedBeaconPubKey != null && !MessageDigest.isEqual(beaconPub, expectedBeaconPubKey)) return null

    val actualHash = certHashHex16(certStr)
    if (expectedCertHashHex16 != null && actualHash != expectedCertHashHex16) return null

    val body = certStr.substring(0, certStr.lastIndexOf('|'))
    if (!verifyP256Raw(dskPub, body.toByteArray(StandardCharsets.UTF_8), sigRaw)) {
      return null
    }

    return VerifiedBeaconCert(
      raw = certStr,
      beaconPublicKeyBytes = beaconPub,
      peerId = peerId,
      userId = userId,
      deviceId = deviceId,
      issuedAtSec = issuedAtSec,
      expiresAtSec = expiresAtSec,
      serialHex = serialHex,
      dskPublicKeyBytes = dskPub,
      certHashHex16 = actualHash,
    )
  }

  /**
   * Builds a compact GDOTMESH2 UDP beacon carrying the 16-hex cert hash (fits easily in <= 512 bytes).
   * Format: GDOTMESH2|<peerId>|<port>|<isHotspotHost>|<timestampSec>|<nonceHex16>|<beaconPkB64Url>|<certHashHex16>|<sigB64Url>
   */
  fun buildSignedBeacon(
    signer: BeaconSigner,
    port: Int,
    isHotspotHost: Boolean,
    certHashHex16: String,
    nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis()),
    nonceHex: String = randomNonceHex(),
  ): String {
    require(isValidPeerId(signer.peerId)) { "Invalid signer peerId" }
    require(isValidPort(port)) { "Port must be in $MIN_PORT..$MAX_PORT" }
    require(NONCE_REGEX.matches(nonceHex)) { "Nonce must be 16 lowercase hex chars" }
    require(isValidCertHash(certHashHex16)) { "certHashHex16 must be 16 lowercase hex chars" }

    val hostFlag = if (isHotspotHost) "1" else "0"
    val pkB64 = base64UrlEncode(signer.publicKeyBytes)
    val body = "$BEACON_PREFIX${signer.peerId}|$port|$hostFlag|$nowSec|$nonceHex|$pkB64|$certHashHex16"
    val sigRaw = signer.sign(body.toByteArray(StandardCharsets.UTF_8))
    require(sigRaw.size == 64) { "Signature must be 64-byte raw r||s" }
    val beacon = "$body|${base64UrlEncode(sigRaw)}"
    require(beacon.toByteArray(StandardCharsets.UTF_8).size <= MAX_BEACON_BYTES) {
      "Beacon exceeded MAX_BEACON_BYTES"
    }
    return beacon
  }

  fun parseAndVerifyBeacon(
    raw: ByteArray,
    localPeerId: String,
    nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis()),
    replayCache: BeaconReplayCache? = null,
  ): VerifiedBeacon? {
    // DoS-first: size -> format -> timestamp -> crypto -> replay.
    if (raw.isEmpty() || raw.size > MAX_BEACON_BYTES) return null
    val message = try {
      String(raw, StandardCharsets.UTF_8)
    } catch (_: Throwable) {
      return null
    }
    if (!message.startsWith(BEACON_PREFIX)) return null

    val parts = message.split("|")
    if (parts.size != 9 || parts[0] != BEACON_VERSION) return null

    val remotePeerId = parts[1]
    if (!isValidPeerId(remotePeerId) || remotePeerId == localPeerId) return null

    val portStr = parts[2]
    if (!PORT_REGEX.matches(portStr)) return null
    val remotePort = portStr.toIntOrNull() ?: return null
    if (!isValidPort(remotePort)) return null

    val remoteIsHotspotHost = when (parts[3]) {
      "1" -> true
      "0" -> false
      else -> return null
    }

    val tsStr = parts[4]
    if (!TIMESTAMP_REGEX.matches(tsStr)) return null
    val tsSec = tsStr.toLongOrNull() ?: return null
    if (kotlin.math.abs(nowSec - tsSec) > MAX_SKEW_SECONDS) return null

    val nonceHex = parts[5]
    if (!NONCE_REGEX.matches(nonceHex)) return null

    val pkB64 = parts[6]
    val certHash = parts[7]
    val sigB64 = parts[8]
    if (!isValidCertHash(certHash)) return null
    if (!B64URL_REGEX.matches(pkB64) || !B64URL_REGEX.matches(sigB64)) return null

    val pubBytes = base64UrlDecode(pkB64) ?: return null
    val sigRaw = base64UrlDecode(sigB64) ?: return null
    if (pubBytes.size != 65 || pubBytes[0] != 0x04.toByte() || sigRaw.size != 64) return null

    val derivedId = try {
      derivePeerId(pubBytes)
    } catch (_: Throwable) {
      return null
    }
    if (derivedId != remotePeerId) return null

    val body = message.substring(0, message.lastIndexOf('|'))
    if (!verifyP256Raw(pubBytes, body.toByteArray(StandardCharsets.UTF_8), sigRaw)) {
      return null
    }

    if (replayCache != null && !replayCache.checkAndRecord(remotePeerId, nonceHex, nowSec)) {
      return null
    }

    return VerifiedBeacon(
      peerId = remotePeerId,
      port = remotePort,
      isHotspotHost = remoteIsHotspotHost,
      timestampSec = tsSec,
      nonceHex = nonceHex,
      publicKeyBytes = pubBytes,
      certHashHex16 = certHash,
    )
  }

  fun buildSignedNsdTxt(
    signer: BeaconSigner,
    certHashHex16: String,
    nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis()),
    nonceHex: String = randomNonceHex(),
  ): Map<String, String> {
    require(isValidPeerId(signer.peerId)) { "Invalid signer peerId" }
    require(NONCE_REGEX.matches(nonceHex)) { "Nonce must be 16 lowercase hex chars" }
    require(isValidCertHash(certHashHex16)) { "certHashHex16 must be 16 lowercase hex chars" }
    val pkB64 = base64UrlEncode(signer.publicKeyBytes)
    val body = "$NSD_SIGN_PREFIX${signer.peerId}|$nowSec|$nonceHex|$pkB64|$certHashHex16"
    val sigB64 = base64UrlEncode(signer.sign(body.toByteArray(StandardCharsets.UTF_8)))
    return mapOf(
      "v" to NSD_TXT_VERSION,
      "pid" to signer.peerId,
      "ts" to nowSec.toString(),
      "n" to nonceHex,
      "pk" to pkB64,
      "ch" to certHashHex16,
      "sig" to sigB64,
    )
  }

  data class VerifiedNsdTxt(val peerId: String, val certHashHex16: String)

  fun verifyNsdTxt(
    attrs: Map<String, String>,
    expectedServiceName: String,
    localPeerId: String,
    nowSec: Long = TimeUnit.MILLISECONDS.toSeconds(System.currentTimeMillis()),
  ): VerifiedNsdTxt? {
    if (attrs["v"] != NSD_TXT_VERSION) return null
    val peerId = attrs["pid"] ?: return null
    if (!isValidPeerId(peerId) || peerId == localPeerId) return null
    if (expectedServiceName != peerId) return null

    val tsStr = attrs["ts"] ?: return null
    if (!TIMESTAMP_REGEX.matches(tsStr)) return null
    val tsSec = tsStr.toLongOrNull() ?: return null
    if (kotlin.math.abs(nowSec - tsSec) > MAX_SKEW_SECONDS) return null

    val nonceHex = attrs["n"] ?: return null
    if (!NONCE_REGEX.matches(nonceHex)) return null

    val pkB64 = attrs["pk"] ?: return null
    val certHash = attrs["ch"] ?: return null
    val sigB64 = attrs["sig"] ?: return null
    if (!isValidCertHash(certHash)) return null
    if (!B64URL_REGEX.matches(pkB64) || !B64URL_REGEX.matches(sigB64)) return null

    val pubBytes = base64UrlDecode(pkB64) ?: return null
    val sigRaw = base64UrlDecode(sigB64) ?: return null
    if (pubBytes.size != 65 || pubBytes[0] != 0x04.toByte() || sigRaw.size != 64) return null

    val derivedId = try {
      derivePeerId(pubBytes)
    } catch (_: Throwable) {
      return null
    }
    if (derivedId != peerId) return null

    val body = "$NSD_SIGN_PREFIX$peerId|$tsStr|$nonceHex|$pkB64|$certHash"
    return if (verifyP256Raw(pubBytes, body.toByteArray(StandardCharsets.UTF_8), sigRaw)) {
      VerifiedNsdTxt(peerId, certHash)
    } else {
      null
    }
  }

  fun verifyP256Raw(uncompressedPubKey65: ByteArray, message: ByteArray, rawSig64: ByteArray): Boolean {
    if (uncompressedPubKey65.size != 65 || uncompressedPubKey65[0] != 0x04.toByte()) return false
    if (rawSig64.size != 64) return false
    return try {
      val x = BigInteger(1, uncompressedPubKey65.copyOfRange(1, 33))
      val y = BigInteger(1, uncompressedPubKey65.copyOfRange(33, 65))
      val pubSpec = ECPublicKeySpec(ECPoint(x, y), p256Params)
      val pubKey = KeyFactory.getInstance("EC").generatePublic(pubSpec)
      val derSig = rawToDerP256(rawSig64)
      val verifier = Signature.getInstance("SHA256withECDSA")
      verifier.initVerify(pubKey)
      verifier.update(message)
      verifier.verify(derSig)
    } catch (_: Throwable) {
      false
    }
  }

  internal fun bigIntToFixed32(value: BigInteger): ByteArray {
    val raw = value.toByteArray()
    val out = ByteArray(32)
    if (raw.size == 32) {
      System.arraycopy(raw, 0, out, 0, 32)
    } else if (raw.size > 32) {
      System.arraycopy(raw, raw.size - 32, out, 0, 32)
    } else {
      System.arraycopy(raw, 0, out, 32 - raw.size, raw.size)
    }
    return out
  }

  internal fun derToRawP256(der: ByteArray): ByteArray {
    require(der.size >= 8 && der[0] == 0x30.toByte()) { "Invalid DER sequence" }
    var pos = 1
    var seqLen = der[pos++].toInt() and 0xff
    if (seqLen and 0x80 != 0) {
      val lenBytes = seqLen and 0x7f
      require(lenBytes in 1..2 && pos + lenBytes <= der.size) { "Invalid DER length" }
      seqLen = 0
      repeat(lenBytes) { seqLen = (seqLen shl 8) or (der[pos++].toInt() and 0xff) }
    }
    require(pos + seqLen == der.size) { "DER sequence length mismatch" }

    fun readInt(): ByteArray {
      require(pos + 2 <= der.size && der[pos++] == 0x02.toByte()) { "Expected DER INTEGER" }
      val len = der[pos++].toInt() and 0xff
      require(len in 1..33 && pos + len <= der.size) { "Invalid DER INTEGER length" }
      val slice = der.copyOfRange(pos, pos + len)
      pos += len
      return bigIntToFixed32(BigInteger(1, slice))
    }

    val r = readInt()
    val s = readInt()
    require(pos == der.size) { "Trailing bytes in DER signature" }
    val raw = ByteArray(64)
    System.arraycopy(r, 0, raw, 0, 32)
    System.arraycopy(s, 0, raw, 32, 32)
    return raw
  }

  internal fun rawToDerP256(raw: ByteArray): ByteArray {
    require(raw.size == 64) { "Raw P-256 signature must be 64 bytes" }
    fun encodeInt(slice: ByteArray): ByteArray {
      var start = 0
      while (start < slice.size - 1 && slice[start] == 0.toByte()) start++
      val trimmed = slice.copyOfRange(start, slice.size)
      val needsPad = (trimmed[0].toInt() and 0x80) != 0
      val out = ByteArray(2 + (if (needsPad) 1 else 0) + trimmed.size)
      out[0] = 0x02
      out[1] = ((if (needsPad) 1 else 0) + trimmed.size).toByte()
      System.arraycopy(trimmed, 0, out, if (needsPad) 3 else 2, trimmed.size)
      return out
    }
    val r = encodeInt(raw.copyOfRange(0, 32))
    val s = encodeInt(raw.copyOfRange(32, 64))
    val totalLen = r.size + s.size
    val der = ByteArray(2 + totalLen)
    der[0] = 0x30
    der[1] = totalLen.toByte()
    System.arraycopy(r, 0, der, 2, r.size)
    System.arraycopy(s, 0, der, 2 + r.size, s.size)
    return der
  }

  private const val B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  private val B64URL_DECODE = IntArray(128) { -1 }.apply {
    for (i in B64URL_ALPHABET.indices) this[B64URL_ALPHABET[i].code] = i
  }

  internal fun base64UrlEncode(input: ByteArray): String {
    val out = StringBuilder(((input.size + 2) / 3) * 4)
    var i = 0
    while (i < input.size) {
      val b0 = input[i].toInt() and 0xff
      val b1 = if (i + 1 < input.size) input[i + 1].toInt() and 0xff else 0
      val b2 = if (i + 2 < input.size) input[i + 2].toInt() and 0xff else 0
      out.append(B64URL_ALPHABET[b0 ushr 2])
      out.append(B64URL_ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
      if (i + 1 < input.size) out.append(B64URL_ALPHABET[((b1 and 0x0f) shl 2) or (b2 ushr 6)])
      if (i + 2 < input.size) out.append(B64URL_ALPHABET[b2 and 0x3f])
      i += 3
    }
    return out.toString()
  }

  internal fun base64UrlDecode(input: String): ByteArray? {
    if (input.isEmpty()) return ByteArray(0)
    val rem = input.length % 4
    if (rem == 1) return null
    val outLen = (input.length / 4) * 3 + when (rem) {
      2 -> 1
      3 -> 2
      else -> 0
    }
    val out = ByteArray(outLen)
    var i = 0
    var o = 0
    while (i < input.length) {
      val c0 = decodeChar(input[i]) ?: return null
      val c1 = decodeChar(input[i + 1]) ?: return null
      val c2 = if (i + 2 < input.length) decodeChar(input[i + 2]) ?: return null else -1
      val c3 = if (i + 3 < input.length) decodeChar(input[i + 3]) ?: return null else -1
      out[o++] = ((c0 shl 2) or (c1 ushr 4)).toByte()
      if (c2 >= 0) out[o++] = (((c1 and 0x0f) shl 4) or (c2 ushr 2)).toByte()
      if (c3 >= 0) out[o++] = (((c2 and 0x03) shl 6) or c3).toByte()
      i += 4
    }
    return out
  }

  private fun decodeChar(ch: Char): Int? {
    val code = ch.code
    if (code >= 128) return null
    val v = B64URL_DECODE[code]
    return if (v >= 0) v else null
  }
}
