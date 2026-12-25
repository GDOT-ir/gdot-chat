package expo.modules.gdotbackgroundsync

/**
 * Privacy & channel policy for Round 5 background notifications.
 * Lock-screen notifications MUST NEVER disclose sender identity, group name, or message body.
 */
object NotificationPolicy {
  const val STATUS_CHANNEL_ID = "gdot_connection_status"
  const val STATUS_CHANNEL_NAME = "Background connection"
  const val MESSAGES_CHANNEL_ID = "gdot_messages"
  const val MESSAGES_CHANNEL_NAME = "Encrypted messages"

  const val STATUS_NOTIFICATION_ID = 5001
  const val MESSAGE_NOTIFICATION_ID = 5002
  const val SECURITY_ALERT_NOTIFICATION_ID = 5003
  /** Coalesced per-conversation alerts occupy [20_000, 119_999], disjoint from status/generic/security IDs. */
  const val TAGGED_MESSAGE_NOTIFICATION_ID_BASE = 20_000
  const val TAGGED_MESSAGE_NOTIFICATION_ID_SPAN = 100_000

  const val STATUS_TITLE = "GDOT-chat"
  const val STATUS_TEXT_CONNECTED = "GDOT-chat — Connected"
  const val STATUS_TEXT_RECONNECTING = "GDOT-chat — Reconnecting"

  /** Shown on lock screen and when app is locked. Strictly generic. */
  const val LOCKED_MESSAGE_TITLE = "GDOT-chat"
  const val LOCKED_MESSAGE_BODY = "New encrypted message"

  /** SignalR JSON protocol record separator (ASCII 0x1E). */
  const val SIGNALR_RECORD_SEPARATOR = ''

  fun signalRHandshakeFrame(): String =
    "{\"protocol\":\"json\",\"version\":1}$SIGNALR_RECORD_SEPARATOR"

  /** Returns true if a raw SignalR JSON WebSocket text frame contains an EnvelopeAvailable invocation. */
  fun isEnvelopeAvailableFrame(rawFrame: String): Boolean {
    return rawFrame.contains("\"EnvelopeAvailable\"")
  }

  /**
   * Builds the WebSocket URL for the SignalR hub from an HTTP(S) hub URL.
   * Preserves wss:// for https:// and ws:// for http:// (local dev).
   */
  fun toWebSocketUrl(hubUrl: String): String {
    val trimmed = hubUrl.trim().trimEnd('/')
    return when {
      trimmed.startsWith("https://", ignoreCase = true) -> "wss://" + trimmed.substring(8)
      trimmed.startsWith("http://", ignoreCase = true) -> "ws://" + trimmed.substring(7)
      trimmed.startsWith("wss://", ignoreCase = true) || trimmed.startsWith("ws://", ignoreCase = true) -> trimmed
      else -> throw IllegalArgumentException("Unsupported hub URL scheme: $hubUrl")
    }
  }
}
