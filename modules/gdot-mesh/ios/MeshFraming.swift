import Foundation
import Security

/**
 * Shared binary framing utilities matching Android's MeshFraming.kt byte-for-byte:
 * 1. 4-byte big-endian length-prefixed framing for TCP (LAN/Hotspot) and
 *    MultipeerConnectivity streams.
 * 2. BLE GATT MTU fragmentation & reassembly with IEEE 802.3 CRC-32 matching
 *    Android BleMeshTransport.kt and lib/mesh/mesh-envelope.ts.
 */
enum MeshFraming {
  /// 4 MiB per individual packet (media streams in 64 KiB chunks with no total file size limit).
  static let maxFrameBytes: Int = 4 * 1024 * 1024
  static let bleFrameHeaderBytes: Int = 10
  static let bleFrameCrcBytes: Int = 4
  static let defaultBleMtu: Int = 185

  private static let crc32Table: [UInt32] = {
    (0..<256).map { i -> UInt32 in
      var c = UInt32(i)
      for _ in 0..<8 {
        c = (c & 1) != 0 ? (0xEDB88320 ^ (c >> 1)) : (c >> 1)
      }
      return c
    }
  }()

  static func crc32(_ data: Data) -> UInt32 {
    var crc: UInt32 = 0xFFFFFFFF
    data.withUnsafeBytes { rawBuf in
      for byte in rawBuf {
        let idx = Int((crc ^ UInt32(byte)) & 0xFF)
        crc = crc32Table[idx] ^ (crc >> 8)
      }
    }
    return crc ^ 0xFFFFFFFF
  }

  static func encodeLengthPrefixed(_ payload: Data) -> Data? {
    guard payload.count <= maxFrameBytes else { return nil }
    var lenBE = UInt32(payload.count).bigEndian
    var out = Data(bytes: &lenBE, count: 4)
    out.append(payload)
    return out
  }

  /// Extracts all complete 4-byte big-endian length-prefixed frames from a rolling buffer.
  /// Returns nil on framing violation (length > maxFrameBytes).
  static func decodeLengthPrefixed(from buffer: inout Data) -> [Data]? {
    var frames: [Data] = []
    while buffer.count >= 4 {
      let len = buffer.withUnsafeBytes { ptr -> UInt32 in
        var v: UInt32 = 0
        memcpy(&v, ptr.baseAddress!, 4)
        return UInt32(bigEndian: v)
      }
      let frameLen = Int(len)
      if frameLen < 0 || frameLen > maxFrameBytes {
        buffer.removeAll()
        return nil
      }
      if buffer.count < 4 + frameLen {
        break
      }
      let start = buffer.startIndex
      let payload = Data(buffer[(start + 4)..<(start + 4 + frameLen)])
      buffer.removeSubrange(start..<(start + 4 + frameLen))
      frames.append(payload)
    }
    return frames
  }

  static func randomPacketId() -> Data {
    var bytes = [UInt8](repeating: 0, count: 4)
    _ = SecRandomCopyBytes(kSecRandomDefault, 4, &bytes)
    return Data(bytes)
  }

  static func fragmentBlePacket(
    _ packet: Data,
    mtu: Int = defaultBleMtu,
    packetId: Data? = nil
  ) -> [Data] {
    let pid = (packetId != nil && packetId!.count == 4) ? packetId! : randomPacketId()
    let attPayloadLimit = max(20, mtu - 3)
    let maxChunkData = max(1, attPayloadLimit - bleFrameHeaderBytes - bleFrameCrcBytes)
    let totalChunks = max(1, (packet.count + maxChunkData - 1) / maxChunkData)
    guard totalChunks <= 0xFFFF else { return [] }

    var frames: [Data] = []
    frames.reserveCapacity(totalChunks)

    for i in 0..<totalChunks {
      let start = i * maxChunkData
      let end = min(packet.count, start + maxChunkData)
      let sliceLen = end - start

      var frame = Data(capacity: bleFrameHeaderBytes + sliceLen + bleFrameCrcBytes)
      frame.append(pid)

      var idxBE = UInt16(i).bigEndian
      var totalBE = UInt16(totalChunks).bigEndian
      var lenBE = UInt16(sliceLen).bigEndian
      frame.append(Data(bytes: &idxBE, count: 2))
      frame.append(Data(bytes: &totalBE, count: 2))
      frame.append(Data(bytes: &lenBE, count: 2))

      if sliceLen > 0 {
        let s = packet.index(packet.startIndex, offsetBy: start)
        let e = packet.index(packet.startIndex, offsetBy: end)
        frame.append(packet[s..<e])
      }

      var checksumBE = crc32(frame).bigEndian
      frame.append(Data(bytes: &checksumBE, count: 4))
      frames.append(frame)
    }
    return frames
  }
}

