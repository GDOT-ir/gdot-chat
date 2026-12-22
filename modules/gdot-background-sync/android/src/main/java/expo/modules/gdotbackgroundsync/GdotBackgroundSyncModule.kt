package expo.modules.gdotbackgroundsync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class GdotBackgroundSyncModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("GdotBackgroundSync")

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
      try {
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:${ctx.packageName}"),
          ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        } else {
          Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(intent)
        promise.resolve(true)
      } catch (_: Throwable) {
        promise.resolve(false)
      }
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

    AsyncFunction("showLocalNotification") { title: String, body: String, promise: Promise ->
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
        val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
        if (launch != null) {
          launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
          val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
          builder.setContentIntent(PendingIntent.getActivity(ctx, 0, launch, flags))
        }
        nm.notify(NotificationPolicy.SECURITY_ALERT_NOTIFICATION_ID, builder.build())
        promise.resolve(true)
      } catch (_: Throwable) {
        promise.resolve(false)
      }
    }
  }
}
