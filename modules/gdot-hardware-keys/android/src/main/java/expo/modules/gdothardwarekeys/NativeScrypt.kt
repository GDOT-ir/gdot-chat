package expo.modules.gdothardwarekeys

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Pure Kotlin RFC 7914 scrypt (for legacy scrypt LocalKeyEnvelope unlock compatibility).
 * Zero external dependencies; zeroes all working buffers before returning.
 */
object NativeScrypt {
  private fun rotl32(x: Int, n: Int): Int = (x shl n) or (x ushr (32 - n))

  private fun loadLE32(src: ByteArray, off: Int): Int =
    (src[off].toInt() and 0xFF) or
      ((src[off + 1].toInt() and 0xFF) shl 8) or
      ((src[off + 2].toInt() and 0xFF) shl 16) or
      ((src[off + 3].toInt() and 0xFF) shl 24)

  private fun storeLE32(dst: ByteArray, off: Int, v: Int) {
    dst[off] = (v and 0xFF).toByte()
    dst[off + 1] = ((v ushr 8) and 0xFF).toByte()
    dst[off + 2] = ((v ushr 16) and 0xFF).toByte()
    dst[off + 3] = ((v ushr 24) and 0xFF).toByte()
  }

  /** PBKDF2-HMAC-SHA256 with c=1 (exact variant used by RFC 7914 scrypt). */
  private fun pbkdf2Sha256Single(password: ByteArray, salt: ByteArray, dkLen: Int): ByteArray {
    val out = ByteArray(dkLen)
    val mac = Mac.getInstance("HmacSHA256")
    val keyBytes = if (password.isEmpty()) ByteArray(32) else password
    mac.init(SecretKeySpec(keyBytes, "HmacSHA256"))
    val blockIdx = ByteArray(4)
    var offset = 0
    var counter = 1
    while (offset < dkLen) {
      blockIdx[0] = ((counter ushr 24) and 0xFF).toByte()
      blockIdx[1] = ((counter ushr 16) and 0xFF).toByte()
      blockIdx[2] = ((counter ushr 8) and 0xFF).toByte()
      blockIdx[3] = (counter and 0xFF).toByte()
      mac.reset()
      mac.update(salt)
      mac.update(blockIdx)
      val block = mac.doFinal()
      val toCopy = minOf(block.size, dkLen - offset)
      System.arraycopy(block, 0, out, offset, toCopy)
      NativeCryptoPrimitives.zero(block)
      offset += toCopy
      counter++
    }
    return out
  }

  private fun salsa208(x: IntArray, work: IntArray) {
    System.arraycopy(x, 0, work, 0, 16)
    var x0 = work[0]; var x1 = work[1]; var x2 = work[2]; var x3 = work[3]
    var x4 = work[4]; var x5 = work[5]; var x6 = work[6]; var x7 = work[7]
    var x8 = work[8]; var x9 = work[9]; var x10 = work[10]; var x11 = work[11]
    var x12 = work[12]; var x13 = work[13]; var x14 = work[14]; var x15 = work[15]
    for (i in 0 until 4) {
      // Columns
      x4 = x4 xor rotl32(x0 + x12, 7);   x8 = x8 xor rotl32(x4 + x0, 9)
      x12 = x12 xor rotl32(x8 + x4, 13); x0 = x0 xor rotl32(x12 + x8, 18)
      x9 = x9 xor rotl32(x5 + x1, 7);    x13 = x13 xor rotl32(x9 + x5, 9)
      x1 = x1 xor rotl32(x13 + x9, 13);  x5 = x5 xor rotl32(x1 + x13, 18)
      x14 = x14 xor rotl32(x10 + x6, 7); x2 = x2 xor rotl32(x14 + x10, 9)
      x6 = x6 xor rotl32(x2 + x14, 13);  x10 = x10 xor rotl32(x6 + x2, 18)
      x3 = x3 xor rotl32(x15 + x11, 7);  x7 = x7 xor rotl32(x3 + x15, 9)
      x11 = x11 xor rotl32(x7 + x3, 13); x15 = x15 xor rotl32(x11 + x7, 18)
      // Rows
      x1 = x1 xor rotl32(x0 + x3, 7);    x2 = x2 xor rotl32(x1 + x0, 9)
      x3 = x3 xor rotl32(x2 + x1, 13);   x0 = x0 xor rotl32(x3 + x2, 18)
      x6 = x6 xor rotl32(x5 + x4, 7);    x7 = x7 xor rotl32(x6 + x5, 9)
      x4 = x4 xor rotl32(x7 + x6, 13);   x5 = x5 xor rotl32(x4 + x7, 18)
      x11 = x11 xor rotl32(x10 + x9, 7); x8 = x8 xor rotl32(x11 + x10, 9)
      x9 = x9 xor rotl32(x8 + x11, 13);  x10 = x10 xor rotl32(x9 + x8, 18)
      x12 = x12 xor rotl32(x15 + x14, 7); x13 = x13 xor rotl32(x12 + x15, 9)
      x14 = x14 xor rotl32(x13 + x12, 13); x15 = x15 xor rotl32(x14 + x13, 18)
    }
    x[0] += x0; x[1] += x1; x[2] += x2; x[3] += x3
    x[4] += x4; x[5] += x5; x[6] += x6; x[7] += x7
    x[8] += x8; x[9] += x9; x[10] += x10; x[11] += x11
    x[12] += x12; x[13] += x13; x[14] += x14; x[15] += x15
  }

