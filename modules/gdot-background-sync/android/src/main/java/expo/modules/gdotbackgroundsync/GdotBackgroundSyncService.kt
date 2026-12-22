package expo.modules.gdotbackgroundsync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import expo.modules.gdottlspinning.PinnedOkHttp
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.random.Random

/**
 * Android dataSync Foreground Service that keeps a TLS-pinned WebSocket open directly to the
 * active GDOT-chat server profile when operating in Direct / Intranet mode or automatic fallback.
 */
class GdotBackgroundSyncService : Service() {
  companion object {
    const val EXTRA_HUB_URL = "hub_url"
    const val EXTRA_ACCESS_TOKEN = "access_token"
    const val EXTRA_CLIENT_VERSION = "client_version"

    @Volatile var isRunning: Boolean = false
      private set
    @Volatile var isConnected: Boolean = false
      private set
    @Volatile var lastReconnectAttempts: Int = 0
      private set
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val backoff = ReconnectBackoff()
  private val stopping = AtomicBoolean(false)

  private var hubUrl: String? = null
  private var accessToken: String? = null
  private var clientVersion: String = "0.3.0"

  private var client: OkHttpClient? = null
  private var socket: WebSocket? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var reaperScheduler: ScheduledExecutorService? = null

  private val reconnectRunnable = Runnable { connectSocket() }

  override fun onCreate() {
    super.onCreate()
    ensureNotificationChannels()
    registerNetworkCallback()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val nextUrl = intent?.getStringExtra(EXTRA_HUB_URL)
    val nextToken = intent?.getStringExtra(EXTRA_ACCESS_TOKEN)
    val nextVersion = intent?.getStringExtra(EXTRA_CLIENT_VERSION)

    if (nextUrl.isNullOrBlank() || nextToken.isNullOrBlank()) {
      stopSelf()
      return START_NOT_STICKY
    }

    hubUrl = nextUrl
    accessToken = nextToken
    if (!nextVersion.isNullOrBlank()) clientVersion = nextVersion

    stopping.set(false)
    isRunning = true

    val notification = buildStatusNotification(connected = false)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NotificationPolicy.STATUS_NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
      )
    } else {
      startForeground(NotificationPolicy.STATUS_NOTIFICATION_ID, notification)
    }

    backoff.reset()
    lastReconnectAttempts = 0
    startExpiryReaperLoop()
    disconnectSocket()
    connectSocket()

