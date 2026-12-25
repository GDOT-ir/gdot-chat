package expo.modules.gdotbackgroundsync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationIntentPolicyTest {
  @Test
  fun sanitizeToken_acceptsValid128BitBase64Url() {
    val token = "AbCdEf0123456789-_abcd"
    assertTrue(NotificationIntentPolicy.isValidToken(token))
    assertEquals(token, NotificationIntentPolicy.sanitizeToken(token))
  }

  @Test
  fun sanitizeToken_rejectsMalformedOrInjectedValues() {
    assertNull(NotificationIntentPolicy.sanitizeToken(null))
    assertNull(NotificationIntentPolicy.sanitizeToken(""))
    assertNull(NotificationIntentPolicy.sanitizeToken("short_tok"))
    assertNull(NotificationIntentPolicy.sanitizeToken("a".repeat(65)))
    assertNull(NotificationIntentPolicy.sanitizeToken("AbCdEf0123456789+abc=="))
    assertNull(NotificationIntentPolicy.sanitizeToken("AbCdEf0123456789/abcde"))
    assertNull(NotificationIntentPolicy.sanitizeToken(" AbCdEf0123456789-_abcd "))
    assertNull(NotificationIntentPolicy.sanitizeToken("AbCdEf0123456789\nfoo"))
    assertNull(NotificationIntentPolicy.sanitizeToken("chat:12345678-1234-1234-1234-1234567890ab"))
    assertFalse(NotificationIntentPolicy.isValidToken("../devices"))
  }

  @Test
  fun nextRequestCode_isAlwaysPositiveNonZero() {
    assertEquals(1, NotificationIntentPolicy.nextRequestCode(0))
    assertEquals(1, NotificationIntentPolicy.nextRequestCode(Int.MIN_VALUE))
    assertEquals(42, NotificationIntentPolicy.nextRequestCode(42))
    assertEquals(Int.MAX_VALUE, NotificationIntentPolicy.nextRequestCode(Int.MAX_VALUE))
    assertEquals(1, NotificationIntentPolicy.nextRequestCode(Int.MAX_VALUE + 1))
  }

  @Test
  fun tokenQueue_deliversOnceAndRejectsInvalid() {
    val queue = NotificationTokenQueue()
    assertNull(queue.consume())

    assertFalse(queue.enqueue("bad"))
    assertNull(queue.consume())

    val first = "FirstToken0123456789ab"
    val second = "SecondToken0123456789c"
    assertTrue(queue.enqueue(first))
    assertEquals(first, queue.consume())
    assertNull(queue.consume())

    assertTrue(queue.enqueue(first))
    assertTrue(queue.enqueue(second))
    assertEquals(second, queue.consume())
    assertNull(queue.consume())

    assertTrue(queue.enqueue(first))
    queue.clear()
    assertNull(queue.consume())
  }

  @Test
  fun sanitizeTag_acceptsOpaqueUrlSafeAliasesAndRejectsUnsafeStrings() {
    val alias = "AbCdEf0123456789-_abcd"
    assertEquals(alias, NotificationIntentPolicy.sanitizeTag(alias))
    assertEquals("slot-1_ok", NotificationIntentPolicy.sanitizeTag("slot-1_ok"))

    assertNull(NotificationIntentPolicy.sanitizeTag(null))
    assertNull(NotificationIntentPolicy.sanitizeTag(""))
    assertNull(NotificationIntentPolicy.sanitizeTag("a".repeat(65)))
    assertNull(NotificationIntentPolicy.sanitizeTag(" slot-1 "))
    assertNull(NotificationIntentPolicy.sanitizeTag("slot\n1"))
    assertNull(NotificationIntentPolicy.sanitizeTag("chat:11111111-2222-3333-4444-555555555555"))
    assertNull(NotificationIntentPolicy.sanitizeTag("../escape"))
  }

  @Test
  fun notificationIdForTag_isDeterministicDistinctAndDisjointFromFixedIds() {
    val idA1 = NotificationIntentPolicy.notificationIdForTag("AliasOne0123456789abcd")
    val idA2 = NotificationIntentPolicy.notificationIdForTag("AliasOne0123456789abcd")
    val idB = NotificationIntentPolicy.notificationIdForTag("AliasTwo0123456789abcd")

    assertEquals(idA1, idA2)
    assertTrue(idA1 != idB)
    for (id in listOf(idA1, idB)) {
      assertTrue(id >= NotificationPolicy.TAGGED_MESSAGE_NOTIFICATION_ID_BASE)
      assertTrue(id < NotificationPolicy.TAGGED_MESSAGE_NOTIFICATION_ID_BASE + NotificationPolicy.TAGGED_MESSAGE_NOTIFICATION_ID_SPAN)
      assertTrue(id != NotificationPolicy.STATUS_NOTIFICATION_ID)
      assertTrue(id != NotificationPolicy.MESSAGE_NOTIFICATION_ID)
      assertTrue(id != NotificationPolicy.SECURITY_ALERT_NOTIFICATION_ID)
    }
  }
}
