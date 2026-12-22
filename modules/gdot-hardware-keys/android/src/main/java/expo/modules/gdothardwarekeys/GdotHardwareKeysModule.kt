package expo.modules.gdothardwarekeys

import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.util.Base64
import android.view.WindowManager
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.UnrecoverableKeyException
import java.util.Arrays

/** Expo bridge for [AndroidHardwareKeyStore] and [GdotNativeKeyVault] (never exports H, P, or K). */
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
      throw CodedException("KeyInvalidated", "KeyInvalidated: ${e.message}", e)
    } catch (e: UnrecoverableKeyException) {
      throw CodedException("KeyInvalidated", "KeyInvalidated: ${e.message}", e)
    }

  private fun vaultResultToMap(result: VaultResult): Map<String, Any?> =
    when (result) {
      is VaultResult.Ok -> mapOf(
        "status" to "ok",
        "vaultHandle" to result.vaultHandle,
        "envelopeJson" to result.envelopeJson,
        "usesArgon2" to result.usesArgon2,
        "needsKdfUpgrade" to result.needsKdfUpgrade,
        "backend" to result.backend,
        "duressMatched" to result.duressMatched,
      )
      is VaultResult.Duress -> mapOf("status" to "duress")
      is VaultResult.WrongPin -> mapOf("status" to "wrong_pin")
      is VaultResult.DeviceKeyGone -> mapOf("status" to "device_key_gone", "detail" to result.detail)
      is VaultResult.UnsupportedBackend -> mapOf("status" to "unsupported_backend")
      is VaultResult.DuressPinInvalid -> mapOf("status" to "duress_pin_invalid")
      is VaultResult.PinInvalid -> mapOf("status" to "pin_invalid", "message" to result.message)
      is VaultResult.Corrupt -> mapOf("status" to "corrupt", "message" to result.message)
      is VaultResult.VaultMissing -> mapOf("status" to "vault_missing", "message" to result.message)
    }

  private fun saveSecretWithBiometricPrompt(alias: String, secret: ByteArray, promptTitle: String, promise: Promise) {
    val activity = appContext.currentActivity as? FragmentActivity
    if (activity == null) {
      Arrays.fill(secret, 0.toByte())
      promise.reject(CodedException("NO_ACTIVITY", "No active FragmentActivity for biometric prompt", null))
      return
    }
    val cipher = try {
      run { store.prepareBiometricEncryptCipher(alias) }
    } catch (e: CodedException) {
      Arrays.fill(secret, 0.toByte())
      promise.reject(e)
      return
    } catch (e: Exception) {
      Arrays.fill(secret, 0.toByte())
      promise.reject(CodedException("KeyGenFailed", e.message ?: "Failed to prepare biometric cipher", e))
      return
    }

    activity.runOnUiThread {
      val executor = ContextCompat.getMainExecutor(activity)
      val prompt = BiometricPrompt(activity, executor, object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          try {
            val authedCipher = result.cryptoObject?.cipher
              ?: throw IllegalStateException("Missing authenticated cipher")
            val ciphertext = authedCipher.doFinal(secret)
            store.persistBiometricCiphertext(alias, authedCipher.iv, ciphertext)
            promise.resolve(null)
          } catch (e: Exception) {
            promise.reject(CodedException("WrapFailed", e.message ?: "Failed to seal biometric secret", e))
          } finally {
            Arrays.fill(secret, 0.toByte())
          }
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          Arrays.fill(secret, 0.toByte())
          val code = if (
            errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
            errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
            errorCode == BiometricPrompt.ERROR_CANCELED
          ) "USER_CANCEL" else "AUTH_FAILED"
          promise.reject(CodedException(code, "$code: $errString", null))
        }
      })

      val promptInfo = BiometricPrompt.PromptInfo.Builder()
        .setTitle(promptTitle)
        .setNegativeButtonText("Cancel")
        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        .build()
      prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher))
    }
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

    Function("monotonicClock") {
      val ctx = appContext.reactContext
      val bootCount = try {
        if (ctx != null) Settings.Global.getInt(ctx.contentResolver, Settings.Global.BOOT_COUNT, -1) else -1
      } catch (_: Exception) {
        -1
      }
      val elapsed = SystemClock.elapsedRealtime()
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

    AsyncFunction("saveBiometricSecret") { alias: String, secret: ByteArray, promptTitle: String, promise: Promise ->
      saveSecretWithBiometricPrompt(alias, secret, promptTitle, promise)
    }

    AsyncFunction("readBiometricSecret") { alias: String, promptTitle: String, promise: Promise ->
      val activity = appContext.currentActivity as? FragmentActivity
      if (activity == null) {
        promise.reject(CodedException("NO_ACTIVITY", "No active FragmentActivity for biometric prompt", null))
        return@AsyncFunction
      }
      val prepared = try {
        run { store.prepareBiometricDecryptCipher(alias) }
      } catch (e: CodedException) {
        promise.reject(e)
        return@AsyncFunction
      } catch (e: Exception) {
        promise.reject(CodedException("KeyInvalidated", "KeyInvalidated: ${e.message}", e))
        return@AsyncFunction
      }
      if (prepared == null) {
        promise.resolve(null)
        return@AsyncFunction
      }
      val (cipher, ciphertext) = prepared

      activity.runOnUiThread {
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(activity, executor, object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            try {
              val authedCipher = result.cryptoObject?.cipher
                ?: throw IllegalStateException("Missing authenticated cipher")
              val plaintext = authedCipher.doFinal(ciphertext)
              promise.resolve(plaintext)
            } catch (e: Exception) {
              promise.reject(CodedException("UnwrapFailed", e.message ?: "Failed to decrypt biometric secret", e))
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            val code = if (
              errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
              errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
              errorCode == BiometricPrompt.ERROR_CANCELED
            ) "USER_CANCEL" else "AUTH_FAILED"
            promise.reject(CodedException(code, "$code: $errString", null))
          }
        })

        val promptInfo = BiometricPrompt.PromptInfo.Builder()
          .setTitle(promptTitle)
          .setNegativeButtonText("Cancel")
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .build()
        prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher))
      }
    }

    AsyncFunction("hasBiometricSecret") { alias: String -> run { store.hasBiometricSecret(alias) } }

    AsyncFunction("deleteBiometricSecret") { alias: String -> run { store.deleteBiometricSecret(alias) } }

    // --- D-03 / SEC-09 Phase 2: Native DB-Key Vault (H, P, K never leave native memory) ---

    AsyncFunction("sealNewEnvelope") { pinBytes: ByteArray ->
      try {
        vaultResultToMap(GdotNativeKeyVault.sealNewEnvelope(store, pinBytes))
      } finally {
        Arrays.fill(pinBytes, 0.toByte())
      }
    }

    AsyncFunction("unlockWithPin") { pinBytes: ByteArray, envelopeJson: String, duressJson: String? ->
      try {
        vaultResultToMap(GdotNativeKeyVault.unlockWithPin(store, pinBytes, envelopeJson, duressJson))
      } finally {
        Arrays.fill(pinBytes, 0.toByte())
      }
    }

    AsyncFunction("unlockWithLegacyPinKey") { pinKeyBytes: ByteArray, envelopeJson: String ->
      try {
        vaultResultToMap(GdotNativeKeyVault.unlockWithPinKey(store, pinKeyBytes, envelopeJson))
      } finally {
        Arrays.fill(pinKeyBytes, 0.toByte())
      }
    }

    AsyncFunction("rewrapEnvelope") { vaultHandle: String, newPinBytes: ByteArray, envelopeJson: String, keepPinKdf: Boolean, duressJson: String? ->
      try {
        vaultResultToMap(
          GdotNativeKeyVault.rewrapEnvelope(store, vaultHandle, newPinBytes, envelopeJson, keepPinKdf, duressJson)
        )
      } finally {
        Arrays.fill(newPinBytes, 0.toByte())
      }
    }

    AsyncFunction("sealDuressRecord") { vaultHandle: String, duressPinBytes: ByteArray, envelopeJson: String ->
      try {
        if (!GdotNativeKeyVault.hasVault(vaultHandle)) {
          vaultResultToMap(VaultResult.VaultMissing("Unlock the app first."))
        } else {
          vaultResultToMap(GdotNativeKeyVault.sealDuressRecord(store, duressPinBytes, envelopeJson))
        }
      } finally {
        Arrays.fill(duressPinBytes, 0.toByte())
      }
    }

    AsyncFunction("saveVaultBiometricSecret") { vaultHandle: String, alias: String, promptTitle: String, promise: Promise ->
      val pinKey = GdotNativeKeyVault.copyPinKeyFromVault(vaultHandle)
      if (pinKey == null || pinKey.size < 32) {
        NativeCryptoPrimitives.zero(pinKey)
        promise.reject(CodedException("VAULT_MISSING", "No active vault PIN key to save", null))
        return@AsyncFunction
      }
      saveSecretWithBiometricPrompt(alias, pinKey, promptTitle, promise)
    }

    AsyncFunction("unlockWithBiometric") { alias: String, promptTitle: String, envelopeJson: String, promise: Promise ->
      val activity = appContext.currentActivity as? FragmentActivity
      if (activity == null) {
        promise.reject(CodedException("NO_ACTIVITY", "No active FragmentActivity for biometric prompt", null))
        return@AsyncFunction
      }
      val prepared = try {
        run { store.prepareBiometricDecryptCipher(alias) }
      } catch (e: CodedException) {
        promise.reject(e)
        return@AsyncFunction
      } catch (e: Exception) {
        promise.reject(CodedException("KeyInvalidated", "KeyInvalidated: ${e.message}", e))
        return@AsyncFunction
      }
      if (prepared == null) {
        promise.resolve(mapOf("status" to "biometric_missing"))
        return@AsyncFunction
      }
      val (cipher, ciphertext) = prepared

      activity.runOnUiThread {
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(activity, executor, object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            var pinKey: ByteArray? = null
            try {
              val authedCipher = result.cryptoObject?.cipher
                ?: throw IllegalStateException("Missing authenticated cipher")
              pinKey = authedCipher.doFinal(ciphertext)
              if (pinKey.size < 32) {
                promise.resolve(mapOf("status" to "biometric_missing"))
                return
              }
              promise.resolve(vaultResultToMap(GdotNativeKeyVault.unlockWithPinKey(store, pinKey, envelopeJson)))
            } catch (e: Exception) {
              promise.reject(CodedException("UnwrapFailed", e.message ?: "Failed to decrypt biometric secret", e))
            } finally {
              NativeCryptoPrimitives.zero(pinKey)
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            val code = if (
              errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
              errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
              errorCode == BiometricPrompt.ERROR_CANCELED
            ) "USER_CANCEL" else "AUTH_FAILED"
            promise.reject(CodedException(code, "$code: $errString", null))
          }
        })

        val promptInfo = BiometricPrompt.PromptInfo.Builder()
          .setTitle(promptTitle)
          .setNegativeButtonText("Cancel")
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .build()
        prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher))
      }
    }

    AsyncFunction("sealAuthTokens") { vaultHandle: String, plaintextJson: String ->
      GdotNativeKeyVault.sealAuthTokens(vaultHandle, plaintextJson)
    }

    AsyncFunction("unsealAuthTokens") { vaultHandle: String, sealedJson: String ->
      GdotNativeKeyVault.unsealAuthTokens(vaultHandle, sealedJson)
    }

    // Synchronous so lock() / wipe() zero native memory before returning to JS.
    Function("releaseVault") { vaultHandle: String ->
      GdotNativeKeyVault.releaseVault(vaultHandle)
    }

    Function("clearAllVaults") {
      GdotNativeKeyVault.clearAllVaults()
    }
  }
}
