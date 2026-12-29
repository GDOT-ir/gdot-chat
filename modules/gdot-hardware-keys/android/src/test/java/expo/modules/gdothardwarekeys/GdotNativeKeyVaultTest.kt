package expo.modules.gdothardwarekeys

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GdotNativeKeyVaultTest {
  private class FakeWrapProvider(private val level: String = "STRONGBOX") : NativeWrapProvider {
    private val keys = mutableSetOf<String>()
    private val secret = ByteArray(32) { 0x55 }
    override fun bestAvailableLevel(): String = level
    override fun ensureWrapKeyWithSelfTest(alias: String): String { keys.add(alias); return level }
    override fun hasKey(alias: String): Boolean = keys.contains(alias)
    override fun wrap(alias: String, plaintext: ByteArray, aad: ByteArray): ByteArray {
      val nonce = NativeCryptoPrimitives.randomBytes(12)
      val ct = NativeCryptoPrimitives.aesGcmEncrypt(secret, nonce, plaintext, aad)
      return byteArrayOf(0x02) + nonce + ct
    }
    override fun unwrap(alias: String, innerBlob: ByteArray, aad: ByteArray): ByteArray {
      if (innerBlob.size <= 13 || innerBlob[0] != 0x02.toByte()) {
        throw HardwareKeyException("InvalidBlob", "bad blob")
      }
      val nonce = innerBlob.copyOfRange(1, 13)
      val ct = innerBlob.copyOfRange(13, innerBlob.size)
      return NativeCryptoPrimitives.aesGcmDecrypt(secret, nonce, ct, aad)
    }
  }

  private fun hexToBytes(hex: String): ByteArray {
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) {
      out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    }
    return out
  }

  private fun bytesToHex(bytes: ByteArray): String =
    bytes.joinToString("") { "%02x".format(it.toInt() and 0xFF) }

  private val pin = "12345678".toByteArray(Charsets.UTF_8)
  private val duressPin = "87654321".toByteArray(Charsets.UTF_8)
  private val newPin = "99887766".toByteArray(Charsets.UTF_8)
  private val pinSalt = ByteArray(16) { (it + 1).toByte() }
  private val kekSalt = ByteArray(16) { (0xA0 + it).toByte() }
  private val h = ByteArray(32) { (0x10 + it).toByte() }
  private val k = ByteArray(32) { (0x40 + it).toByte() }
  private val nonce = ByteArray(12) { (0x80 + it).toByte() }
  private val duressSalt = ByteArray(16) { (0xC0 + it).toByte() }
  private val profileId = "0123456789abcdef0123456789abcdef"

  @Test
  fun crossLanguageVectors_matchNobleByteForByte() {
    val a2Small = NativeArgon2id.derive(
      "password".toByteArray(), "somesalt".toByteArray(),
      memoryKiB = 32, passes = 3, parallelism = 4, dkLen = 32,
    )
    assertEquals("bb0cc80a3e671149526915418c6eefe761bb19d5d2d567a017703e0cea6ab05c", bytesToHex(a2Small))

    val t0 = System.currentTimeMillis()
    val a2Floor = NativeArgon2id.derive(pin, pinSalt, memoryKiB = 32768, passes = 3, parallelism = 1, dkLen = 32)
    val dtA2 = System.currentTimeMillis() - t0
    println("TIME jvm argon2id 32MiB t=3: ${dtA2}ms")
    assertEquals("6cd7bfc66724328e03d8dd61060d34c9473e96889cad9070666ff956266d560b", bytesToHex(a2Floor))

    val scSmall = NativeScrypt.derive(pin, pinSalt, n = 16, r = 8, p = 1, dkLen = 32)
    assertEquals("b3dfc35bc36a4c4dc45e30311c86614e71df383e342e83962ac0917ab5e3f248", bytesToHex(scSmall))

    val t1 = System.currentTimeMillis()
    val scFloor = NativeScrypt.derive(pin, pinSalt, n = 32768, r = 8, p = 1, dkLen = 32)
    println("TIME jvm scrypt N=32768 r=8 p=1: ${System.currentTimeMillis() - t1}ms")
    assertEquals("a203a234ed898d6425e556e7f993789cab5b80cbc2c77f5d5323155623aebf4e", bytesToHex(scFloor))

    val kek = GdotNativeKeyVault.deriveLocalKek(h, a2Floor, kekSalt)
    assertEquals("632765ed18cd349890c7f2ce1431270b64214eb76194e9f31db3b451ff322e07", bytesToHex(kek))

    val ctHex = "44373ab85c8b908af5680e2333fffc71ff970c1b6e494ec518d8455047b65daa88eb978a49b7ba371f076da36f658801"
    val aad = "gdot/local-key-env/v4:argon2id:m=32768:t=3:p=1".toByteArray(Charsets.UTF_8)
    val openedK = NativeCryptoPrimitives.aesGcmDecrypt(kek, nonce, hexToBytes(ctHex), aad)
    assertArrayEquals(k, openedK)

    val duressP = NativeArgon2id.derive(duressPin, pinSalt, memoryKiB = 32768, passes = 3, parallelism = 1, dkLen = 32)
    val tag = GdotNativeKeyVault.deriveDuressTag(h, duressP, duressSalt)
    assertEquals("32c25c5cb905619f4453dacc9a33c4cbd0b53446d93b69cf06cfe67ae280b80a", bytesToHex(tag))
  }

  @Test
  fun fullVaultLifecycle_matchesTsEnvelopeProfileKeyAndAuthTokens() {
    val provider = FakeWrapProvider()
    provider.ensureWrapKeyWithSelfTest(GdotNativeKeyVault.LOCAL_KEY_WRAP_ALIAS)
    val innerH = provider.wrap(GdotNativeKeyVault.LOCAL_KEY_WRAP_ALIAS, h, GdotNativeKeyVault.LOCAL_H_AAD)
    val wrappedH = GdotNativeKeyVault.WRAP_MAGIC + byteArrayOf(GdotNativeKeyVault.BACKEND_NATIVE) + innerH
    val ctHex = "44373ab85c8b908af5680e2333fffc71ff970c1b6e494ec518d8455047b65daa88eb978a49b7ba371f076da36f658801"
    val tsEnvJson = """{"v":4,"kdf":{"alg":"argon2id","m":32768,"t":3,"p":1,"dkLen":32},"pinSaltB64":"${NativeCryptoPrimitives.b64Encode(pinSalt)}","kekSaltB64":"${NativeCryptoPrimitives.b64Encode(kekSalt)}","hB64":"${NativeCryptoPrimitives.b64Encode(wrappedH)}","nonceB64":"${NativeCryptoPrimitives.b64Encode(nonce)}","ciphertextB64":"${NativeCryptoPrimitives.b64Encode(hexToBytes(ctHex))}"}"""
    val tsDuressJson = """{"v":1,"saltB64":"${NativeCryptoPrimitives.b64Encode(duressSalt)}","tagB64":"${NativeCryptoPrimitives.b64Encode(hexToBytes("32c25c5cb905619f4453dacc9a33c4cbd0b53446d93b69cf06cfe67ae280b80a"))}"}"""

    val ok = GdotNativeKeyVault.unlockWithPin(provider, pin, tsEnvJson, tsDuressJson) as VaultResult.Ok
    try {
      assertTrue(ok.usesArgon2)
      assertFalse(ok.needsKdfUpgrade)

      // Profile DB key bridge (SQLCipher raw-key literal around 64 lowercase ASCII hex bytes)
      val defKey = GdotNativeKeyVaultBridge.deriveProfileDbKey(ok.vaultHandle, "default")!!
      assertEquals("x'404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f'", String(defKey, Charsets.US_ASCII))
      val profKey = GdotNativeKeyVaultBridge.deriveProfileDbKey(ok.vaultHandle, profileId)!!
      assertEquals("x'f3fb669b90502bb0e596dd9863c2e1113ac3e0f908841be8bb61436efc116900'", String(profKey, Charsets.US_ASCII))

      // TS-sealed AuthStore tokens unseal natively
      val tsAuthSealed = """{"v":1,"saltB64":"4OHi4+Tl5ufo6err7O3u7w==","nonceB64":"8PHy8/T19vf4+fr7","ciphertextB64":"wURfnvHs10vRpjHwf3s3jjtSqdCMO2Vx1fmQu2+/5vvz+Z6cwB/wQvOFbHBzzb5EwQjm1Ml76XcMlDUf0lSiiUxPXvzmjse/gVvZGhnp47VvO46zEEIlcK7URxB16vOyr4hPy6we8rGN"}"""
      val authPt = """{"accessToken":"a.b.c","refreshToken":"r1","accessTokenExpiresAt":"2027-01-01T00:00:00Z"}"""
      assertEquals(authPt, GdotNativeKeyVault.unsealAuthTokens(ok.vaultHandle, tsAuthSealed))
      val reSealed = GdotNativeKeyVault.sealAuthTokens(ok.vaultHandle, authPt)
      assertEquals(authPt, GdotNativeKeyVault.unsealAuthTokens(ok.vaultHandle, reSealed))

      // Duress & wrong PIN
      assertTrue(GdotNativeKeyVault.unlockWithPin(provider, duressPin, tsEnvJson, tsDuressJson) is VaultResult.Duress)
      assertTrue(GdotNativeKeyVault.unlockWithPin(provider, "00000000".toByteArray(), tsEnvJson, tsDuressJson) is VaultResult.WrongPin)

      // Rewrap keeping KDF preserves duress; colliding new PIN flags duressMatched
      val rw = GdotNativeKeyVault.rewrapEnvelope(provider, ok.vaultHandle, newPin, tsEnvJson, keepPinKdf = true, duressJson = tsDuressJson) as VaultResult.Ok
      assertFalse(rw.duressMatched)
      assertTrue(GdotNativeKeyVault.unlockWithPin(provider, duressPin, rw.envelopeJson!!, tsDuressJson) is VaultResult.Duress)
      val rw2 = GdotNativeKeyVault.rewrapEnvelope(provider, ok.vaultHandle, duressPin, rw.envelopeJson!!, keepPinKdf = true, duressJson = tsDuressJson) as VaultResult.Ok
      assertTrue(rw2.duressMatched)

      // Device key gone & software-backend detection
      assertTrue(GdotNativeKeyVault.unlockWithPin(FakeWrapProvider(), pin, tsEnvJson, null) is VaultResult.DeviceKeyGone)
      val swWrapped = GdotNativeKeyVault.WRAP_MAGIC + byteArrayOf(GdotNativeKeyVault.BACKEND_SOFTWARE) + innerH
      val swEnv = tsEnvJson.replace(NativeCryptoPrimitives.b64Encode(wrappedH), NativeCryptoPrimitives.b64Encode(swWrapped))
      assertTrue(GdotNativeKeyVault.unlockWithPin(provider, pin, swEnv, null) is VaultResult.UnsupportedBackend)

      // Below-floor KDF rejected as Corrupt
      val lowEnv = tsEnvJson.replace("32768", "16384")
      assertTrue(GdotNativeKeyVault.unlockWithPin(provider, pin, lowEnv, null) is VaultResult.Corrupt)
    } finally {
      GdotNativeKeyVault.releaseVault(ok.vaultHandle)
    }
    assertFalse(GdotNativeKeyVault.hasVault(ok.vaultHandle))
    assertNull(GdotNativeKeyVaultBridge.deriveProfileDbKey(ok.vaultHandle, "default"))
  }

  @Test
  fun sealNewEnvelope_refusesSoftwareBestLevel() {
    val swProvider = FakeWrapProvider(level = "SOFTWARE")
    assertTrue(GdotNativeKeyVault.sealNewEnvelope(swProvider, pin) is VaultResult.UnsupportedBackend)
  }
}
