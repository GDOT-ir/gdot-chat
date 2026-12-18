package expo.modules.gdottlspinning

import okhttp3.OkHttpClient
import javax.net.ssl.SSLContext

/**
 * Configures an OkHttpClient.Builder with the pinned TrustManager, HostnameVerifier, and
 * redirect guard. Used by both React Native's OkHttpClientFactory and JVM unit tests.
 */
object PinnedOkHttp {
  fun applyTo(
    builder: OkHttpClient.Builder,
    pinTable: PinTable = PinTable.shared,
    trustManager: PinnedTrustManager = PinnedTrustManager(pinTable),
  ): OkHttpClient.Builder {
    val sslContext = SSLContext.getInstance("TLS")
    sslContext.init(null, arrayOf(trustManager), null)
    return builder
      .sslSocketFactory(sslContext.socketFactory, trustManager)
      .hostnameVerifier(PinnedHostnameVerifier(pinTable))
      .addNetworkInterceptor(PinnedRedirectInterceptor(pinTable))
  }
}
