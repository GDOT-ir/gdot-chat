import Darwin
import Foundation

/// Pure Swift RFC 9106 Argon2id (version 0x13) + RFC 7693 BLAKE2b.
/// Zero external dependencies; zeroes all working buffers with memset_s before returning.
public enum NativeArgon2id {
  public static let version: UInt32 = 0x13
  private static let typeArgon2id: UInt32 = 2
  private static let blockWords = 128 // 1024 bytes / 8
  private static let syncPoints = 4

  private static let blake2bIV: [UInt64] = [
    0x6a09e667f3bcc908, 0xbb67ae8584caa73b,
    0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
    0x510e527fade682d1, 0x9b05688c2b3e6c1f,
    0x1f83d9abfb41bd6b, 0x5be0cd19137e2179,
  ]

  private static let blake2bSigma: [[Int]] = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
    [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
    [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
    [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
    [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
    [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
    [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
    [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
    [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  ]

  @inline(__always)
  private static func rotr64(_ x: UInt64, _ n: UInt64) -> UInt64 {
    (x >> n) | (x << (64 - n))
  }

  @inline(__always)
  private static func loadLE64(_ buf: UnsafeRawPointer, _ off: Int) -> UInt64 {
    var v: UInt64 = 0
    memcpy(&v, buf.advanced(by: off), 8)
    return UInt64(littleEndian: v)
  }

  @inline(__always)
  private static func storeLE64(_ buf: UnsafeMutableRawPointer, _ off: Int, _ val: UInt64) {
    var v = val.littleEndian
    memcpy(buf.advanced(by: off), &v, 8)
  }

  @inline(__always)
  private static func appendLE32(_ out: inout [UInt8], _ val: UInt32) {
    let v = val.littleEndian
    out.append(UInt8(truncatingIfNeeded: v))
    out.append(UInt8(truncatingIfNeeded: v >> 8))
    out.append(UInt8(truncatingIfNeeded: v >> 16))
    out.append(UInt8(truncatingIfNeeded: v >> 24))
  }

  @inline(__always)
  private static func zeroBytes(_ buf: inout [UInt8]) {
    if !buf.isEmpty {
      buf.withUnsafeMutableBytes { ptr in
        if let base = ptr.baseAddress { memset_s(base, ptr.count, 0, ptr.count) }
      }
    }
  }

  @inline(__always)
  private static func zeroWords(_ buf: inout [UInt64]) {
    if !buf.isEmpty {
      buf.withUnsafeMutableBytes { ptr in
        if let base = ptr.baseAddress { memset_s(base, ptr.count, 0, ptr.count) }
      }
    }
  }

  @inline(__always)
  private static func b2G(_ v: inout [UInt64], _ a: Int, _ b: Int, _ c: Int, _ d: Int, _ x: UInt64, _ y: UInt64) {
    var va = v[a] &+ v[b] &+ x
    var vd = rotr64(v[d] ^ va, 32)
    var vc = v[c] &+ vd
    var vb = rotr64(v[b] ^ vc, 24)
    va = va &+ vb &+ y
    vd = rotr64(vd ^ va, 16)
    vc = vc &+ vd
    vb = rotr64(vb ^ vc, 63)
    v[a] = va; v[b] = vb; v[c] = vc; v[d] = vd
  }

  private static func blake2bCompress(_ h: inout [UInt64], _ m: [UInt64], _ v: inout [UInt64], _ t: UInt64, _ last: Bool) {
    for i in 0..<8 {
      v[i] = h[i]
      v[i + 8] = blake2bIV[i]
    }
    v[12] ^= t
    if last { v[14] = ~v[14] }
    for r in 0..<12 {
      let s = blake2bSigma[r]
      b2G(&v, 0, 4, 8, 12, m[s[0]], m[s[1]])
      b2G(&v, 1, 5, 9, 13, m[s[2]], m[s[3]])
      b2G(&v, 2, 6, 10, 14, m[s[4]], m[s[5]])
      b2G(&v, 3, 7, 11, 15, m[s[6]], m[s[7]])
      b2G(&v, 0, 5, 10, 15, m[s[8]], m[s[9]])
      b2G(&v, 1, 6, 11, 12, m[s[10]], m[s[11]])
      b2G(&v, 2, 7, 8, 13, m[s[12]], m[s[13]])
      b2G(&v, 3, 4, 9, 14, m[s[14]], m[s[15]])
    }
    for i in 0..<8 { h[i] ^= v[i] ^ v[i + 8] }
  }

  static func blake2b(_ input: [UInt8], outLen: Int) -> [UInt8] {
    var h = blake2bIV
    h[0] ^= 0x01010000 ^ UInt64(outLen)
    var m = [UInt64](repeating: 0, count: 16)
    var v = [UInt64](repeating: 0, count: 16)
    var buf = [UInt8](repeating: 0, count: 128)
    defer {
      zeroWords(&h); zeroWords(&m); zeroWords(&v); zeroBytes(&buf)
    }
    var pos = 0
    var t: UInt64 = 0
    if !input.isEmpty { input.withUnsafeBytes { inPtr in
      guard let base = inPtr.baseAddress else { return }
      while pos + 128 < input.count {
        t &+= 128
        for i in 0..<16 { m[i] = loadLE64(base, pos + i * 8) }
        blake2bCompress(&h, m, &v, t, false)
        pos += 128
      }
      let rem = input.count - pos
      t &+= UInt64(rem)
      if rem > 0 {
        _ = buf.withUnsafeMutableBytes { bPtr in
          memcpy(bPtr.baseAddress!, base.advanced(by: pos), rem)
        }
      }
    } }
    buf.withUnsafeBytes { bPtr in
      for i in 0..<16 { m[i] = loadLE64(bPtr.baseAddress!, i * 8) }
    }
    blake2bCompress(&h, m, &v, t, true)

    var full = [UInt8](repeating: 0, count: 64)
    full.withUnsafeMutableBytes { fPtr in
      for i in 0..<8 { storeLE64(fPtr.baseAddress!, i * 8, h[i]) }
    }
    let out = Array(full.prefix(outLen))
    zeroBytes(&full)
    return out
  }

  private static func hPrime(_ input: [UInt8], _ tau: Int) -> [UInt8] {
    var initial = [UInt8]()
    initial.reserveCapacity(4 + input.count)
    appendLE32(&initial, UInt32(tau))
    initial.append(contentsOf: input)
    defer { zeroBytes(&initial) }

    if tau <= 64 {
      return blake2b(initial, outLen: tau)
    }
    var out = [UInt8](repeating: 0, count: tau)
    var prev = blake2b(initial, outLen: 64)
    defer { zeroBytes(&prev) }
    out.replaceSubrange(0..<32, with: prev[0..<32])
    var pos = 32
    while tau - pos > 64 {
      let next = blake2b(prev, outLen: 64)
      zeroBytes(&prev)
      prev = next
      out.replaceSubrange(pos..<(pos + 32), with: prev[0..<32])
      pos += 32
    }
    let rem = tau - pos
    var last = blake2b(prev, outLen: rem)
    out.replaceSubrange(pos..<(pos + rem), with: last)
    zeroBytes(&last)
    return out
  }

  @inline(__always)
  private static func gM(_ a: UInt64, _ b: UInt64) -> UInt64 {
    let aL = a & 0xFFFFFFFF
    let bL = b & 0xFFFFFFFF
    return a &+ b &+ ((aL &* bL) << 1)
  }

  @inline(__always)
  private static func blamkaG(_ b: UnsafeMutablePointer<UInt64>, _ i0: Int, _ i1: Int, _ i2: Int, _ i3: Int) {
    var va = gM(b[i0], b[i1])
    var vd = rotr64(b[i3] ^ va, 32)
    var vc = gM(b[i2], vd)
    var vb = rotr64(b[i1] ^ vc, 24)
    va = gM(va, vb)
    vd = rotr64(vd ^ va, 16)
    vc = gM(vc, vd)
    vb = rotr64(vb ^ vc, 63)
    b[i0] = va; b[i1] = vb; b[i2] = vc; b[i3] = vd
  }

  @inline(__always)
  private static func permuteP(
    _ b: UnsafeMutablePointer<UInt64>,
    _ i0: Int, _ i1: Int, _ i2: Int, _ i3: Int,
    _ i4: Int, _ i5: Int, _ i6: Int, _ i7: Int,
    _ i8: Int, _ i9: Int, _ i10: Int, _ i11: Int,
    _ i12: Int, _ i13: Int, _ i14: Int, _ i15: Int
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

  @inline(__always)
  private static func applyBlockPermutations(_ z: UnsafeMutablePointer<UInt64>) {
    for row in 0..<8 {
      let o = row * 16
      permuteP(z, o, o+1, o+2, o+3, o+4, o+5, o+6, o+7, o+8, o+9, o+10, o+11, o+12, o+13, o+14, o+15)
    }
    for col in 0..<8 {
      let c = col * 2
      permuteP(z, c, c+1, c+16, c+17, c+32, c+33, c+48, c+49, c+64, c+65, c+80, c+81, c+96, c+97, c+112, c+113)
    }
  }

  @inline(__always)
  private static func compressBlock(
    _ mem: UnsafeMutablePointer<UInt64>, _ xOff: Int, _ yOff: Int,
    _ rBuf: UnsafeMutablePointer<UInt64>, _ zBuf: UnsafeMutablePointer<UInt64>
  ) {
    for i in 0..<blockWords {
      let v = mem[xOff + i] ^ mem[yOff + i]
      rBuf[i] = v
      zBuf[i] = v
    }
    applyBlockPermutations(zBuf)
    for i in 0..<blockWords {
      zBuf[i] = rBuf[i] ^ zBuf[i]
    }
  }

  private static func compressAddressBlock(
    _ inputBlock: UnsafeMutablePointer<UInt64>, _ addrBlock: UnsafeMutablePointer<UInt64>,
    _ rBuf: UnsafeMutablePointer<UInt64>, _ zBuf: UnsafeMutablePointer<UInt64>, _ tmp: UnsafeMutablePointer<UInt64>
  ) {
    for i in 0..<blockWords {
      let v = inputBlock[i]
      rBuf[i] = v
      zBuf[i] = v
    }
    applyBlockPermutations(zBuf)
    for i in 0..<blockWords { tmp[i] = rBuf[i] ^ zBuf[i] }
    for i in 0..<blockWords {
      rBuf[i] = tmp[i]
      zBuf[i] = tmp[i]
    }
    applyBlockPermutations(zBuf)
    for i in 0..<blockWords { addrBlock[i] = rBuf[i] ^ zBuf[i] }
  }

  @inline(__always)
  private static func indexAlpha(pass: Int, slice: Int, index: Int, segmentLen: Int, laneLen: Int, j1: UInt64, sameLane: Bool) -> Int {
    let refAreaSize: UInt64
    if pass == 0 {
      if slice == 0 {
        refAreaSize = UInt64(index - 1)
      } else if sameLane {
        refAreaSize = UInt64(slice * segmentLen + index - 1)
      } else {
        refAreaSize = UInt64(slice * segmentLen + (index == 0 ? -1 : 0))
      }
    } else {
      if sameLane {
        refAreaSize = UInt64(laneLen - segmentLen + index - 1)
      } else {
        refAreaSize = UInt64(laneLen - segmentLen + (index == 0 ? -1 : 0))
      }
    }
    let j1u = j1 & 0xFFFFFFFF
    var relPos = (j1u &* j1u) >> 32
    relPos = refAreaSize &- 1 &- ((refAreaSize &* relPos) >> 32)
    let startPos: UInt64 = (pass != 0 && slice != syncPoints - 1) ? UInt64((slice + 1) * segmentLen) : 0
    return Int((startPos &+ relPos) % UInt64(laneLen))
  }

  public static func derive(
    password: Data,
    salt: Data,
    memoryKiB: Int,
    passes: Int,
    parallelism: Int,
    dkLen: Int,
    secret: Data = Data(),
    associatedData: Data = Data()
  ) -> Data {
    precondition(parallelism >= 1 && passes >= 1 && dkLen >= 4, "Invalid Argon2id params")
    let minBlocks = 8 * parallelism
    let mPrime = max(memoryKiB, minBlocks)
    let segmentLen = mPrime / (parallelism * syncPoints)
    let laneLen = segmentLen * syncPoints
    let memoryBlocks = laneLen * parallelism

    var h0Input = [UInt8]()
    h0Input.reserveCapacity(40 + password.count + salt.count + secret.count + associatedData.count)
    appendLE32(&h0Input, UInt32(parallelism))
    appendLE32(&h0Input, UInt32(dkLen))
    appendLE32(&h0Input, UInt32(memoryKiB))
    appendLE32(&h0Input, UInt32(passes))
    appendLE32(&h0Input, version)
    appendLE32(&h0Input, typeArgon2id)
    appendLE32(&h0Input, UInt32(password.count)); h0Input.append(contentsOf: password)
    appendLE32(&h0Input, UInt32(salt.count)); h0Input.append(contentsOf: salt)
    appendLE32(&h0Input, UInt32(secret.count)); h0Input.append(contentsOf: secret)
    appendLE32(&h0Input, UInt32(associatedData.count)); h0Input.append(contentsOf: associatedData)

    var h0 = blake2b(h0Input, outLen: 64)
    zeroBytes(&h0Input)

    let totalWords = memoryBlocks * blockWords
    let memPtr = UnsafeMutablePointer<UInt64>.allocate(capacity: totalWords)
    memPtr.initialize(repeating: 0, count: totalWords)
    let rPtr = UnsafeMutablePointer<UInt64>.allocate(capacity: blockWords)
    let zPtr = UnsafeMutablePointer<UInt64>.allocate(capacity: blockWords)
    let tmpPtr = UnsafeMutablePointer<UInt64>.allocate(capacity: blockWords)
    let inputPtr = UnsafeMutablePointer<UInt64>.allocate(capacity: blockWords)
    let addrPtr = UnsafeMutablePointer<UInt64>.allocate(capacity: blockWords)
    rPtr.initialize(repeating: 0, count: blockWords)
    zPtr.initialize(repeating: 0, count: blockWords)
    tmpPtr.initialize(repeating: 0, count: blockWords)
    inputPtr.initialize(repeating: 0, count: blockWords)
    addrPtr.initialize(repeating: 0, count: blockWords)

    var seed = [UInt8](repeating: 0, count: 72)
    defer {
      memset_s(memPtr, totalWords * 8, 0, totalWords * 8)
      memset_s(rPtr, blockWords * 8, 0, blockWords * 8)
      memset_s(zPtr, blockWords * 8, 0, blockWords * 8)
      memset_s(tmpPtr, blockWords * 8, 0, blockWords * 8)
      memset_s(inputPtr, blockWords * 8, 0, blockWords * 8)
      memset_s(addrPtr, blockWords * 8, 0, blockWords * 8)
      memPtr.deallocate()
      rPtr.deallocate()
      zPtr.deallocate()
      tmpPtr.deallocate()
      inputPtr.deallocate()
      addrPtr.deallocate()
      zeroBytes(&h0)
      zeroBytes(&seed)
    }

    seed.replaceSubrange(0..<64, with: h0)
    for lane in 0..<parallelism {
      let lv = UInt32(lane).littleEndian
      seed[68] = UInt8(truncatingIfNeeded: lv)
      seed[69] = UInt8(truncatingIfNeeded: lv >> 8)
      seed[70] = UInt8(truncatingIfNeeded: lv >> 16)
      seed[71] = UInt8(truncatingIfNeeded: lv >> 24)
      for idx in 0...1 {
        let iv = UInt32(idx).littleEndian
        seed[64] = UInt8(truncatingIfNeeded: iv)
        seed[65] = UInt8(truncatingIfNeeded: iv >> 8)
        seed[66] = UInt8(truncatingIfNeeded: iv >> 16)
        seed[67] = UInt8(truncatingIfNeeded: iv >> 24)
        var blockBytes = hPrime(seed, 1024)
        let off = (lane * laneLen + idx) * blockWords
        blockBytes.withUnsafeBytes { bPtr in
          let base = bPtr.baseAddress!
          for i in 0..<blockWords { memPtr[off + i] = loadLE64(base, i * 8) }
        }
        zeroBytes(&blockBytes)
      }
    }

    for pass in 0..<passes {
      for slice in 0..<syncPoints {
        let dataIndependent = (pass == 0 && slice < 2)
        for lane in 0..<parallelism {
          let startIdx = (pass == 0 && slice == 0) ? 2 : 0
          if dataIndependent {
            memset(inputPtr, 0, blockWords * 8)
            inputPtr[0] = UInt64(pass)
            inputPtr[1] = UInt64(lane)
            inputPtr[2] = UInt64(slice)
            inputPtr[3] = UInt64(memoryBlocks)
            inputPtr[4] = UInt64(passes)
            inputPtr[5] = UInt64(typeArgon2id)
          }
          for idx in startIdx..<segmentLen {
            let curPos = slice * segmentLen + idx
            let prevPos = (curPos == 0) ? (laneLen - 1) : (curPos - 1)
            let curOff = (lane * laneLen + curPos) * blockWords
            let prevOff = (lane * laneLen + prevPos) * blockWords

            let pseudoRand: UInt64
            if dataIndependent {
              let addrIdx = idx % blockWords
              if addrIdx == 0 || (pass == 0 && slice == 0 && idx == 2) {
                if pass == 0 && slice == 0 && idx == 2 {
                  inputPtr[6] = 1
                } else {
                  inputPtr[6] &+= 1
                }
                compressAddressBlock(inputPtr, addrPtr, rPtr, zPtr, tmpPtr)
              }
              pseudoRand = addrPtr[addrIdx]
            } else {
              pseudoRand = memPtr[prevOff]
            }

            let j1 = pseudoRand & 0xFFFFFFFF
            let j2 = pseudoRand >> 32
            var refLane = Int(j2 % UInt64(parallelism))
            if pass == 0 && slice == 0 { refLane = lane }
            let refPos = indexAlpha(pass: pass, slice: slice, index: idx, segmentLen: segmentLen, laneLen: laneLen, j1: j1, sameLane: refLane == lane)
            let refOff = (refLane * laneLen + refPos) * blockWords

            compressBlock(memPtr, prevOff, refOff, rPtr, zPtr)
            if pass == 0 {
              memcpy(memPtr.advanced(by: curOff), zPtr, blockWords * 8)
            } else {
              for i in 0..<blockWords { memPtr[curOff + i] ^= zPtr[i] }
            }
          }
        }
      }
    }

    var cBlock = [UInt64](repeating: 0, count: blockWords)
    var cBytes = [UInt8](repeating: 0, count: 1024)
    defer { zeroWords(&cBlock); zeroBytes(&cBytes) }
    for lane in 0..<parallelism {
      let lastOff = (lane * laneLen + laneLen - 1) * blockWords
      for i in 0..<blockWords { cBlock[i] ^= memPtr[lastOff + i] }
    }
    cBytes.withUnsafeMutableBytes { cPtr in
      let base = cPtr.baseAddress!
      for i in 0..<blockWords { storeLE64(base, i * 8, cBlock[i]) }
    }
    var out = hPrime(cBytes, dkLen)
    defer { zeroBytes(&out) }
    return Data(out)
  }
}
