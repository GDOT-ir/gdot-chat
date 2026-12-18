import * as LibSignal from "@signalapp/libsignal-client";
import SealedSenderMultiRecipientMessage from "@signalapp/libsignal-client/dist/SealedSenderMultiRecipientMessage.js";
import { randomInt } from "node:crypto";
import {
  SignalCiphertextType,
  SignalContentHint,
  type SignalAddress,
  type SignalCiphertext,
  type SignalCryptoProvider,
  type SignalCryptoStores,
  type SignalDirection,
  type SignalKeyPair,
  type SignalKyberPreKeyGenerated,
  type SignalPreKeyBundle,
  type SignalSafetyNumber,
  type SignalSealedEncryptOptions,
  type SignalSealedSenderDecryptionResult,
  type SignalSenderCertificateInfo,
} from "../signal-crypto-provider";

function toUint8Array(data: Uint8Array): Uint8Array {
  return new Uint8Array(data);
}

function toProtocolAddress(address: SignalAddress): LibSignal.ProtocolAddress {
  return LibSignal.ProtocolAddress.new(address.name, address.deviceId);
}

function fromProtocolAddress(address: LibSignal.ProtocolAddress): SignalAddress {
  return { name: address.name(), deviceId: address.deviceId() };
}

class CallbackSessionStore extends LibSignal.SessionStore {
  constructor(private readonly stores: SignalCryptoStores) {
    super();
  }

  async saveSession(
    name: LibSignal.ProtocolAddress,
    record: LibSignal.SessionRecord
  ): Promise<void> {
    await this.stores.session.saveSession(fromProtocolAddress(name), toUint8Array(record.serialize()));
  }

  async getSession(
    name: LibSignal.ProtocolAddress
  ): Promise<LibSignal.SessionRecord | null> {
    const raw = await this.stores.session.loadSession(fromProtocolAddress(name));
    if (!raw) return null;
    return LibSignal.SessionRecord.deserialize(Buffer.from(raw));
  }

  async getExistingSessions(
    addresses: LibSignal.ProtocolAddress[]
  ): Promise<LibSignal.SessionRecord[]> {
    const records: LibSignal.SessionRecord[] = [];
    for (const addr of addresses) {
      const rec = await this.getSession(addr);
      if (!rec) {
        throw new Error("No session for " + addr.name() + ":" + String(addr.deviceId()));
      }
      records.push(rec);
    }
    return records;
  }
}

class CallbackIdentityKeyStore extends LibSignal.IdentityKeyStore {
  constructor(private readonly stores: SignalCryptoStores) {
    super();
  }

  async getIdentityKey(): Promise<LibSignal.PrivateKey> {
    const pair = await this.stores.identity.getLocalIdentityKeyPair();
    return LibSignal.PrivateKey.deserialize(Buffer.from(pair.privateKey));
  }

  async getLocalRegistrationId(): Promise<number> {
    return this.stores.identity.getLocalRegistrationId();
  }

  async saveIdentity(
    name: LibSignal.ProtocolAddress,
    key: LibSignal.PublicKey
  ): Promise<LibSignal.IdentityChange> {
    const replaced = await this.stores.identity.saveRemoteIdentity(
      fromProtocolAddress(name),
      toUint8Array(key.serialize())
    );
    return replaced
      ? LibSignal.IdentityChange.ReplacedExisting
      : LibSignal.IdentityChange.NewOrUnchanged;
  }

  async isTrustedIdentity(
    name: LibSignal.ProtocolAddress,
    key: LibSignal.PublicKey,
    direction: LibSignal.Direction
  ): Promise<boolean> {
    const dir: SignalDirection =
      direction === LibSignal.Direction.Sending ? "sending" : "receiving";
    return this.stores.identity.isTrustedIdentity(
      fromProtocolAddress(name),
      toUint8Array(key.serialize()),
      dir
    );
  }

  async getIdentity(name: LibSignal.ProtocolAddress): Promise<LibSignal.PublicKey | null> {
    const raw = await this.stores.identity.getRemoteIdentity(fromProtocolAddress(name));
    if (!raw) return null;
    return LibSignal.PublicKey.deserialize(Buffer.from(raw));
  }
}

