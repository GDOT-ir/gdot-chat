package expo.modules.gdottlspinning

import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.OkHttpClient
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Installs our pinned OkHttpClientFactory into React Native's OkHttpClientProvider so every
 * fetch/XHR call AND every SignalR WebSocket uses PinnedTrustManager + PinnedRedirectInterceptor.
 */
object GdotTlsPinningInstaller {
  private val installed = AtomicBoolean(false)

  fun install() {
    if (!installed.compareAndSet(false, true)) return
    OkHttpClientProvider.setOkHttpClientFactory(
      OkHttpClientFactory {
        val builder = OkHttpClientProvider.createClientBuilder()
        PinnedOkHttp.applyTo(builder, PinTable.shared).build()
      },
    )
  }
}
