package expo.modules.gdothardwarekeys

import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class EcEncodingTest {
  @Test
  fun derToRaw_roundTripsAgainstJcaP1363() {
    // JCA on the JVM signs DER; converting to r||s must verify as P1363 again.
    val g = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
    repeat(200) {
      val kp = g.generateKeyPair()
      val msg = ByteArray(40) { i -> (i * it).toByte() }
      val der = Signature.getInstance("SHA256withECDSA").run { initSign(kp.private); update(msg); sign() }
      val raw = EcEncoding.derToRaw(der)
      assertEquals(64, raw.size)
      val r = BigInteger(1, raw.copyOfRange(0, 32))
      val s = BigInteger(1, raw.copyOfRange(32, 64))
      // Re-encode as DER and verify.
      fun int(v: BigInteger): ByteArray { val b = v.toByteArray(); return byteArrayOf(0x02, b.size.toByte()) + b }
      val body = int(r) + int(s)
      val again = byteArrayOf(0x30, body.size.toByte()) + body
      val ok = Signature.getInstance("SHA256withECDSA").run { initVerify(kp.public); update(msg); verify(again) }
      assertTrue(ok)
    }
  }

  @Test
  fun derToRaw_padsShortIntegers() {
    val der = byteArrayOf(0x30, 0x06, 0x02, 0x01, 0x05, 0x02, 0x01, 0x07)
    val raw = EcEncoding.derToRaw(der)
    assertEquals(5, raw[31].toInt())
    assertEquals(7, raw[63].toInt())
    assertTrue(raw.copyOfRange(0, 31).all { it == 0.toByte() })
  }

  @Test(expected = IllegalArgumentException::class)
  fun derToRaw_rejectsTrailingBytes() {
    EcEncoding.derToRaw(byteArrayOf(0x30, 0x06, 0x02, 0x01, 0x05, 0x02, 0x01, 0x07, 0x00))
  }

  @Test(expected = IllegalArgumentException::class)
  fun derToRaw_rejectsTruncated() {
    EcEncoding.derToRaw(byteArrayOf(0x30, 0x06, 0x02, 0x01, 0x05, 0x02))
  }

  @Test
  fun uncompressed_isAlways65Bytes() {
    val g = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
    repeat(100) {
      val p = g.generateKeyPair().public as ECPublicKey
      val u = EcEncoding.uncompressed(p.w.affineX, p.w.affineY)
      assertEquals(65, u.size)
      assertEquals(0x04, u[0].toInt())
      assertArrayEquals(EcEncoding.fixed(p.w.affineX, 32), u.copyOfRange(1, 33))
    }
    assertArrayEquals(ByteArray(31) + byteArrayOf(1), EcEncoding.fixed(BigInteger.ONE, 32))
  }
}
