package expo.modules.gdothardwarekeys

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

class HardwareKeyException(val code: String, message: String) : Exception(message)

/**
 * Android Keystore keys for the gdot identity hierarchy. Private material never leaves the
 * Keystore (non-exportable by construction).
 *
 *  - Signing (DSK): EC P-256, SHA256withECDSA, StrongBox when the device has one, otherwise the
 *    TEE; `setUnlockedDeviceRequired` (API 28+) so a locked phone cannot sign.
 *  - Wrap: AES-256-GCM, Keystore-generated random IV, aad bound.
 *    blob = 0x02 || iv(12) || ciphertext || tag(16).
 */
class AndroidHardwareKeyStore(private val context: Context) : NativeWrapProvider {
  private val ks: KeyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
  private val prefs = context.getSharedPreferences("gdot.hardware-keys", Context.MODE_PRIVATE)

  companion object {
    const val PROVIDER = "AndroidKeyStore"
    const val WRAP_BLOB_VERSION: Byte = 0x02
  }

  private fun hasStrongBox(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
      context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

  override fun bestAvailableLevel(): String = if (hasStrongBox()) "STRONGBOX" else "TEE"

  private data class Attempt(val strongBox: Boolean, val unlockedRequired: Boolean)

  private fun attempts(): List<Attempt> {
    val sb = if (hasStrongBox()) listOf(true, false) else listOf(false)
    val ul = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) listOf(true, false) else listOf(false)
    return sb.flatMap { s -> ul.map { u -> Attempt(s, u) } }
  }

  private fun requireAbsent(alias: String) {
    if (ks.containsAlias(alias)) throw HardwareKeyException("KeyExists", "key $alias already exists")
  }

  private fun <T> generateWithFallback(alias: String, kind: String, gen: (Attempt) -> T): T {
    var last: Exception? = null
    for (a in attempts()) {
      try {
        val r = gen(a)
        prefs.edit().putString("$alias.kind", kind).putBoolean("$alias.strongbox", a.strongBox).apply()
        return r
      } catch (e: Exception) {
        last = e
        try { if (ks.containsAlias(alias)) ks.deleteEntry(alias) } catch (_: Exception) {}
      }
    }
    throw HardwareKeyException("KeyGenFailed", last?.message ?: "key generation failed")
  }