class CallbackPreKeyStore extends LibSignal.PreKeyStore {
  constructor(private readonly stores: SignalCryptoStores) {
    super();
  }

  async savePreKey(id: number, record: LibSignal.PreKeyRecord): Promise<void> {
    await this.stores.preKey.savePreKey(id, toUint8Array(record.serialize()));
  }

  async getPreKey(id: number): Promise<LibSignal.PreKeyRecord> {
    const raw = await this.stores.preKey.loadPreKey(id);
    if (!raw) throw new Error("PreKey not found: " + String(id));
    return LibSignal.PreKeyRecord.deserialize(Buffer.from(raw));
  }

  async removePreKey(id: number): Promise<void> {
    await this.stores.preKey.removePreKey(id);
  }
}

class CallbackSignedPreKeyStore extends LibSignal.SignedPreKeyStore {
  constructor(private readonly stores: SignalCryptoStores) {
    super();
  }

  async saveSignedPreKey(id: number, record: LibSignal.SignedPreKeyRecord): Promise<void> {
    await this.stores.signedPreKey.saveSignedPreKey(id, toUint8Array(record.serialize()));
  }

  async getSignedPreKey(id: number): Promise<LibSignal.SignedPreKeyRecord> {
    const raw = await this.stores.signedPreKey.loadSignedPreKey(id);
    if (!raw) throw new Error("SignedPreKey not found: " + String(id));
    return LibSignal.SignedPreKeyRecord.deserialize(Buffer.from(raw));
  }
}

class CallbackKyberPreKeyStore extends LibSignal.KyberPreKeyStore {
  constructor(private readonly stores: SignalCryptoStores) {
    super();
  }

  async saveKyberPreKey(id: number, record: LibSignal.KyberPreKeyRecord): Promise<void> {
    await this.stores.kyberPreKey.saveKyberPreKey(id, toUint8Array(record.serialize()));
  }

  async getKyberPreKey(id: number): Promise<LibSignal.KyberPreKeyRecord> {
    const raw = await this.stores.kyberPreKey.loadKyberPreKey(id);
    if (!raw) throw new Error("KyberPreKey not found: " + String(id));
    return LibSignal.KyberPreKeyRecord.deserialize(Buffer.from(raw));
  }

  async markKyberPreKeyUsed(
    kyberPreKeyId: number,
    signedPreKeyId: number,
    baseKey: LibSignal.PublicKey
  ): Promise<void> {
    await this.stores.kyberPreKey.markKyberPreKeyUsed(
      kyberPreKeyId,
      signedPreKeyId,
      toUint8Array(baseKey.serialize())
    );
  }
}

class CallbackSenderKeyStore extends LibSignal.SenderKeyStore {
  constructor(private readonly stores: SignalCryptoStores) {
    super();
  }

  async saveSenderKey(
    sender: LibSignal.ProtocolAddress,
    distributionId: string,
    record: LibSignal.SenderKeyRecord
  ): Promise<void> {
    await this.stores.senderKey.saveSenderKey(
      fromProtocolAddress(sender),
      distributionId,
      toUint8Array(record.serialize())
    );
  }

  async getSenderKey(
    sender: LibSignal.ProtocolAddress,
    distributionId: string
  ): Promise<LibSignal.SenderKeyRecord | null> {
    const raw = await this.stores.senderKey.loadSenderKey(
      fromProtocolAddress(sender),
      distributionId
    );
    if (!raw) return null;
    return LibSignal.SenderKeyRecord.deserialize(Buffer.from(raw));
  }
}

