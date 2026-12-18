package expo.modules.gdotmesh

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

class MeshFramingTest {
  @Test
  fun lengthPrefixedRoundTrip() {
    val out = ByteArrayOutputStream()
    val p1 = "hello-mesh-packet".toByteArray()
    val p2 = ByteArray(1024) { (it * 31).toByte() }

    MeshFraming.writeLengthPrefixed(out, p1)
    MeshFraming.writeLengthPrefixed(out, p2)

    val input = ByteArrayInputStream(out.toByteArray())
    assertArrayEquals(p1, MeshFraming.readLengthPrefixed(input))
    assertArrayEquals(p2, MeshFraming.readLengthPrefixed(input))
    assertNull(MeshFraming.readLengthPrefixed(input))
  }

  @Test
  fun bleFragmentAndReassembleRoundTrip() {
    val payload = ByteArray(2500) { (it * 17 + 3).toByte() }
    val frames = MeshFraming.fragmentBlePacket(payload, mtu = 185)
    assert(frames.size > 10)

    val reassembler = BleFrameReassembler()
    var result: ByteArray? = null
    // Deliver out of order to verify index-based reassembly.
    for (frame in frames.reversed()) {
      result = reassembler.pushFrame(frame)
    }
    assertArrayEquals(payload, result)
  }

  @Test
  fun bleReassemblerRejectsCorruptedCrc() {
    val payload = ByteArray(300) { it.toByte() }
    val frames = MeshFraming.fragmentBlePacket(payload, mtu = 185)
    val corrupted = frames[0].copyOf()
    corrupted[MeshFraming.BLE_FRAME_HEADER_BYTES] =
      (corrupted[MeshFraming.BLE_FRAME_HEADER_BYTES].toInt() xor 0xFF).toByte()

    val reassembler = BleFrameReassembler()
    try {
      reassembler.pushFrame(corrupted)
      fail("Expected CRC-32 mismatch to throw")
    } catch (e: IllegalArgumentException) {
      assertEquals("BLE frame CRC-32 mismatch", e.message)
    }
  }
}
