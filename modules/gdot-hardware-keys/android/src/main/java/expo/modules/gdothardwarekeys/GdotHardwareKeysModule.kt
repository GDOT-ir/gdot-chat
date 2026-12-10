package expo.modules.gdothardwarekeys

import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.util.Base64
import java.security.UnrecoverableKeyException
import android.view.WindowManager
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Expo bridge for [AndroidHardwareKeyStore] (all bytes as base64, NO_WRAP). */
class GdotHardwareKeysModule : Module() {
  private val store by lazy {
    AndroidHardwareKeyStore(appContext.reactContext ?: throw IllegalStateException("no context"))
  }

  private fun b64(s: String): ByteArray = Base64.decode(s, Base64.NO_WRAP)
  private fun b64(b: ByteArray): String = Base64.encodeToString(b, Base64.NO_WRAP)

  private fun <T> run(fn: () -> T): T =
    try {
      fn()
    } catch (e: HardwareKeyException) {
      throw CodedException(e.code, "${e.code}: ${e.message}", e)
    } catch (e: KeyPermanentlyInvalidatedException) {
      // The screen lock was changed / removed: Keystore erased the key's usability for good.
      throw CodedException("KeyInvalidated", "KeyInvalidated: ${e.message}", e)
    } catch (e: UnrecoverableKeyException) {
      throw CodedException("KeyInvalidated", "KeyInvalidated: ${e.message}", e)
    }

  override fun definition() = ModuleDefinition {
    Name("GdotHardwareKeys")

    AsyncFunction("bestAvailableLevel") { store.bestAvailableLevel() }

    AsyncFunction("generateSigningKey") { alias: String ->
      val (pub, level) = run { store.generateSigningKey(alias) }
      mapOf("publicKey" to b64(pub), "level" to level)
    }

    AsyncFunction("getSigningPublicKey") { alias: String -> run { store.signingPublicKey(alias)?.let { b64(it) } } }

    AsyncFunction("sign") { alias: String, dataBase64: String -> run { b64(store.sign(alias, b64(dataBase64))) } }

    AsyncFunction("generateWrapKey") { alias: String -> run { store.generateWrapKey(alias) } }

    AsyncFunction("wrap") { alias: String, plaintextBase64: String, aadBase64: String ->
      run { b64(store.wrap(alias, b64(plaintextBase64), b64(aadBase64))) }
    }

    AsyncFunction("unwrap") { alias: String, blobBase64: String, aadBase64: String ->
      run { b64(store.unwrap(alias, b64(blobBase64), b64(aadBase64))) }
    }

    AsyncFunction("hasKey") { alias: String -> run { store.hasKey(alias) } }

    AsyncFunction("securityLevel") { alias: String -> run { store.securityLevel(alias) } }

    AsyncFunction("deleteKey") { alias: String -> run { store.deleteKey(alias) } }

    // Phase 2 round 3 (SEC-23): monotonic time for the PIN lockout. elapsedRealtime counts deep
    // sleep and ignores wall-clock changes; BOOT_COUNT identifies the boot it belongs to.
    Function("monotonicClock") {
      val ctx = appContext.reactContext
      val bootCount = try {
        if (ctx != null) Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT, -1) else -1
      } catch (_: Exception) {
        -1
      }
      val elapsed = SystemClock.elapsedRealtime()
      // Without BOOT_COUNT: boot time to the minute (only changes on reboot or a clock change,
      // and a change only ever restarts a delay).
      val bootId = if (bootCount >= 0) "c$bootCount" else "t${(System.currentTimeMillis() - elapsed) / 60_000}"
      mapOf("elapsedMs" to elapsed.toDouble(), "bootId" to bootId)
    }

    AsyncFunction("setScreenCaptureBlocked") { blocked: Boolean ->
      val activity = appContext.currentActivity ?: return@AsyncFunction null
      activity.runOnUiThread {
        if (blocked) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
      null
    }
  }
}
