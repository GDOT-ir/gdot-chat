package expo.modules.gdotbackgroundsync

import android.app.NotificationManager
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.os.Build
import java.io.File
import java.io.RandomAccessFile
import java.net.URI

data class ExpiryReapResult(
  val shreddedBuckets: Int,
  val deletedFiles: Int,
  val clearedNotifications: Boolean,
  val nextExpiryMs: Long? = null,
)

data class ManifestBucket(val keyB64: String, val expiresAtMs: Long)
data class ManifestFile(val path: String, val expiresAtMs: Long)
data class ExpiryManifest(
  val version: Int,
  val buckets: MutableMap<String, ManifestBucket>,
  val files: MutableList<ManifestFile>,
  val notifyExpiresAtMs: MutableList<Long>,
)

/**
 * P2-02 (Option 2): Native background reaper for GDOT-chat disappearing messages.
 *
 * Operates strictly on the PII-free sidecar manifest (expiry-reaper-manifest.json) without
 * opening SQLCipher or touching the PIN-protected database key:
 *  1. Shreds expired time-bucket keys (zeroing old manifest bytes on disk before replacement).
 *  2. Zeroes and deletes expired .genc media and temp copies strictly inside app sandbox roots.
 *  3. Clears stale OS notifications whenever anything expires.
 */
object ExpiryReaper {
  private const val PREFS_NAME = "gdot_expiry_reaper"
  private const val KEY_MANIFEST_PATH = "manifest_path"
  private const val PERIODIC_JOB_ID = 42071
  private const val ONESHOT_JOB_ID = 42072
  private const val PERIODIC_INTERVAL_MS = 15L * 60L * 1000L

  fun configure(context: Context, manifestPath: String): Boolean {
    val trimmed = manifestPath.trim()
    if (trimmed.isEmpty()) return false
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString(KEY_MANIFEST_PATH, trimmed)
      .apply()
    schedulePeriodicJob(context)
    val manifest = readManifest(File(normalizePath(trimmed)))
    val nextExp = earliestExpiry(manifest)
    if (nextExp != null) {
      scheduleOneShotJob(context, nextExp, System.currentTimeMillis())
    }
    return true
  }

