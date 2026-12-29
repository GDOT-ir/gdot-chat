package expo.modules.gdothardwarekeys

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** Hardware wrap backend abstraction so [GdotNativeKeyVault] runs on both Android and JVM tests. */
interface NativeWrapProvider {
  fun bestAvailableLevel(): String
  fun ensureWrapKeyWithSelfTest(alias: String): String
  fun wrap(alias: String, plaintext: ByteArray, aad: ByteArray): ByteArray
  fun unwrap(alias: String, innerBlob: ByteArray, aad: ByteArray): ByteArray
  fun hasKey(alias: String): Boolean
}

sealed class VaultResult {
  data class Ok(
    val vaultHandle: String,
    val envelopeJson: String? = null,
    val usesArgon2: Boolean = true,
    val needsKdfUpgrade: Boolean = false,
    val backend: String = "native",
    val duressMatched: Boolean = false,
  ) : VaultResult()
  object Duress : VaultResult()
  object WrongPin : VaultResult()
  data class DeviceKeyGone(val detail: String) : VaultResult()
  object UnsupportedBackend : VaultResult()
  object DuressPinInvalid : VaultResult()
  data class PinInvalid(val message: String) : VaultResult()
  data class Corrupt(val message: String) : VaultResult()
  data class VaultMissing(val message: String) : VaultResult()
}

data class VaultKdfSpec(
  val isArgon2: Boolean,
  val m: Int = 0,
  val t: Int = 0,
  val n: Int = 0,
  val r: Int = 0,
  val p: Int = 1,
  val dkLen: Int = 32,
) {
  fun aadBytes(): ByteArray {
    val label = if (isArgon2) "argon2id:m=$m:t=$t:p=$p" else "scrypt:N=$n:r=$r:p=$p"
    return "gdot/local-key-env/v${GdotNativeKeyVault.ENVELOPE_VERSION}:$label".toByteArray(Charsets.UTF_8)
  }

  fun toJson(): String =
    if (isArgon2) {
      """{"alg":"argon2id","m":$m,"t":$t,"p":$p,"dkLen":$dkLen}"""
    } else {
      """{"N":$n,"r":$r,"p":$p,"dkLen":$dkLen}"""
    }
}

data class VaultEnvelope(
  val v: Int,
  val kdf: VaultKdfSpec,
  val pinSaltB64: String,
  val kekSaltB64: String,
  val hB64: String,
  val nonceB64: String,
  val ciphertextB64: String,
) {
  fun toJson(): String =
    """{"v":$v,"kdf":${kdf.toJson()},"pinSaltB64":"${esc(pinSaltB64)}","kekSaltB64":"${esc(kekSaltB64)}","hB64":"${esc(hB64)}","nonceB64":"${esc(nonceB64)}","ciphertextB64":"${esc(ciphertextB64)}"}"""

  private fun esc(s: String): String = s.replace("\\", "\\\\").replace("\"", "\\\"")
}

data class VaultDuressRecord(val v: Int, val saltB64: String, val tagB64: String) {
  fun toJson(): String = """{"v":$v,"saltB64":"$saltB64","tagB64":"$tagB64"}"""
}

private class VaultEntry(
  val dbKey: ByteArray,
  var pinKey: ByteArray?,
) {
  @Synchronized
  fun copyDbKey(): ByteArray = dbKey.copyOf()

  @Synchronized
  fun copyPinKey(): ByteArray? = pinKey?.copyOf()

  @Synchronized
  fun replacePinKey(next: ByteArray) {
    NativeCryptoPrimitives.zero(pinKey)
    pinKey = next.copyOf()
  }

  @Synchronized
  fun wipe() {
    NativeCryptoPrimitives.zero(dbKey)
    NativeCryptoPrimitives.zero(pinKey)
    pinKey = null
  }
}

/**
 * Minimal strict JSON object parser for flat/one-level-nested GDOT crypto envelopes.
 * Avoids android org.json dependency so pure JVM unit tests run identically.
 */
internal object MiniJson {
  private class Parser(private val input: String) {
    private var i = 0
    private val n = input.length

    fun parseRoot(): Map<String, Any?> {
      val obj = parseObj()
      skipWs()
      if (i != n) throw IllegalArgumentException("Trailing JSON content")
      return obj
    }

    private fun skipWs() {
      while (i < n && input[i].isWhitespace()) i++
    }

    private fun parseString(): String {
      if (i >= n || input[i] != '"') throw IllegalArgumentException("Expected string")
      i++
      val sb = StringBuilder()
      while (i < n) {
        val c = input[i++]
        when (c) {
          '"' -> return sb.toString()
          '\\' -> {
            if (i >= n) throw IllegalArgumentException("Truncated escape")
            when (val e = input[i++]) {
              '"', '\\', '/' -> sb.append(e)
              'b' -> sb.append('\b')
              'f' -> sb.append('\u000C')
              'n' -> sb.append('\n')
              'r' -> sb.append('\r')
              't' -> sb.append('\t')
              'u' -> {
                if (i + 4 > n) throw IllegalArgumentException("Bad unicode escape")
                sb.append(input.substring(i, i + 4).toInt(16).toChar())
                i += 4
              }
              else -> throw IllegalArgumentException("Invalid escape")
            }
          }
          else -> sb.append(c)
        }
      }
      throw IllegalArgumentException("Unterminated string")
    }

