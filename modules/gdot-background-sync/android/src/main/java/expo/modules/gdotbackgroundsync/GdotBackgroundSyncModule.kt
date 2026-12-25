package expo.modules.gdotbackgroundsync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicInteger

class GdotBackgroundSyncModule : Module() {
  private val pendingTokens = NotificationTokenQueue()
  private val requestCodeCounter = AtomicInteger(1)

  private fun extractAndStripToken(intent: Intent?): String? {
    if (intent == null) return null
    val raw = try {
      intent.getStringExtra(NotificationIntentPolicy.EXTRA_NOTIFICATION_TOKEN)
    } catch (_: Throwable) {
      null
    }
    if (raw != null) {
      try {
        intent.removeExtra(NotificationIntentPolicy.EXTRA_NOTIFICATION_TOKEN)
      } catch (_: Throwable) {
        // Best-effort strip so later lifecycle reads never replay the token.
      }
    }
    return NotificationIntentPolicy.sanitizeToken(raw)
  }

  override fun definition() = ModuleDefinition {
    Name("GdotBackgroundSync")

    Events("onNotificationTap")

    OnCreate {
      extractAndStripToken(appContext.currentActivity?.intent)?.let { token ->
        pendingTokens.enqueue(token)
      }
    }

    OnNewIntent { intent ->
      extractAndStripToken(intent)?.let { token ->
        pendingTokens.enqueue(token)
        sendEvent("onNotificationTap", mapOf("token" to token))
      }
    }

    OnActivityEntersForeground {
      extractAndStripToken(appContext.currentActivity?.intent)?.let { token ->
        pendingTokens.enqueue(token)
        sendEvent("onNotificationTap", mapOf("token" to token))
      }
    }

    Function("getLaunchNotificationToken") {
      extractAndStripToken(appContext.currentActivity?.intent)?.let { token ->
        pendingTokens.enqueue(token)
      }
      pendingTokens.consume()
    }

    Function("isSupported") { true }

    Function("getStatus") {
      mapOf(
        "running" to GdotBackgroundSyncService.isRunning,
        "connected" to GdotBackgroundSyncService.isConnected,
        "reconnectAttempts" to GdotBackgroundSyncService.lastReconnectAttempts,
      )
    }

    Function("isIgnoringBatteryOptimizations") {
      val ctx = appContext.reactContext ?: return@Function false
      val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return@Function false
      pm.isIgnoringBatteryOptimizations(ctx.packageName)
    }

    AsyncFunction("startService") {
      hubUrl: String,
      accessToken: String,
      clientVersion: String,
      promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      try {
        val intent = Intent(ctx, GdotBackgroundSyncService::class.java).apply {
          putExtra(GdotBackgroundSyncService.EXTRA_HUB_URL, hubUrl)
          putExtra(GdotBackgroundSyncService.EXTRA_ACCESS_TOKEN, accessToken)
          putExtra(GdotBackgroundSyncService.EXTRA_CLIENT_VERSION, clientVersion)
        }
        ContextCompat.startForegroundService(ctx, intent)
        promise.resolve(true)
      } catch (t: Throwable) {
        promise.reject("BG_SYNC_START_ERROR", t.message ?: "Failed to start background sync service", t)
      }
    }

    AsyncFunction("stopService") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val stopped = ctx.stopService(Intent(ctx, GdotBackgroundSyncService::class.java))
      promise.resolve(stopped)
    }