    return START_REDELIVER_INTENT
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    stopping.set(true)
    isRunning = false
    isConnected = false
    mainHandler.removeCallbacks(reconnectRunnable)
    reaperScheduler?.shutdownNow()
    reaperScheduler = null
    unregisterNetworkCallback()
    disconnectSocket()
    client?.dispatcher?.executorService?.shutdown()
    client = null
    super.onDestroy()
  }

  private fun startExpiryReaperLoop() {
    if (reaperScheduler != null) return
    val exec = Executors.newSingleThreadScheduledExecutor()
    reaperScheduler = exec
    exec.scheduleAtFixedRate(
      {
        if (!stopping.get()) {
          runCatching { ExpiryReaper.reap(applicationContext) }
        }
      },
      0L,
      60L,
      TimeUnit.SECONDS,
    )
  }

  private fun ensureClient(): OkHttpClient {
    val existing = client
    if (existing != null) return existing
    val builder = OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .pingInterval(25, TimeUnit.SECONDS)
    val built = PinnedOkHttp.applyTo(builder).build()
    client = built
    return built
  }

  private fun connectSocket() {
    if (stopping.get()) return
    val url = hubUrl ?: return
    val token = accessToken ?: return

    val wsUrl = try {
      NotificationPolicy.toWebSocketUrl(url)
    } catch (_: IllegalArgumentException) {
      return
    }

    val request = Request.Builder()
      .url(wsUrl)
      .header("Authorization", "Bearer $token")
      .header("X-Gdot-Client", clientVersion)
      .build()

    socket = ensureClient().newWebSocket(request, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        webSocket.send(NotificationPolicy.signalRHandshakeFrame())
        isConnected = true
        backoff.reset()
        lastReconnectAttempts = 0
        updateStatusNotification(connected = true)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (NotificationPolicy.isEnvelopeAvailableFrame(text)) {
          showPrivateMessageNotification()
        }
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        handleDisconnect()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        handleDisconnect()
      }
    })
  }

  private fun disconnectSocket() {
    socket?.close(1000, "restarting")
    socket = null
    isConnected = false
  }

  private fun handleDisconnect() {
    isConnected = false
    if (stopping.get()) return
    updateStatusNotification(connected = false)
    val delay = backoff.nextDelayMs(Random.nextDouble(-0.15, 0.15))
    lastReconnectAttempts = backoff.attempts
    mainHandler.removeCallbacks(reconnectRunnable)
    mainHandler.postDelayed(reconnectRunnable, delay)
  }

  private fun registerNetworkCallback() {
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        if (!stopping.get() && !isConnected) {
          backoff.reset()
          mainHandler.removeCallbacks(reconnectRunnable)
          mainHandler.post(reconnectRunnable)
        }
      }
    }
    networkCallback = cb
    try {
      cm.registerDefaultNetworkCallback(cb)
    } catch (_: Throwable) {
      // Ignore if connectivity callback cannot be registered on older/restricted devices.
    }
  }

  private fun unregisterNetworkCallback() {
    val cb = networkCallback ?: return
    networkCallback = null
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    try {
      cm.unregisterNetworkCallback(cb)
    } catch (_: Throwable) {
      // Ignore.
    }
  }

  private fun ensureNotificationChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

    val statusChannel = NotificationChannel(
      NotificationPolicy.STATUS_CHANNEL_ID,
      NotificationPolicy.STATUS_CHANNEL_NAME,
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      setShowBadge(false)
      enableLights(false)
      enableVibration(false)
      setSound(null, null)
    }
    nm.createNotificationChannel(statusChannel)

    val messagesChannel = NotificationChannel(
      NotificationPolicy.MESSAGES_CHANNEL_ID,
      NotificationPolicy.MESSAGES_CHANNEL_NAME,
      NotificationManager.IMPORTANCE_DEFAULT,
    ).apply {
      lockscreenVisibility = Notification.VISIBILITY_PRIVATE
    }
    nm.createNotificationChannel(messagesChannel)
  }

  private fun launchAppPendingIntent(): PendingIntent? {
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    return PendingIntent.getActivity(this, 0, launch, flags)
  }

  private fun buildStatusNotification(connected: Boolean): Notification {
    val text = if (connected) {
      NotificationPolicy.STATUS_TEXT_CONNECTED
    } else {
      NotificationPolicy.STATUS_TEXT_RECONNECTING
    }
    val builder = NotificationCompat.Builder(this, NotificationPolicy.STATUS_CHANNEL_ID)
      .setContentTitle(NotificationPolicy.STATUS_TITLE)
      .setContentText(text)
      .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setVisibility(NotificationCompat.VISIBILITY_SECRET)

    launchAppPendingIntent()?.let { builder.setContentIntent(it) }
    return builder.build()
  }

  private fun updateStatusNotification(connected: Boolean) {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    nm.notify(NotificationPolicy.STATUS_NOTIFICATION_ID, buildStatusNotification(connected))
  }

  private fun showPrivateMessageNotification() {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val builder = NotificationCompat.Builder(this, NotificationPolicy.MESSAGES_CHANNEL_ID)
      .setContentTitle(NotificationPolicy.LOCKED_MESSAGE_TITLE)
      .setContentText(NotificationPolicy.LOCKED_MESSAGE_BODY)
      .setSmallIcon(android.R.drawable.stat_notify_chat)
      .setAutoCancel(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)

    launchAppPendingIntent()?.let { builder.setContentIntent(it) }
    nm.notify(NotificationPolicy.MESSAGE_NOTIFICATION_ID, builder.build())
  }
}
