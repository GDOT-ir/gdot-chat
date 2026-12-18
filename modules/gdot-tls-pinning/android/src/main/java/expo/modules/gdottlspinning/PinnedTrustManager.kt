package expo.modules.gdottlspinning

import java.net.Socket
import java.security.KeyStore
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager

/**
 * X509ExtendedTrustManager that enforces SPKI pinning for hosts in [pinTable] WITHOUT ever
 * falling back to the OS trust store.
 *
 * - Pinned hosts ("anchor" mode): cryptographically verifies certificate validity dates and
 *   signatures from the leaf certificate up to a CA certificate (basicConstraints >= 0) whose
 *   SPKI SHA-256 is in the profile's pin set. Private/project CAs work without being installed in
 *   Android's trust store; OS-trusted public CAs are refused unless their SPKI is pinned.
 * - Pinned hosts ("leaf" mode): verifies leaf validity dates and requires the leaf certificate's
 *   own SPKI SHA-256 to be in the profile's pin set.
 * - Pinned hosts with empty pin set ("unconfirmed"): refuses every connection and records
 *   reason = "no_pins" with the presented chain's SPKI pins.
 * - Non-pinned hosts (dev-http / system / Metro): delegates to the platform X509TrustManager.
 */
class PinnedTrustManager(
  private val pinTable: PinTable = PinTable.shared,
  private val systemTrustManager: X509TrustManager = defaultSystemTrustManager(),
) : X509ExtendedTrustManager() {

  override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) {
    systemTrustManager.checkClientTrusted(chain, authType)
  }

  override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?, socket: Socket?) {
    systemTrustManager.checkClientTrusted(chain, authType)
  }

  override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?, engine: SSLEngine?) {
    systemTrustManager.checkClientTrusted(chain, authType)
  }

  override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
    verifyForHost(chain, authType, null, -1)
  }

  override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?, socket: Socket?) {
    val sslSocket = socket as? SSLSocket
    val host = sslSocket?.handshakeSession?.peerHost
      ?: sslSocket?.session?.peerHost
      ?: socket?.inetAddress?.hostName
    val port = socket?.port ?: -1
    verifyForHost(chain, authType, host, port)
  }

  override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?, engine: SSLEngine?) {
    verifyForHost(chain, authType, engine?.peerHost, engine?.peerPort ?: -1)
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = systemTrustManager.acceptedIssuers

  internal fun verifyForHost(
    chain: Array<X509Certificate>?,
    authType: String?,
    host: String?,
    port: Int,
  ) {
    if (chain == null || chain.isEmpty()) {
      throw CertificateException("Server presented an empty certificate chain")
    }

    val effectivePort = if (port in 1..65535) port else 443
    val entry = pinTable.lookup(host, effectivePort)
    if (entry == null) {
      if (host.isNullOrBlank() && !pinTable.isEmpty()) {
        throw CertificateException("Cannot verify TLS pins without peer hostname")
      }
      systemTrustManager.checkServerTrusted(chain, authType)
      return
    }

    // Host IS pinned: NEVER fall back to systemTrustManager.
    val chainPins = chain.map { PinTable.spkiPin(it) }
    val now = System.currentTimeMillis()

    if (entry.pins.isEmpty()) {
      pinTable.recordFailure(PinFailure(entry.host, entry.port, "no_pins", chainPins, now))
      throw CertificateException("TLS connection to ${entry.host}:${entry.port} refused: no confirmed pins")
    }

    val leaf = chain[0]
    try {
      leaf.checkValidity()
    } catch (e: CertificateExpiredException) {
      pinTable.recordFailure(PinFailure(entry.host, entry.port, "chain_invalid", chainPins, now))
      throw CertificateException("Server leaf certificate expired", e)
    } catch (e: CertificateNotYetValidException) {
      pinTable.recordFailure(PinFailure(entry.host, entry.port, "chain_invalid", chainPins, now))
      throw CertificateException("Server leaf certificate not yet valid", e)
    }

    if (entry.mode == "leaf") {
      if (chainPins[0] in entry.pins) {
        return
      }
      pinTable.recordFailure(PinFailure(entry.host, entry.port, "pin_mismatch", chainPins, now))
      throw CertificateException("Leaf SPKI pin mismatch for ${entry.host}:${entry.port}")
    }

    // Anchor mode: follow cryptographic signature links from leaf up to a pinned CA certificate.
    val outcome = verifyChainToPinnedAnchor(chain, chainPins, entry.pins)
    when (outcome) {
      AnchorOutcome.MATCHED -> return
      AnchorOutcome.CHAIN_INVALID -> {
        pinTable.recordFailure(PinFailure(entry.host, entry.port, "chain_invalid", chainPins, now))
        throw CertificateException("Certificate chain invalid for ${entry.host}:${entry.port}")
      }
      AnchorOutcome.PIN_MISMATCH -> {
        pinTable.recordFailure(PinFailure(entry.host, entry.port, "pin_mismatch", chainPins, now))
        throw CertificateException("CA SPKI pin mismatch for ${entry.host}:${entry.port}")
      }
    }
  }

  private enum class AnchorOutcome { MATCHED, CHAIN_INVALID, PIN_MISMATCH }

  private fun verifyChainToPinnedAnchor(
    chain: Array<X509Certificate>,
    chainPins: List<String>,
    acceptedPins: Set<String>,
  ): AnchorOutcome {
    // Self-signed CA leaf (rare, e.g. pinned self-signed CA cert) is allowed only if it is a CA
    // and validly self-signed.
    val leaf = chain[0]
    if (leaf.basicConstraints >= 0 && chainPins[0] in acceptedPins) {
      return try {
        if (leaf.issuerX500Principal == leaf.subjectX500Principal) {
          leaf.verify(leaf.publicKey)
          AnchorOutcome.MATCHED
        } else {
          AnchorOutcome.CHAIN_INVALID
        }
      } catch (_: Exception) {
        AnchorOutcome.CHAIN_INVALID
      }
    }

    val visited = HashSet<Int>()
    var currentIdx = 0
    visited.add(0)
    var sawBrokenSignatureOrDate = false

    while (true) {
      val current = chain[currentIdx]
      // Find a valid CA issuer in the remaining certificates in the chain.
      var nextIdx = -1
      for (i in chain.indices) {
        if (i in visited) continue
        val candidate = chain[i]
        if (candidate.subjectX500Principal != current.issuerX500Principal) continue
        if (candidate.basicConstraints < 0) {
          sawBrokenSignatureOrDate = true
          continue
        }
        try {
          candidate.checkValidity()
          current.verify(candidate.publicKey)
          nextIdx = i
          break
        } catch (_: Exception) {
          sawBrokenSignatureOrDate = true
        }
      }

      if (nextIdx == -1) {
        return if (sawBrokenSignatureOrDate) AnchorOutcome.CHAIN_INVALID else AnchorOutcome.PIN_MISMATCH
      }

      if (chainPins[nextIdx] in acceptedPins) {
        return AnchorOutcome.MATCHED
      }

      visited.add(nextIdx)
      currentIdx = nextIdx
    }
  }

  companion object {
    fun defaultSystemTrustManager(): X509TrustManager {
      val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
      factory.init(null as KeyStore?)
      return factory.trustManagers.filterIsInstance<X509TrustManager>().first()
    }
  }
}