    private fun parseNumber(): Number {
      val start = i
      if (i < n && input[i] == '-') i++
      if (i >= n || !input[i].isDigit()) throw IllegalArgumentException("Invalid number")
      while (i < n && input[i].isDigit()) i++
      var isDouble = false
      if (i < n && input[i] == '.') {
        isDouble = true
        i++
        while (i < n && input[i].isDigit()) i++
      }
      if (i < n && (input[i] == 'e' || input[i] == 'E')) {
        isDouble = true
        i++
        if (i < n && (input[i] == '+' || input[i] == '-')) i++
        while (i < n && input[i].isDigit()) i++
      }
      val raw = input.substring(start, i)
      return if (isDouble) raw.toDouble() else raw.toLong()
    }

    private fun parseValue(): Any? {
      skipWs()
      if (i >= n) throw IllegalArgumentException("Unexpected end of JSON")
      return when (input[i]) {
        '{' -> parseObj()
        '"' -> parseString()
        't' -> {
          if (!input.startsWith("true", i)) throw IllegalArgumentException("Bad literal")
          i += 4; true
        }
        'f' -> {
          if (!input.startsWith("false", i)) throw IllegalArgumentException("Bad literal")
          i += 5; false
        }
        'n' -> {
          if (!input.startsWith("null", i)) throw IllegalArgumentException("Bad literal")
          i += 4; null
        }
        '-', in '0'..'9' -> parseNumber()
        else -> throw IllegalArgumentException("Unexpected JSON token")
      }
    }

    private fun parseObj(): Map<String, Any?> {
      skipWs()
      if (i >= n || input[i] != '{') throw IllegalArgumentException("Expected '{'")
      i++
      val map = LinkedHashMap<String, Any?>()
      skipWs()
      if (i < n && input[i] == '}') {
        i++
        return map
      }
      while (true) {
        skipWs()
        val key = parseString()
        skipWs()
        if (i >= n || input[i] != ':') throw IllegalArgumentException("Expected ':'")
        i++
        map[key] = parseValue()
        skipWs()
        if (i >= n) throw IllegalArgumentException("Unterminated object")
        when (input[i++]) {
          '}' -> return map
          ',' -> continue
          else -> throw IllegalArgumentException("Expected ',' or '}'")
        }
      }
    }
  }

  fun parseObject(input: String): Map<String, Any?> = Parser(input).parseRoot()

  fun asInt(value: Any?): Int? {
    if (value !is Number) return null
    if (value is Double || value is Float) return null
    val l = value.toLong()
    return if (l in Int.MIN_VALUE..Int.MAX_VALUE) l.toInt() else null
  }
}

/**
 * SEC-09 Phase 2 (D-03): Native DB-key vault.
 *
 * Performs LocalKeyEnvelope v4 seal/unwrap/rewrap, duress verification, AuthStore sealing,
 * and per-profile SQLCipher DB key derivation strictly in native memory. Neither H, P, nor K
 * is ever returned to JavaScript.
 */
object GdotNativeKeyVault {
  const val ENVELOPE_VERSION = 4
  const val LOCAL_KEY_WRAP_ALIAS = "gdot.localkey.v1"
  const val LOCAL_KEK_INFO = "gdot/local-kek/v3"
  val LOCAL_H_AAD: ByteArray = "gdot/local-h/v1".toByteArray(Charsets.UTF_8)
  const val LOCAL_H_BYTES = 32
  const val LOCAL_KEK_SALT_BYTES = 16
  const val DB_KEY_BYTES = 32
  const val PIN_SALT_BYTES = 16
  const val PIN_NONCE_BYTES = 12

  const val DURESS_RECORD_VERSION = 1
  val DURESS_INFO: ByteArray = "gdot/duress/v1".toByteArray(Charsets.UTF_8)
  const val DURESS_SALT_BYTES = 16
  const val DURESS_TAG_BYTES = 32

  val PROFILE_DB_SALT: ByteArray = "gdot/profile-db/v1".toByteArray(Charsets.UTF_8)
  const val DEFAULT_PROFILE_ID = "default"
  private val PROFILE_ID_REGEX = Regex("^[0-9a-f]{32}$")

  const val AUTH_TOKENS_VERSION = 1
  val AUTH_TOKENS_INFO: ByteArray = "gdot/auth-tokens/v1".toByteArray(Charsets.UTF_8)
  val AUTH_TOKENS_AAD: ByteArray = "gdot/auth-tokens/v1".toByteArray(Charsets.UTF_8)
  const val AUTH_TOKENS_SALT_BYTES = 16
  const val AUTH_TOKENS_NONCE_BYTES = 12

