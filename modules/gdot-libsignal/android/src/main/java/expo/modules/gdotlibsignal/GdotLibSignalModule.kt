package expo.modules.gdotlibsignal

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.signal.libsignal.metadata.SealedSessionCipher
import org.signal.libsignal.metadata.certificate.CertificateValidator
import org.signal.libsignal.metadata.certificate.SenderCertificate
import org.signal.libsignal.metadata.protocol.UnidentifiedSenderMessageContent
import org.signal.libsignal.protocol.IdentityKey
import org.signal.libsignal.protocol.IdentityKeyPair
import org.signal.libsignal.protocol.InvalidKeyIdException
import org.signal.libsignal.protocol.NoSessionException
import org.signal.libsignal.protocol.SessionBuilder
import org.signal.libsignal.protocol.SessionCipher
import org.signal.libsignal.protocol.SignalProtocolAddress
import org.signal.libsignal.protocol.ecc.ECKeyPair
import org.signal.libsignal.protocol.ecc.ECPrivateKey
import org.signal.libsignal.protocol.ecc.ECPublicKey
import org.signal.libsignal.protocol.fingerprint.NumericFingerprintGenerator
import org.signal.libsignal.protocol.groups.GroupCipher
import org.signal.libsignal.protocol.groups.GroupSessionBuilder
import org.signal.libsignal.protocol.groups.state.SenderKeyRecord
import org.signal.libsignal.protocol.kem.KEMKeyPair
import org.signal.libsignal.protocol.kem.KEMKeyType
import org.signal.libsignal.protocol.kem.KEMPublicKey
import org.signal.libsignal.protocol.message.CiphertextMessage
import org.signal.libsignal.protocol.message.PreKeySignalMessage
import org.signal.libsignal.protocol.message.SenderKeyDistributionMessage
import org.signal.libsignal.protocol.message.SenderKeyMessage
import org.signal.libsignal.protocol.message.SignalMessage
import org.signal.libsignal.protocol.state.IdentityKeyStore
import org.signal.libsignal.protocol.state.KyberPreKeyRecord
import org.signal.libsignal.protocol.state.PreKeyBundle
import org.signal.libsignal.protocol.state.PreKeyRecord
import org.signal.libsignal.protocol.state.SessionRecord
import org.signal.libsignal.protocol.state.SignalProtocolStore
import org.signal.libsignal.protocol.state.SignedPreKeyRecord
import java.security.SecureRandom
import java.util.Optional
import java.util.UUID

private fun b64Encode(bytes: ByteArray): String =
  Base64.encodeToString(bytes, Base64.NO_WRAP)

private fun b64Decode(str: String): ByteArray =
  Base64.decode(str, Base64.DEFAULT)

private fun addrKey(address: SignalProtocolAddress): String =
  address.name + ":" + address.deviceId.toString()

private fun senderKeyMapKey(address: SignalProtocolAddress, distributionId: UUID): String =
  address.name + ":" + address.deviceId.toString() + ":" + distributionId.toString()

/**
 * Stateless per-call store snapshot backed by TypeScript SQLCipher records.
 * Records all mutations so TypeScript can persist them atomically after native completion.
 */