  fun reap(context: Context, nowMs: Long = System.currentTimeMillis()): ExpiryReapResult {
    val path = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_MANIFEST_PATH, null) ?: return ExpiryReapResult(0, 0, false, null)
    val manifestFile = File(normalizePath(path))
    val roots = mutableListOf<File>()
    context.filesDir?.let { roots.add(it) }
    context.cacheDir?.let { roots.add(it) }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
      context.noBackupFilesDir?.let { roots.add(it) }
    }
    val result = reapFile(manifestFile, roots, nowMs) {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.cancelAll()
    }
    if (result.nextExpiryMs != null) {
      scheduleOneShotJob(context, result.nextExpiryMs, nowMs)
    }
    return result
  }

  fun schedulePeriodicJob(context: Context) {
    val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return
    val component = ComponentName(context, GdotExpiryReaperJobService::class.java)
    val info = JobInfo.Builder(PERIODIC_JOB_ID, component)
      .setPeriodic(PERIODIC_INTERVAL_MS)
      .setPersisted(false)
      .build()
    try {
      scheduler.schedule(info)
    } catch (_: Throwable) {
      // Ignore on restricted devices / emulators.
    }
  }

  fun scheduleOneShotJob(context: Context, targetMs: Long, nowMs: Long) {
    val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return
    val delayMs = (targetMs - nowMs).coerceAtLeast(1_000L)
    val component = ComponentName(context, GdotExpiryReaperJobService::class.java)
    val info = JobInfo.Builder(ONESHOT_JOB_ID, component)
      .setMinimumLatency(delayMs)
      .setOverrideDeadline(delayMs + 60_000L)
      .setPersisted(false)
      .build()
    try {
      scheduler.schedule(info)
    } catch (_: Throwable) {
      // Ignore.
    }
  }

  /** Pure filesystem reap entry point (unit-tested directly on JVM). */
  fun reapFile(
    manifestFile: File,
    allowedRoots: List<File>,
    nowMs: Long,
    clearNotifications: () -> Unit,
  ): ExpiryReapResult {
    val manifest = readManifest(manifestFile) ?: return ExpiryReapResult(0, 0, false, null)

    var shreddedBuckets = 0
    val bucketIter = manifest.buckets.entries.iterator()
    while (bucketIter.hasNext()) {
      val entry = bucketIter.next()
      if (entry.value.expiresAtMs <= nowMs) {
        bucketIter.remove()
        shreddedBuckets++
      }
    }

    var deletedFiles = 0
    val remainingFiles = mutableListOf<ManifestFile>()
    val canonicalRoots = allowedRoots.mapNotNull { runCatching { it.canonicalPath }.getOrNull() }
    for (f in manifest.files) {
      if (f.expiresAtMs <= nowMs) {
        val target = File(normalizePath(f.path))
        if (isInsideAnyRoot(target, canonicalRoots)) {
          if (zeroAndDelete(target)) {
            deletedFiles++
          }
        }
      } else {
        remainingFiles.add(f)
      }
    }
    val filesChanged = remainingFiles.size != manifest.files.size
    manifest.files.clear()
    manifest.files.addAll(remainingFiles)

    val beforeNotify = manifest.notifyExpiresAtMs.size
    manifest.notifyExpiresAtMs.removeAll { it <= nowMs }
    val notifyExpired = beforeNotify - manifest.notifyExpiresAtMs.size

    val changed = shreddedBuckets > 0 || filesChanged || notifyExpired > 0
    if (changed) {
      writeManifestZeroingOld(manifestFile, manifest)
      clearNotifications()
    }

    return ExpiryReapResult(
      shreddedBuckets = shreddedBuckets,
      deletedFiles = deletedFiles,
      clearedNotifications = changed,
      nextExpiryMs = earliestExpiry(manifest),
    )
  }

  internal fun isInsideAnyRoot(file: File, canonicalRoots: List<String>): Boolean {
    val canonical = runCatching { file.canonicalPath }.getOrNull() ?: return false
    for (root in canonicalRoots) {
      val prefix = if (root.endsWith(File.separator)) root else root + File.separator
      if (canonical.startsWith(prefix)) return true
    }
    return false
  }

  internal fun normalizePath(raw: String): String {
    if (raw.startsWith("file:")) {
      return runCatching { File(URI(raw)).path }
        .getOrElse { raw.removePrefix("file://") }
    }
    return raw
  }

  private fun zeroAndDelete(file: File): Boolean {
    if (!file.exists() || !file.isFile) return false
    zeroFileBytes(file)
    return file.delete()
  }

  private fun zeroFileBytes(file: File) {
    runCatching {
      val len = file.length()
      if (len <= 0L) return
      RandomAccessFile(file, "rw").use { raf ->
        raf.seek(0L)
        val buf = ByteArray(8192)
        var remaining = len
        while (remaining > 0L) {
          val chunk = minOf(remaining, buf.size.toLong()).toInt()
          raf.write(buf, 0, chunk)
          remaining -= chunk
        }
        raf.fd.sync()
      }
    }
  }

  private fun writeManifestZeroingOld(manifestFile: File, manifest: ExpiryManifest) {
    val json = serializeManifest(manifest)
    val tmp = File(manifestFile.parentFile, manifestFile.name + ".tmp")
    tmp.writeText(json, Charsets.UTF_8)
    if (manifestFile.exists()) {
      zeroFileBytes(manifestFile)
      manifestFile.delete()
    }
    if (!tmp.renameTo(manifestFile)) {
      manifestFile.writeText(json, Charsets.UTF_8)
      tmp.delete()
    }
  }

  private fun earliestExpiry(manifest: ExpiryManifest?): Long? {
    if (manifest == null) return null
    var min: Long? = null
    for (b in manifest.buckets.values) {
      if (min == null || b.expiresAtMs < min) min = b.expiresAtMs
    }
    for (f in manifest.files) {
      if (min == null || f.expiresAtMs < min) min = f.expiresAtMs
    }
    for (ts in manifest.notifyExpiresAtMs) {
      if (min == null || ts < min) min = ts
    }
    return min
  }

  internal fun readManifest(file: File): ExpiryManifest? {
    if (!file.exists() || !file.isFile) return null
    val raw = runCatching { file.readText(Charsets.UTF_8) }.getOrNull() ?: return null
    return parseManifest(raw)
  }

  /** Minimal zero-dependency JSON parser for our fixed manifest schema (works identically on Android & JVM JUnit). */
  internal fun parseManifest(raw: String): ExpiryManifest? {
    return runCatching {
      val p = JsonReader(raw)
      val root = p.readObject() ?: return null
      val version = (root["version"] as? Number)?.toInt() ?: 1
      val buckets = LinkedHashMap<String, ManifestBucket>()
      val bucketsObj = root["buckets"] as? Map<*, *>
      if (bucketsObj != null) {
        for ((k, v) in bucketsObj) {
          val id = k as? String ?: continue
          val m = v as? Map<*, *> ?: continue
          val keyB64 = m["keyB64"] as? String ?: continue
          val exp = (m["expiresAtMs"] as? Number)?.toLong() ?: continue
          buckets[id] = ManifestBucket(keyB64, exp)
        }
      }
      val files = mutableListOf<ManifestFile>()
      val filesArr = root["files"] as? List<*>
      if (filesArr != null) {
        for (item in filesArr) {
          val m = item as? Map<*, *> ?: continue
          val path = m["path"] as? String ?: continue
          val exp = (m["expiresAtMs"] as? Number)?.toLong() ?: continue
          files.add(ManifestFile(path, exp))
        }
      }
      val notify = mutableListOf<Long>()
      val notifyArr = root["notifyExpiresAtMs"] as? List<*>
      if (notifyArr != null) {
        for (item in notifyArr) {
          val ts = (item as? Number)?.toLong() ?: continue
          notify.add(ts)
        }
      }
      ExpiryManifest(version, buckets, files, notify)
    }.getOrNull()
  }

  internal fun serializeManifest(m: ExpiryManifest): String {
    val sb = StringBuilder()
    sb.append("{\"version\":").append(m.version).append(",\"buckets\":{")
    var first = true
    for ((id, b) in m.buckets) {
      if (!first) sb.append(",")
      first = false
      sb.append(jsonQuote(id)).append(":{\"keyB64\":").append(jsonQuote(b.keyB64))
        .append(",\"expiresAtMs\":").append(b.expiresAtMs).append("}")
    }
    sb.append("},\"files\":[")
    for (i in m.files.indices) {
      if (i > 0) sb.append(",")
      val f = m.files[i]
      sb.append("{\"path\":").append(jsonQuote(f.path)).append(",\"expiresAtMs\":").append(f.expiresAtMs).append("}")
    }
    sb.append("],\"notifyExpiresAtMs\":[")
    for (i in m.notifyExpiresAtMs.indices) {
      if (i > 0) sb.append(",")
      sb.append(m.notifyExpiresAtMs[i])
    }
    sb.append("]}")
    return sb.toString()
  }

  private fun jsonQuote(s: String): String {
    val sb = StringBuilder(s.length + 2)
    sb.append('"')
    for (ch in s) {
      when (ch) {
        '"' -> sb.append("\\\"")
        '\\' -> sb.append("\\\\")
        '\b' -> sb.append("\\b")
        '\u000C' -> sb.append("\\f")
        '\n' -> sb.append("\\n")
        '\r' -> sb.append("\\r")
        '\t' -> sb.append("\\t")
        else -> sb.append(ch)
      }
    }
    sb.append('"')
    return sb.toString()
  }

  private class JsonReader(private val s: String) {
    private var i = 0
    private fun skipWs() {
      while (i < s.length && s[i].isWhitespace()) i++
    }
    fun readValue(): Any? {
      skipWs()
      if (i >= s.length) return null
      return when (s[i]) {
        '{' -> readObject()
        '[' -> readArray()
        '"' -> readString()
        't' -> { i += 4; true }
        'f' -> { i += 5; false }
        'n' -> { i += 4; null }
        else -> readNumber()
      }
    }
    fun readObject(): Map<String, Any?>? {
      skipWs()
      if (i >= s.length || s[i] != '{') return null
      i++
      val map = LinkedHashMap<String, Any?>()
      skipWs()
      if (i < s.length && s[i] == '}') { i++; return map }
      while (i < s.length) {
        skipWs()
        val key = readString() ?: return null
        skipWs()
        if (i >= s.length || s[i] != ':') return null
        i++
        map[key] = readValue()
        skipWs()
        if (i < s.length && s[i] == ',') { i++; continue }
        if (i < s.length && s[i] == '}') { i++; return map }
        return null
      }
      return null
    }
    private fun readArray(): List<Any?>? {
      skipWs()
      if (i >= s.length || s[i] != '[') return null
      i++
      val list = mutableListOf<Any?>()
      skipWs()
      if (i < s.length && s[i] == ']') { i++; return list }
      while (i < s.length) {
        list.add(readValue())
        skipWs()
        if (i < s.length && s[i] == ',') { i++; continue }
        if (i < s.length && s[i] == ']') { i++; return list }
        return null
      }
      return null
    }
    private fun readString(): String? {
      skipWs()
      if (i >= s.length || s[i] != '"') return null
      i++
      val sb = StringBuilder()
      while (i < s.length) {
        val ch = s[i++]
        if (ch == '"') return sb.toString()
        if (ch == '\\') {
          if (i >= s.length) return null
          when (val esc = s[i++]) {
            '"', '\\', '/' -> sb.append(esc)
            'b' -> sb.append('\b')
            'f' -> sb.append('\u000C')
            'n' -> sb.append('\n')
            'r' -> sb.append('\r')
            't' -> sb.append('\t')
            'u' -> {
              if (i + 4 > s.length) return null
              val hex = s.substring(i, i + 4)
              i += 4
              sb.append(hex.toInt(16).toChar())
            }
            else -> sb.append(esc)
          }
        } else {
          sb.append(ch)
        }
      }
      return null
    }
    private fun readNumber(): Number? {
      skipWs()
      val start = i
      if (i < s.length && s[i] == '-') i++
      while (i < s.length && (s[i].isDigit() || s[i] == '.' || s[i] == 'e' || s[i] == 'E' || s[i] == '+' || s[i] == '-')) i++
      val tok = s.substring(start, i)
      return tok.toLongOrNull() ?: tok.toDoubleOrNull()
    }
  }
}
