import Foundation

/// Argon2id entry point for GdotNativeKeyVault, backed by the shared C implementation
/// (common/gdot_argon2id.c). Output is identical to the pure Swift NativeArgon2id.
enum CArgon2id {
  static func derive(
    password: Data,
    salt: Data,
    memoryKiB: Int,
    passes: Int,
    parallelism: Int,
    dkLen: Int,
    secret: Data = Data(),
    associatedData: Data = Data()
  ) -> Data {
    precondition(
      parallelism >= 1 && passes >= 1 && dkLen >= 4 && memoryKiB > 0
        && memoryKiB <= Int(UInt32.max) && passes <= Int(UInt32.max) && parallelism <= Int(UInt32.max),
      "Invalid Argon2id params"
    )
    var out = Data(count: dkLen)
    let rc: Int32 = password.withUnsafeBytes { pw in
      salt.withUnsafeBytes { s in
        secret.withUnsafeBytes { k in
          associatedData.withUnsafeBytes { ad in
            out.withUnsafeMutableBytes { o in
              gdot_argon2id(
                pw.bindMemory(to: UInt8.self).baseAddress, pw.count,
                s.bindMemory(to: UInt8.self).baseAddress, s.count,
                k.bindMemory(to: UInt8.self).baseAddress, k.count,
                ad.bindMemory(to: UInt8.self).baseAddress, ad.count,
                UInt32(memoryKiB), UInt32(passes), UInt32(parallelism),
                o.bindMemory(to: UInt8.self).baseAddress, o.count
              )
            }
          }
        }
      }
    }
    // Matches Swift allocation semantics: the vault has already validated every parameter.
    precondition(rc == 0, "Argon2id failed (\(rc))")
    return out
  }
}

/// Wraps 64 ASCII hex bytes as SQLCipher's raw-key literal x'<hex>' so SQLCipher uses the
/// already-random 256-bit key directly instead of running PBKDF2 over it.
func toSqlCipherRawKey(_ hex: Data) -> NSMutableData {
  precondition(hex.count == 64, "SQLCipher raw key must be 256 bits")
  let out = NSMutableData(length: 67)!
  let dst = out.mutableBytes.bindMemory(to: UInt8.self, capacity: 67)
  dst[0] = 0x78 // x
  dst[1] = 0x27 // '
  hex.copyBytes(to: dst + 2, count: 64)
  dst[66] = 0x27
  return out
}