  private fun KeyGenParameterSpec.Builder.apply(a: Attempt): KeyGenParameterSpec.Builder {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      if (a.strongBox) setIsStrongBoxBacked(true)
      if (a.unlockedRequired) setUnlockedDeviceRequired(true)
    }
    return this
  }

  fun generateSigningKey(alias: String): Pair<ByteArray, String> {
    requireAbsent(alias)
    val pub = generateWithFallback(alias, "sign") { a ->
      val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .apply(a)
        .build()
      val g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER)
      g.initialize(spec)
      val p = g.generateKeyPair().public as ECPublicKey
      EcEncoding.uncompressed(p.w.affineX, p.w.affineY)
    }
    return pub to (securityLevel(alias) ?: "SOFTWARE")
  }

  fun signingPublicKey(alias: String): ByteArray? {
    if (prefs.getString("$alias.kind", null) != "sign") return null
    val cert = ks.getCertificate(alias) ?: return null
    val p = cert.publicKey as ECPublicKey
    return EcEncoding.uncompressed(p.w.affineX, p.w.affineY)
  }

  fun sign(alias: String, data: ByteArray): ByteArray {
    val key = ks.getKey(alias, null) as? PrivateKey
      ?: throw HardwareKeyException("KeyNotFound", "no signing key $alias")
    val s = Signature.getInstance("SHA256withECDSA")
    s.initSign(key)
    s.update(data)
    return EcEncoding.derToRaw(s.sign(), 32)
  }

  fun generateWrapKey(alias: String): String {
    requireAbsent(alias)
    generateWithFallback(alias, "wrap") { a ->
      val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .setRandomizedEncryptionRequired(true)
        .apply(a)
        .build()
      val g = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
      g.init(spec)
      g.generateKey()
    }
    return securityLevel(alias) ?: "SOFTWARE"
  }

  override fun ensureWrapKeyWithSelfTest(alias: String): String {
    if (hasKey(alias)) return securityLevel(alias) ?: "SOFTWARE"
    val level = generateWrapKey(alias)
    val probe = NativeCryptoPrimitives.randomBytes(32)
    val aad = NativeCryptoPrimitives.randomBytes(8)
    var back: ByteArray? = null
    try {
      back = unwrap(alias, wrap(alias, probe, aad), aad)
      if (!probe.contentEquals(back)) {
        deleteKey(alias)
        throw HardwareKeyException("SelfTestFailed", "wrap round-trip mismatch")
      }
      return level
    } catch (e: HardwareKeyException) {
      deleteKey(alias)
      throw e
    } catch (e: Exception) {
      deleteKey(alias)
      throw HardwareKeyException("SelfTestFailed", e.message ?: "self-test failed")
    } finally {
      NativeCryptoPrimitives.zero(probe)
      NativeCryptoPrimitives.zero(back)
    }
  }

  private fun secret(alias: String): SecretKey =
    ks.getKey(alias, null) as? SecretKey ?: throw HardwareKeyException("KeyNotFound", "no wrap key $alias")

  override fun wrap(alias: String, plaintext: ByteArray, aad: ByteArray): ByteArray {
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.ENCRYPT_MODE, secret(alias))
    c.updateAAD(aad)
    val ct = c.doFinal(plaintext)
    val iv = c.iv
    if (iv.size != 12) throw HardwareKeyException("WrapFailed", "unexpected IV length ${iv.size}")
    return byteArrayOf(WRAP_BLOB_VERSION) + iv + ct
  }

  override fun unwrap(alias: String, innerBlob: ByteArray, aad: ByteArray): ByteArray {
    if (innerBlob.size <= 1 + 12 + 16 || innerBlob[0] != WRAP_BLOB_VERSION) {
      throw HardwareKeyException("InvalidBlob", "bad wrapped blob")
    }
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.DECRYPT_MODE, secret(alias), GCMParameterSpec(128, innerBlob, 1, 12))
    c.updateAAD(aad)
    return try {
      c.doFinal(innerBlob, 13, innerBlob.size - 13)
    } catch (e: KeyPermanentlyInvalidatedException) {
      throw HardwareKeyException("KeyInvalidated", "key $alias was permanently invalidated (screen lock changed)")
    } catch (e: Exception) {
      throw HardwareKeyException("UnwrapFailed", "authentication failed")
    }
  }

  override fun hasKey(alias: String): Boolean = ks.containsAlias(alias)

  fun securityLevel(alias: String): String? {
    if (!ks.containsAlias(alias)) return null
    val key = ks.getKey(alias, null) ?: return null
    val info: KeyInfo = when (key) {
      is PrivateKey -> KeyFactory.getInstance(key.algorithm, PROVIDER).getKeySpec(key, KeyInfo::class.java)
      is SecretKey -> SecretKeyFactory.getInstance(key.algorithm, PROVIDER).getKeySpec(key, KeyInfo::class.java) as KeyInfo
      else -> return "SOFTWARE"
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      return when (info.securityLevel) {
        KeyProperties.SECURITY_LEVEL_STRONGBOX -> "STRONGBOX"
        KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "TEE"
        KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> "TEE"
        else -> "SOFTWARE"
      }
    }
    @Suppress("DEPRECATION")
    val secure = info.isInsideSecureHardware
    return when {
      secure && prefs.getBoolean("$alias.strongbox", false) -> "STRONGBOX"
      secure -> "TEE"
      else -> "SOFTWARE"
    }
  }

  fun deleteKey(alias: String) {
    if (ks.containsAlias(alias)) ks.deleteEntry(alias)
    prefs.edit().remove("$alias.kind").remove("$alias.strongbox").apply()
  }

  // SEC-09 Phase 2: biometric-bound raw-byte secret storage (AES-256-GCM in AndroidKeyStore).

  private fun bioKeyAlias(alias: String): String = "bio.$alias"
  private fun bioBlobPref(alias: String): String = "bio.$alias.blob"

  fun prepareBiometricEncryptCipher(alias: String): Cipher {
    val keyAlias = bioKeyAlias(alias)
    if (ks.containsAlias(keyAlias)) {
      ks.deleteEntry(keyAlias)
    }
    val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
    val builder = KeyGenParameterSpec.Builder(
      keyAlias,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setRandomizedEncryptionRequired(true)
      .setUserAuthenticationRequired(true)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
    } else {
      @Suppress("DEPRECATION")
      builder.setUserAuthenticationValidityDurationSeconds(-1)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      builder.setInvalidatedByBiometricEnrollment(true)
    }

    kg.init(builder.build())
    val key = kg.generateKey()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key)
    return cipher
  }

  fun persistBiometricCiphertext(alias: String, iv: ByteArray, ciphertext: ByteArray) {
    val combined = ByteArray(iv.size + ciphertext.size)
    System.arraycopy(iv, 0, combined, 0, iv.size)
    System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
    val encoded = android.util.Base64.encodeToString(combined, android.util.Base64.NO_WRAP)
    prefs.edit().putString(bioBlobPref(alias), encoded).apply()
  }

  fun prepareBiometricDecryptCipher(alias: String): Pair<Cipher, ByteArray>? {
    val encoded = prefs.getString(bioBlobPref(alias), null) ?: return null
    val keyAlias = bioKeyAlias(alias)
    if (!ks.containsAlias(keyAlias)) {
      throw HardwareKeyException("KeyInvalidated", "Biometric key $alias is missing")
    }
    val combined = android.util.Base64.decode(encoded, android.util.Base64.NO_WRAP)
    if (combined.size <= 12 + 16) {
      throw HardwareKeyException("InvalidBlob", "Corrupt biometric blob for $alias")
    }
    val iv = combined.copyOfRange(0, 12)
    val ciphertext = combined.copyOfRange(12, combined.size)
    val key = ks.getKey(keyAlias, null) as? SecretKey
      ?: throw HardwareKeyException("KeyInvalidated", "Biometric key $alias is unusable")
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
    return Pair(cipher, ciphertext)
  }

  fun hasBiometricSecret(alias: String): Boolean =
    prefs.contains(bioBlobPref(alias)) && ks.containsAlias(bioKeyAlias(alias))

  fun deleteBiometricSecret(alias: String) {
    val keyAlias = bioKeyAlias(alias)
    if (ks.containsAlias(keyAlias)) {
      ks.deleteEntry(keyAlias)
    }
    prefs.edit().remove(bioBlobPref(alias)).apply()
  }
}