const ciphertextHandleCache = new WeakMap<Uint8Array, LibSignal.CiphertextMessage>();

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeLengthDelimited(fieldNumber: number, bytes: Uint8Array): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function buildUsmc(
  inner: SignalCiphertext,
  cert: LibSignal.SenderCertificate,
  contentHint: number,
  groupId: Uint8Array | null
): LibSignal.UnidentifiedSenderMessageContent {
  const cached = ciphertextHandleCache.get(inner.body);
  if (cached) {
    return LibSignal.UnidentifiedSenderMessageContent.new(
      cached,
      cert,
      contentHint,
      groupId ? Buffer.from(groupId) : null
    );
  }
  if (inner.type === SignalCiphertextType.PLAINTEXT) {
    const cm = LibSignal.CiphertextMessage.from(
      LibSignal.PlaintextContent.deserialize(Buffer.from(inner.body))
    );
    return LibSignal.UnidentifiedSenderMessageContent.new(
      cm,
      cert,
      contentHint,
      groupId ? Buffer.from(groupId) : null
    );
  }
  // Map SignalCiphertextType to UnidentifiedSenderMessageContent.Message.Type protobuf enum:
  // PREKEY_MESSAGE=1, MESSAGE=2, SENDERKEY_MESSAGE=7, PLAINTEXT_CONTENT=8
  const protoType =
    inner.type === SignalCiphertextType.PREKEY
      ? 1
      : inner.type === SignalCiphertextType.WHISPER
        ? 2
        : inner.type;
  const certBytes = new Uint8Array(cert.serialize());
  const chunks: number[] = [
    ...encodeVarint((1 << 3) | 0),
    ...encodeVarint(protoType),
    ...encodeLengthDelimited(2, certBytes),
    ...encodeLengthDelimited(3, inner.body),
    ...encodeVarint((4 << 3) | 0),
    ...encodeVarint(contentHint),
  ];
  if (groupId && groupId.length > 0) {
    chunks.push(...encodeLengthDelimited(5, groupId));
  }
  return LibSignal.UnidentifiedSenderMessageContent.deserialize(Buffer.from(chunks));
}

export class NodeLibSignalProvider implements SignalCryptoProvider {
  readonly name = "node-libsignal" as const;

  async generateIdentityKeyPair(): Promise<SignalKeyPair> {
    const pair = LibSignal.IdentityKeyPair.generate();
    return {
      publicKey: toUint8Array(pair.publicKey.serialize()),
      privateKey: toUint8Array(pair.privateKey.serialize()),
    };
  }

  async generateRegistrationId(): Promise<number> {
    return randomInt(1, 16381);
  }

  async generateEcKeyPair(): Promise<SignalKeyPair> {
    const priv = LibSignal.PrivateKey.generate();
    return {
      publicKey: toUint8Array(priv.getPublicKey().serialize()),
      privateKey: toUint8Array(priv.serialize()),
    };
  }

  async xeddsaSign(privateKey: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
    const priv = LibSignal.PrivateKey.deserialize(Buffer.from(privateKey));
    return toUint8Array(priv.sign(Buffer.from(message)));
  }

  async xeddsaVerify(
    publicKey: Uint8Array,
    message: Uint8Array,
    signature: Uint8Array
  ): Promise<boolean> {
    const pub = LibSignal.PublicKey.deserialize(Buffer.from(publicKey));
    return pub.verify(Buffer.from(message), Buffer.from(signature));
  }

  async generateSafetyNumber(params: {
    iterations: number;
    version: number;
    localIdentifier: Uint8Array;
    localIdentityKey: Uint8Array;
    remoteIdentifier: Uint8Array;
    remoteIdentityKey: Uint8Array;
  }): Promise<SignalSafetyNumber> {
    const fp = LibSignal.Fingerprint.new(
      params.iterations,
      params.version,
      Buffer.from(params.localIdentifier),
      LibSignal.PublicKey.deserialize(Buffer.from(params.localIdentityKey)),
      Buffer.from(params.remoteIdentifier),
      LibSignal.PublicKey.deserialize(Buffer.from(params.remoteIdentityKey))
    );
    return {
      displayable: fp.displayableFingerprint().toString(),
      scannable: toUint8Array(fp.scannableFingerprint().toBuffer()),
    };
  }

  async createPreKeyRecord(keyId: number, keyPair: SignalKeyPair): Promise<Uint8Array> {
    const rec = LibSignal.PreKeyRecord.new(
      keyId,
      LibSignal.PublicKey.deserialize(Buffer.from(keyPair.publicKey)),
      LibSignal.PrivateKey.deserialize(Buffer.from(keyPair.privateKey))
    );
    return toUint8Array(rec.serialize());
  }

