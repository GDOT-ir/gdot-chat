package expo.modules.gdottlspinning

import okhttp3.internal.tls.OkHostnameVerifier
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLSession

/**
 * HostnameVerifier wrapping OkHttp's OkHostnameVerifier so hostname mismatches on pinned hosts
 * are recorded as reason = "hostname" for the JS layer.
 */
class PinnedHostnameVerifier(
  private val pinTable: PinTable = PinTable.shared,
) : HostnameVerifier {
  override fun verify(hostname: String, session: SSLSession): Boolean {
    val ok = OkHostnameVerifier.verify(hostname, session)
    if (!ok) {
      val port = if (session.peerPort in 1..65535) session.peerPort else 443
      val entry = pinTable.lookup(hostname, port)
      if (entry != null) {
        val chainPins = try {
          session.peerCertificates.filterIsInstance<X509Certificate>().map { PinTable.spkiPin(it) }
        } catch (_: Exception) {
          emptyList()
        }
        pinTable.recordFailure(
          PinFailure(entry.host, entry.port, "hostname", chainPins, System.currentTimeMillis()),
        )
      }
    }
    return ok
  }
}
