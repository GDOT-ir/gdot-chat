package expo.modules.gdothardwarekeys

import java.security.SecureRandom
import java.util.Arrays
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Pure JVM/Android crypto primitives used by [GdotNativeKeyVault].
 * Zero Android framework dependencies so unit tests run directly on the JVM.
 */
object NativeCryptoPrimitives {
  private val rng = SecureRandom()
  private val HEX_LOWER = "0123456789abcdef".toByteArray(Charsets.US_ASCII)
  private const val GCM_TAG_BITS = 128

  fun randomBytes(length: Int): ByteArray {
    val out = ByteArray(length)
    rng.nextBytes(out)
    return out
  }

  fun zero(bytes: ByteArray?) {
    if (bytes != null) Arrays.fill(bytes, 0.toByte())
  }

  fun zero(longs: LongArray?) {
    if (longs != null) Arrays.fill(longs, 0L)
  }

  fun zero(ints: IntArray?) {
    if (ints != null) Arrays.fill(ints, 0)
  }

  fun constantTimeEqual(a: ByteArray, b: ByteArray): Boolean {
    var diff = a.size xor b.size
    for (i in a.indices) {
      val bi = if (i < b.size) b[i].toInt() else 0
      diff = diff or (a[i].toInt() xor bi)
    }
    return diff == 0
  }

  /** Encode bytes to lowercase ASCII hex bytes without creating an immutable String. */
  fun toAsciiHexBytes(bytes: ByteArray): ByteArray {
    val out = ByteArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xFF
      out[i * 2] = HEX_LOWER[v ushr 4]
      out[i * 2 + 1] = HEX_LOWER[v and 0x0F]
    }
    return out
  }

  fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    val keyBytes = if (key.isEmpty()) ByteArray(32) else key
    mac.init(SecretKeySpec(keyBytes, "HmacSHA256"))
    return mac.doFinal(data)
  }

  /** RFC 5869 HKDF-SHA256. Caller must zero returned buffer when finished. */
  fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
    require(length in 1..(255 * 32)) { "Invalid HKDF output length: $length" }
    val prk = hmacSha256(salt, ikm)
    try {
      val out = ByteArray(length)
      var prev = ByteArray(0)
      var offset = 0
      var counter = 1
      try {
        while (offset < length) {
          val mac = Mac.getInstance("HmacSHA256")
          mac.init(SecretKeySpec(prk, "HmacSHA256"))
          mac.update(prev)
          mac.update(info)
          mac.update(counter.toByte())
          val block = mac.doFinal()
          zero(prev)
          prev = block
          val toCopy = minOf(block.size, length - offset)
          System.arraycopy(block, 0, out, offset, toCopy)
          offset += toCopy
          counter++
        }
        return out
      } finally {
        zero(prev)
      }
    } finally {
      zero(prk)
    }
  }

  fun aesGcmEncrypt(key: ByteArray, nonce: ByteArray, plaintext: ByteArray, aad: ByteArray): ByteArray {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, nonce))
    if (aad.isNotEmpty()) cipher.updateAAD(aad)
    return cipher.doFinal(plaintext)
  }

  fun aesGcmDecrypt(key: ByteArray, nonce: ByteArray, ciphertext: ByteArray, aad: ByteArray): ByteArray {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, nonce))
    if (aad.isNotEmpty()) cipher.updateAAD(aad)
    return cipher.doFinal(ciphertext)
  }

  fun b64Encode(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

  fun b64Decode(encoded: String): ByteArray = Base64.getDecoder().decode(encoded)
}