private class SnapshotSignalProtocolStore(
  private val localIdentityKeyPair: IdentityKeyPair,
  private val localRegistrationId: Int,
  initialSessions: Map<String, String> = emptyMap(),
  initialIdentities: Map<String, String> = emptyMap(),
  initialPreKeys: Map<String, String> = emptyMap(),
  initialSignedPreKeys: Map<String, String> = emptyMap(),
  initialKyberPreKeys: Map<String, String> = emptyMap(),
  initialSenderKeys: Map<String, String> = emptyMap(),
  private val trustOnFirstUse: Boolean = true,
) : SignalProtocolStore {

  private val sessions = mutableMapOf<String, SessionRecord>()
  private val identities = mutableMapOf<String, IdentityKey>()
  private val preKeys = mutableMapOf<Int, PreKeyRecord>()
  private val signedPreKeys = mutableMapOf<Int, SignedPreKeyRecord>()
  private val kyberPreKeys = mutableMapOf<Int, KyberPreKeyRecord>()
  private val senderKeys = mutableMapOf<String, SenderKeyRecord>()

  val updatedSessions = mutableMapOf<String, String>()
  val updatedIdentities = mutableMapOf<String, String>()
  val removedPreKeyIds = mutableListOf<Int>()
  val usedKyberPreKeys = mutableListOf<Map<String, Any>>()
  val updatedSenderKeys = mutableMapOf<String, String>()

  init {
    for ((k, v) in initialSessions) {
      sessions[k] = SessionRecord(b64Decode(v))
    }
    for ((k, v) in initialIdentities) {
      identities[k] = IdentityKey(b64Decode(v))
    }
    for ((k, v) in initialPreKeys) {
      val id = k.toInt()
      preKeys[id] = PreKeyRecord(b64Decode(v))
    }
    for ((k, v) in initialSignedPreKeys) {
      val id = k.toInt()
      signedPreKeys[id] = SignedPreKeyRecord(b64Decode(v))
    }
    for ((k, v) in initialKyberPreKeys) {
      val id = k.toInt()
      kyberPreKeys[id] = KyberPreKeyRecord(b64Decode(v))
    }
    for ((k, v) in initialSenderKeys) {
      senderKeys[k] = SenderKeyRecord(b64Decode(v))
    }
  }

  override fun getIdentityKeyPair(): IdentityKeyPair = localIdentityKeyPair
  override fun getLocalRegistrationId(): Int = localRegistrationId

  override fun saveIdentity(
    address: SignalProtocolAddress,
    identityKey: IdentityKey,
  ): IdentityKeyStore.IdentityChange {
    val key = addrKey(address)
    val existing = identities[key]
    identities[key] = identityKey
    updatedIdentities[key] = b64Encode(identityKey.serialize())
    return if (existing == null || existing == identityKey) {
      IdentityKeyStore.IdentityChange.NEW_OR_UNCHANGED
    } else {
      IdentityKeyStore.IdentityChange.REPLACED_EXISTING
    }
  }

  override fun isTrustedIdentity(
    address: SignalProtocolAddress,
    identityKey: IdentityKey,
    direction: IdentityKeyStore.Direction,
  ): Boolean {
    val existing = identities[addrKey(address)] ?: return trustOnFirstUse
    return existing == identityKey
  }

  override fun getIdentity(address: SignalProtocolAddress): IdentityKey? =
    identities[addrKey(address)]

  override fun loadPreKey(preKeyId: Int): PreKeyRecord =
    preKeys[preKeyId] ?: throw InvalidKeyIdException("PreKey not found: " + preKeyId)

  override fun storePreKey(preKeyId: Int, record: PreKeyRecord) {
    preKeys[preKeyId] = record
  }

  override fun containsPreKey(preKeyId: Int): Boolean = preKeys.containsKey(preKeyId)

  override fun removePreKey(preKeyId: Int) {
    preKeys.remove(preKeyId)
    removedPreKeyIds.add(preKeyId)
  }

  override fun loadSession(address: SignalProtocolAddress): SessionRecord =
    sessions[addrKey(address)] ?: SessionRecord()

  override fun loadExistingSessions(addresses: MutableList<SignalProtocolAddress>): MutableList<SessionRecord> {
    val result = mutableListOf<SessionRecord>()
    for (addr in addresses) {
      val rec = sessions[addrKey(addr)]
        ?: throw NoSessionException("No session for " + addrKey(addr))
      result.add(rec)
    }
    return result
  }

  override fun getSubDeviceSessions(name: String): MutableList<Int> {
    val prefix = name + ":"
    return sessions.keys
      .filter { it.startsWith(prefix) }
      .mapNotNull { it.removePrefix(prefix).toIntOrNull() }
      .toMutableList()
  }

  override fun storeSession(address: SignalProtocolAddress, record: SessionRecord) {
    val key = addrKey(address)
    sessions[key] = record
    updatedSessions[key] = b64Encode(record.serialize())
  }

  override fun containsSession(address: SignalProtocolAddress): Boolean =
    sessions.containsKey(addrKey(address))

  override fun deleteSession(address: SignalProtocolAddress) {
    sessions.remove(addrKey(address))
  }

  override fun deleteAllSessions(name: String) {
    val prefix = name + ":"
    sessions.keys.removeAll { it.startsWith(prefix) }
  }

  override fun loadSignedPreKey(signedPreKeyId: Int): SignedPreKeyRecord =
    signedPreKeys[signedPreKeyId]
      ?: throw InvalidKeyIdException("SignedPreKey not found: " + signedPreKeyId)

  override fun loadSignedPreKeys(): MutableList<SignedPreKeyRecord> =
    signedPreKeys.values.toMutableList()

  override fun storeSignedPreKey(signedPreKeyId: Int, record: SignedPreKeyRecord) {
    signedPreKeys[signedPreKeyId] = record
  }

  override fun containsSignedPreKey(signedPreKeyId: Int): Boolean =
    signedPreKeys.containsKey(signedPreKeyId)

  override fun removeSignedPreKey(signedPreKeyId: Int) {
    signedPreKeys.remove(signedPreKeyId)
  }

  override fun loadKyberPreKey(kyberPreKeyId: Int): KyberPreKeyRecord =
    kyberPreKeys[kyberPreKeyId]
      ?: throw InvalidKeyIdException("KyberPreKey not found: " + kyberPreKeyId)

  override fun loadKyberPreKeys(): MutableList<KyberPreKeyRecord> =
    kyberPreKeys.values.toMutableList()

  override fun storeKyberPreKey(kyberPreKeyId: Int, record: KyberPreKeyRecord) {
    kyberPreKeys[kyberPreKeyId] = record
  }

  override fun containsKyberPreKey(kyberPreKeyId: Int): Boolean =
    kyberPreKeys.containsKey(kyberPreKeyId)

  override fun markKyberPreKeyUsed(
    kyberPreKeyId: Int,
    signedPreKeyId: Int,
    baseKey: ECPublicKey,
  ) {
    usedKyberPreKeys.add(
      mapOf(
        "kyberPreKeyId" to kyberPreKeyId,
        "signedPreKeyId" to signedPreKeyId,
        "baseKeyBase64" to b64Encode(baseKey.serialize()),
      )
    )
  }

  override fun storeSenderKey(
    sender: SignalProtocolAddress,
    distributionId: UUID,
    record: SenderKeyRecord,
  ) {
    val key = senderKeyMapKey(sender, distributionId)
    senderKeys[key] = record
    updatedSenderKeys[key] = b64Encode(record.serialize())
  }

  override fun loadSenderKey(
    sender: SignalProtocolAddress,
    distributionId: UUID,
  ): SenderKeyRecord? = senderKeys[senderKeyMapKey(sender, distributionId)]

  fun mutationsMap(): Map<String, Any> = mapOf(
    "updatedSessions" to updatedSessions,
    "updatedIdentities" to updatedIdentities,
    "removedPreKeyIds" to removedPreKeyIds,
    "usedKyberPreKeys" to usedKyberPreKeys,
    "updatedSenderKeys" to updatedSenderKeys,
  )
}

