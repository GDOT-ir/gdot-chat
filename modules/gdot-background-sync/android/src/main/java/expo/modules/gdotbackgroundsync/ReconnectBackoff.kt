package expo.modules.gdotbackgroundsync

import kotlin.math.min

/**
 * Pure Kotlin exponential backoff schedule for the background WebSocket service:
 * 2s -> 5s -> 15s -> 30s -> 60s max, with bounded deterministic/random jitter.
 */
class ReconnectBackoff(
  private val stepsMs: LongArray = longArrayOf(2_000L, 5_000L, 15_000L, 30_000L, 60_000L),
) {
  var attempts: Int = 0
    private set

  fun nextDelayMs(jitterFraction: Double = 0.0): Long {
    val idx = min(attempts, stepsMs.lastIndex)
    attempts++
    val base = stepsMs[idx]
    val clampedJitter = jitterFraction.coerceIn(-0.2, 0.2)
    return (base + (base * clampedJitter).toLong()).coerceAtLeast(500L)
  }

  fun reset() {
    attempts = 0
  }
}