  val WRAP_MAGIC: ByteArray = byteArrayOf(0x47, 0x48, 0x57, 0x01) // "GHW" + v1
  const val BACKEND_NATIVE: Byte = 0x01
  const val BACKEND_SOFTWARE: Byte = 0x02

  const val ARGON2_DEFAULT_M = 64 * 1024
  const val ARGON2_FLOOR_M = 32 * 1024
  const val ARGON2_MAX_M = 256 * 1024
  const val ARGON2_DEFAULT_T = 3
  const val ARGON2_MAX_T = 10
  const val ARGON2_DEFAULT_P = 1
  const val ARGON2_MAX_P = 4
  const val ARGON2_SLOW_MS = 1_600L

  const val SCRYPT_FLOOR_N = 1 shl 15
  const val SCRYPT_MAX_N = 1 shl 18
  const val SCRYPT_FLOOR_R = 8
  const val SCRYPT_MAX_R = 16
  const val SCRYPT_FLOOR_P = 1
  const val SCRYPT_MAX_P = 4
  const val SCRYPT_MAX_MEMORY_BYTES = 256L * 1024L * 1024L

  const val APP_PIN_MIN_LENGTH = 8
  const val APP_PIN_MAX_LENGTH = 128

  private val vaults = ConcurrentHashMap<String, VaultEntry>()

  private fun storeEntry(dbKey: ByteArray, pinKey: ByteArray?): String {
    val handle = UUID.randomUUID().toString()
    vaults[handle] = VaultEntry(dbKey.copyOf(), pinKey?.copyOf())
    return handle
  }

  fun releaseVault(vaultHandle: String) {
    vaults.remove(vaultHandle)?.wipe()
  }

  fun clearAllVaults() {
    val keys = vaults.keys.toList()
    for (k in keys) vaults.remove(k)?.wipe()
  }

  fun hasVault(vaultHandle: String): Boolean = vaults.containsKey(vaultHandle)

  fun copyPinKeyFromVault(vaultHandle: String): ByteArray? = vaults[vaultHandle]?.copyPinKey()

  private fun isValidProfileId(id: String): Boolean =
    id == DEFAULT_PROFILE_ID || PROFILE_ID_REGEX.matches(id)

  /**
   * Returns a fresh 67-byte SQLCipher raw key x'<64 lowercase hex>' matching TypeScript's profileSqlCipherKeyBytes(K, profileId).
   * Caller MUST zero the returned ByteArray immediately after passing it to sqlite3_key_v2.
   */
  fun deriveProfileDbKey(vaultHandle: String, profileId: String = DEFAULT_PROFILE_ID): ByteArray? {
    val entry = vaults[vaultHandle] ?: return null
    val effectiveProfile = if (profileId.isEmpty()) DEFAULT_PROFILE_ID else profileId
    if (!isValidProfileId(effectiveProfile)) {
      throw IllegalArgumentException("bad profile id")
    }
    val k = entry.copyDbKey()
    val hexBytes = try {
      NativeCryptoPrimitives.toAsciiHexBytes(k)
    } finally {
      NativeCryptoPrimitives.zero(k)
    }
    if (effectiveProfile == DEFAULT_PROFILE_ID) {
      return toSqlCipherRawKey(hexBytes)
    }
    return try {
      val derived = NativeCryptoPrimitives.hkdfSha256(
        ikm = hexBytes,
        salt = PROFILE_DB_SALT,
        info = effectiveProfile.toByteArray(Charsets.UTF_8),
        length = 32,
      )
      try {
        toSqlCipherRawKey(NativeCryptoPrimitives.toAsciiHexBytes(derived))
      } finally {
        NativeCryptoPrimitives.zero(derived)
      }
    } finally {
      NativeCryptoPrimitives.zero(hexBytes)
    }
  }

  /** Encrypt AuthStore full tokens JSON using HKDF-SHA256(asciiHexBytes(K), salt, "gdot/auth-tokens/v1"). */
  fun sealAuthTokens(vaultHandle: String, plaintextJson: String): String {
    val entry = vaults[vaultHandle] ?: throw IllegalStateException("VAULT_MISSING")
    val k = entry.copyDbKey()
    val hexBytes = try {
      NativeCryptoPrimitives.toAsciiHexBytes(k)
    } finally {
      NativeCryptoPrimitives.zero(k)
    }
    val salt = NativeCryptoPrimitives.randomBytes(AUTH_TOKENS_SALT_BYTES)
    val nonce = NativeCryptoPrimitives.randomBytes(AUTH_TOKENS_NONCE_BYTES)
    val plaintext = plaintextJson.toByteArray(Charsets.UTF_8)
    val encKey = try {
      NativeCryptoPrimitives.hkdfSha256(hexBytes, salt, AUTH_TOKENS_INFO, 32)
    } finally {
      NativeCryptoPrimitives.zero(hexBytes)
    }
    return try {
      val ct = NativeCryptoPrimitives.aesGcmEncrypt(encKey, nonce, plaintext, AUTH_TOKENS_AAD)
      """{"v":$AUTH_TOKENS_VERSION,"saltB64":"${NativeCryptoPrimitives.b64Encode(salt)}","nonceB64":"${NativeCryptoPrimitives.b64Encode(nonce)}","ciphertextB64":"${NativeCryptoPrimitives.b64Encode(ct)}"}"""
    } finally {
      NativeCryptoPrimitives.zero(encKey)
      NativeCryptoPrimitives.zero(plaintext)
    }
  }