  async createSignedPreKeyRecord(
    keyId: number,
    timestamp: number,
    keyPair: SignalKeyPair,
    signature: Uint8Array
  ): Promise<Uint8Array> {
    const rec = LibSignal.SignedPreKeyRecord.new(
      keyId,
      timestamp,
      LibSignal.PublicKey.deserialize(Buffer.from(keyPair.publicKey)),
      LibSignal.PrivateKey.deserialize(Buffer.from(keyPair.privateKey)),
      Buffer.from(signature)
    );
    return toUint8Array(rec.serialize());
  }

  async createKyberPreKeyRecord(
    keyId: number,
    timestamp: number,
    identityPrivateKey: Uint8Array
  ): Promise<SignalKyberPreKeyGenerated> {
    const kemPair = LibSignal.KEMKeyPair.generate();
    const pubBytes = toUint8Array(kemPair.getPublicKey().serialize());
    const idPriv = LibSignal.PrivateKey.deserialize(Buffer.from(identityPrivateKey));
    const sig = toUint8Array(idPriv.sign(Buffer.from(pubBytes)));
    const rec = LibSignal.KyberPreKeyRecord.new(keyId, timestamp, kemPair, Buffer.from(sig));
    return {
      keyId,
      timestamp,
      record: toUint8Array(rec.serialize()),
      publicKey: pubBytes,
      signature: sig,
    };
  }

  async hasCurrentSessionState(record: Uint8Array): Promise<boolean> {
    if (record.length === 0) return false;
    try {
      return LibSignal.SessionRecord.deserialize(Buffer.from(record)).hasCurrentState();
    } catch {
      return false;
    }
  }

  async processPreKeyBundle(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    bundle: SignalPreKeyBundle
  ): Promise<void> {
    const preKeyBundle = LibSignal.PreKeyBundle.new(
      bundle.registrationId,
      bundle.deviceId,
      bundle.preKeyId ?? null,
      bundle.preKeyPublic ? LibSignal.PublicKey.deserialize(Buffer.from(bundle.preKeyPublic)) : null,
      bundle.signedPreKeyId,
      LibSignal.PublicKey.deserialize(Buffer.from(bundle.signedPreKeyPublic)),
      Buffer.from(bundle.signedPreKeySignature),
      LibSignal.PublicKey.deserialize(Buffer.from(bundle.identityKey)),
      bundle.kyberPreKeyId,
      LibSignal.KEMPublicKey.deserialize(Buffer.from(bundle.kyberPreKeyPublic)),
      Buffer.from(bundle.kyberPreKeySignature)
    );
    await LibSignal.processPreKeyBundle(
      preKeyBundle,
      toProtocolAddress(remoteAddress),
      toProtocolAddress(localAddress),
      new CallbackSessionStore(stores),
      new CallbackIdentityKeyStore(stores)
    );
  }

