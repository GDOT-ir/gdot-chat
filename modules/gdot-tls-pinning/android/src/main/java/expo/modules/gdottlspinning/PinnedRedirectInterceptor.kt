package expo.modules.gdottlspinning

import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

/**
 * Network interceptor that prevents a pinned host from redirecting to HTTP (cleartext downgrade)
 * or to a different host:port (which might be unpinned or pinned to a different server).
 */
class PinnedRedirectInterceptor(
  private val pinTable: PinTable = PinTable.shared,
) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val pinned = pinTable.lookup(request.url.host, request.url.port)
    val response = chain.proceed(request)
    if (pinned != null && response.isRedirect) {
      val location = response.header("Location")
      val target = if (location != null) request.url.resolve(location) else null
      val allowed = target != null &&
        target.scheme.equals("https", ignoreCase = true) &&
        target.host.equals(request.url.host, ignoreCase = true) &&
        target.port == request.url.port
      if (!allowed) {
        response.close()
        throw IOException(
          "Refused redirect from pinned host ${request.url.host}:${request.url.port} to ${location ?: "(missing)"}",
        )
      }
    }
    return response
  }
}
