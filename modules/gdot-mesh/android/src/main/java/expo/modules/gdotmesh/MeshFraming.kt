package expo.modules.gdotmesh

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.CRC32

/**
 * Shared binary framing utilities:
 * 1. 4-byte big-endian length-prefixed framing for TCP (LAN/Hotspot, Wi-Fi Direct)
 *    and Classic Bluetooth RFCOMM streams.
 * 2. BLE GATT MTU fragmentation & reassembly with IEEE CRC-32 matching lib/mesh/mesh-envelope.ts.
 */
object MeshFraming {
  const val MAX_FRAME_BYTES: Int = 4 * 1024 * 1024 // 4 MiB per individual packet (media streams in 64 KiB chunks)
  const val BLE_FRAME_HEADER_BYTES: Int = 10
  const val BLE_FRAME_CRC_BYTES: Int = 4
  const val DEFAULT_BLE_MTU: Int = 185

  private val random = SecureRandom()

  fun writeLengthPrefixed(out: OutputStream, payload: ByteArray) {
    require(payload.size <= MAX_FRAME_BYTES) {
      "Packet exceeds max frame size: ${payload.size}"
    }
    val dos = DataOutputStream(out)
    dos.writeInt(payload.size)
    dos.write(payload)
    dos.flush()
  }

  fun readLengthPrefixed(input: InputStream): ByteArray? {
    val dis = DataInputStream(input)
    val len = try {
      dis.readInt()
    } catch (_: EOFException) {
      return null
    }
    if (len < 0 || len > MAX_FRAME_BYTES) {
      throw IllegalArgumentException("Invalid framed packet length: $len")
    }
    val buf = ByteArray(len)
    dis.readFully(buf)
    return buf
  }

  fun crc32(data: ByteArray, offset: Int = 0, length: Int = data.size): Long {
    val crc = CRC32()
    crc.update(data, offset, length)
    return crc.value
  }

  fun fragmentBlePacket(
    packet: ByteArray,
    mtu: Int = DEFAULT_BLE_MTU,
    packetId: ByteArray = ByteArray(4).also { random.nextBytes(it) },
  ): List<ByteArray> {
    require(packetId.size == 4) { "packetId must be 4 bytes" }
    val attPayloadLimit = maxOf(20, mtu - 3)
    val maxChunkData = attPayloadLimit - BLE_FRAME_HEADER_BYTES - BLE_FRAME_CRC_BYTES
    require(maxChunkData >= 1) { "BLE MTU too small: $mtu" }

    val totalChunks = maxOf(1, (packet.size + maxChunkData - 1) / maxChunkData)
    require(totalChunks <= 0xFFFF) { "Packet too large for BLE framing" }

    val frames = ArrayList<ByteArray>(totalChunks)
    for (i in 0 until totalChunks) {
      val start = i * maxChunkData
      val end = minOf(packet.size, start + maxChunkData)
      val sliceLen = end - start
      val frame = ByteArray(BLE_FRAME_HEADER_BYTES + sliceLen + BLE_FRAME_CRC_BYTES)
      val bb = ByteBuffer.wrap(frame).order(ByteOrder.BIG_ENDIAN)
      bb.put(packetId)
      bb.putShort(i.toShort())
      bb.putShort(totalChunks.toShort())
      bb.putShort(sliceLen.toShort())
      if (sliceLen > 0) {
        System.arraycopy(packet, start, frame, BLE_FRAME_HEADER_BYTES, sliceLen)
      }
      val checksum = crc32(frame, 0, BLE_FRAME_HEADER_BYTES + sliceLen)
      bb.position(BLE_FRAME_HEADER_BYTES + sliceLen)
      bb.putInt(checksum.toInt())
      frames.add(frame)
    }
    return frames
  }
}

class BleFrameReassembler(
  private val maxPending: Int = 64,
  private val timeoutMs: Long = 60_000L,
) {
  private class Pending(
    val totalChunks: Int,
    val chunks: MutableMap<Int, ByteArray> = HashMap(),
    var updatedAtMs: Long,
  )

  private val pending = ConcurrentHashMap<String, Pending>()

  @Synchronized
  fun pushFrame(frame: ByteArray, nowMs: Long = System.currentTimeMillis()): ByteArray? {
    pruneExpired(nowMs)
    if (frame.size < MeshFraming.BLE_FRAME_HEADER_BYTES + MeshFraming.BLE_FRAME_CRC_BYTES) {
      throw IllegalArgumentException("BLE frame too short")
    }
    val bb = ByteBuffer.wrap(frame).order(ByteOrder.BIG_ENDIAN)
    val idHex = String.format("%02x%02x%02x%02x", frame[0], frame[1], frame[2], frame[3])
    bb.position(4)
    val chunkIndex = bb.short.toInt() and 0xFFFF
    val totalChunks = bb.short.toInt() and 0xFFFF
    val payloadLen = bb.short.toInt() and 0xFFFF

    val expectedLen = MeshFraming.BLE_FRAME_HEADER_BYTES + payloadLen + MeshFraming.BLE_FRAME_CRC_BYTES
    if (frame.size != expectedLen) {
      throw IllegalArgumentException("BLE frame length mismatch")
    }
    if (totalChunks < 1 || chunkIndex >= totalChunks) {
      throw IllegalArgumentException("Invalid BLE chunk index $chunkIndex/$totalChunks")
    }
    bb.position(MeshFraming.BLE_FRAME_HEADER_BYTES + payloadLen)
    val expectedCrc = bb.int.toLong() and 0xFFFFFFFFL
    val actualCrc = MeshFraming.crc32(frame, 0, MeshFraming.BLE_FRAME_HEADER_BYTES + payloadLen)
    if (expectedCrc != actualCrc) {
      throw IllegalArgumentException("BLE frame CRC-32 mismatch")
    }

    var entry = pending[idHex]
    if (entry == null) {
      if (pending.size >= maxPending) {
        val firstKey = pending.keys.firstOrNull()
        if (firstKey != null) pending.remove(firstKey)
      }
      entry = Pending(totalChunks = totalChunks, updatedAtMs = nowMs)
      pending[idHex] = entry
    } else if (entry.totalChunks != totalChunks) {
      throw IllegalArgumentException("BLE frame totalChunks mismatch")
    }

    entry.updatedAtMs = nowMs
    entry.chunks[chunkIndex] = frame.copyOfRange(
      MeshFraming.BLE_FRAME_HEADER_BYTES,
      MeshFraming.BLE_FRAME_HEADER_BYTES + payloadLen,
    )

    if (entry.chunks.size < entry.totalChunks) return null

    var totalLen = 0
    for (i in 0 until entry.totalChunks) {
      val part = entry.chunks[i] ?: return null
      totalLen += part.size
    }
    val out = ByteArray(totalLen)
    var offset = 0
    for (i in 0 until entry.totalChunks) {
      val part = entry.chunks[i]!!
      System.arraycopy(part, 0, out, offset, part.size)
      offset += part.size
    }
    pending.remove(idHex)
    return out
  }

  private fun pruneExpired(nowMs: Long) {
    val it = pending.entries.iterator()
    while (it.hasNext()) {
      val e = it.next()
      if (nowMs - e.value.updatedAtMs > timeoutMs) {
        it.remove()
      }
    }
  }
}