  async signalEncrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    plaintext: Uint8Array
  ): Promise<SignalCiphertext> {
    const ct = await LibSignal.signalEncrypt(
      Buffer.from(plaintext),
      toProtocolAddress(remoteAddress),
      toProtocolAddress(localAddress),
      new CallbackSessionStore(stores),
      new CallbackIdentityKeyStore(stores)
    );
    const body = toUint8Array(ct.serialize());
    ciphertextHandleCache.set(body, ct);
    return {
      type: ct.type(),
      body,
    };
  }

  async signalDecrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    ciphertext: SignalCiphertext
  ): Promise<Uint8Array> {
    const remote = toProtocolAddress(remoteAddress);
    const local = toProtocolAddress(localAddress);
    const sessionStore = new CallbackSessionStore(stores);
    const identityStore = new CallbackIdentityKeyStore(stores);

    if (ciphertext.type === SignalCiphertextType.PREKEY) {
      const msg = LibSignal.PreKeySignalMessage.deserialize(Buffer.from(ciphertext.body));
      const pt = await LibSignal.signalDecryptPreKey(
        msg,
        remote,
        local,
        sessionStore,
        identityStore,
        new CallbackPreKeyStore(stores),
        new CallbackSignedPreKeyStore(stores),
        new CallbackKyberPreKeyStore(stores)
      );
      return toUint8Array(pt);
    }

    if (ciphertext.type === SignalCiphertextType.WHISPER) {
      const msg = LibSignal.SignalMessage.deserialize(Buffer.from(ciphertext.body));
      const pt = await LibSignal.signalDecrypt(msg, remote, local, sessionStore, identityStore);
      return toUint8Array(pt);
    }

    throw new Error("Unsupported 1:1 ciphertext type: " + String(ciphertext.type));
  }

  async createSenderKeyDistributionMessage(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionId: string
  ): Promise<Uint8Array> {
    const msg = await LibSignal.SenderKeyDistributionMessage.create(
      toProtocolAddress(senderAddress),
      distributionId,
      new CallbackSenderKeyStore(stores)
    );
    return toUint8Array(msg.serialize());
  }

  async processSenderKeyDistributionMessage(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionMessage: Uint8Array
  ): Promise<void> {
    const msg = LibSignal.SenderKeyDistributionMessage.deserialize(
      Buffer.from(distributionMessage)
    );
    await LibSignal.processSenderKeyDistributionMessage(
      toProtocolAddress(senderAddress),
      msg,
      new CallbackSenderKeyStore(stores)
    );
  }

  async groupEncrypt(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionId: string,
    plaintext: Uint8Array
  ): Promise<SignalCiphertext> {
    const ct = await LibSignal.groupEncrypt(
      toProtocolAddress(senderAddress),
      distributionId,
      new CallbackSenderKeyStore(stores),
      Buffer.from(plaintext)
    );
    const body = toUint8Array(ct.serialize());
    ciphertextHandleCache.set(body, ct);
    return {
      type: ct.type(),
      body,
    };
  }

  async groupDecrypt(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    ciphertext: Uint8Array
  ): Promise<Uint8Array> {
    const pt = await LibSignal.groupDecrypt(
      toProtocolAddress(senderAddress),
      new CallbackSenderKeyStore(stores),
      Buffer.from(ciphertext)
    );
    return toUint8Array(pt);
  }

  async validateSenderCertificate(
    certificateBytes: Uint8Array,
    trustRootPublicKey: Uint8Array,
    timestampMs: number
  ): Promise<SignalSenderCertificateInfo> {
    const cert = LibSignal.SenderCertificate.deserialize(Buffer.from(certificateBytes));
    const trustRoot = LibSignal.PublicKey.deserialize(Buffer.from(trustRootPublicKey));
    const valid = cert.validate(trustRoot, timestampMs);
    return {
      valid,
      senderUuid: cert.senderUuid(),
      senderE164: cert.senderE164(),
      senderDeviceId: cert.senderDeviceId(),
      senderIdentityKey: toUint8Array(cert.key().serialize()),
      expiration: cert.expiration(),
      serverKeyId: cert.serverCertificate().keyId(),
    };
  }

  async sealedSenderEncryptMessage(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    _localUuid: string,
    _localDeviceId: number,
    senderCertificate: Uint8Array,
    plaintext: Uint8Array
  ): Promise<Uint8Array> {
    const cert = LibSignal.SenderCertificate.deserialize(Buffer.from(senderCertificate));
    const sealed = await LibSignal.sealedSenderEncryptMessage(
      Buffer.from(plaintext),
      toProtocolAddress(remoteAddress),
      cert,
      new CallbackSessionStore(stores),
      new CallbackIdentityKeyStore(stores)
    );
    return toUint8Array(sealed);
  }

  async sealedSenderEncrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    _localUuid: string,
    _localDeviceId: number,
    senderCertificate: Uint8Array,
    innerMessage: SignalCiphertext,
    options?: SignalSealedEncryptOptions
  ): Promise<Uint8Array> {
    const cert = LibSignal.SenderCertificate.deserialize(Buffer.from(senderCertificate));
    const usmc = buildUsmc(
      innerMessage,
      cert,
      options?.contentHint ?? SignalContentHint.DEFAULT,
      options?.groupId ?? null
    );
    const sealed = await LibSignal.sealedSenderEncrypt(
      usmc,
      toProtocolAddress(remoteAddress),
      new CallbackIdentityKeyStore(stores)
    );
    return toUint8Array(sealed);
  }

  async sealedSenderMultiRecipientEncrypt(
    stores: SignalCryptoStores,
    recipients: SignalAddress[],
    _localUuid: string,
    _localDeviceId: number,
    senderCertificate: Uint8Array,
    innerMessage: SignalCiphertext,
    options?: SignalSealedEncryptOptions
  ): Promise<Uint8Array> {
    const cert = LibSignal.SenderCertificate.deserialize(Buffer.from(senderCertificate));
    const usmc = buildUsmc(
      innerMessage,
      cert,
      options?.contentHint ?? SignalContentHint.DEFAULT,
      options?.groupId ?? null
    );
    const multi = await LibSignal.sealedSenderMultiRecipientEncrypt(
      usmc,
      recipients.map(toProtocolAddress),
      new CallbackIdentityKeyStore(stores),
      new CallbackSessionStore(stores)
    );
    return toUint8Array(multi);
  }

  async sealedSenderExtractForRecipient(
    multiRecipientBytes: Uint8Array,
    recipientUuid: string
  ): Promise<Uint8Array> {
    const parsed = new SealedSenderMultiRecipientMessage(
      Buffer.from(multiRecipientBytes)
    );
    const map = parsed.recipientsByServiceIdString();
    const recipient = map[recipientUuid];
    if (!recipient) {
      throw new Error("Recipient not found in multi-recipient sealed message: " + recipientUuid);
    }
    return toUint8Array(parsed.messageForRecipient(recipient));
  }

  async sealedSenderDecryptMessage(
    stores: SignalCryptoStores,
    localUuid: string,
    localDeviceId: number,
    trustRootPublicKey: Uint8Array,
    timestampMs: number,
    sealedMessage: Uint8Array
  ): Promise<SignalSealedSenderDecryptionResult> {
    const identityStore = new CallbackIdentityKeyStore(stores);
    const trustRoot = LibSignal.PublicKey.deserialize(Buffer.from(trustRootPublicKey));

    // Peek USMC first so we can dispatch SenderKey (group) vs 1:1 Whisper/PreKey cleanly.
    const usmc = await LibSignal.sealedSenderDecryptToUsmc(
      Buffer.from(sealedMessage),
      identityStore
    );
    const cert = usmc.senderCertificate();
    if (!cert.validate(trustRoot, timestampMs)) {
      throw new Error("Invalid or expired SenderCertificate");
    }

    const senderUuid = cert.senderUuid();
    const senderE164 = cert.senderE164();
    const senderDeviceId = cert.senderDeviceId();
    const senderIdentityKey = toUint8Array(cert.key().serialize());
    const msgType = usmc.msgType();
    const groupIdRaw = usmc.groupId();
    const groupId = groupIdRaw ? toUint8Array(groupIdRaw) : null;

    if (msgType === SignalCiphertextType.SENDERKEY) {
      if (senderUuid === localUuid && senderDeviceId === localDeviceId) {
        throw new Error("SelfSendException: Refusing self-sent sealed SenderKey message");
      }
      const senderAddr: SignalAddress = { name: senderUuid, deviceId: senderDeviceId };
      const trusted = await stores.identity.isTrustedIdentity(senderAddr, senderIdentityKey, "receiving");
      if (!trusted) {
        throw new Error("Untrusted sender identity in sealed SenderKey message");
      }
      const pt = await LibSignal.groupDecrypt(
        toProtocolAddress(senderAddr),
        new CallbackSenderKeyStore(stores),
        usmc.contents()
      );
      return {
        plaintext: toUint8Array(pt),
        senderUuid,
        senderE164,
        senderDeviceId,
        senderIdentityKey,
        ciphertextMessageType: msgType,
        groupId,
      };
    }

    // 1:1 Whisper or PreKey: delegate to official libsignal sealedSenderDecryptMessage
    // for full sender-certificate-to-session identity key binding.
    const result = await LibSignal.sealedSenderDecryptMessage(
      Buffer.from(sealedMessage),
      trustRoot,
      timestampMs,
      null,
      localUuid,
      localDeviceId,
      new CallbackSessionStore(stores),
      identityStore,
      new CallbackPreKeyStore(stores),
      new CallbackSignedPreKeyStore(stores),
      new CallbackKyberPreKeyStore(stores)
    );
    return {
      plaintext: toUint8Array(result.message()),
      senderUuid: result.senderUuid(),
      senderE164: result.senderE164() ?? senderE164,
      senderDeviceId: result.deviceId(),
      senderIdentityKey,
      ciphertextMessageType: msgType,
      groupId,
    };
  }
}
