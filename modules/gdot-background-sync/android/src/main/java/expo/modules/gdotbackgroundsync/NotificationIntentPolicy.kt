package expo.modules.gdotbackgroundsync

/**
 * Privacy-preserving notification tap routing helpers (FEAT-26).
 *
 * Notifications carry ONLY an opaque, random, single-use base64url token (never a conversation ID,
 * group ID, sender ID, or message text). The token-to-route mapping lives exclusively inside the
 * app's encrypted SQLCipher database and is resolved only after app-lock unlock.
 */
object NotificationIntentPolicy {
  const val EXTRA_NOTIFICATION_TOKEN = "gdot_notification_token"
  const val MIN_TOKEN_LENGTH = 16
  const val MAX_TOKEN_LENGTH = 64

  private val TOKEN_REGEX = Regex("^[A-Za-z0-9_-]{16,64}$")
  private val TAG_REGEX = Regex("^[A-Za-z0-9_-]{1,64}$")

  fun isValidToken(raw: String?): Boolean {
    if (raw == null) return false
    return TOKEN_REGEX.matches(raw)
  }

  /** Returns the token only if it matches strict base64url bounds; otherwise null. */
  fun sanitizeToken(raw: String?): String? {
    if (raw == null) return null
    val trimmed = raw.trim()
    if (trimmed != raw) return null
    return if (TOKEN_REGEX.matches(trimmed)) trimmed else null
  }

  /** Returns the opaque coalescing tag only if it matches strict URL-safe bounds; otherwise null. */
  fun sanitizeTag(raw: String?): String? {
    if (raw == null) return null
    val trimmed = raw.trim()
    if (trimmed != raw) return null
    return if (TAG_REGEX.matches(trimmed)) trimmed else null
  }

  /**
   * Deterministic FNV-1a mapping from an opaque coalescing tag to a stable Android notification ID
   * inside [TAGGED_MESSAGE_NOTIFICATION_ID_BASE, BASE + SPAN - 1]. Disjoint from status/generic/security IDs.
   */
  fun notificationIdForTag(tag: String): Int {
    var hash = 0x811c9dc5.toInt()
    for (ch in tag) {
      hash = hash xor ch.code
      hash *= 0x01000193
    }
    val positive = hash and Int.MAX_VALUE
    return NotificationPolicy.TAGGED_MESSAGE_NOTIFICATION_ID_BASE +
      (positive % NotificationPolicy.TAGGED_MESSAGE_NOTIFICATION_ID_SPAN)
  }

  /**
   * Produces a positive, non-zero PendingIntent request code so distinct notifications never
   * overwrite each other's token extras.
   */
  fun nextRequestCode(rawCounter: Int): Int {
    val positive = rawCounter and Int.MAX_VALUE
    return if (positive == 0) 1 else positive
  }
}

/**
 * Thread-safe launch token buffer so cold-start notification taps are delivered once to JS and
 * cleared immediately after reading.
 */
class NotificationTokenQueue {
  private val lock = Any()
  private var pendingToken: String? = null

  fun enqueue(raw: String?): Boolean {
    val clean = NotificationIntentPolicy.sanitizeToken(raw) ?: return false
    synchronized(lock) {
      pendingToken = clean
    }
    return true
  }

  /** Reads and clears the pending launch token atomically. */
  fun consume(): String? {
    synchronized(lock) {
      val token = pendingToken
      pendingToken = null
      return token
    }
  }

  fun clear() {
    synchronized(lock) {
      pendingToken = null
    }
  }
}