  private fun blockMix(src: IntArray, srcOff: Int, dst: IntArray, dstOff: Int, r: Int, x: IntArray, work: IntArray) {
    val blockInts = 32 * r
    System.arraycopy(src, srcOff + blockInts - 16, x, 0, 16)
    var evenPos = dstOff
    var oddPos = dstOff + 16 * r
    for (i in 0 until (2 * r)) {
      val s = srcOff + i * 16
      for (j in 0 until 16) x[j] = x[j] xor src[s + j]
      salsa208(x, work)
      if ((i and 1) == 0) {
        System.arraycopy(x, 0, dst, evenPos, 16)
        evenPos += 16
      } else {
        System.arraycopy(x, 0, dst, oddPos, 16)
        oddPos += 16
      }
    }
  }

  fun derive(password: ByteArray, salt: ByteArray, n: Int, r: Int, p: Int, dkLen: Int): ByteArray {
    require(n > 1 && (n and (n - 1)) == 0 && r >= 1 && p >= 1 && dkLen >= 1) { "Invalid scrypt params" }
    val blockBytes = 128 * r
    val blockInts = 32 * r
    val b = pbkdf2Sha256Single(password, salt, p * blockBytes)
    val v = IntArray(n * blockInts)
    val xy = IntArray(2 * blockInts)
    val xTmp = IntArray(16)
    val work = IntArray(16)
    try {
      for (lane in 0 until p) {
        val bOff = lane * blockBytes
        for (i in 0 until blockInts) xy[i] = loadLE32(b, bOff + i * 4)

        for (i in 0 until n) {
          System.arraycopy(xy, 0, v, i * blockInts, blockInts)
          blockMix(xy, 0, xy, blockInts, r, xTmp, work)
          System.arraycopy(xy, blockInts, xy, 0, blockInts)
        }
        val mask = n - 1
        for (i in 0 until n) {
          val j = xy[(2 * r - 1) * 16] and mask
          val vOff = j * blockInts
          for (k in 0 until blockInts) xy[k] = xy[k] xor v[vOff + k]
          blockMix(xy, 0, xy, blockInts, r, xTmp, work)
          System.arraycopy(xy, blockInts, xy, 0, blockInts)
        }
        for (i in 0 until blockInts) storeLE32(b, bOff + i * 4, xy[i])
      }
      return pbkdf2Sha256Single(password, b, dkLen)
    } finally {
      NativeCryptoPrimitives.zero(b)
      NativeCryptoPrimitives.zero(v)
      NativeCryptoPrimitives.zero(xy)
      NativeCryptoPrimitives.zero(xTmp)
      NativeCryptoPrimitives.zero(work)
    }
  }
}
