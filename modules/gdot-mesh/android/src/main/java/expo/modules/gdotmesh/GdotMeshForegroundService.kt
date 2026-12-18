package expo.modules.gdotmesh

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

/**
 * Android connectedDevice Foreground Service that keeps GDOT-chat offline mesh
 * radios (LAN/Hotspot, Wi-Fi Direct, Classic Bluetooth, BLE) active while the
 * user has explicitly opted into Mesh mode.
 */
class GdotMeshForegroundService : Service() {
  companion object {
    const val CHANNEL_ID = "gdot_mesh_radio"
    const val NOTIFICATION_ID = 48021

    @Volatile var isRunning: Boolean = false
      private set
  }

  override fun onCreate() {
    super.onCreate()
    ensureChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val notification = buildNotification()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
      )
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
      )
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    isRunning = true
    return START_STICKY
  }

  override fun onDestroy() {
    isRunning = false
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      val existing = mgr.getNotificationChannel(CHANNEL_ID)
      if (existing == null) {
        val channel = NotificationChannel(
          CHANNEL_ID,
          "GDOT Offline Mesh",
          NotificationManager.IMPORTANCE_LOW,
        ).apply {
          description = "Active while offline phone-to-phone mesh relays are running"
          setShowBadge(false)
        }
        mgr.createNotificationChannel(channel)
      }
    }
  }

  private fun buildNotification(): Notification {
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("GDOT Offline Mesh active")
      .setContentText("Discovering and relaying encrypted packets with nearby devices")
      .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
      .setOngoing(true)
      .setSilent(true)
      .build()
  }
}
