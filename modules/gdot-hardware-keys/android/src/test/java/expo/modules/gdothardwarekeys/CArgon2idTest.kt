package expo.modules.gdothardwarekeys

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CArgon2idTest {
  private val pin = "12345678".toByteArray(Charsets.UTF_8)
  private val salt = ByteArray(16) { (it + 1).toByte() }

  private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it.toInt() and 0xFF) }

  @Test
  fun jniLoadedWhenRequested() {
    if (System.getProperty("gdot.requireJni") == "true") assertTrue(CArgon2id.isNativeLoaded)
  }

  @Test
  fun matchesRfc9106Vector() {
    val out = CArgon2id.derive(
      ByteArray(32) { 1 }, ByteArray(16) { 2 }, 32, 3, 4, 32,
      secret = ByteArray(8) { 3 }, associatedData = ByteArray(12) { 4 },
    )
    assertEquals("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659", hex(out))
  }

  @Test
  fun matchesKotlinForMultiLaneAndLongOutput() {
    assertArrayEquals(
      NativeArgon2id.derive(pin, salt, 1100, 2, 2, 100),
      CArgon2id.derive(pin, salt, 1100, 2, 2, 100),
    )
  }

  @Test
  fun matchesProductionVectors() {
    val vectors = mapOf(
      32768 to "6cd7bfc66724328e03d8dd61060d34c9473e96889cad9070666ff956266d560b",
      65536 to "ee67d88afb25ce546f2a0b39b9c508c6fdc7be85ef5b438627cf018e70e12b63",
    )
    for ((m, expected) in vectors) {
      val t0 = System.currentTimeMillis()
      val out = CArgon2id.derive(pin, salt, m, 3, 1, 32)
      println("TIME argon2id m=$m jni=${CArgon2id.isNativeLoaded}: ${System.currentTimeMillis() - t0}ms")
      assertEquals(expected, hex(out))
      if (CArgon2id.isNativeLoaded) assertArrayEquals(NativeArgon2id.derive(pin, salt, m, 3, 1, 32), out)
    }
  }

  @Test
  fun rejectsInvalidParams() {
    assertThrows(IllegalArgumentException::class.java) { CArgon2id.derive(pin, salt, 32, 0, 1, 32) }
    assertThrows(IllegalArgumentException::class.java) { CArgon2id.derive(pin, salt, 32, 1, 0, 32) }
  }

  @Test
  fun rawSqlCipherKeyWrapsAndZeroesInput() {
    val input = "ab".repeat(32).toByteArray(Charsets.US_ASCII)
    val wrapped = toSqlCipherRawKey(input)
    assertEquals("x'" + "ab".repeat(32) + "'", String(wrapped, Charsets.US_ASCII))
    assertTrue(input.all { it == 0.toByte() })
    assertThrows(IllegalArgumentException::class.java) { toSqlCipherRawKey(ByteArray(32)) }
  }
}