    AsyncFunction("requestIgnoreBatteryOptimizations") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      // SEC-29: intranet builds (permission declared) get the direct one-tap prompt; play builds
      // (permission not declared) open the standard battery-optimization settings instead. Each
      // target falls through to the next if it cannot be launched, so the button never silently no-ops.
      val plan = BatterySettingsTargets.plan(Build.VERSION.SDK_INT, declaresDirectBatteryRequestPermission(ctx))
      for (target in plan) {
        try {
          ctx.startActivity(batterySettingsIntent(ctx, target))
          promise.resolve(true)
          return@AsyncFunction
        } catch (_: Throwable) {
          // Try the next, more general settings screen.
        }
      }
      promise.resolve(false)
    }

    AsyncFunction("cancelAllNotifications") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancelAll()
      promise.resolve(true)
    }

    AsyncFunction("configureExpiryReaper") { manifestPath: String, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      promise.resolve(ExpiryReaper.configure(ctx, manifestPath))
    }

    AsyncFunction("runExpiryReaperNow") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(mapOf("shreddedBuckets" to 0, "deletedFiles" to 0, "clearedNotifications" to false))
        return@AsyncFunction
      }
      val result = ExpiryReaper.reap(ctx)
      promise.resolve(
        mapOf(
          "shreddedBuckets" to result.shreddedBuckets,
          "deletedFiles" to result.deletedFiles,
          "clearedNotifications" to result.clearedNotifications,
        ),
      )
    }

    AsyncFunction("showLocalNotification") { title: String, body: String, token: String?, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      try {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        if (nm == null) {
          promise.resolve(false)
          return@AsyncFunction
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          val channel = NotificationChannel(
            NotificationPolicy.MESSAGES_CHANNEL_ID,
            NotificationPolicy.MESSAGES_CHANNEL_NAME,
            NotificationManager.IMPORTANCE_DEFAULT,
          ).apply {
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
          }
          nm.createNotificationChannel(channel)
        }
        val builder = NotificationCompat.Builder(ctx, NotificationPolicy.MESSAGES_CHANNEL_ID)
          .setContentTitle(title)
          .setContentText(body)
          .setSmallIcon(android.R.drawable.stat_notify_chat)
          .setAutoCancel(true)
          .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        val cleanToken = NotificationIntentPolicy.sanitizeToken(token)
        val requestCode = if (cleanToken != null) {
          NotificationIntentPolicy.nextRequestCode(requestCodeCounter.incrementAndGet())
        } else {
          0
        }
        val notificationId = if (cleanToken != null) {
          NotificationPolicy.SECURITY_ALERT_NOTIFICATION_ID + (requestCode % 10_000)
        } else {
          NotificationPolicy.SECURITY_ALERT_NOTIFICATION_ID
        }
        val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
        if (launch != null) {
          launch.`package` = ctx.packageName
          launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
          if (cleanToken != null) {
            launch.putExtra(NotificationIntentPolicy.EXTRA_NOTIFICATION_TOKEN, cleanToken)
          }
          val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
          builder.setContentIntent(PendingIntent.getActivity(ctx, requestCode, launch, flags))
        }
        nm.notify(notificationId, builder.build())
        promise.resolve(true)
      } catch (_: Throwable) {
        promise.resolve(false)
      }
    }

    AsyncFunction("showCoalescedLocalNotification") {
      title: String,
      body: String,
      tag: String,
      token: String?,
      replaceGenericPending: Boolean?,
      promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val cleanTag = NotificationIntentPolicy.sanitizeTag(tag)
      if (cleanTag == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      try {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        if (nm == null) {
          promise.resolve(false)
          return@AsyncFunction
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          val channel = NotificationChannel(
            NotificationPolicy.MESSAGES_CHANNEL_ID,
            NotificationPolicy.MESSAGES_CHANNEL_NAME,
            NotificationManager.IMPORTANCE_DEFAULT,
          ).apply {
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
          }
          nm.createNotificationChannel(channel)
        }
        val notificationId = NotificationIntentPolicy.notificationIdForTag(cleanTag)
        val cleanToken = NotificationIntentPolicy.sanitizeToken(token)
        val builder = NotificationCompat.Builder(ctx, NotificationPolicy.MESSAGES_CHANNEL_ID)
          .setContentTitle(title)
          .setContentText(body)
          .setSmallIcon(android.R.drawable.stat_notify_chat)
          .setAutoCancel(true)
          .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
        if (launch != null) {
          launch.`package` = ctx.packageName
          launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
          if (cleanToken != null) {
            launch.putExtra(NotificationIntentPolicy.EXTRA_NOTIFICATION_TOKEN, cleanToken)
          }
          val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
          builder.setContentIntent(PendingIntent.getActivity(ctx, notificationId, launch, flags))
        }
        nm.notify(notificationId, builder.build())
        if (replaceGenericPending == true) {
          nm.cancel(NotificationPolicy.MESSAGE_NOTIFICATION_ID)
        }
        promise.resolve(true)
      } catch (_: Throwable) {
        promise.resolve(false)
      }
    }

    AsyncFunction("cancelLocalNotification") { tag: String, promise: Promise ->
      val ctx = appContext.reactContext
      val cleanTag = NotificationIntentPolicy.sanitizeTag(tag)
      if (ctx == null || cleanTag == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(NotificationIntentPolicy.notificationIdForTag(cleanTag))
      promise.resolve(true)
    }

    AsyncFunction("cancelGenericPendingNotification") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancel(NotificationPolicy.MESSAGE_NOTIFICATION_ID)
      promise.resolve(true)
    }
  }

  /** SEC-29: true when the installed (merged) manifest declares REQUEST_IGNORE_BATTERY_OPTIMIZATIONS. */
  private fun declaresDirectBatteryRequestPermission(ctx: Context): Boolean {
    return try {
      val pm = ctx.packageManager
      @Suppress("DEPRECATION")
      val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(ctx.packageName, PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong()))
      } else {
        pm.getPackageInfo(ctx.packageName, PackageManager.GET_PERMISSIONS)
      }
      BatterySettingsTargets.declaresDirectRequestPermission(info.requestedPermissions)
    } catch (_: Throwable) {
      false
    }
  }

  private fun batterySettingsIntent(ctx: Context, target: BatterySettingsTarget): Intent {
    val intent = when (target) {
      BatterySettingsTarget.DIRECT_REQUEST -> Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:${ctx.packageName}"),
      )
      BatterySettingsTarget.BATTERY_OPTIMIZATION_SETTINGS ->
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
      BatterySettingsTarget.APP_DETAILS_SETTINGS -> Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.parse("package:${ctx.packageName}"),
      )
      BatterySettingsTarget.SYSTEM_SETTINGS -> Intent(Settings.ACTION_SETTINGS)
    }
    return intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
  }
}
