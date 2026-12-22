package expo.modules.gdotbackgroundsync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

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
    assertTrue(NotificationPolicy.signalRHandshakeFrame().endsWith("\u001e"))

    assertTrue(
      NotificationPolicy.isEnvelopeAvailableFrame(
        "{\"type\":1,\"target\":\"EnvelopeAvailable\",\"arguments\":[{\"envelopeId\":\"123\"}]}\u001e",
      ),
    )
    assertFalse(
      NotificationPolicy.isEnvelopeAvailableFrame("{\"type\":6}\u001e"),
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

  @Test
  fun expiryReaper_shredsExpiredBucketsDeletesSandboxedFilesAndRejectsOutsidePaths() {
    val root = Files.createTempDirectory("gdot-reaper-test").toFile()
    val outsideRoot = Files.createTempDirectory("gdot-outside").toFile()
    try {
      val filesDir = File(root, "files").apply { mkdirs() }
      val cacheDir = File(root, "cache").apply { mkdirs() }
      val expiredGenc = File(filesDir, "att-1.genc").apply { writeText("ciphertext-1") }
      val unexpiredGenc = File(filesDir, "att-2.genc").apply { writeText("ciphertext-2") }
      val expiredTmp = File(cacheDir, "share-1.pdf").apply { writeText("temp-pdf") }
      val outsideFile = File(outsideRoot, "keep-me.txt").apply { writeText("untouched") }
      val manifestFile = File(filesDir, "expiry-reaper-manifest.json")

      val initial = ExpiryManifest(
        version = 1,
        buckets = linkedMapOf(
          "1000" to ManifestBucket("expired-key-b64", 1000L),
          "5000" to ManifestBucket("future-key-b64", 5000L),
        ),
        files = mutableListOf(
          ManifestFile(expiredGenc.absolutePath, 1000L),
          ManifestFile(expiredTmp.toURI().toString(), 1500L),
          ManifestFile(unexpiredGenc.absolutePath, 5000L),
          ManifestFile(outsideFile.absolutePath, 1000L),
        ),
        notifyExpiresAtMs = mutableListOf(1000L, 5000L),
      )
      manifestFile.writeText(ExpiryReaper.serializeManifest(initial), Charsets.UTF_8)

      var clearedCount = 0
      val res = ExpiryReaper.reapFile(manifestFile, listOf(filesDir, cacheDir), 2000L) {
        clearedCount++
      }

      assertEquals(1, res.shreddedBuckets)
      assertEquals(2, res.deletedFiles)
      assertTrue(res.clearedNotifications)
      assertEquals(1, clearedCount)
      assertEquals(5000L, res.nextExpiryMs)

      assertFalse(expiredGenc.exists())
      assertFalse(expiredTmp.exists())
      assertTrue(unexpiredGenc.exists())
      // Outside-sandbox file must NEVER be deleted.
      assertTrue(outsideFile.exists())

      val after = ExpiryReaper.readManifest(manifestFile)!!
      assertNull(after.buckets["1000"])
      assertEquals("future-key-b64", after.buckets["5000"]?.keyB64)
      assertEquals(1, after.files.size)
      assertEquals(unexpiredGenc.absolutePath, after.files[0].path)
      assertEquals(listOf(5000L), after.notifyExpiresAtMs)

      // Second reap at same timestamp is a no-op and does not clear notifications again.
      val res2 = ExpiryReaper.reapFile(manifestFile, listOf(filesDir, cacheDir), 2000L) {
        clearedCount++
      }
      assertEquals(0, res2.shreddedBuckets)
      assertEquals(0, res2.deletedFiles)
      assertFalse(res2.clearedNotifications)
      assertEquals(1, clearedCount)
    } finally {
      root.deleteRecursively()
      outsideRoot.deleteRecursively()
    }
  }

  @Test
  fun expiryReaper_handlesMissingAndCorruptManifestGracefully() {
    val dir = Files.createTempDirectory("gdot-reaper-corrupt").toFile()
    try {
      val missing = File(dir, "nope.json")
      val r1 = ExpiryReaper.reapFile(missing, listOf(dir), 9999L) {}
      assertEquals(0, r1.shreddedBuckets)
      assertEquals(0, r1.deletedFiles)
      assertFalse(r1.clearedNotifications)

      val corrupt = File(dir, "bad.json").apply { writeText("{not-valid-json") }
      val r2 = ExpiryReaper.reapFile(corrupt, listOf(dir), 9999L) {}
      assertEquals(0, r2.shreddedBuckets)
      assertFalse(r2.clearedNotifications)
    } finally {
      dir.deleteRecursively()
    }
  }
}
