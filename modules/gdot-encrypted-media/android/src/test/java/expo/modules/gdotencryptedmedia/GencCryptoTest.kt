package expo.modules.gdotencryptedmedia

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets

/**
 * Vectors mirror lib/crypto/media-aead.ts (A256GCM-CHUNKED-V1).
 * Ciphertext produced with the same AAD / nonce construction.
 */
class GencCryptoTest {
  @Test
  fun plainChunkLength_lastChunkShorter() {
    assertEquals(2048, GencCrypto.plainChunkLength(5000, 2048, 0, 3))
    assertEquals(2048, GencCrypto.plainChunkLength(5000, 2048, 1, 3))
    assertEquals(904, GencCrypto.plainChunkLength(5000, 2048, 2, 3))
  }

  @Test
  fun chunkRangeForPlainBytes_crossesBoundary() {
    val range = GencCrypto.chunkRangeForPlainBytes(2990, 20, 3000, 4, 10000)
    assertEquals(0, range.first)
    assertEquals(1, range.last)
  }

  @Test
  fun decryptChunk_decryptsRealJsVectors() {

    val vectors = loadJsVectors()
    assertTrue(vectors.size >= 4)
    for (v in vectors) {
      val out = GencCrypto.decryptChunk(
        v.key, v.noncePrefix, v.attachmentId, v.chunkIndex, v.chunkCount, v.plaintextSize, v.ciphertext,
      )
      assertArrayEquals("vector " + v.attachmentId + "#" + v.chunkIndex, v.plaintext, out)
      assertArrayEquals(
        "nonce " + v.attachmentId + "#" + v.chunkIndex,
        v.nonce,
        GencCrypto.chunkNonce(v.noncePrefix, v.chunkIndex, v.attachmentId),
      )
    }
  }

  @Test
  fun decryptChunk_failsClosedOnTamper() {
    val v = loadJsVectors().first()
    val ct = v.ciphertext.copyOf()
    ct[0] = (ct[0].toInt() xor 0xff).toByte()
    var failed = false
    try {
      GencCrypto.decryptChunk(v.key, v.noncePrefix, v.attachmentId, v.chunkIndex, v.chunkCount, v.plaintextSize, ct)
    } catch (e: GencAuthException) {
      failed = true
    }
    assertTrue(failed)
  }

  @Test
  fun fixedSlotOffsets_deterministic() {
    val plainSize = 5000L
    val chunkSize = 2048
    val chunkCount = 3
    var expected = 0L
    for (i in 0 until chunkCount) {
      assertEquals(expected, GencCrypto.cipherChunkOffset(plainSize, chunkSize, chunkCount, i))
      expected += GencCrypto.cipherChunkByteLength(plainSize, chunkSize, chunkCount, i).toLong()
    }
  }

  private data class Vector(
    val attachmentId: String,
    val chunkIndex: Int,
    val chunkCount: Int,
    val plaintextSize: Long,
    val key: ByteArray,
    val noncePrefix: ByteArray,
    val nonce: ByteArray,
    val plaintext: ByteArray,
    val ciphertext: ByteArray,
  )

  private fun hex(s: String): ByteArray =
    ByteArray(s.length / 2) { i -> s.substring(i * 2, i * 2 + 2).toInt(16).toByte() }

  /** Shared fixture written by the real JS encryptChunk (lib/crypto/media-aead.ts). */
  private fun loadJsVectors(): List<Vector> {
    val candidates = listOf(
      File("lib/crypto/fixtures/media-nonce-v2-vectors.json"),
      File("../../../lib/crypto/fixtures/media-nonce-v2-vectors.json"),
      File("../../../../lib/crypto/fixtures/media-nonce-v2-vectors.json"),
    )
    val file = candidates.firstOrNull { it.isFile }
      ?: throw AssertionError("JS vector fixture not found from " + File(".").absolutePath)
    // Minimal reader for this flat fixture (no org.json dependency in plain JVM unit tests).
    val text = file.readText(StandardCharsets.UTF_8)
    val objects = Regex("\\{[^{}]*\\}").findAll(text).map { it.value }.toList()
    val quote = "\""
    fun str(obj: String, key: String): String =
      Regex(quote + key + quote + "\\s*:\\s*" + quote + "([^" + quote + "]*)" + quote).find(obj)?.groupValues?.get(1)
        ?: throw AssertionError("missing " + key)
    fun num(obj: String, key: String): Long =
      Regex(quote + key + quote + "\\s*:\\s*(\\d+)").find(obj)?.groupValues?.get(1)?.toLong()
        ?: throw AssertionError("missing " + key)
    return objects.filter { it.contains(quote + "ciphertextHex" + quote) }.map { o ->
      Vector(
        attachmentId = str(o, "attachmentId"),
        chunkIndex = num(o, "chunkIndex").toInt(),
        chunkCount = num(o, "chunkCount").toInt(),
        plaintextSize = num(o, "plaintextSize"),
        key = hex(str(o, "keyHex")),
        noncePrefix = hex(str(o, "noncePrefixHex")),
        nonce = hex(str(o, "nonceHex")),
        plaintext = hex(str(o, "plaintextHex")),
        ciphertext = hex(str(o, "ciphertextHex")),
      )
    }
  }
}