@Suppress("UNCHECKED_CAST")
private fun stringMap(params: Map<String, Any?>, key: String): Map<String, String> =
  (params[key] as? Map<String, String>) ?: emptyMap()

private fun buildStore(params: Map<String, Any?>): SnapshotSignalProtocolStore {
  val pubBytes = b64Decode(params["localIdentityPublicKeyBase64"] as String)
  val privBytes = b64Decode(params["localIdentityPrivateKeyBase64"] as String)
  val idPair = IdentityKeyPair(IdentityKey(pubBytes), ECPrivateKey(privBytes))
  val regId = (params["localRegistrationId"] as Number).toInt()
  val tofu = (params["trustOnFirstUse"] as? Boolean) ?: true
  return SnapshotSignalProtocolStore(
    localIdentityKeyPair = idPair,
    localRegistrationId = regId,
    initialSessions = stringMap(params, "sessions"),
    initialIdentities = stringMap(params, "identities"),
    initialPreKeys = stringMap(params, "preKeys"),
    initialSignedPreKeys = stringMap(params, "signedPreKeys"),
    initialKyberPreKeys = stringMap(params, "kyberPreKeys"),
    initialSenderKeys = stringMap(params, "senderKeys"),
    trustOnFirstUse = tofu,
  )
}

private fun parseAddress(map: Map<String, Any?>): SignalProtocolAddress =
  SignalProtocolAddress(
    map["name"] as String,
    (map["deviceId"] as Number).toInt(),
  )

class GdotLibSignalModule : Module() {
  private val rng = SecureRandom()

