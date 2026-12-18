package expo.modules.gdottlspinning

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

data class HostPort(val host: String, val port: Int)

data class PinEntry(
  val host: String,
  val port: Int,
  val pins: Set<String>,
  val mode: String, // "anchor" | "leaf"
)

data class PinFailure(
  val host: String,
  val port: Int,
  val reason: String, // "pin_mismatch" | "chain_invalid" | "no_pins" | "hostname"
  val chainPins: List<String>,
  val at: Long,
)

/**
 * Thread-safe table of pinned hosts and recent verification failures.
 * Used by both PinnedTrustManager, PinnedHostnameVerifier, PinnedRedirectInterceptor and JS.
 */
class PinTable {
  private val entries = AtomicReference<Map<HostPort, PinEntry>>(emptyMap())
  private val failures = ConcurrentHashMap<String, PinFailure>()

  fun setPinsJson(json: String) {
    val arr = JSONArray(json)
    val next = LinkedHashMap<HostPort, PinEntry>()
    for (i in 0 until arr.length()) {
      val obj = arr.getJSONObject(i)
      val host = obj.getString("host").trim().lowercase()
      if (host.isEmpty()) continue
      val port = obj.optInt("port", 443).let { if (it in 1..65535) it else 443 }
      val mode = when (obj.optString("mode", "anchor")) {
        "leaf" -> "leaf"
        else -> "anchor"
      }
      val pinsArr = obj.optJSONArray("pins")
      val pins = LinkedHashSet<String>()
      if (pinsArr != null) {
        for (j in 0 until pinsArr.length()) {
          val p = pinsArr.optString(j, "").trim()
          if (p.isNotEmpty()) pins.add(p)
        }
      }
      next[HostPort(host, port)] = PinEntry(host, port, pins, mode)
    }
    entries.set(next)
  }

  fun setEntries(list: List<PinEntry>) {
    val next = LinkedHashMap<HostPort, PinEntry>()
    for (e in list) {
      val h = e.host.trim().lowercase()
      if (h.isEmpty()) continue
      val p = if (e.port in 1..65535) e.port else 443
      next[HostPort(h, p)] = e.copy(host = h, port = p)
    }
    entries.set(next)
  }

  fun clear() {
    entries.set(emptyMap())
    failures.clear()
  }

  fun count(): Int = entries.get().size

  fun isEmpty(): Boolean = entries.get().isEmpty()

  fun lookup(host: String?, port: Int): PinEntry? {
    val h = host?.trim()?.lowercase() ?: return null
    if (h.isEmpty()) return null
    val p = if (port in 1..65535) port else 443
    val map = entries.get()
    return map[HostPort(h, p)]
  }

  fun recordFailure(failure: PinFailure) {
    failures[failure.host.trim().lowercase()] = failure
  }

  fun lastFailure(host: String): PinFailure? = failures[host.trim().lowercase()]

  fun lastFailureJson(host: String): String? {
    val f = lastFailure(host) ?: return null
    val obj = JSONObject()
    obj.put("host", f.host)
    obj.put("port", f.port)
    obj.put("reason", f.reason)
    val pins = JSONArray()
    for (p in f.chainPins) pins.put(p)
    obj.put("chainPins", pins)
    obj.put("at", f.at)
    return obj.toString()
  }

  companion object {
    val shared = PinTable()

    fun spkiPin(cert: X509Certificate): String {
      val digest = MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded)
      return base64Encode(digest)
    }

    /** Pure-Kotlin RFC 4648 standard Base64 encoder (works identically on Android API 21+ and JVM tests). */
    internal fun base64Encode(bytes: ByteArray): String {
      val table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
      val out = StringBuilder(((bytes.size + 2) / 3) * 4)
      var i = 0
      while (i < bytes.size) {
        val b0 = bytes[i].toInt() and 0xFF
        val b1 = if (i + 1 < bytes.size) bytes[i + 1].toInt() and 0xFF else 0
        val b2 = if (i + 2 < bytes.size) bytes[i + 2].toInt() and 0xFF else 0
        out.append(table[(b0 ushr 2) and 0x3F])
        out.append(table[((b0 and 0x03) shl 4) or ((b1 ushr 4) and 0x0F)])
        out.append(if (i + 1 < bytes.size) table[((b1 and 0x0F) shl 2) or ((b2 ushr 6) and 0x03)] else '=')
        out.append(if (i + 2 < bytes.size) table[b2 and 0x3F] else '=')
        i += 3
      }
      return out.toString()
    }
  }
}