  /** Decrypt AuthStore full tokens JSON inside native memory. Returns null if malformed or key mismatch. */
  fun unsealAuthTokens(vaultHandle: String, sealedJson: String): String? {
    val entry = vaults[vaultHandle] ?: throw IllegalStateException("VAULT_MISSING")
    val obj = try {
      MiniJson.parseObject(sealedJson)
    } catch (_: Exception) {
      return null
    }
    if (MiniJson.asInt(obj["v"]) != AUTH_TOKENS_VERSION) return null
    val saltB64 = obj["saltB64"] as? String ?: return null
    val nonceB64 = obj["nonceB64"] as? String ?: return null
    val ctB64 = obj["ciphertextB64"] as? String ?: return null
    val salt = try { NativeCryptoPrimitives.b64Decode(saltB64) } catch (_: Exception) { return null }
    val nonce = try { NativeCryptoPrimitives.b64Decode(nonceB64) } catch (_: Exception) { return null }
    val ct = try { NativeCryptoPrimitives.b64Decode(ctB64) } catch (_: Exception) { return null }

    val k = entry.copyDbKey()
    val hexBytes = try {
      NativeCryptoPrimitives.toAsciiHexBytes(k)
    } finally {
      NativeCryptoPrimitives.zero(k)
    }
    val encKey = try {
      NativeCryptoPrimitives.hkdfSha256(hexBytes, salt, AUTH_TOKENS_INFO, 32)
    } finally {
      NativeCryptoPrimitives.zero(hexBytes)
    }
    var plaintext: ByteArray? = null
    return try {
      plaintext = NativeCryptoPrimitives.aesGcmDecrypt(encKey, nonce, ct, AUTH_TOKENS_AAD)
      String(plaintext, Charsets.UTF_8)
    } catch (_: Exception) {
      null
    } finally {
      NativeCryptoPrimitives.zero(encKey)
      NativeCryptoPrimitives.zero(plaintext)
    }
  }

  internal fun validatePinBytes(pinBytes: ByteArray): String? {
    val charLen = try { String(pinBytes, Charsets.UTF_8).length } catch (_: Exception) { return "Invalid PIN encoding" }
    if (charLen < APP_PIN_MIN_LENGTH) return "App PIN must be at least $APP_PIN_MIN_LENGTH characters"
    if (charLen > APP_PIN_MAX_LENGTH) return "App PIN must be at most $APP_PIN_MAX_LENGTH characters"
    return null
  }

  internal fun parseKdf(raw: Any?): VaultKdfSpec {
    @Suppress("UNCHECKED_CAST")
    val map = raw as? Map<String, Any?> ?: throw IllegalArgumentException("Corrupt local key envelope")
    return if (map.containsKey("alg")) {
      val alg = map["alg"] as? String
      val m = MiniJson.asInt(map["m"])
      val t = MiniJson.asInt(map["t"])
      val p = MiniJson.asInt(map["p"])
      val dkLen = MiniJson.asInt(map["dkLen"])
      if (alg != "argon2id" || m == null || t == null || p == null || dkLen == null ||
        m < ARGON2_FLOOR_M || m > ARGON2_MAX_M ||
        t < ARGON2_DEFAULT_T || t > ARGON2_MAX_T ||
        p < 1 || p > ARGON2_MAX_P || dkLen != 32
      ) {
        throw IllegalArgumentException("Corrupt local key envelope")
      }
      VaultKdfSpec(isArgon2 = true, m = m, t = t, p = p, dkLen = dkLen)
    } else {
      val n = MiniJson.asInt(map["N"])
      val r = MiniJson.asInt(map["r"])
      val p = MiniJson.asInt(map["p"])
      val dkLen = MiniJson.asInt(map["dkLen"])
      if (n == null || r == null || p == null || dkLen == null ||
        (n and (n - 1)) != 0 ||
        n < SCRYPT_FLOOR_N || n > SCRYPT_MAX_N ||
        r < SCRYPT_FLOOR_R || r > SCRYPT_MAX_R ||
        p < SCRYPT_FLOOR_P || p > SCRYPT_MAX_P ||
        128L * n.toLong() * r.toLong() > SCRYPT_MAX_MEMORY_BYTES ||
        dkLen != 32
      ) {
        throw IllegalArgumentException("Corrupt local key envelope")
      }
      VaultKdfSpec(isArgon2 = false, n = n, r = r, p = p, dkLen = dkLen)
    }
  }