  override fun definition() = ModuleDefinition {
    Name("GdotLibSignal")

    Function("isAvailable") {
      true
    }

    AsyncFunction("generateIdentityKeyPair") {
      val pair = IdentityKeyPair.generate()
      mapOf(
        "publicKeyBase64" to b64Encode(pair.publicKey.serialize()),
        "privateKeyBase64" to b64Encode(pair.privateKey.serialize()),
      )
    }

    AsyncFunction("generateRegistrationId") {
      rng.nextInt(16380) + 1
    }

    AsyncFunction("generateEcKeyPair") {
      val pair = IdentityKeyPair.generate()
      mapOf(
        "publicKeyBase64" to b64Encode(pair.publicKey.serialize()),
        "privateKeyBase64" to b64Encode(pair.privateKey.serialize()),
      )
    }

    AsyncFunction("xeddsaSign") { privateKeyBase64: String, messageBase64: String ->
      val priv = ECPrivateKey(b64Decode(privateKeyBase64))
      b64Encode(priv.calculateSignature(b64Decode(messageBase64)))
    }

    AsyncFunction("xeddsaVerify") { publicKeyBase64: String, messageBase64: String, signatureBase64: String ->
      val pub = ECPublicKey(b64Decode(publicKeyBase64))
      pub.verifySignature(b64Decode(messageBase64), b64Decode(signatureBase64))
    }

    AsyncFunction("generateSafetyNumber") { params: Map<String, Any?> ->
      val iterations = (params["iterations"] as Number).toInt()
      val version = (params["version"] as Number).toInt()
      val localId = b64Decode(params["localIdentifierBase64"] as String)
      val localKey = IdentityKey(b64Decode(params["localIdentityKeyBase64"] as String))
      val remoteId = b64Decode(params["remoteIdentifierBase64"] as String)
      val remoteKey = IdentityKey(b64Decode(params["remoteIdentityKeyBase64"] as String))
      val fp = NumericFingerprintGenerator(iterations).createFor(
        version,
        localId,
        localKey,
        remoteId,
        remoteKey,
      )
      mapOf(
        "displayable" to fp.displayableFingerprint.displayText,
        "scannableBase64" to b64Encode(fp.scannableFingerprint.serialized),
      )
    }

    AsyncFunction("createPreKeyRecord") { keyId: Int, publicKeyBase64: String, privateKeyBase64: String ->
      val kp = ECKeyPair(ECPublicKey(b64Decode(publicKeyBase64)), ECPrivateKey(b64Decode(privateKeyBase64)))
      b64Encode(PreKeyRecord(keyId, kp).serialize())
    }

    AsyncFunction("createSignedPreKeyRecord") { keyId: Int, timestamp: Double, publicKeyBase64: String, privateKeyBase64: String, signatureBase64: String ->
      val kp = ECKeyPair(ECPublicKey(b64Decode(publicKeyBase64)), ECPrivateKey(b64Decode(privateKeyBase64)))
      b64Encode(SignedPreKeyRecord(keyId, timestamp.toLong(), kp, b64Decode(signatureBase64)).serialize())
    }

    AsyncFunction("createKyberPreKeyRecord") { keyId: Int, timestamp: Double, identityPrivateKeyBase64: String ->
      val kemPair = KEMKeyPair.generate(KEMKeyType.KYBER_1024)
      val idPriv = ECPrivateKey(b64Decode(identityPrivateKeyBase64))
      val pubBytes = kemPair.publicKey.serialize()
      val sig = idPriv.calculateSignature(pubBytes)
      val record = KyberPreKeyRecord(keyId, timestamp.toLong(), kemPair, sig)
      mapOf(
        "recordBase64" to b64Encode(record.serialize()),
        "publicKeyBase64" to b64Encode(pubBytes),
        "signatureBase64" to b64Encode(sig),
      )
    }

    /** Generate and sign the whole registration bundle in one bridge call. */
    AsyncFunction("generateRegistrationKeyBundle") { oneTimeCount: Int, kyberCount: Int, timestamp: Double ->
      require(oneTimeCount in 1..200) { "Invalid one-time prekey count" }
      require(kyberCount in 0..200) { "Invalid Kyber prekey count" }
      val secrets = mutableListOf<ByteArray>()
      fun secret(bytes: ByteArray): ByteArray {
        secrets.add(bytes)
        return bytes
      }
      try {
        val identity = IdentityKeyPair.generate()
        val identityPublic = b64Encode(identity.publicKey.serialize())
        val identityPrivate = b64Encode(secret(identity.privateKey.serialize()))
        val registrationId = rng.nextInt(16380) + 1

        val signed = IdentityKeyPair.generate()
        val signedPublic = signed.publicKey.serialize()
        val signedSignature = identity.privateKey.calculateSignature(signedPublic)
        val signedPreKey = mapOf<String, Any>(
          "keyId" to 1,
          "publicKeyBase64" to b64Encode(signedPublic),
          "privateKeyBase64" to b64Encode(secret(signed.privateKey.serialize())),
          "signatureBase64" to b64Encode(signedSignature),
        )

        val oneTime = ArrayList<Map<String, Any>>(oneTimeCount)
        for (i in 0 until oneTimeCount) {
          val pair = IdentityKeyPair.generate()
          oneTime.add(
            mapOf<String, Any>(
              "keyId" to (i + 1),
              "publicKeyBase64" to b64Encode(pair.publicKey.serialize()),
              "privateKeyBase64" to b64Encode(secret(pair.privateKey.serialize())),
            )
          )
        }

        val kyber = ArrayList<Map<String, Any>>(kyberCount)
        for (i in 0 until kyberCount) {
          val keyId = i + 1
          val kemPair = KEMKeyPair.generate(KEMKeyType.KYBER_1024)
          val pubBytes = kemPair.publicKey.serialize()
          val sig = identity.privateKey.calculateSignature(pubBytes)
          val record = KyberPreKeyRecord(keyId, timestamp.toLong(), kemPair, sig)
          kyber.add(
            mapOf<String, Any>(
              "keyId" to keyId,
              "isLastResort" to (i == 0),
              "recordBase64" to b64Encode(secret(record.serialize())),
              "publicKeyBase64" to b64Encode(pubBytes),
              "signatureBase64" to b64Encode(sig),
            )
          )
        }

        mapOf<String, Any>(
          "identity" to mapOf(
            "publicKeyBase64" to identityPublic,
            "privateKeyBase64" to identityPrivate,
          ),
          "registrationId" to registrationId,
          "signedPreKey" to signedPreKey,
          "oneTimePreKeys" to oneTime,
          "kyberPreKeys" to kyber,
        )
      } finally {
        for (bytes in secrets) bytes.fill(0)
      }
    }

    AsyncFunction("hasCurrentSessionState") { recordBase64: String ->
      if (recordBase64.isEmpty()) return@AsyncFunction false
      try {
        SessionRecord(b64Decode(recordBase64)).hasSenderChain()
      } catch (_: Throwable) {
        false
      }
    }

    AsyncFunction("processPreKeyBundle") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val remoteAddr = parseAddress(params["remoteAddress"] as Map<String, Any?>)
      @Suppress("UNCHECKED_CAST")
      val localAddr = parseAddress(params["localAddress"] as Map<String, Any?>)
      @Suppress("UNCHECKED_CAST")
      val b = params["bundle"] as Map<String, Any?>

      val preKeyId = (b["preKeyId"] as? Number)?.toInt() ?: PreKeyBundle.NULL_PRE_KEY_ID
      val preKeyPub = (b["preKeyPublicBase64"] as? String)?.let { ECPublicKey(b64Decode(it)) }
      val bundle = PreKeyBundle(
        (b["registrationId"] as Number).toInt(),
        (b["deviceId"] as Number).toInt(),
        preKeyId,
        preKeyPub,
        (b["signedPreKeyId"] as Number).toInt(),
        ECPublicKey(b64Decode(b["signedPreKeyPublicBase64"] as String)),
        b64Decode(b["signedPreKeySignatureBase64"] as String),
        IdentityKey(b64Decode(b["identityKeyBase64"] as String)),
        (b["kyberPreKeyId"] as Number).toInt(),
        KEMPublicKey(b64Decode(b["kyberPreKeyPublicBase64"] as String)),
        b64Decode(b["kyberPreKeySignatureBase64"] as String),
      )
      SessionBuilder(store, remoteAddr, localAddr).process(bundle)
      store.mutationsMap()
    }

