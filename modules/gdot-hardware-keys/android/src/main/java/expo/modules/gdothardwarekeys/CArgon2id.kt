package expo.modules.gdothardwarekeys

/**
 * Argon2id entry point for [GdotNativeKeyVault]. Uses the shared C implementation
 * (common/gdot_argon2id.c) through JNI. The pure Kotlin [NativeArgon2id] is used only when the
 * JNI library is not available (plain JVM unit tests); both produce identical output.
 * A failure inside a loaded C library is never retried through the fallback.
 */
object CArgon2id {
  const val LIBRARY_NAME = "gdot_argon2id"

  val isNativeLoaded: Boolean = try {
    System.loadLibrary(LIBRARY_NAME)
    true
  } catch (_: UnsatisfiedLinkError) {
    false
  } catch (_: SecurityException) {
    false
  }

  @JvmStatic
  private external fun nativeDerive(
    password: ByteArray,
    salt: ByteArray,
    secret: ByteArray,
    associatedData: ByteArray,
    memoryKiB: Int,
    passes: Int,
    parallelism: Int,
    out: ByteArray,
  ): Int

  fun derive(
    password: ByteArray,
    salt: ByteArray,
    memoryKiB: Int,
    passes: Int,
    parallelism: Int,
    dkLen: Int,
    secret: ByteArray = ByteArray(0),
    associatedData: ByteArray = ByteArray(0),
  ): ByteArray {
    if (!isNativeLoaded) {
      return NativeArgon2id.derive(password, salt, memoryKiB, passes, parallelism, dkLen, secret, associatedData)
    }
    require(parallelism >= 1 && passes >= 1 && dkLen in 4..4096) { "Invalid Argon2id params" }
    val out = ByteArray(dkLen)
    val rc = nativeDerive(password, salt, secret, associatedData, memoryKiB, passes, parallelism, out)
    if (rc != 0) {
      NativeCryptoPrimitives.zero(out)
      when (rc) {
        -1 -> throw IllegalArgumentException("Invalid Argon2id params")
        -2 -> throw OutOfMemoryError("Argon2id allocation failed")
        else -> throw IllegalStateException("Argon2id failed ($rc)")
      }
    }
    return out
  }
}

/**
 * Wraps 64 ASCII hex bytes as SQLCipher's raw-key literal x'<hex>' so SQLCipher uses the
 * already-random 256-bit key directly instead of running PBKDF2 over it. Zeroes [hex].
 */
internal fun toSqlCipherRawKey(hex: ByteArray): ByteArray {
  try {
    require(hex.size == 64) { "SQLCipher raw key must be 256 bits" }
    val out = ByteArray(67)
    out[0] = 'x'.code.toByte()
    out[1] = '\''.code.toByte()
    System.arraycopy(hex, 0, out, 2, 64)
    out[66] = '\''.code.toByte()
    return out
  } finally {
    NativeCryptoPrimitives.zero(hex)
  }
}
