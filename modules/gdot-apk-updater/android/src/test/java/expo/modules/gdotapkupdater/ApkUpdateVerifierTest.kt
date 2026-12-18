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

class ApkUpdateVerifierTest {
  private fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  @Test
  fun downloadAndVerify_acceptsValidApkAndMatchesDigest() {
    val payload = "PK\u0003\u0004fake-signed-apk-bytes-v4".toByteArray()
    val expectedHash = sha256Hex(payload)
    val tmpDir = Files.createTempDirectory("gdot-apk-test").toFile()
    val server = MockWebServer()
    server.enqueue(MockResponse().setBody(Buffer().write(payload)).setResponseCode(200))
    server.start()
    try {
      val result = ApkUpdateVerifier.downloadAndVerify(
        client = OkHttpClient(),
        cacheDir = tmpDir,
        url = server.url("/v1/updates/apk/4").toString(),
        versionCode = 4,
        expectedSha256Hex = expectedHash,
        expectedSizeBytes = payload.size.toLong(),
      )
      assertTrue(result.file.exists())
      assertEquals(expectedHash, result.sha256Hex)
      assertEquals(payload.size.toLong(), result.sizeBytes)
      assertTrue(ApkUpdateVerifier.isInsideUpdatesDir(tmpDir, result.file))

      val removed = ApkUpdateVerifier.clearUpdatesDir(tmpDir)
      assertEquals(1, removed)
      assertFalse(result.file.exists())
    } finally {
      server.shutdown()
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun downloadAndVerify_rejectsTamperedApkAndDeletesFile() {
    val original = "original-apk-bytes".toByteArray()
    val tampered = "tampered-apk-bytes".toByteArray()
    val expectedHash = sha256Hex(original)
    val tmpDir = Files.createTempDirectory("gdot-apk-tamper").toFile()
    val server = MockWebServer()
    server.enqueue(MockResponse().setBody(Buffer().write(tampered)).setResponseCode(200))
    server.start()
    try {
      try {
        ApkUpdateVerifier.downloadAndVerify(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/v1/updates/apk/5").toString(),
          versionCode = 5,
          expectedSha256Hex = expectedHash,
          expectedSizeBytes = tampered.size.toLong(),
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
        ApkUpdateVerifier.downloadAndVerify(
          client = OkHttpClient(),
          cacheDir = tmpDir,
          url = server.url("/v1/updates/apk/6").toString(),
          versionCode = 6,
          expectedSha256Hex = expectedHash,
          expectedSizeBytes = 999L,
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
