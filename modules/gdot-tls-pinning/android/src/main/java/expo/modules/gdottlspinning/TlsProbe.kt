package expo.modules.gdottlspinning

import org.json.JSONArray
import org.json.JSONObject
import java.net.InetSocketAddress
import java.security.cert.X509Certificate
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

/**
 * Performs a bare TLS handshake solely to read the server's presented certificate chain (for the
 * one-time "confirm this server's fingerprint" flow). Sends NO HTTP data and closes immediately.
 */
object TlsProbe {
  fun probe(host: String, port: Int, timeoutMs: Int = 10_000): String {
    val cleanHost = host.trim()
    require(cleanHost.isNotEmpty()) { "Host is required" }
    require(port in 1..65535) { "Port must be 1..65535" }

    val captured = AtomicReference<Array<X509Certificate>?>(null)
    val captureTm = object : X509TrustManager {
      override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) {}
      override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
        captured.set(chain)
      }
      override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    val sslContext = SSLContext.getInstance("TLS")
    sslContext.init(null, arrayOf(captureTm), null)
    val socket = sslContext.socketFactory.createSocket() as SSLSocket
    try {
      socket.soTimeout = timeoutMs
      if (!isIpLiteral(cleanHost)) {
        val params = socket.sslParameters
        params.serverNames = listOf(SNIHostName(cleanHost))
        socket.sslParameters = params
      }
      socket.connect(InetSocketAddress(cleanHost, port), timeoutMs)
      socket.startHandshake()
    } finally {
      try {
        socket.close()
      } catch (_: Exception) {
      }
    }

    val chain = captured.get() ?: emptyArray()
    val arr = JSONArray()
    for (cert in chain) {
      val obj = JSONObject()
      obj.put("pin", PinTable.spkiPin(cert))
      obj.put("subject", cert.subjectX500Principal.name)
      obj.put("issuer", cert.issuerX500Principal.name)
      obj.put("isCa", cert.basicConstraints >= 0)
      obj.put("notAfter", cert.notAfter.time)
      arr.put(obj)
    }
    val out = JSONObject()
    out.put("chain", arr)
    return out.toString()
  }

  private fun isIpLiteral(host: String): Boolean {
    if (host.contains(":")) return true // IPv6
    return host.all { it.isDigit() || it == '.' }
  }
}