  internal fun parseEnvelope(raw: String): VaultEnvelope {
    val obj = MiniJson.parseObject(raw)
    if (MiniJson.asInt(obj["v"]) != ENVELOPE_VERSION) {
      throw IllegalArgumentException("Corrupt local key envelope")
    }
    val pinSaltB64 = obj["pinSaltB64"] as? String ?: throw IllegalArgumentException("Corrupt local key envelope")
    val kekSaltB64 = obj["kekSaltB64"] as? String ?: throw IllegalArgumentException("Corrupt local key envelope")
    val hB64 = obj["hB64"] as? String ?: throw IllegalArgumentException("Corrupt local key envelope")
    val nonceB64 = obj["nonceB64"] as? String ?: throw IllegalArgumentException("Corrupt local key envelope")
    val ciphertextB64 = obj["ciphertextB64"] as? String ?: throw IllegalArgumentException("Corrupt local key envelope")
    val kdf = parseKdf(obj["kdf"])
    if (NativeCryptoPrimitives.b64Decode(pinSaltB64).size != PIN_SALT_BYTES ||
      NativeCryptoPrimitives.b64Decode(kekSaltB64).size != LOCAL_KEK_SALT_BYTES ||
      NativeCryptoPrimitives.b64Decode(nonceB64).size != PIN_NONCE_BYTES
    ) {
      throw IllegalArgumentException("Corrupt local key envelope")
    }
    return VaultEnvelope(ENVELOPE_VERSION, kdf, pinSaltB64, kekSaltB64, hB64, nonceB64, ciphertextB64)
  }

  internal fun parseDuress(raw: String?): VaultDuressRecord? {
    if (raw.isNullOrEmpty()) return null
    return try {
      val obj = MiniJson.parseObject(raw)
      if (MiniJson.asInt(obj["v"]) != DURESS_RECORD_VERSION) return null
      val saltB64 = obj["saltB64"] as? String ?: return null
      val tagB64 = obj["tagB64"] as? String ?: return null
      if (NativeCryptoPrimitives.b64Decode(saltB64).size != DURESS_SALT_BYTES ||
        NativeCryptoPrimitives.b64Decode(tagB64).size != DURESS_TAG_BYTES
      ) {
        return null
      }
      VaultDuressRecord(DURESS_RECORD_VERSION, saltB64, tagB64)
    } catch (_: Exception) {
      null
    }
  }

  internal fun deriveLocalKek(h: ByteArray, p: ByteArray, kekSalt: ByteArray): ByteArray {
    require(h.size == LOCAL_H_BYTES && p.size >= 32) { "Bad local KEK inputs" }
    val ikm = ByteArray(h.size + p.size)
    System.arraycopy(h, 0, ikm, 0, h.size)
    System.arraycopy(p, 0, ikm, h.size, p.size)
    return try {
      NativeCryptoPrimitives.hkdfSha256(ikm, kekSalt, LOCAL_KEK_INFO.toByteArray(Charsets.UTF_8), 32)
    } finally {
      NativeCryptoPrimitives.zero(ikm)
    }
  }

  internal fun deriveDuressTag(h: ByteArray, p: ByteArray, salt: ByteArray): ByteArray {
    val ikm = ByteArray(h.size + p.size)
    System.arraycopy(h, 0, ikm, 0, h.size)
    System.arraycopy(p, 0, ikm, h.size, p.size)
    return try {
      NativeCryptoPrimitives.hkdfSha256(ikm, salt, DURESS_INFO, DURESS_TAG_BYTES)
    } finally {
      NativeCryptoPrimitives.zero(ikm)
    }
  }

  private fun dummyDuress(): VaultDuressRecord = VaultDuressRecord(
    DURESS_RECORD_VERSION,
    NativeCryptoPrimitives.b64Encode(NativeCryptoPrimitives.randomBytes(DURESS_SALT_BYTES)),
    NativeCryptoPrimitives.b64Encode(NativeCryptoPrimitives.randomBytes(DURESS_TAG_BYTES)),
  )

  private fun makeDuress(h: ByteArray, p: ByteArray): VaultDuressRecord {
    val salt = NativeCryptoPrimitives.randomBytes(DURESS_SALT_BYTES)
    val tag = deriveDuressTag(h, p, salt)
    return try {
      VaultDuressRecord(
        DURESS_RECORD_VERSION,
        NativeCryptoPrimitives.b64Encode(salt),
        NativeCryptoPrimitives.b64Encode(tag),
      )
    } finally {
      NativeCryptoPrimitives.zero(tag)
    }
  }

  private fun matchesDuress(record: VaultDuressRecord, h: ByteArray, p: ByteArray): Boolean {
    val tag = deriveDuressTag(h, p, NativeCryptoPrimitives.b64Decode(record.saltB64))
    return try {
      NativeCryptoPrimitives.constantTimeEqual(tag, NativeCryptoPrimitives.b64Decode(record.tagB64))
    } finally {
      NativeCryptoPrimitives.zero(tag)
    }
  }

