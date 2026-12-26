package expo.modules.gdotapkupdater

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.gdottlspinning.PinnedOkHttp
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

class GdotApkUpdaterModule : Module() {
  private val downloadExecutor = ThreadPoolExecutor(
    1,
    1,
    30L,
    TimeUnit.SECONDS,
    LinkedBlockingQueue(1),
    ThreadFactory { r ->
      java.lang.Thread(r, "gdot-apk-updater").apply { isDaemon = true }
    },
    ThreadPoolExecutor.AbortPolicy(),
  ).apply {
    allowCoreThreadTimeOut(true)
  }

  private fun installedVersionCode(ctx: Context): Int {
    val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      info.longVersionCode.toInt()
    } else {
      @Suppress("DEPRECATION")
      info.versionCode
    }
  }

  override fun definition() = ModuleDefinition {
    Name("GdotApkUpdater")

    OnDestroy {
      try {
        downloadExecutor.shutdownNow()
      } catch (_: Throwable) {}
    }

    Function("isSupported") { true }

    Function("getSupportedAbis") {
      Build.SUPPORTED_ABIS?.toList() ?: emptyList<String>()
    }

    Function("getInstalledVersionCode") {
      val ctx = appContext.reactContext ?: return@Function 0
      installedVersionCode(ctx)
    }

    Function("canRequestPackageInstalls") {
      val ctx = appContext.reactContext ?: return@Function false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        ctx.packageManager.canRequestPackageInstalls()
      } else {
        true
      }
    }

    AsyncFunction("openUnknownAppSourcesSettings") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val intent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${ctx.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.startActivity(intent)
        promise.resolve(true)
      } else {
        promise.resolve(true)
      }
    }

    AsyncFunction("downloadAndVerifyApk") {
      url: String,
      versionCode: Int,
      expectedSha256Hex: String,
      expectedSizeBytes: Double,
      promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("NO_CONTEXT", "Android context unavailable", null)
        return@AsyncFunction
      }
      try {
        downloadExecutor.execute {
          try {
            val installedCode = installedVersionCode(ctx)
            val builder = OkHttpClient.Builder()
              .connectTimeout(30, TimeUnit.SECONDS)
              .readTimeout(120, TimeUnit.SECONDS)
              .followRedirects(false)
              .followSslRedirects(false)
            val client = PinnedOkHttp.applyTo(builder).build()
            val res = ApkUpdateVerifier.downloadAndVerify(
              client = client,
              cacheDir = ctx.cacheDir,
              url = url,
              versionCode = versionCode,
              expectedSha256Hex = expectedSha256Hex,
              expectedSizeBytes = expectedSizeBytes.toLong(),
              installedVersionCode = installedCode,
            )
            promise.resolve(
              mapOf(
                "localPath" to res.file.absolutePath,
                "sha256Hex" to res.sha256Hex,
                "sizeBytes" to res.sizeBytes.toDouble(),
              ),
            )
          } catch (t: Throwable) {
            promise.reject("APK_DOWNLOAD_ERROR", t.message ?: "APK download failed", t)
          }
        }
      } catch (_: RejectedExecutionException) {
        promise.reject("APK_DOWNLOAD_BUSY", "An APK update download is already in progress", null)
      }
    }

    AsyncFunction("installApk") { localPath: String, expectedSha256Hex: String, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("NO_CONTEXT", "Android context unavailable", null)
        return@AsyncFunction
      }
      try {
        val apkFile = File(localPath)
        if (!apkFile.exists() || !ApkUpdateVerifier.isInsideUpdatesDir(ctx.cacheDir, apkFile)) {
          promise.reject("INVALID_APK_PATH", "APK path must reside inside cache/updates/", null)
          return@AsyncFunction
        }
        // Native defense-in-depth: re-verify SHA-256 and package archive version/package before install.
        if (!ApkUpdateVerifier.verifyFileSha256(apkFile, expectedSha256Hex)) {
          apkFile.delete()
          promise.reject("APK_HASH_MISMATCH", "Downloaded APK SHA-256 verification failed", null)
          return@AsyncFunction
        }
        val archiveInfo = ctx.packageManager.getPackageArchiveInfo(apkFile.absolutePath, 0)
        if (archiveInfo != null) {
          if (archiveInfo.packageName != ctx.packageName) {
            apkFile.delete()
            promise.reject("APK_PACKAGE_MISMATCH", "APK package name does not match installed app", null)
            return@AsyncFunction
          }
          val archiveVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            archiveInfo.longVersionCode.toInt()
          } else {
            @Suppress("DEPRECATION")
            archiveInfo.versionCode
          }
          val installedCode = installedVersionCode(ctx)
          if (archiveVersion <= installedCode) {
            apkFile.delete()
            promise.reject(
              "APK_DOWNGRADE_REJECTED",
              "Refusing APK downgrade or reinstall: $archiveVersion <= $installedCode",
              null,
            )
            return@AsyncFunction
          }
        }

        val authority = "${ctx.packageName}.gdot.updateprovider"
        val contentUri = FileProvider.getUriForFile(ctx, authority, apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(contentUri, "application/vnd.android.package-archive")
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        ctx.startActivity(intent)
        promise.resolve(true)
      } catch (t: Throwable) {
        promise.reject("APK_INSTALL_ERROR", t.message ?: "Failed to launch package installer", t)
      }
    }

    AsyncFunction("clearCachedUpdates") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(0)
        return@AsyncFunction
      }
      promise.resolve(ApkUpdateVerifier.clearUpdatesDir(ctx.cacheDir))
    }
  }
}
