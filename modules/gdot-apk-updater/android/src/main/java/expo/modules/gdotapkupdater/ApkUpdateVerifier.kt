package expo.modules.gdotapkupdater

import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.URI
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

data class VerifiedApkDownload(
  val file: File,
  val sha256Hex: String,
  val sizeBytes: Long,
)

/**
 * Pure Kotlin helper for streaming APK downloads into a scoped cache/updates directory
 * with anti-downgrade, HTTPS-only, max-size, single-flight locking, unique temp files,
 * and constant-time incremental SHA-256 verification (SEC-61 Option 2).
 */
object ApkUpdateVerifier {
  private const val UPDATES_SUBDIR = "updates"
  private const val BUFFER_SIZE = 32 * 1024
  const val MAX_APK_SIZE_BYTES = 200L * 1024L * 1024L
  private val SHA256_HEX_RE = Regex("^[0-9a-f]{64}$")

  private val downloadInFlight = AtomicBoolean(false)

  fun updatesDir(cacheDir: File): File {
    val dir = File(cacheDir, UPDATES_SUBDIR)
    if (!dir.exists()) dir.mkdirs()
    return dir
  }

  fun isInsideUpdatesDir(cacheDir: File, candidate: File): Boolean {
    val root = updatesDir(cacheDir).canonicalPath
    val target = candidate.canonicalPath
    return target.startsWith(root + File.separator)
  }

  fun clearUpdatesDir(cacheDir: File): Int {
    val dir = File(cacheDir, UPDATES_SUBDIR)
    if (!dir.exists() || !dir.isDirectory) return 0
    var removed = 0
    dir.listFiles()?.forEach { f ->
      if (f.isFile && f.delete()) removed++
    }
    return removed
  }

  fun normalizeSha256Hex(raw: String): String {
    val normalized = raw.trim().lowercase()
    require(SHA256_HEX_RE.matches(normalized)) {
      "expectedSha256Hex must be a 64-char hex SHA-256 digest"
    }
    return normalized
  }

  fun requireHttpsUrl(url: String) {
    val parsed = try {
      URI(url)
    } catch (_: Throwable) {
      throw SecurityException("Invalid APK download URL")
    }
    val scheme = parsed.scheme?.lowercase()
    if (scheme != "https") {
      throw SecurityException("APK download URL must use https://")
    }
    if (parsed.host.isNullOrBlank()) {
      throw SecurityException("APK download URL must include a valid host")
    }
    if (!parsed.userInfo.isNullOrEmpty()) {
      throw SecurityException("APK download URL must not contain userinfo")
    }
  }

  fun sha256HexOfFile(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(BUFFER_SIZE)
    FileInputStream(file).use { input ->
      while (true) {
        val read = input.read(buf)
        if (read <= 0) break
        digest.update(buf, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  fun verifyFileSha256(file: File, expectedSha256Hex: String): Boolean {
    if (!file.exists() || !file.isFile) return false
    if (file.length() <= 0L || file.length() > MAX_APK_SIZE_BYTES) return false
    val expected = try {
      normalizeSha256Hex(expectedSha256Hex)
    } catch (_: Throwable) {
      return false
    }
    val actual = sha256HexOfFile(file)
    return MessageDigest.isEqual(
      actual.toByteArray(StandardCharsets.US_ASCII),
      expected.toByteArray(StandardCharsets.US_ASCII),
    )
  }

  fun downloadAndVerify(
    client: OkHttpClient,
    cacheDir: File,
    url: String,
    versionCode: Int,
    expectedSha256Hex: String,
    expectedSizeBytes: Long,
    installedVersionCode: Int = 0,
  ): VerifiedApkDownload = downloadAndVerifyInternal(
    client = client,
    cacheDir = cacheDir,
    url = url,
    versionCode = versionCode,
    expectedSha256Hex = expectedSha256Hex,
    expectedSizeBytes = expectedSizeBytes,
    installedVersionCode = installedVersionCode,
    requireHttps = true,
  )

  internal fun downloadAndVerifyInternal(
    client: OkHttpClient,
    cacheDir: File,
    url: String,
    versionCode: Int,
    expectedSha256Hex: String,
    expectedSizeBytes: Long,
    installedVersionCode: Int,
    requireHttps: Boolean,
    maxSizeBytes: Long = MAX_APK_SIZE_BYTES,
  ): VerifiedApkDownload {
    require(versionCode > 0) { "versionCode must be positive" }
    if (versionCode <= installedVersionCode) {
      throw SecurityException(
        "Refusing APK downgrade or reinstall: versionCode $versionCode <= installed $installedVersionCode",
      )
    }
    if (requireHttps) {
      requireHttpsUrl(url)
    }
    val normalizedExpected = normalizeSha256Hex(expectedSha256Hex)
    require(expectedSizeBytes > 0L) { "expectedSizeBytes must be positive" }
    if (expectedSizeBytes > maxSizeBytes) {
      throw SecurityException("APK expected size ($expectedSizeBytes) exceeds maximum ($maxSizeBytes bytes)")
    }

    if (!downloadInFlight.compareAndSet(false, true)) {
      throw IllegalStateException("An APK update download is already in progress")
    }

    val dir = updatesDir(cacheDir)
    val tempFile = File(dir, "gdot-update-$versionCode-${UUID.randomUUID()}.tmp")
    val finalFile = File(dir, "gdot-update-$versionCode.apk")

    try {
      val request = Request.Builder().url(url).get().build()
      client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) {
          throw IllegalStateException("APK download failed with HTTP ${response.code}")
        }
        val body = response.body ?: throw IllegalStateException("Empty APK response body")
        val contentLength = body.contentLength()
        if (contentLength > maxSizeBytes) {
          throw SecurityException("APK Content-Length ($contentLength) exceeds maximum ($maxSizeBytes bytes)")
        }
        if (contentLength > expectedSizeBytes) {
          throw SecurityException("APK Content-Length ($contentLength) exceeded expected size ($expectedSizeBytes bytes)")
        }

        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        val buf = ByteArray(BUFFER_SIZE)

        body.byteStream().use { input ->
          FileOutputStream(tempFile).use { output ->
            while (true) {
              val read = input.read(buf)
              if (read <= 0) break
              total += read
              if (total > maxSizeBytes) {
                throw SecurityException("Downloaded APK exceeded maximum allowed size ($maxSizeBytes bytes)")
              }
              if (total > expectedSizeBytes) {
                throw SecurityException("Downloaded APK exceeded expected size ($expectedSizeBytes bytes)")
              }
              digest.update(buf, 0, read)
              output.write(buf, 0, read)
            }
          }
        }

        if (total != expectedSizeBytes) {
          throw SecurityException("Downloaded APK size mismatch: expected $expectedSizeBytes, got $total")
        }

        val actualHex = digest.digest().joinToString("") { "%02x".format(it) }
        val matches = MessageDigest.isEqual(
          actualHex.toByteArray(StandardCharsets.US_ASCII),
          normalizedExpected.toByteArray(StandardCharsets.US_ASCII),
        )
        if (!matches) {
          throw SecurityException("Downloaded APK SHA-256 mismatch")
        }

        if (finalFile.exists()) finalFile.delete()
        if (!tempFile.renameTo(finalFile)) {
          tempFile.copyTo(finalFile, overwrite = true)
          tempFile.delete()
        }
        return VerifiedApkDownload(finalFile, actualHex, total)
      }
    } catch (t: Throwable) {
      if (tempFile.exists()) tempFile.delete()
      throw t
    } finally {
      if (tempFile.exists()) tempFile.delete()
      downloadInFlight.set(false)
    }
  }
}