  private fun derivePinKeyForKdf(pinBytes: ByteArray, salt: ByteArray, kdf: VaultKdfSpec): ByteArray =
    if (kdf.isArgon2) {
      CArgon2id.derive(pinBytes, salt, kdf.m, kdf.t, kdf.p, kdf.dkLen)
    } else {
      NativeScrypt.derive(pinBytes, salt, kdf.n, kdf.r, kdf.p, kdf.dkLen)
    }

  private fun derivePinKeyCalibrated(pinBytes: ByteArray, salt: ByteArray, clockMs: () -> Long): Pair<ByteArray, VaultKdfSpec> {
    var spec = VaultKdfSpec(isArgon2 = true, m = ARGON2_DEFAULT_M, t = ARGON2_DEFAULT_T, p = ARGON2_DEFAULT_P, dkLen = 32)
    val t0 = clockMs()
    var key = derivePinKeyForKdf(pinBytes, salt, spec)
    if (clockMs() - t0 > ARGON2_SLOW_MS && spec.m > ARGON2_FLOOR_M) {
      NativeCryptoPrimitives.zero(key)
      spec = VaultKdfSpec(isArgon2 = true, m = ARGON2_FLOOR_M, t = ARGON2_DEFAULT_T, p = ARGON2_DEFAULT_P, dkLen = 32)
      key = derivePinKeyForKdf(pinBytes, salt, spec)
    }
    return key to spec
  }

  private fun sealEnvelope(kdf: VaultKdfSpec, h: ByteArray, p: ByteArray, k: ByteArray, pinSalt: ByteArray, hB64: String): VaultEnvelope {
    val kekSalt = NativeCryptoPrimitives.randomBytes(LOCAL_KEK_SALT_BYTES)
    val nonce = NativeCryptoPrimitives.randomBytes(PIN_NONCE_BYTES)
    val kek = deriveLocalKek(h, p, kekSalt)
    return try {
      val ct = NativeCryptoPrimitives.aesGcmEncrypt(kek, nonce, k, kdf.aadBytes())
      VaultEnvelope(
        v = ENVELOPE_VERSION,
        kdf = kdf,
        pinSaltB64 = NativeCryptoPrimitives.b64Encode(pinSalt),
        kekSaltB64 = NativeCryptoPrimitives.b64Encode(kekSalt),
        hB64 = hB64,
        nonceB64 = NativeCryptoPrimitives.b64Encode(nonce),
        ciphertextB64 = NativeCryptoPrimitives.b64Encode(ct),
      )
    } finally {
      NativeCryptoPrimitives.zero(kek)
    }
  }

  private fun openEnvelope(env: VaultEnvelope, h: ByteArray, p: ByteArray): ByteArray {
    val kek = deriveLocalKek(h, p, NativeCryptoPrimitives.b64Decode(env.kekSaltB64))
    return try {
      val k = NativeCryptoPrimitives.aesGcmDecrypt(
        kek,
        NativeCryptoPrimitives.b64Decode(env.nonceB64),
        NativeCryptoPrimitives.b64Decode(env.ciphertextB64),
        env.kdf.aadBytes(),
      )
      if (k.size != DB_KEY_BYTES) {
        NativeCryptoPrimitives.zero(k)
        throw IllegalStateException("bad DB key length")
      }
      k
    } finally {
      NativeCryptoPrimitives.zero(kek)
    }
  }

  private fun blobBackend(blob: ByteArray): Byte? {
    if (blob.size < 6) return null
    for (i in WRAP_MAGIC.indices) {
      if (blob[i] != WRAP_MAGIC[i]) return null
    }
    return blob[4]
  }

  private sealed class UnwrapHResult {
    data class Ok(val h: ByteArray) : UnwrapHResult()
    data class DeviceKeyGone(val detail: String) : UnwrapHResult()
    object UnsupportedBackend : UnwrapHResult()
  }

  private fun unwrapH(provider: NativeWrapProvider, env: VaultEnvelope): UnwrapHResult {
    val blob = try {
      NativeCryptoPrimitives.b64Decode(env.hB64)
    } catch (_: Exception) {
      return UnwrapHResult.DeviceKeyGone("BAD_BLOB")
    }
    val backend = blobBackend(blob) ?: return UnwrapHResult.DeviceKeyGone("BAD_BLOB")
    if (backend == BACKEND_SOFTWARE) return UnwrapHResult.UnsupportedBackend
    if (backend != BACKEND_NATIVE) return UnwrapHResult.DeviceKeyGone("BAD_BLOB")
    if (!provider.hasKey(LOCAL_KEY_WRAP_ALIAS)) {
      return UnwrapHResult.DeviceKeyGone("KEY_NOT_FOUND")
    }
    return try {
      val h = provider.unwrap(LOCAL_KEY_WRAP_ALIAS, blob.copyOfRange(5, blob.size), LOCAL_H_AAD)
      if (h.size != LOCAL_H_BYTES) {
        NativeCryptoPrimitives.zero(h)
        UnwrapHResult.DeviceKeyGone("BAD_BLOB")
      } else {
        UnwrapHResult.Ok(h)
      }
    } catch (e: HardwareKeyException) {
      UnwrapHResult.DeviceKeyGone(e.code)
    } catch (_: Exception) {
      UnwrapHResult.DeviceKeyGone("UNWRAP_FAILED")
    }
  }

