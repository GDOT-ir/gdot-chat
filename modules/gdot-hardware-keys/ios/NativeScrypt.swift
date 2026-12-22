import CryptoKit
import Darwin
import Foundation

/// Pure Swift RFC 7914 scrypt (for legacy scrypt LocalKeyEnvelope unlock compatibility).
/// Zero external dependencies; zeroes all working buffers with memset_s before returning.
public enum NativeScrypt {
  @inline(__always)
  private static func rotl32(_ x: UInt32, _ n: UInt32) -> UInt32 {
    (x << n) | (x >> (32 - n))
  }

  @inline(__always)
  private static func loadLE32(_ buf: UnsafeRawPointer, _ off: Int) -> UInt32 {
    var v: UInt32 = 0
    memcpy(&v, buf.advanced(by: off), 4)
    return UInt32(littleEndian: v)
  }

  @inline(__always)
  private static func storeLE32(_ buf: UnsafeMutableRawPointer, _ off: Int, _ val: UInt32) {
    var v = val.littleEndian
    memcpy(buf.advanced(by: off), &v, 4)
  }

  private static func pbkdf2Sha256Single(password: Data, salt: [UInt8], dkLen: Int) -> [UInt8] {
    let key = SymmetricKey(data: password)
    var out = [UInt8]()
    out.reserveCapacity(dkLen)
    var counter: UInt32 = 1
    while out.count < dkLen {
      var hmac = HMAC<SHA256>.init(key: key)
      hmac.update(data: salt)
      let be = counter.bigEndian
      withUnsafeBytes(of: be) { hmac.update(data: $0) }
      let digest = hmac.finalize()
      let need = min(32, dkLen - out.count)
      digest.withUnsafeBytes { ptr in
        out.append(contentsOf: ptr.prefix(need))
      }
      counter &+= 1
    }
    return out
  }

  @inline(__always)
  private static func salsa208(_ x: UnsafeMutablePointer<UInt32>) {
    var x0 = x[0], x1 = x[1], x2 = x[2], x3 = x[3]
    var x4 = x[4], x5 = x[5], x6 = x[6], x7 = x[7]
    var x8 = x[8], x9 = x[9], x10 = x[10], x11 = x[11]
    var x12 = x[12], x13 = x[13], x14 = x[14], x15 = x[15]
    for _ in 0..<4 {
      x4 ^= rotl32(x0 &+ x12, 7);   x8 ^= rotl32(x4 &+ x0, 9)
      x12 ^= rotl32(x8 &+ x4, 13);  x0 ^= rotl32(x12 &+ x8, 18)
      x9 ^= rotl32(x5 &+ x1, 7);    x13 ^= rotl32(x9 &+ x5, 9)
      x1 ^= rotl32(x13 &+ x9, 13);  x5 ^= rotl32(x1 &+ x13, 18)
      x14 ^= rotl32(x10 &+ x6, 7);  x2 ^= rotl32(x14 &+ x10, 9)
      x6 ^= rotl32(x2 &+ x14, 13);  x10 ^= rotl32(x6 &+ x2, 18)
      x3 ^= rotl32(x15 &+ x11, 7);  x7 ^= rotl32(x3 &+ x15, 9)
      x11 ^= rotl32(x7 &+ x3, 13);  x15 ^= rotl32(x11 &+ x7, 18)

      x1 ^= rotl32(x0 &+ x3, 7);    x2 ^= rotl32(x1 &+ x0, 9)
      x3 ^= rotl32(x2 &+ x1, 13);   x0 ^= rotl32(x3 &+ x2, 18)
      x6 ^= rotl32(x5 &+ x4, 7);    x7 ^= rotl32(x6 &+ x5, 9)
      x4 ^= rotl32(x7 &+ x6, 13);   x5 ^= rotl32(x4 &+ x7, 18)
      x11 ^= rotl32(x10 &+ x9, 7);  x8 ^= rotl32(x11 &+ x10, 9)
      x9 ^= rotl32(x8 &+ x11, 13);  x10 ^= rotl32(x9 &+ x8, 18)
      x12 ^= rotl32(x15 &+ x14, 7); x13 ^= rotl32(x12 &+ x15, 9)
      x14 ^= rotl32(x13 &+ x12, 13); x15 ^= rotl32(x14 &+ x13, 18)
    }
    x[0] &+= x0; x[1] &+= x1; x[2] &+= x2; x[3] &+= x3
    x[4] &+= x4; x[5] &+= x5; x[6] &+= x6; x[7] &+= x7
    x[8] &+= x8; x[9] &+= x9; x[10] &+= x10; x[11] &+= x11
    x[12] &+= x12; x[13] &+= x13; x[14] &+= x14; x[15] &+= x15
  }

