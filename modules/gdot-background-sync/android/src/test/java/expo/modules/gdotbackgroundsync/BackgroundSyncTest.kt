package expo.modules.gdotbackgroundsync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundSyncTest {
  @Test
  fun reconnectBackoff_followsExpectedScheduleAndResets() {
    val backoff = ReconnectBackoff()
    assertEquals(2_000L, backoff.nextDelayMs(0.0))
    assertEquals(5_000L, backoff.nextDelayMs(0.0))
    assertEquals(15_000L, backoff.nextDelayMs(0.0))
    assertEquals(30_000L, backoff.nextDelayMs(0.0))
    assertEquals(60_000L, backoff.nextDelayMs(0.0))
    // Stays capped at 60s.
    assertEquals(60_000L, backoff.nextDelayMs(0.0))
    assertEquals(6, backoff.attempts)

    backoff.reset()
    assertEquals(0, backoff.attempts)
    assertEquals(2_000L, backoff.nextDelayMs(0.0))
  }

  @Test
  fun notificationPolicy_enforcesLockScreenPrivacyAndSignalRHelpers() {
    assertEquals("New encrypted message", NotificationPolicy.LOCKED_MESSAGE_BODY)
    assertEquals("GDOT-chat — Connected", NotificationPolicy.STATUS_TEXT_CONNECTED)
    assertTrue(NotificationPolicy.signalRHandshakeFrame().endsWith(""))

    assertTrue(
      NotificationPolicy.isEnvelopeAvailableFrame(
        "{\"type\":1,\"target\":\"EnvelopeAvailable\",\"arguments\":[{\"envelopeId\":\"123\"}]}",
      ),
    )
    assertFalse(
      NotificationPolicy.isEnvelopeAvailableFrame("{\"type\":6}"),
    )

    assertEquals(
      "wss://chat.example.org/hubs/messages",
      NotificationPolicy.toWebSocketUrl("https://chat.example.org/hubs/messages/"),
    )
    assertEquals(
      "ws://127.0.0.1:5066/hubs/messages",
      NotificationPolicy.toWebSocketUrl("http://127.0.0.1:5066/hubs/messages"),
    )
  }
}