  private fun wrapH(provider: NativeWrapProvider, h: ByteArray): String {
    provider.ensureWrapKeyWithSelfTest(LOCAL_KEY_WRAP_ALIAS)
    val inner = provider.wrap(LOCAL_KEY_WRAP_ALIAS, h, LOCAL_H_AAD)
    val out = ByteArray(5 + inner.size)
    System.arraycopy(WRAP_MAGIC, 0, out, 0, 4)
    out[4] = BACKEND_NATIVE
    System.arraycopy(inner, 0, out, 5, inner.size)
    return NativeCryptoPrimitives.b64Encode(out)
  }

  fun sealNewEnvelope(
    provider: NativeWrapProvider,
    pinBytes: ByteArray,
    clockMs: () -> Long = System::currentTimeMillis,
  ): VaultResult {
    validatePinBytes(pinBytes)?.let { return VaultResult.PinInvalid(it) }
    if (provider.bestAvailableLevel() == "SOFTWARE") {
      return VaultResult.UnsupportedBackend
    }
    val k = NativeCryptoPrimitives.randomBytes(DB_KEY_BYTES)
    val h = NativeCryptoPrimitives.randomBytes(LOCAL_H_BYTES)
    var p: ByteArray? = null
    return try {
      val hB64 = wrapH(provider, h)
      val pinSalt = NativeCryptoPrimitives.randomBytes(PIN_SALT_BYTES)
      val (derivedP, kdf) = derivePinKeyCalibrated(pinBytes, pinSalt, clockMs)
      p = derivedP
      val env = sealEnvelope(kdf, h, p, k, pinSalt, hB64)
      val handle = storeEntry(k, p)
      VaultResult.Ok(
        vaultHandle = handle,
        envelopeJson = env.toJson(),
        usesArgon2 = kdf.isArgon2,
        needsKdfUpgrade = false,
        backend = "native",
      )
    } finally {
      NativeCryptoPrimitives.zero(p)
      NativeCryptoPrimitives.zero(h)
      NativeCryptoPrimitives.zero(k)
    }
  }

  fun unlockWithPin(
    provider: NativeWrapProvider,
    pinBytes: ByteArray,
    envelopeJson: String,
    duressJson: String?,
  ): VaultResult {
    validatePinBytes(pinBytes)?.let { return VaultResult.PinInvalid(it) }
    val env = try {
      parseEnvelope(envelopeJson)
    } catch (e: Exception) {
      return VaultResult.Corrupt(e.message ?: "Corrupt local key envelope")
    }
    val hRes = unwrapH(provider, env)
    val h = when (hRes) {
      is UnwrapHResult.Ok -> hRes.h
      is UnwrapHResult.DeviceKeyGone -> return VaultResult.DeviceKeyGone(hRes.detail)
      is UnwrapHResult.UnsupportedBackend -> return VaultResult.UnsupportedBackend
    }
    var p: ByteArray? = null
    var k: ByteArray? = null
    return try {
      p = derivePinKeyForKdf(pinBytes, NativeCryptoPrimitives.b64Decode(env.pinSaltB64), env.kdf)
      k = try {
        openEnvelope(env, h, p)
      } catch (_: Exception) {
        null
      }
      val isDuress = matchesDuress(parseDuress(duressJson) ?: dummyDuress(), h, p)
      if (k != null) {
        val handle = storeEntry(k, p)
        VaultResult.Ok(
          vaultHandle = handle,
          usesArgon2 = env.kdf.isArgon2,
          needsKdfUpgrade = !env.kdf.isArgon2,
          backend = "native",
        )
      } else if (isDuress) {
        VaultResult.Duress
      } else {
        VaultResult.WrongPin
      }
    } finally {
      NativeCryptoPrimitives.zero(k)
      NativeCryptoPrimitives.zero(p)
      NativeCryptoPrimitives.zero(h)
    }
  }

  fun unlockWithPinKey(
    provider: NativeWrapProvider,
    pinKeyBytes: ByteArray,
    envelopeJson: String,
  ): VaultResult {
    val env = try {
      parseEnvelope(envelopeJson)
    } catch (e: Exception) {
      return VaultResult.Corrupt(e.message ?: "Corrupt local key envelope")
    }
    val hRes = unwrapH(provider, env)
    val h = when (hRes) {
      is UnwrapHResult.Ok -> hRes.h
      is UnwrapHResult.DeviceKeyGone -> return VaultResult.DeviceKeyGone(hRes.detail)
      is UnwrapHResult.UnsupportedBackend -> return VaultResult.UnsupportedBackend
    }
    var k: ByteArray? = null
    return try {
      k = try {
        openEnvelope(env, h, pinKeyBytes)
      } catch (_: Exception) {
        return VaultResult.WrongPin
      }
      val handle = storeEntry(k, pinKeyBytes)
      VaultResult.Ok(
        vaultHandle = handle,
        usesArgon2 = env.kdf.isArgon2,
        needsKdfUpgrade = !env.kdf.isArgon2,
        backend = "native",
      )
    } finally {
      NativeCryptoPrimitives.zero(k)
      NativeCryptoPrimitives.zero(h)
    }
  }

