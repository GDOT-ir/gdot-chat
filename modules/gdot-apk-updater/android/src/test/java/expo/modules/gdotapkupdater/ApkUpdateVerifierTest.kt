package expo.modules.gdotapkupdater

import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class ApkUpdateVerifierTest {
  private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  @Test
  fun downloadAndVerify_happyPathSavesVerifiedApkAndCleansTemp() {
    val payload = "valid-apk-payload-bytes".toByteArray()
    val expectedHash = sha256Hex(payload)
    val tmpDir = Files.createTempDirectory("gdot-apk-ok").toFile()
    val server = MockWebServer()
    server.enqueue(MockResponse().setBody(Buffer().write(payload)).setResponseCode(200))
    server.start()
    try {
      val result = ApkUpdateVerifier.downloadAndVerifyInternal(
        client = OkHttpClient(),
        cacheDir = tmpDir,
        url = server.url("/v1/updates/apk/5").toString(),
        versionCode = 5,
        expectedSha256Hex = expectedHash,
        expectedSizeBytes = payload.size.toLong(),
        installedVersionCode = 4,
        requireHttps = false,
      )
      assertTrue(result.file.exists())
      assertEquals(expectedHash, result.sha256Hex)
      assertEquals(payload.size.toLong(), result.sizeBytes)
      assertTrue(ApkUpdateVerifier.verifyFileSha256(result.file, expectedHash))
      assertFalse(ApkUpdateVerifier.verifyFileSha256(result.file, "0".repeat(64)))
      val tmpFiles = File(tmpDir, "updates").listFiles { f -> f.name.endsWith(".tmp") }
      assertEquals(0, tmpFiles?.size ?: 0)
    } finally {
      server.shutdown()
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsDowngradeAndEqualVersion() {
    val tmpDir = Files.createTempDirectory("gdot-apk-downgrade").toFile()
    try {
      for (vc in listOf(4, 3)) {
        try {
          ApkUpdateVerifier.downloadAndVerify(
            client = OkHttpClient(),
            cacheDir = tmpDir,
            url = "https://updates.example.org/app.apk",
            versionCode = vc,
            expectedSha256Hex = "a".repeat(64),
            expectedSizeBytes = 100L,
            installedVersionCode = 4,
          )
          fail("Expected SecurityException for versionCode $vc <= 4")
        } catch (e: SecurityException) {
          assertTrue(e.message!!.contains("downgrade"))
        }
      }
    } finally {
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsHttpAndUserInfoUrls() {
    val tmpDir = Files.createTempDirectory("gdot-apk-http").toFile()
    try {
      for (badUrl in listOf(
        "http://updates.example.org/app.apk",
        "file:///tmp/app.apk",
        "https://user:pass@updates.example.org/app.apk",
      )) {
        try {
          ApkUpdateVerifier.downloadAndVerify(
            client = OkHttpClient(),
            cacheDir = tmpDir,
            url = badUrl,
            versionCode = 5,
            expectedSha256Hex = "a".repeat(64),
            expectedSizeBytes = 100L,
            installedVersionCode = 1,
          )
          fail("Expected SecurityException for URL: $badUrl")
        } catch (_: SecurityException) {
          // expected
        }
      }
    } finally {
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsOversizedExpectedAndStream() {
    val tmpDir = Files.createTempDirectory("gdot-apk-oversize").toFile()
    val server = MockWebServer()
    server.enqueue(MockResponse().setBody(Buffer().write(ByteArray(64))).setResponseCode(200))
    server.start()
    try {
      try {
        ApkUpdateVerifier.downloadAndVerifyInternal(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/huge.apk").toString(),
          versionCode = 6,
          expectedSha256Hex = "a".repeat(64),
          expectedSizeBytes = ApkUpdateVerifier.MAX_APK_SIZE_BYTES + 1L,
          installedVersionCode = 1,
          requireHttps = false,
        )
        fail("Expected SecurityException on >200MB expectedSizeBytes")
      } catch (e: SecurityException) {
        assertTrue(e.message!!.contains("maximum"))
      }

      try {
        ApkUpdateVerifier.downloadAndVerifyInternal(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/stream-huge.apk").toString(),
          versionCode = 6,
          expectedSha256Hex = "a".repeat(64),
          expectedSizeBytes = 32L,
          installedVersionCode = 1,
          requireHttps = false,
          maxSizeBytes = 32L,
        )
        fail("Expected SecurityException on oversized Content-Length/stream")
      } catch (_: SecurityException) {
        // expected
      }
    } finally {
      server.shutdown()
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsConcurrentDownload() {
    val payload = "concurrent-test-bytes".toByteArray()
    val expectedHash = sha256Hex(payload)
    val tmpDir = Files.createTempDirectory("gdot-apk-conc").toFile()
    val server = MockWebServer()
    server.enqueue(
      MockResponse()
        .setBody(Buffer().write(payload))
        .setBodyDelay(400, TimeUnit.MILLISECONDS)
        .setResponseCode(200),
    )
    server.start()
    val firstErr = AtomicReference<Throwable?>(null)
    val secondErr = AtomicReference<Throwable?>(null)
    val started = CountDownLatch(1)
    try {
      val t1 = java.lang.Thread {
        try {
          started.countDown()
          ApkUpdateVerifier.downloadAndVerifyInternal(
            client = OkHttpClient(),
            cacheDir = tmpDir,
            url = server.url("/slow.apk").toString(),
            versionCode = 7,
            expectedSha256Hex = expectedHash,
            expectedSizeBytes = payload.size.toLong(),
            installedVersionCode = 1,
            requireHttps = false,
          )
        } catch (t: Throwable) {
          firstErr.set(t)
        }
      }
      t1.start()
      assertTrue(started.await(2, TimeUnit.SECONDS))
      // Give t1 a moment to enter downloadAndVerifyInternal and acquire the lock.
      java.lang.Thread.sleep(60)
      try {
        ApkUpdateVerifier.downloadAndVerifyInternal(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/slow2.apk").toString(),
          versionCode = 8,
          expectedSha256Hex = expectedHash,
          expectedSizeBytes = payload.size.toLong(),
          installedVersionCode = 1,
          requireHttps = false,
        )
      } catch (t: Throwable) {
        secondErr.set(t)
      }
      t1.join(5_000)
      assertEquals(null, firstErr.get())
      assertTrue(secondErr.get() is IllegalStateException)
      assertTrue(secondErr.get()!!.message!!.contains("already in progress"))
    } finally {
      server.shutdown()
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsTamperedHashAndDeletesFile() {
    val original = "original-apk-bytes".toByteArray()
    val tampered = "tampered-apk-bytes".toByteArray()
    val expectedHash = sha256Hex(original)
    val tmpDir = Files.createTempDirectory("gdot-apk-tamper").toFile()
    val server = MockWebServer()
    server.enqueue(MockResponse().setBody(Buffer().write(tampered)).setResponseCode(200))
    server.start()
    try {
      try {
        ApkUpdateVerifier.downloadAndVerifyInternal(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/v1/updates/apk/5").toString(),
          versionCode = 5,
          expectedSha256Hex = expectedHash,
          expectedSizeBytes = tampered.size.toLong(),
          installedVersionCode = 1,
          requireHttps = false,
        )
        fail("Expected SecurityException on tampered APK")
      } catch (e: SecurityException) {
        assertTrue(e.message!!.contains("SHA-256"))
      }
      val updatesDir = File(tmpDir, "updates")
      assertEquals(0, updatesDir.listFiles()?.size ?: 0)
    } finally {
      server.shutdown()
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsSizeMismatchAndDeletesFile() {
    val payload = "short".toByteArray()
    val expectedHash = sha256Hex(payload)
    val tmpDir = Files.createTempDirectory("gdot-apk-size").toFile()
    val server = MockWebServer()
    server.enqueue(MockResponse().setBody(Buffer().write(payload)).setResponseCode(200))
    server.start()
    try {
      try {
        ApkUpdateVerifier.downloadAndVerifyInternal(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/v1/updates/apk/6").toString(),
          versionCode = 6,
          expectedSha256Hex = expectedHash,
          expectedSizeBytes = 999L,
          installedVersionCode = 1,
          requireHttps = false,
        )
        fail("Expected SecurityException on size mismatch")
      } catch (e: SecurityException) {
        assertTrue(e.message!!.contains("size"))
      }
      val updatesDir = File(tmpDir, "updates")
      assertEquals(0, updatesDir.listFiles()?.size ?: 0)
    } finally {
      server.shutdown()
      tmpDir.deleteRecursively()
    }
  }
}
