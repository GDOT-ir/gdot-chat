package expo.modules.gdothardwarekeys

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Arrays

/**
 * Pure Kotlin RFC 9106 Argon2id (version 0x13) + RFC 7693 BLAKE2b.
 * Zero external dependencies; zeroes all working memory blocks before returning.
 */
object NativeArgon2id {
  const val VERSION = 0x13
  private const val TYPE_ARGON2ID = 2
  private const val BLOCK_LONGS = 128 // 1024 bytes / 8
  private const val SYNC_POINTS = 4

  // BLAKE2b IV
  private val BLAKE2B_IV = longArrayOf(
    0x6a09e667f3bcc908L, -0x4498517a7b3558c5L, // 0xbb67ae8584caa73b
    0x3c6ef372fe94f82bL, -0x5ab00ac5a0e2c90fL, // 0xa54ff53a5f1d36f1
    0x510e527fade682d1L, -0x64fa9773d4c193e1L, // 0x9b05688c2b3e6c1f
    0x1f83d9abfb41bd6bL,  0x5be0cd19137e2179L,
  )

  private val BLAKE2B_SIGMA = arrayOf(
    intArrayOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15),
    intArrayOf(14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3),
    intArrayOf(11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4),
    intArrayOf(7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8),
    intArrayOf(9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13),
    intArrayOf(2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9),
    intArrayOf(12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11),
    intArrayOf(13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10),
    intArrayOf(6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5),
    intArrayOf(10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0),
    intArrayOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15),
    intArrayOf(14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3),
  )

  private fun rotr64(x: Long, n: Int): Long = (x ushr n) or (x shl (64 - n))

  private fun loadLE64(src: ByteArray, off: Int): Long =
    (src[off].toLong() and 0xFFL) or
      ((src[off + 1].toLong() and 0xFFL) shl 8) or
      ((src[off + 2].toLong() and 0xFFL) shl 16) or
      ((src[off + 3].toLong() and 0xFFL) shl 24) or
      ((src[off + 4].toLong() and 0xFFL) shl 32) or
      ((src[off + 5].toLong() and 0xFFL) shl 40) or
      ((src[off + 6].toLong() and 0xFFL) shl 48) or
      ((src[off + 7].toLong() and 0xFFL) shl 56)

  private fun storeLE64(dst: ByteArray, off: Int, v: Long) {
    dst[off] = (v and 0xFFL).toByte()
    dst[off + 1] = ((v ushr 8) and 0xFFL).toByte()
    dst[off + 2] = ((v ushr 16) and 0xFFL).toByte()
    dst[off + 3] = ((v ushr 24) and 0xFFL).toByte()
    dst[off + 4] = ((v ushr 32) and 0xFFL).toByte()
    dst[off + 5] = ((v ushr 40) and 0xFFL).toByte()
    dst[off + 6] = ((v ushr 48) and 0xFFL).toByte()
    dst[off + 7] = ((v ushr 56) and 0xFFL).toByte()
  }

  private fun storeLE32(dst: ByteArray, off: Int, v: Int) {
    dst[off] = (v and 0xFF).toByte()
    dst[off + 1] = ((v ushr 8) and 0xFF).toByte()
    dst[off + 2] = ((v ushr 16) and 0xFF).toByte()
    dst[off + 3] = ((v ushr 24) and 0xFF).toByte()
  }

  internal fun blake2b(input: ByteArray, outLen: Int): ByteArray {
    require(outLen in 1..64) { "Invalid BLAKE2b digest length: $outLen" }
    val h = BLAKE2B_IV.copyOf()
    h[0] = h[0] xor (0x01010000L xor outLen.toLong())
    val m = LongArray(16)
    val v = LongArray(16)
    val buf = ByteArray(128)
    try {
      var pos = 0
      var t = 0L
      while (pos + 128 < input.size) {
        t += 128L
        for (i in 0 until 16) m[i] = loadLE64(input, pos + i * 8)
        blake2bCompress(h, m, v, t, false)
        pos += 128
      }
      val rem = input.size - pos
      t += rem.toLong()
      Arrays.fill(buf, 0.toByte())
      if (rem > 0) System.arraycopy(input, pos, buf, 0, rem)
      for (i in 0 until 16) m[i] = loadLE64(buf, i * 8)
      blake2bCompress(h, m, v, t, true)

      val full = ByteArray(64)
      for (i in 0 until 8) storeLE64(full, i * 8, h[i])
      val out = full.copyOf(outLen)
      NativeCryptoPrimitives.zero(full)
      return out
    } finally {
      NativeCryptoPrimitives.zero(h)
      NativeCryptoPrimitives.zero(m)
      NativeCryptoPrimitives.zero(v)
      NativeCryptoPrimitives.zero(buf)
    }
  }

  private fun blake2bCompress(h: LongArray, m: LongArray, v: LongArray, t: Long, last: Boolean) {
    for (i in 0 until 8) {
      v[i] = h[i]
      v[i + 8] = BLAKE2B_IV[i]
    }
    v[12] = v[12] xor t
    if (last) v[14] = v[14].inv()

    for (r in 0 until 12) {
      val s = BLAKE2B_SIGMA[r]
      b2G(v, 0, 4, 8, 12, m[s[0]], m[s[1]])
      b2G(v, 1, 5, 9, 13, m[s[2]], m[s[3]])
      b2G(v, 2, 6, 10, 14, m[s[4]], m[s[5]])
      b2G(v, 3, 7, 11, 15, m[s[6]], m[s[7]])
      b2G(v, 0, 5, 10, 15, m[s[8]], m[s[9]])
      b2G(v, 1, 6, 11, 12, m[s[10]], m[s[11]])
      b2G(v, 2, 7, 8, 13, m[s[12]], m[s[13]])
      b2G(v, 3, 4, 9, 14, m[s[14]], m[s[15]])
    }
    for (i in 0 until 8) h[i] = h[i] xor v[i] xor v[i + 8]
  }

  private fun b2G(v: LongArray, a: Int, b: Int, c: Int, d: Int, x: Long, y: Long) {
    var va = v[a] + v[b] + x
    var vd = rotr64(v[d] xor va, 32)
    var vc = v[c] + vd
    var vb = rotr64(v[b] xor vc, 24)
    va += vb + y
    vd = rotr64(vd xor va, 16)
    vc += vd
    vb = rotr64(vb xor vc, 63)
    v[a] = va; v[b] = vb; v[c] = vc; v[d] = vd
  }

  /** RFC 9106 variable-length hash H'(input, tau). */
  private fun hPrime(input: ByteArray, tau: Int): ByteArray {
    val lenPrefix = ByteArray(4)
    storeLE32(lenPrefix, 0, tau)
    val initial = ByteArray(4 + input.size)
    System.arraycopy(lenPrefix, 0, initial, 0, 4)
    System.arraycopy(input, 0, initial, 4, input.size)
    try {
      if (tau <= 64) {
        return blake2b(initial, tau)
      }
      val out = ByteArray(tau)
      var prev = blake2b(initial, 64)
      try {
        System.arraycopy(prev, 0, out, 0, 32)
        var pos = 32
        while (tau - pos > 64) {
          val next = blake2b(prev, 64)
          NativeCryptoPrimitives.zero(prev)
          prev = next
          System.arraycopy(prev, 0, out, pos, 32)
          pos += 32
        }
        val rem = tau - pos
        val last = blake2b(prev, rem)
        try {
          System.arraycopy(last, 0, out, pos, rem)
        } finally {
          NativeCryptoPrimitives.zero(last)
        }
        return out
      } finally {
        NativeCryptoPrimitives.zero(prev)
      }
    } finally {
      NativeCryptoPrimitives.zero(initial)
    }
  }

  /** RFC 9106 fBlaMka multiplication: a + b + 2 * lo32(a) * lo32(b). */
  private fun gM(a: Long, b: Long): Long {
    val aL = a and 0xFFFFFFFFL
    val bL = b and 0xFFFFFFFFL
    return a + b + ((aL * bL) shl 1)
  }

  private fun blamkaG(v: LongArray, a: Int, b: Int, c: Int, d: Int) {
    var va = gM(v[a], v[b])
    var vd = rotr64(v[d] xor va, 32)
    var vc = gM(v[c], vd)
    var vb = rotr64(v[b] xor vc, 24)
    va = gM(va, vb)
    vd = rotr64(vd xor va, 16)
    vc = gM(vc, vd)
    vb = rotr64(vb xor vc, 63)
    v[a] = va; v[b] = vb; v[c] = vc; v[d] = vd
  }

  private fun permuteP(
    b: LongArray,
    i0: Int, i1: Int, i2: Int, i3: Int,
    i4: Int, i5: Int, i6: Int, i7: Int,
    i8: Int, i9: Int, i10: Int, i11: Int,
    i12: Int, i13: Int, i14: Int, i15: Int,
  ) {
    blamkaG(b, i0, i4, i8, i12)
    blamkaG(b, i1, i5, i9, i13)
    blamkaG(b, i2, i6, i10, i14)
    blamkaG(b, i3, i7, i11, i15)
    blamkaG(b, i0, i5, i10, i15)
    blamkaG(b, i1, i6, i11, i12)
    blamkaG(b, i2, i7, i8, i13)
    blamkaG(b, i3, i4, i9, i14)
  }

  private fun compressBlock(mem: LongArray, xOff: Int, yOff: Int, rBuf: LongArray, zBuf: LongArray) {
    for (i in 0 until BLOCK_LONGS) {
      val v = mem[xOff + i] xor mem[yOff + i]
      rBuf[i] = v
      zBuf[i] = v
    }
    // 8 rows of 16 longs
    for (row in 0 until 8) {
      val o = row * 16
      permuteP(
        zBuf,
        o, o + 1, o + 2, o + 3, o + 4, o + 5, o + 6, o + 7,
        o + 8, o + 9, o + 10, o + 11, o + 12, o + 13, o + 14, o + 15,
      )
    }
    // 8 columns (pairs of longs per row)
    for (col in 0 until 8) {
      val c = col * 2
      permuteP(
        zBuf,
        c, c + 1, c + 16, c + 17, c + 32, c + 33, c + 48, c + 49,
        c + 64, c + 65, c + 80, c + 81, c + 96, c + 97, c + 112, c + 113,
      )
    }
    for (i in 0 until BLOCK_LONGS) {
      zBuf[i] = rBuf[i] xor zBuf[i]
    }
  }

  private fun compressAddressBlock(zeroOff: Int, inputBlock: LongArray, addrBlock: LongArray, rBuf: LongArray, zBuf: LongArray, tmp: LongArray) {
    for (i in 0 until BLOCK_LONGS) {
      val v = inputBlock[i]
      rBuf[i] = v
      zBuf[i] = v
    }
    for (row in 0 until 8) {
      val o = row * 16
      permuteP(
        zBuf,
        o, o + 1, o + 2, o + 3, o + 4, o + 5, o + 6, o + 7,
        o + 8, o + 9, o + 10, o + 11, o + 12, o + 13, o + 14, o + 15,
      )
    }
    for (col in 0 until 8) {
      val c = col * 2
      permuteP(
        zBuf,
        c, c + 1, c + 16, c + 17, c + 32, c + 33, c + 48, c + 49,
        c + 64, c + 65, c + 80, c + 81, c + 96, c + 97, c + 112, c + 113,
      )
    }
    for (i in 0 until BLOCK_LONGS) tmp[i] = rBuf[i] xor zBuf[i]
    // Second G pass with zero block: G(0, tmp) = P(tmp) ^ tmp
    for (i in 0 until BLOCK_LONGS) {
      rBuf[i] = tmp[i]
      zBuf[i] = tmp[i]
    }
    for (row in 0 until 8) {
      val o = row * 16
      permuteP(
        zBuf,
        o, o + 1, o + 2, o + 3, o + 4, o + 5, o + 6, o + 7,
        o + 8, o + 9, o + 10, o + 11, o + 12, o + 13, o + 14, o + 15,
      )
    }
    for (col in 0 until 8) {
      val c = col * 2
      permuteP(
        zBuf,
        c, c + 1, c + 16, c + 17, c + 32, c + 33, c + 48, c + 49,
        c + 64, c + 65, c + 80, c + 81, c + 96, c + 97, c + 112, c + 113,
      )
    }
    for (i in 0 until BLOCK_LONGS) addrBlock[i] = rBuf[i] xor zBuf[i]
    @Suppress("UNUSED_EXPRESSION") zeroOff
  }

  private fun indexAlpha(pass: Int, slice: Int, index: Int, segmentLen: Int, laneLen: Int, j1: Long, sameLane: Boolean): Int {
    val refAreaSize: Long = if (pass == 0) {
      if (slice == 0) {
        (index - 1).toLong()
      } else {
        if (sameLane) (slice * segmentLen + index - 1).toLong()
        else (slice * segmentLen + (if (index == 0) -1 else 0)).toLong()
      }
    } else {
      if (sameLane) (laneLen - segmentLen + index - 1).toLong()
      else (laneLen - segmentLen + (if (index == 0) -1 else 0)).toLong()
    }
    val j1u = j1 and 0xFFFFFFFFL
    var relPos = (j1u * j1u) ushr 32
    relPos = refAreaSize - 1L - ((refAreaSize * relPos) ushr 32)
    val startPos: Long = if (pass != 0 && slice != SYNC_POINTS - 1) ((slice + 1) * segmentLen).toLong() else 0L
    return ((startPos + relPos) % laneLen.toLong()).toInt()
  }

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
    require(parallelism >= 1 && passes >= 1 && dkLen >= 4) { "Invalid Argon2id params" }
    val minBlocks = 8 * parallelism
    val mPrime = maxOf(memoryKiB, minBlocks)
    val segmentLen = mPrime / (parallelism * SYNC_POINTS)
    val laneLen = segmentLen * SYNC_POINTS
    val memoryBlocks = laneLen * parallelism

    // Build H0 input (RFC 9106 §3.2)
    val h0Buf = ByteBuffer.allocate(
      6 * 4 + (4 + password.size) + (4 + salt.size) + (4 + secret.size) + (4 + associatedData.size)
    ).order(ByteOrder.LITTLE_ENDIAN)
    val h0Bytes = h0Buf.array()
    h0Buf.putInt(parallelism)
    h0Buf.putInt(dkLen)
    h0Buf.putInt(memoryKiB)
    h0Buf.putInt(passes)
    h0Buf.putInt(VERSION)
    h0Buf.putInt(TYPE_ARGON2ID)
    h0Buf.putInt(password.size).put(password)
    h0Buf.putInt(salt.size).put(salt)
    h0Buf.putInt(secret.size).put(secret)
    h0Buf.putInt(associatedData.size).put(associatedData)

    val h0 = blake2b(h0Bytes, 64)
    val mem = LongArray(memoryBlocks * BLOCK_LONGS)
    val rBuf = LongArray(BLOCK_LONGS)
    val zBuf = LongArray(BLOCK_LONGS)
    val tmp = LongArray(BLOCK_LONGS)
    val inputBlock = LongArray(BLOCK_LONGS)
    val addrBlock = LongArray(BLOCK_LONGS)
    val seed = ByteArray(72)
    try {
      // Initial blocks B[lane][0] and B[lane][1]
      System.arraycopy(h0, 0, seed, 0, 64)
      for (lane in 0 until parallelism) {
        storeLE32(seed, 68, lane)
        for (idx in 0..1) {
          storeLE32(seed, 64, idx)
          val blockBytes = hPrime(seed, 1024)
          val off = (lane * laneLen + idx) * BLOCK_LONGS
          for (i in 0 until BLOCK_LONGS) mem[off + i] = loadLE64(blockBytes, i * 8)
          NativeCryptoPrimitives.zero(blockBytes)
        }
      }

      for (pass in 0 until passes) {
        for (slice in 0 until SYNC_POINTS) {
          val dataIndependent = (pass == 0 && slice < 2)
          for (lane in 0 until parallelism) {
            val startIdx = if (pass == 0 && slice == 0) 2 else 0
            if (dataIndependent) {
              Arrays.fill(inputBlock, 0L)
              inputBlock[0] = pass.toLong()
              inputBlock[1] = lane.toLong()
              inputBlock[2] = slice.toLong()
              inputBlock[3] = memoryBlocks.toLong()
              inputBlock[4] = passes.toLong()
              inputBlock[5] = TYPE_ARGON2ID.toLong()
            }
            for (idx in startIdx until segmentLen) {
              val curPos = slice * segmentLen + idx
              val prevPos = if (curPos == 0) laneLen - 1 else curPos - 1
              val curOff = (lane * laneLen + curPos) * BLOCK_LONGS
              val prevOff = (lane * laneLen + prevPos) * BLOCK_LONGS

              val pseudoRand: Long = if (dataIndependent) {
                val addrIdx = idx % BLOCK_LONGS
                if (addrIdx == 0 || (pass == 0 && slice == 0 && idx == 2)) {
                  if (pass == 0 && slice == 0 && idx == 2) {
                    inputBlock[6] = 1L
                  } else {
                    inputBlock[6]++
                  }
                  compressAddressBlock(0, inputBlock, addrBlock, rBuf, zBuf, tmp)
                }
                addrBlock[addrIdx]
              } else {
                mem[prevOff]
              }

              val j1 = pseudoRand and 0xFFFFFFFFL
              val j2 = (pseudoRand ushr 32) and 0xFFFFFFFFL
              var refLane = (j2 % parallelism.toLong()).toInt()
              if (pass == 0 && slice == 0) refLane = lane
              val refPos = indexAlpha(pass, slice, idx, segmentLen, laneLen, j1, refLane == lane)
              val refOff = (refLane * laneLen + refPos) * BLOCK_LONGS

              compressBlock(mem, prevOff, refOff, rBuf, zBuf)
              if (pass == 0) {
                System.arraycopy(zBuf, 0, mem, curOff, BLOCK_LONGS)
              } else {
                for (i in 0 until BLOCK_LONGS) mem[curOff + i] = mem[curOff + i] xor zBuf[i]
              }
            }
          }
        }
      }

      // Finalize: XOR last block of every lane
      val cBlock = LongArray(BLOCK_LONGS)
      val cBytes = ByteArray(1024)
      try {
        for (lane in 0 until parallelism) {
          val lastOff = (lane * laneLen + laneLen - 1) * BLOCK_LONGS
          for (i in 0 until BLOCK_LONGS) cBlock[i] = cBlock[i] xor mem[lastOff + i]
        }
        for (i in 0 until BLOCK_LONGS) storeLE64(cBytes, i * 8, cBlock[i])
        return hPrime(cBytes, dkLen)
      } finally {
        NativeCryptoPrimitives.zero(cBlock)
        NativeCryptoPrimitives.zero(cBytes)
      }
    } finally {
      NativeCryptoPrimitives.zero(h0Bytes)
      NativeCryptoPrimitives.zero(h0)
      NativeCryptoPrimitives.zero(mem)
      NativeCryptoPrimitives.zero(rBuf)
      NativeCryptoPrimitives.zero(zBuf)
      NativeCryptoPrimitives.zero(tmp)
      NativeCryptoPrimitives.zero(inputBlock)
      NativeCryptoPrimitives.zero(addrBlock)
      NativeCryptoPrimitives.zero(seed)
    }
  }
}