final class BleFrameReassembler {
  private struct Pending {
    let totalChunks: Int
    var chunks: [Int: Data] = [:]
    var updatedAt: TimeInterval
  }

  private let lock = NSLock()
  private let maxPending: Int
  private let timeoutSeconds: TimeInterval
  private var pending: [String: Pending] = [:]

  init(maxPending: Int = 64, timeoutSeconds: TimeInterval = 60.0) {
    self.maxPending = maxPending
    self.timeoutSeconds = timeoutSeconds
  }

  func pushFrame(_ frame: Data, now: TimeInterval = Date().timeIntervalSince1970) -> Data? {
    lock.lock()
    defer { lock.unlock() }

    pruneExpired(now: now)

    let minSize = MeshFraming.bleFrameHeaderBytes + MeshFraming.bleFrameCrcBytes
    guard frame.count >= minSize else { return nil }

    let bytes = [UInt8](frame)
    let idHex = String(format: "%02x%02x%02x%02x", bytes[0], bytes[1], bytes[2], bytes[3])
    let chunkIndex = (Int(bytes[4]) << 8) | Int(bytes[5])
    let totalChunks = (Int(bytes[6]) << 8) | Int(bytes[7])
    let payloadLen = (Int(bytes[8]) << 8) | Int(bytes[9])

    let expectedLen = MeshFraming.bleFrameHeaderBytes + payloadLen + MeshFraming.bleFrameCrcBytes
    guard frame.count == expectedLen, totalChunks >= 1, chunkIndex < totalChunks else {
      return nil
    }

    let crcOffset = MeshFraming.bleFrameHeaderBytes + payloadLen
    let expectedCrc =
      (UInt32(bytes[crcOffset]) << 24) |
      (UInt32(bytes[crcOffset + 1]) << 16) |
      (UInt32(bytes[crcOffset + 2]) << 8) |
      UInt32(bytes[crcOffset + 3])

    let headerAndBody = frame.prefix(crcOffset)
    let actualCrc = MeshFraming.crc32(headerAndBody)
    guard expectedCrc == actualCrc else { return nil }

    var entry: Pending
    if let existing = pending[idHex] {
      guard existing.totalChunks == totalChunks else { return nil }
      entry = existing
    } else {
      if pending.count >= maxPending, let firstKey = pending.keys.first {
        pending.removeValue(forKey: firstKey)
      }
      entry = Pending(totalChunks: totalChunks, updatedAt: now)
    }

    entry.updatedAt = now
    let bodyStart = frame.index(frame.startIndex, offsetBy: MeshFraming.bleFrameHeaderBytes)
    let bodyEnd = frame.index(bodyStart, offsetBy: payloadLen)
    entry.chunks[chunkIndex] = Data(frame[bodyStart..<bodyEnd])
    pending[idHex] = entry

    guard entry.chunks.count == entry.totalChunks else { return nil }

    var out = Data()
    for i in 0..<entry.totalChunks {
      guard let part = entry.chunks[i] else { return nil }
      out.append(part)
    }
    pending.removeValue(forKey: idHex)
    return out
  }

  func reset() {
    lock.lock()
    pending.removeAll()
    lock.unlock()
  }

  private func pruneExpired(now: TimeInterval) {
    pending = pending.filter { now - $0.value.updatedAt <= timeoutSeconds }
  }
}