  fun rewrapEnvelope(
    provider: NativeWrapProvider,
    vaultHandle: String,
    newPinBytes: ByteArray,
    envelopeJson: String,
    keepPinKdf: Boolean,
    duressJson: String?,
    clockMs: () -> Long = System::currentTimeMillis,
  ): VaultResult {
    validatePinBytes(newPinBytes)?.let { return VaultResult.PinInvalid(it) }
    val entry = vaults[vaultHandle] ?: return VaultResult.VaultMissing("Unlock the app first.")
    val env = try {
      parseEnvelope(envelopeJson)
    } catch (e: Exception) {
      return VaultResult.Corrupt(e.message ?: "Corrupt local key envelope")
    }
    val hRes = unwrapH(provider, env)
    val h = when (hRes) {
      is UnwrapHResult.Ok -> hRes.h
      is UnwrapHResult.DeviceKeyGone -> return VaultResult.DeviceKeyGone(hRes.detail)
      is UnwrapHResult.UnsupportedBackend -> return VaultResult.UnsupportedBackend
    }
    val k = entry.copyDbKey()
    var p: ByteArray? = null
    return try {
      val pinSalt: ByteArray
      val kdf: VaultKdfSpec
      if (keepPinKdf) {
        pinSalt = NativeCryptoPrimitives.b64Decode(env.pinSaltB64)
        kdf = env.kdf
        p = derivePinKeyForKdf(newPinBytes, pinSalt, kdf)
      } else {
        pinSalt = NativeCryptoPrimitives.randomBytes(PIN_SALT_BYTES)
        val (derivedP, chosen) = derivePinKeyCalibrated(newPinBytes, pinSalt, clockMs)
        p = derivedP
        kdf = chosen
      }
      val newEnv = sealEnvelope(kdf, h, p, k, pinSalt, env.hB64)
      val duressRecord = parseDuress(duressJson)
      val duressMatched = duressRecord != null && matchesDuress(duressRecord, h, p)
      entry.replacePinKey(p)
      VaultResult.Ok(
        vaultHandle = vaultHandle,
        envelopeJson = newEnv.toJson(),
        usesArgon2 = kdf.isArgon2,
        needsKdfUpgrade = false,
        backend = "native",
        duressMatched = duressMatched,
      )
    } finally {
      NativeCryptoPrimitives.zero(p)
      NativeCryptoPrimitives.zero(k)
      NativeCryptoPrimitives.zero(h)
    }
  }

  fun sealDuressRecord(
    provider: NativeWrapProvider,
    duressPinBytes: ByteArray,
    envelopeJson: String,
  ): VaultResult {
    validatePinBytes(duressPinBytes)?.let { return VaultResult.PinInvalid(it) }
    val env = try {
      parseEnvelope(envelopeJson)
    } catch (e: Exception) {
      return VaultResult.Corrupt(e.message ?: "Corrupt local key envelope")
    }
    val hRes = unwrapH(provider, env)
    val h = when (hRes) {
      is UnwrapHResult.Ok -> hRes.h
      is UnwrapHResult.DeviceKeyGone -> return VaultResult.DeviceKeyGone(hRes.detail)
      is UnwrapHResult.UnsupportedBackend -> return VaultResult.UnsupportedBackend
    }
    var p: ByteArray? = null
    return try {
      p = derivePinKeyForKdf(duressPinBytes, NativeCryptoPrimitives.b64Decode(env.pinSaltB64), env.kdf)
      var opensReal = false
      try {
        val opened = openEnvelope(env, h, p)
        NativeCryptoPrimitives.zero(opened)
        opensReal = true
      } catch (_: Exception) {
        opensReal = false
      }
      if (opensReal) return VaultResult.DuressPinInvalid
      val rec = makeDuress(h, p)
      VaultResult.Ok(vaultHandle = "", envelopeJson = rec.toJson())
    } finally {
      NativeCryptoPrimitives.zero(p)
      NativeCryptoPrimitives.zero(h)
    }
  }
}

/**
 * Static reflection bridge called by expo-sqlite's SQLiteModule without a compile-time dependency.
 * Kept alive under R8/ProGuard via consumer-rules.pro.
 */
object GdotNativeKeyVaultBridge {
  @JvmStatic
  fun deriveProfileDbKey(vaultHandle: String, profileId: String): ByteArray? =
    GdotNativeKeyVault.deriveProfileDbKey(vaultHandle, profileId)
}
