package expo.modules.gdothardwarekeys

import java.math.BigInteger

/** Pure helpers (JVM-testable): Android Keystore speaks DER / java.security points, JS wants raw bytes. */
object EcEncoding {
  /** Unsigned big-endian, left-padded to `len` bytes. */
  fun fixed(v: BigInteger, len: Int): ByteArray {
    val b = v.toByteArray()
    return when {
      b.size == len -> b
      b.size == len + 1 && b[0] == 0.toByte() -> b.copyOfRange(1, b.size)
      b.size < len -> ByteArray(len - b.size) + b
      else -> throw IllegalArgumentException("integer does not fit in $len bytes")
    }
  }

  /** 0x04 || X || Y (65 bytes for P-256). */
  fun uncompressed(x: BigInteger, y: BigInteger): ByteArray = byteArrayOf(0x04) + fixed(x, 32) + fixed(y, 32)

  /** DER ECDSA-Sig-Value SEQUENCE { r INTEGER, s INTEGER } → r||s (64 bytes for P-256). */
  fun derToRaw(der: ByteArray, len: Int = 32): ByteArray {
    var i = 0
    fun byte(): Int {
      if (i >= der.size) throw IllegalArgumentException("truncated DER")
      return der[i++].toInt() and 0xff
    }
    fun length(): Int {
      val first = byte()
      if (first < 0x80) return first
      val n = first and 0x7f
      if (n == 0 || n > 2) throw IllegalArgumentException("bad DER length")
      var l = 0
      repeat(n) { l = (l shl 8) or byte() }
      return l
    }
    fun integer(): BigInteger {
      if (byte() != 0x02) throw IllegalArgumentException("expected INTEGER")
      val l = length()
      if (l <= 0 || i + l > der.size) throw IllegalArgumentException("bad INTEGER")
      val v = BigInteger(1, der.copyOfRange(i, i + l))
      i += l
      return v
    }
    if (byte() != 0x30) throw IllegalArgumentException("expected SEQUENCE")
    val seqLen = length()
    if (i + seqLen != der.size) throw IllegalArgumentException("bad SEQUENCE length")
    val r = integer()
    val s = integer()
    if (i != der.size) throw IllegalArgumentException("trailing DER")
    return fixed(r, len) + fixed(s, len)
  }
}
