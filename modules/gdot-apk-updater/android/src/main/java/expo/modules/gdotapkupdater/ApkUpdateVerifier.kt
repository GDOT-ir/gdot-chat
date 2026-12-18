package expo.modules.gdotapkupdater

import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

data class VerifiedApkDownload(
  val file: File,
  val sha256Hex: String,
  val sizeBytes: Long,
)

/**
 * Pure Kotlin helper for streaming APK downloads into a scoped cache/updates directory
 * with incremental SHA-256 verification and automatic cleanup on any mismatch or error.
 */
object ApkUpdateVerifier {
  private const val UPDATES_SUBDIR = "updates"
  private const val BUFFER_SIZE = 32 * 1024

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

  fun downloadAndVerify(
    client: OkHttpClient,
    cacheDir: File,
    url: String,
    versionCode: Int,
    expectedSha256Hex: String,
    expectedSizeBytes: Long,
  ): VerifiedApkDownload {
    require(versionCode > 0) { "versionCode must be positive" }
    val normalizedExpected = expectedSha256Hex.trim().lowercase()
    require(normalizedExpected.matches(Regex("^[0-9a-f]{64}$"))) {
      "expectedSha256Hex must be a 64-char hex SHA-256 digest"
    }
    require(expectedSizeBytes > 0L) { "expectedSizeBytes must be positive" }

    val dir = updatesDir(cacheDir)
    val tempFile = File(dir, "gdot-update-$versionCode.tmp")
    val finalFile = File(dir, "gdot-update-$versionCode.apk")
    if (tempFile.exists()) tempFile.delete()
    if (finalFile.exists()) finalFile.delete()

    val request = Request.Builder().url(url).get().build()
    try {
      client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) {
          throw IllegalStateException("APK download failed with HTTP ${response.code}")
        }
        val body = response.body ?: throw IllegalStateException("Empty APK response body")
        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        val buf = ByteArray(BUFFER_SIZE)

        body.byteStream().use { input ->
          FileOutputStream(tempFile).use { output ->
            while (true) {
              val read = input.read(buf)
              if (read <= 0) break
              total += read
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
        if (actualHex != normalizedExpected) {
          throw SecurityException("Downloaded APK SHA-256 mismatch")
        }

        if (!tempFile.renameTo(finalFile)) {
          tempFile.copyTo(finalFile, overwrite = true)
          tempFile.delete()
        }
        return VerifiedApkDownload(finalFile, actualHex, total)
      }
    } catch (t: Throwable) {
      if (tempFile.exists()) tempFile.delete()
      if (finalFile.exists()) finalFile.delete()
      throw t
    }
  }
}
