import ExpoModulesCore
import Foundation

public final class GdotPirModule: Module {
  public func definition() -> ModuleDefinition {
    Name("GdotPir")
    Function("encryptSlot") { (keyB64: String, slotIndex: UInt32, online: Bool, unixS: Double) -> String in
      guard let keyData = Data(base64Encoded: keyB64), keyData.count == 32 else { throw NSError(domain: "GdotPir", code: -1) }
      var out = Data(count: 32)
      let rc: Int32 = keyData.withUnsafeBytes { keyPtr in
        out.withUnsafeMutableBytes { outPtr in
          gdot_pir_encrypt_slot(keyPtr.bindMemory(to: UInt8.self).baseAddress, slotIndex, online ? 1 : 0, UInt64(unixS), outPtr.bindMemory(to: UInt8.self).baseAddress, 32)
        }
      }
      guard rc == 0 else { throw NSError(domain: "GdotPir", code: Int(rc)) }
      return out.base64EncodedString()
    }
    Function("decryptSlot") { (keyB64: String, slotIndex: UInt32, slotB64: String) -> [String: Any] in
      guard let keyData = Data(base64Encoded: keyB64), keyData.count == 32, let slotData = Data(base64Encoded: slotB64), slotData.count == 32 else { throw NSError(domain: "GdotPir", code: -1) }
      var online: UInt8 = 0; var bucket: UInt64 = 0
      let rc: Int32 = keyData.withUnsafeBytes { keyPtr in
        slotData.withUnsafeBytes { slotPtr in
          gdot_pir_decrypt_slot(keyPtr.bindMemory(to: UInt8.self).baseAddress, slotIndex, slotPtr.bindMemory(to: UInt8.self).baseAddress, 32, &online, &bucket)
        }
      }
      guard rc == 0 else { throw NSError(domain: "GdotPir", code: Int(rc)) }
      return ["online": online != 0, "lastActiveBucketUnixS": Double(bucket)]
    }
    AsyncFunction("createSessionAsync") { (wSeedB64: String) -> [String: Any] in
      guard let seed = Data(base64Encoded: wSeedB64), seed.count == 32 else { throw NSError(domain: "GdotPir", code: -1) }
      var sess: OpaquePointer?; var ybPtr: UnsafeMutablePointer<UInt8>?; var ybLen = 0
      let rc: Int32 = seed.withUnsafeBytes { seedPtr in
        gdot_pir_session_create(seedPtr.bindMemory(to: UInt8.self).baseAddress, 32, &sess, &ybPtr, &ybLen)
      }
      guard rc == 0, let s = sess, let p = ybPtr else { throw NSError(domain: "GdotPir", code: Int(rc)) }
      let data = Data(bytes: p, count: ybLen)
      gdot_pir_buffer_free(p, ybLen)
      return ["sessionHandle": Double(UInt(bitPattern: s)), "yBodyBase64": data.base64EncodedString()]
    }
    Function("buildRegisteredQuery") { (handle: Double, numSlots: Double, slotIndex: Double) -> String in
      guard let sess = OpaquePointer(bitPattern: UInt(handle)) else { throw NSError(domain: "GdotPir", code: -1) }
      var qPtr: UnsafeMutablePointer<UInt8>?; var qLen = 0
      let rc = gdot_pir_session_build_registered_query(sess, UInt64(numSlots), UInt64(slotIndex), &qPtr, &qLen)
      guard rc == 0, let p = qPtr else { throw NSError(domain: "GdotPir", code: Int(rc)) }
      let data = Data(bytes: p, count: qLen)
      gdot_pir_buffer_free(p, qLen)
      return data.base64EncodedString()
    }
    Function("buildStatelessQuery") { (handle: Double, numSlots: Double, slotIndex: Double) -> String in
      guard let sess = OpaquePointer(bitPattern: UInt(handle)) else { throw NSError(domain: "GdotPir", code: -1) }
      var qPtr: UnsafeMutablePointer<UInt8>?; var qLen = 0
      let rc = gdot_pir_session_build_stateless_query(sess, UInt64(numSlots), UInt64(slotIndex), &qPtr, &qLen)
      guard rc == 0, let p = qPtr else { throw NSError(domain: "GdotPir", code: Int(rc)) }
      let data = Data(bytes: p, count: qLen)
      gdot_pir_buffer_free(p, qLen)
      return data.base64EncodedString()
    }
    Function("extractSlot") { (handle: Double, respB64: String) -> String in
      guard let respData = Data(base64Encoded: respB64), let sess = OpaquePointer(bitPattern: UInt(handle)) else { throw NSError(domain: "GdotPir", code: -1) }
      var out = Data(count: 32)
      let rc: Int32 = respData.withUnsafeBytes { respPtr in
        out.withUnsafeMutableBytes { outPtr in
          gdot_pir_session_extract_slot(sess, respPtr.bindMemory(to: UInt8.self).baseAddress, respData.count, outPtr.bindMemory(to: UInt8.self).baseAddress, 32)
        }
      }
      guard rc == 0 else { throw NSError(domain: "GdotPir", code: Int(rc)) }
      return out.base64EncodedString()
    }
    Function("freeSession") { (handle: Double) in if let sess = OpaquePointer(bitPattern: UInt(handle)) { gdot_pir_session_free(sess) } }
  }
}