  @inline(__always)
  private static func blockMix(
    _ src: UnsafeMutablePointer<UInt32>,
    _ dst: UnsafeMutablePointer<UInt32>,
    _ r: Int,
    _ x: UnsafeMutablePointer<UInt32>
  ) {
    let blockWords = 32 * r
    memcpy(x, src.advanced(by: blockWords - 16), 16 * 4)
    var evenPos = 0
    var oddPos = 16 * r
    for i in 0..<(2 * r) {
      let s = i * 16
      for j in 0..<16 { x[j] ^= src[s + j] }
      salsa208(x)
      if (i & 1) == 0 {
        memcpy(dst.advanced(by: evenPos), x, 16 * 4)
        evenPos += 16
      } else {
        memcpy(dst.advanced(by: oddPos), x, 16 * 4)
        oddPos += 16
      }
    }
  }

  public static func derive(password: Data, salt: Data, n: Int, r: Int, p: Int, dkLen: Int) -> Data {
    precondition(n > 1 && (n & (n - 1)) == 0 && r >= 1 && p >= 1 && dkLen >= 1, "Invalid scrypt params")
    let blockBytes = 128 * r
    let blockWords = 32 * r
    var b = pbkdf2Sha256Single(password: password, salt: Array(salt), dkLen: p * blockBytes)
    let vPtr = UnsafeMutablePointer<UInt32>.allocate(capacity: n * blockWords)
    let xPtr = UnsafeMutablePointer<UInt32>.allocate(capacity: blockWords)
    let yPtr = UnsafeMutablePointer<UInt32>.allocate(capacity: blockWords)
    let tPtr = UnsafeMutablePointer<UInt32>.allocate(capacity: 16)
    defer {
      memset_s(vPtr, n * blockWords * 4, 0, n * blockWords * 4)
      memset_s(xPtr, blockWords * 4, 0, blockWords * 4)
      memset_s(yPtr, blockWords * 4, 0, blockWords * 4)
      memset_s(tPtr, 16 * 4, 0, 16 * 4)
      vPtr.deallocate(); xPtr.deallocate(); yPtr.deallocate(); tPtr.deallocate()
      if !b.isEmpty {
        b.withUnsafeMutableBytes { ptr in
          if let base = ptr.baseAddress { memset_s(base, ptr.count, 0, ptr.count) }
        }
      }
    }

    let mask = UInt32(n - 1)
    for lane in 0..<p {
      let bOff = lane * blockBytes
      b.withUnsafeBytes { bPtr in
        let base = bPtr.baseAddress!
        for i in 0..<blockWords { xPtr[i] = loadLE32(base, bOff + i * 4) }
      }
      for i in 0..<n {
        memcpy(vPtr.advanced(by: i * blockWords), xPtr, blockWords * 4)
        blockMix(xPtr, yPtr, r, tPtr)
        memcpy(xPtr, yPtr, blockWords * 4)
      }
      for _ in 0..<n {
        let j = Int(xPtr[(2 * r - 1) * 16] & mask)
        let vOff = j * blockWords
        for k in 0..<blockWords { xPtr[k] ^= vPtr[vOff + k] }
        blockMix(xPtr, yPtr, r, tPtr)
        memcpy(xPtr, yPtr, blockWords * 4)
      }
      b.withUnsafeMutableBytes { bPtr in
        let base = bPtr.baseAddress!
        for i in 0..<blockWords { storeLE32(base, bOff + i * 4, xPtr[i]) }
      }
    }

    var out = pbkdf2Sha256Single(password: password, salt: b, dkLen: dkLen)
    defer {
      if !out.isEmpty {
        out.withUnsafeMutableBytes { ptr in
          if let base = ptr.baseAddress { memset_s(base, ptr.count, 0, ptr.count) }
        }
      }
    }
    return Data(out)
  }
}