    AsyncFunction("signalEncrypt") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val remoteAddr = parseAddress(params["remoteAddress"] as Map<String, Any?>)
      @Suppress("UNCHECKED_CAST")
      val localAddr = parseAddress(params["localAddress"] as Map<String, Any?>)
      val plaintext = b64Decode(params["plaintextBase64"] as String)
      val cipher = SessionCipher(store, localAddr, remoteAddr)
      val ct = cipher.encrypt(plaintext)
      mapOf(
        "type" to ct.type,
        "bodyBase64" to b64Encode(ct.serialize()),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("signalDecrypt") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val remoteAddr = parseAddress(params["remoteAddress"] as Map<String, Any?>)
      @Suppress("UNCHECKED_CAST")
      val localAddr = parseAddress(params["localAddress"] as Map<String, Any?>)
      val body = b64Decode(params["bodyBase64"] as String)
      val cipher = SessionCipher(store, localAddr, remoteAddr)
      val pt = cipher.decrypt(SignalMessage(body))
      mapOf(
        "plaintextBase64" to b64Encode(pt),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("signalDecryptPreKey") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val remoteAddr = parseAddress(params["remoteAddress"] as Map<String, Any?>)
      @Suppress("UNCHECKED_CAST")
      val localAddr = parseAddress(params["localAddress"] as Map<String, Any?>)
      val body = b64Decode(params["bodyBase64"] as String)
      val cipher = SessionCipher(store, localAddr, remoteAddr)
      val pt = cipher.decrypt(PreKeySignalMessage(body))
      mapOf(
        "plaintextBase64" to b64Encode(pt),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("createSenderKeyDistributionMessage") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val senderAddr = parseAddress(params["senderAddress"] as Map<String, Any?>)
      val distId = UUID.fromString(params["distributionId"] as String)
      val msg = GroupSessionBuilder(store).create(senderAddr, distId)
      mapOf(
        "messageBase64" to b64Encode(msg.serialize()),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("processSenderKeyDistributionMessage") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val senderAddr = parseAddress(params["senderAddress"] as Map<String, Any?>)
      val msgBytes = b64Decode(params["messageBase64"] as String)
      GroupSessionBuilder(store).process(senderAddr, SenderKeyDistributionMessage(msgBytes))
      store.mutationsMap()
    }

    AsyncFunction("groupEncrypt") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val senderAddr = parseAddress(params["senderAddress"] as Map<String, Any?>)
      val distId = UUID.fromString(params["distributionId"] as String)
      val plaintext = b64Decode(params["plaintextBase64"] as String)
      val ct = GroupCipher(store, senderAddr).encrypt(distId, plaintext)
      mapOf(
        "type" to ct.type,
        "bodyBase64" to b64Encode(ct.serialize()),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("groupDecrypt") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val senderAddr = parseAddress(params["senderAddress"] as Map<String, Any?>)
      val body = b64Decode(params["bodyBase64"] as String)
      val pt = GroupCipher(store, senderAddr).decrypt(body)
      mapOf(
        "plaintextBase64" to b64Encode(pt),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("validateSenderCertificate") { certBase64: String, trustRootBase64: String, timestampMs: Double ->
      val cert = SenderCertificate(b64Decode(certBase64))
      val validator = CertificateValidator(ECPublicKey(b64Decode(trustRootBase64)))
      val valid = try {
        validator.validate(cert, timestampMs.toLong())
        true
      } catch (_: Exception) {
        false
      }
      mapOf(
        "valid" to valid,
        "senderUuid" to cert.senderUuid,
        "senderE164" to cert.senderE164.orElse(null),
        "senderDeviceId" to cert.senderDeviceId,
        "senderIdentityKeyBase64" to b64Encode(cert.key.serialize()),
        "expiration" to cert.expiration.toDouble(),
        "serverKeyId" to cert.signer.keyId,
      )
    }

    AsyncFunction("sealedSenderEncryptMessage") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val remoteAddr = parseAddress(params["remoteAddress"] as Map<String, Any?>)
      val localUuid = UUID.fromString(params["localUuid"] as String)
      val localDeviceId = (params["localDeviceId"] as Number).toInt()
      val cert = SenderCertificate(b64Decode(params["senderCertificateBase64"] as String))
      val plaintext = b64Decode(params["plaintextBase64"] as String)
      val cipher = SealedSessionCipher(store, localUuid, null, localDeviceId)
      val sealed = cipher.encrypt(remoteAddr, cert, plaintext)
      mapOf(
        "sealedBase64" to b64Encode(sealed),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("sealedSenderEncrypt") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val remoteAddr = parseAddress(params["remoteAddress"] as Map<String, Any?>)
      val localUuid = UUID.fromString(params["localUuid"] as String)
      val localDeviceId = (params["localDeviceId"] as Number).toInt()
      val cert = SenderCertificate(b64Decode(params["senderCertificateBase64"] as String))
      val innerType = (params["innerType"] as Number).toInt()
      val innerBody = b64Decode(params["innerBodyBase64"] as String)
      val contentHint = (params["contentHint"] as? Number)?.toInt() ?: UnidentifiedSenderMessageContent.CONTENT_HINT_DEFAULT
      val groupIdOpt = (params["groupIdBase64"] as? String)?.let { Optional.of(b64Decode(it)) } ?: Optional.empty()
      val innerMsg: CiphertextMessage = when (innerType) {
        CiphertextMessage.WHISPER_TYPE -> SignalMessage(innerBody)
        CiphertextMessage.PREKEY_TYPE -> PreKeySignalMessage(innerBody)
        CiphertextMessage.SENDERKEY_TYPE -> SenderKeyMessage(innerBody)
        else -> throw IllegalArgumentException("Unsupported inner CiphertextMessage type: " + innerType)
      }
      val usmc = UnidentifiedSenderMessageContent(innerMsg, cert, contentHint, groupIdOpt)
      val cipher = SealedSessionCipher(store, localUuid, null, localDeviceId)
      val sealed = cipher.encrypt(remoteAddr, usmc)
      mapOf(
        "sealedBase64" to b64Encode(sealed),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("sealedSenderMultiRecipientEncrypt") { params: Map<String, Any?> ->
      val store = buildStore(params)
      @Suppress("UNCHECKED_CAST")
      val recipients = (params["recipients"] as List<Map<String, Any?>>).map { parseAddress(it) }
      val localUuid = UUID.fromString(params["localUuid"] as String)
      val localDeviceId = (params["localDeviceId"] as Number).toInt()
      val cert = SenderCertificate(b64Decode(params["senderCertificateBase64"] as String))
      val innerType = (params["innerType"] as Number).toInt()
      val innerBody = b64Decode(params["innerBodyBase64"] as String)
      val contentHint = (params["contentHint"] as? Number)?.toInt() ?: UnidentifiedSenderMessageContent.CONTENT_HINT_DEFAULT
      val groupIdOpt = (params["groupIdBase64"] as? String)?.let { Optional.of(b64Decode(it)) } ?: Optional.empty()
      val innerMsg: CiphertextMessage = when (innerType) {
        CiphertextMessage.WHISPER_TYPE -> SignalMessage(innerBody)
        CiphertextMessage.PREKEY_TYPE -> PreKeySignalMessage(innerBody)
        CiphertextMessage.SENDERKEY_TYPE -> SenderKeyMessage(innerBody)
        else -> throw IllegalArgumentException("Unsupported inner CiphertextMessage type: " + innerType)
      }
      val usmc = UnidentifiedSenderMessageContent(innerMsg, cert, contentHint, groupIdOpt)
      val cipher = SealedSessionCipher(store, localUuid, null, localDeviceId)
      val multi = cipher.multiRecipientEncrypt(recipients, usmc)
      mapOf(
        "multiRecipientBase64" to b64Encode(multi),
        "mutations" to store.mutationsMap(),
      )
    }

    AsyncFunction("sealedSenderDecryptMessage") { params: Map<String, Any?> ->
      val store = buildStore(params)
      val localUuid = UUID.fromString(params["localUuid"] as String)
      val localDeviceId = (params["localDeviceId"] as Number).toInt()
      val trustRoot = ECPublicKey(b64Decode(params["trustRootBase64"] as String))
      val timestampMs = (params["timestampMs"] as Number).toLong()
      val sealedBytes = b64Decode(params["sealedBase64"] as String)
      val validator = CertificateValidator(trustRoot)
      val cipher = SealedSessionCipher(store, localUuid, null, localDeviceId)
      val result = cipher.decrypt(validator, sealedBytes, timestampMs)
      mapOf(
        "plaintextBase64" to b64Encode(result.paddedMessage),
        "senderUuid" to result.senderUuid,
        "senderE164" to result.senderE164.orElse(null),
        "senderDeviceId" to result.deviceId,
        "ciphertextMessageType" to result.ciphertextMessageType,
        "groupIdBase64" to result.groupId.map { b64Encode(it) }.orElse(null),
        "mutations" to store.mutationsMap(),
      )
    }
  }
}
