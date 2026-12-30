import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import {
  getGdotLibSignalNativeModule,
  type GdotLibSignalNativeModule,
  type NativeStoreMutations,
  type NativeStoreSnapshot,
} from "../../../modules/gdot-libsignal/src";
import type { RegistrationKeyBundle } from "../types";
import {
  SignalCiphertextType,
  type SignalAddress,
  type SignalCiphertext,
  type SignalCryptoProvider,
  type SignalCryptoStores,
  type SignalKeyPair,
  type SignalKyberPreKeyGenerated,
  type SignalPreKeyBundle,
  type SignalSafetyNumber,
  type SignalSealedEncryptOptions,
  type SignalSealedSenderDecryptionResult,
  type SignalSenderCertificateInfo,
} from "../signal-crypto-provider";

function addrKey(address: SignalAddress): string {
  return address.name + ":" + String(address.deviceId);
}

function parseAddrKey(key: string): SignalAddress {
  const idx = key.lastIndexOf(":");
  return {
    name: key.slice(0, idx),
    deviceId: Number(key.slice(idx + 1)),
  };
}

function senderKeyMapKey(address: SignalAddress, distributionId: string): string {
  return address.name + ":" + String(address.deviceId) + ":" + distributionId;
}

function parseSenderKeyMapKey(key: string): { sender: SignalAddress; distributionId: string } {
  const last = key.lastIndexOf(":");
  const distributionId = key.slice(last + 1);
  const sender = parseAddrKey(key.slice(0, last));
  return { sender, distributionId };
}

async function buildBaseSnapshot(
  stores: SignalCryptoStores,
  options: {
    addresses?: SignalAddress[];
    includeAllSessions?: boolean;
    includeAllIdentities?: boolean;
    includeAllPreKeys?: boolean;
    includeAllSignedPreKeys?: boolean;
    includeAllKyberPreKeys?: boolean;
    includeAllSenderKeys?: boolean;
    senderKeys?: { sender: SignalAddress; distributionId: string }[];
  } = {}
): Promise<NativeStoreSnapshot> {
  const [localId, localRegId] = await Promise.all([
    stores.identity.getLocalIdentityKeyPair(),
    stores.identity.getLocalRegistrationId(),
  ]);

  const sessions: Record<string, string> = {};
  const identities: Record<string, string> = {};
  const preKeys: Record<string, string> = {};
  const signedPreKeys: Record<string, string> = {};
  const kyberPreKeys: Record<string, string> = {};
  const senderKeys: Record<string, string> = {};

  if (options.includeAllSessions && stores.session.listSessions) {
    for (const s of await stores.session.listSessions()) {
      sessions[addrKey(s.address)] = bytesToBase64(s.record);
    }
  } else if (options.addresses) {
    for (const addr of options.addresses) {
      const rec = await stores.session.loadSession(addr);
      if (rec) sessions[addrKey(addr)] = bytesToBase64(rec);
    }
  }

  if (options.includeAllIdentities && stores.identity.listRemoteIdentities) {
    for (const id of await stores.identity.listRemoteIdentities()) {
      identities[addrKey(id.address)] = bytesToBase64(id.identityKey);
    }
  } else if (options.addresses) {
    for (const addr of options.addresses) {
      const key = await stores.identity.getRemoteIdentity(addr);
      if (key) identities[addrKey(addr)] = bytesToBase64(key);
    }
  }

  if (options.includeAllPreKeys && stores.preKey.listPreKeys) {
    for (const pk of await stores.preKey.listPreKeys()) {
      preKeys[String(pk.keyId)] = bytesToBase64(pk.record);
    }
  }

  if (options.includeAllSignedPreKeys && stores.signedPreKey.listSignedPreKeys) {
    for (const spk of await stores.signedPreKey.listSignedPreKeys()) {
      signedPreKeys[String(spk.keyId)] = bytesToBase64(spk.record);
    }
  }

  if (options.includeAllKyberPreKeys && stores.kyberPreKey.listKyberPreKeys) {
    for (const kpk of await stores.kyberPreKey.listKyberPreKeys()) {
      kyberPreKeys[String(kpk.keyId)] = bytesToBase64(kpk.record);
    }
  }

  if (options.includeAllSenderKeys && stores.senderKey.listSenderKeys) {
    for (const sk of await stores.senderKey.listSenderKeys()) {
      senderKeys[senderKeyMapKey(sk.sender, sk.distributionId)] = bytesToBase64(sk.record);
    }
  } else if (options.senderKeys) {
    for (const sk of options.senderKeys) {
      const rec = await stores.senderKey.loadSenderKey(sk.sender, sk.distributionId);
      if (rec) senderKeys[senderKeyMapKey(sk.sender, sk.distributionId)] = bytesToBase64(rec);
    }
  }

  return {
    localIdentityPublicKeyBase64: bytesToBase64(localId.publicKey),
    localIdentityPrivateKeyBase64: bytesToBase64(localId.privateKey),
    localRegistrationId: localRegId,
    trustOnFirstUse: true,
    sessions,
    identities,
    preKeys,
    signedPreKeys,
    kyberPreKeys,
    senderKeys,
  };
}

async function applyMutations(
  stores: SignalCryptoStores,
  mutations: NativeStoreMutations
): Promise<void> {
  for (const [k, v] of Object.entries(mutations.updatedSessions)) {
    await stores.session.saveSession(parseAddrKey(k), base64ToBytes(v));
  }
  for (const [k, v] of Object.entries(mutations.updatedIdentities)) {
    await stores.identity.saveRemoteIdentity(parseAddrKey(k), base64ToBytes(v));
  }
  for (const id of mutations.removedPreKeyIds) {
    await stores.preKey.removePreKey(id);
  }
  for (const used of mutations.usedKyberPreKeys) {
    await stores.kyberPreKey.markKyberPreKeyUsed(
      used.kyberPreKeyId,
      used.signedPreKeyId,
      base64ToBytes(used.baseKeyBase64)
    );
  }
  for (const [k, v] of Object.entries(mutations.updatedSenderKeys)) {
    const { sender, distributionId } = parseSenderKeyMapKey(k);
    await stores.senderKey.saveSenderKey(sender, distributionId, base64ToBytes(v));
  }
}

export class NativeLibSignalProvider implements SignalCryptoProvider {
  readonly name = "native-libsignal" as const;
  private readonly native: GdotLibSignalNativeModule;

  constructor(nativeModule?: GdotLibSignalNativeModule) {
    const resolved = nativeModule ?? getGdotLibSignalNativeModule();
    if (!resolved) {
      throw new Error("GdotLibSignal native module is not available on this platform");
    }
    this.native = resolved;
  }

  async generateIdentityKeyPair(): Promise<SignalKeyPair> {
    const res = await this.native.generateIdentityKeyPair();
    return {
      publicKey: base64ToBytes(res.publicKeyBase64),
      privateKey: base64ToBytes(res.privateKeyBase64),
    };
  }

  async generateRegistrationId(): Promise<number> {
    return this.native.generateRegistrationId();
  }

  async generateEcKeyPair(): Promise<SignalKeyPair> {
    const res = await this.native.generateEcKeyPair();
    return {
      publicKey: base64ToBytes(res.publicKeyBase64),
      privateKey: base64ToBytes(res.privateKeyBase64),
    };
  }

  async xeddsaSign(privateKey: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
    const sig = await this.native.xeddsaSign(bytesToBase64(privateKey), bytesToBase64(message));
    return base64ToBytes(sig);
  }

  async xeddsaVerify(
    publicKey: Uint8Array,
    message: Uint8Array,
    signature: Uint8Array
  ): Promise<boolean> {
    return this.native.xeddsaVerify(
      bytesToBase64(publicKey),
      bytesToBase64(message),
      bytesToBase64(signature)
    );
  }

  async generateSafetyNumber(params: {
    iterations: number;
    version: number;
    localIdentifier: Uint8Array;
    localIdentityKey: Uint8Array;
    remoteIdentifier: Uint8Array;
    remoteIdentityKey: Uint8Array;
  }): Promise<SignalSafetyNumber> {
    const res = await this.native.generateSafetyNumber({
      iterations: params.iterations,
      version: params.version,
      localIdentifierBase64: bytesToBase64(params.localIdentifier),
      localIdentityKeyBase64: bytesToBase64(params.localIdentityKey),
      remoteIdentifierBase64: bytesToBase64(params.remoteIdentifier),
      remoteIdentityKeyBase64: bytesToBase64(params.remoteIdentityKey),
    });
    return {
      displayable: res.displayable,
      scannable: base64ToBytes(res.scannableBase64),
    };
  }

  async createPreKeyRecord(keyId: number, keyPair: SignalKeyPair): Promise<Uint8Array> {
    const b64 = await this.native.createPreKeyRecord(
      keyId,
      bytesToBase64(keyPair.publicKey),
      bytesToBase64(keyPair.privateKey)
    );
    return base64ToBytes(b64);
  }

  async createSignedPreKeyRecord(
    keyId: number,
    timestamp: number,
    keyPair: SignalKeyPair,
    signature: Uint8Array
  ): Promise<Uint8Array> {
    const b64 = await this.native.createSignedPreKeyRecord(
      keyId,
      timestamp,
      bytesToBase64(keyPair.publicKey),
      bytesToBase64(keyPair.privateKey),
      bytesToBase64(signature)
    );
    return base64ToBytes(b64);
  }

  async createKyberPreKeyRecord(
    keyId: number,
    timestamp: number,
    identityPrivateKey: Uint8Array
  ): Promise<SignalKyberPreKeyGenerated> {
    const res = await this.native.createKyberPreKeyRecord(
      keyId,
      timestamp,
      bytesToBase64(identityPrivateKey)
    );
    return {
      keyId,
      timestamp,
      record: base64ToBytes(res.recordBase64),
      publicKey: base64ToBytes(res.publicKeyBase64),
      signature: base64ToBytes(res.signatureBase64),
    };
  }

  supportsRegistrationKeyBundle(): boolean {
    return typeof this.native.generateRegistrationKeyBundle === "function";
  }

  /** One JS↔native round-trip for the whole registration bundle; undefined = use per-key fallback. */
  async generateRegistrationKeyBundle(
    oneTimeCount: number,
    kyberCount: number,
  ): Promise<RegistrationKeyBundle | undefined> {
    if (typeof this.native.generateRegistrationKeyBundle !== "function") return undefined;
    const res = await this.native.generateRegistrationKeyBundle(oneTimeCount, kyberCount, Date.now());
    const decodedSecrets: Uint8Array[] = [];
    const secret = (value: string): Uint8Array => {
      const bytes = base64ToBytes(value);
      decodedSecrets.push(bytes);
      return bytes;
    };
    try {
      if (
        res.oneTimePreKeys.length !== oneTimeCount ||
        res.kyberPreKeys.length !== kyberCount ||
        res.signedPreKey.keyId !== 1
      ) {
        throw new Error("Native registration key bundle is incomplete");
      }
      const identity = {
        publicKey: base64ToBytes(res.identity.publicKeyBase64),
        privateKey: secret(res.identity.privateKeyBase64),
      };
      const signedPreKey = {
        keyId: res.signedPreKey.keyId,
        publicKey: base64ToBytes(res.signedPreKey.publicKeyBase64),
        privateKey: secret(res.signedPreKey.privateKeyBase64),
        signature: base64ToBytes(res.signedPreKey.signatureBase64),
      };
      const oneTimePreKeys = res.oneTimePreKeys.map((k, i) => {
        if (k.keyId !== i + 1) throw new Error("Native registration prekey id is invalid");
        return {
          keyId: k.keyId,
          publicKey: base64ToBytes(k.publicKeyBase64),
          privateKey: secret(k.privateKeyBase64),
        };
      });
      const kyberPreKeys = res.kyberPreKeys.map((k, i) => {
        if (k.keyId !== i + 1 || k.isLastResort !== (i === 0)) {
          throw new Error("Native registration Kyber prekey is invalid");
        }
        return {
          keyId: k.keyId,
          isLastResort: k.isLastResort,
          record: secret(k.recordBase64),
          publicKey: base64ToBytes(k.publicKeyBase64),
          signature: base64ToBytes(k.signatureBase64),
        };
      });
      return { identity, registrationId: res.registrationId, signedPreKey, oneTimePreKeys, kyberPreKeys };
    } catch (e) {
      for (const bytes of decodedSecrets) bytes.fill(0);
      throw e;
    }
  }

  async hasCurrentSessionState(record: Uint8Array): Promise<boolean> {
    if (record.length === 0) return false;
    if (typeof this.native.hasCurrentSessionState === "function") {
      return this.native.hasCurrentSessionState(bytesToBase64(record));
    }
    return true;
  }

  async processPreKeyBundle(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    bundle: SignalPreKeyBundle
  ): Promise<void> {
    const snapshot = await buildBaseSnapshot(stores, { addresses: [remoteAddress] });
    const mutations = await this.native.processPreKeyBundle({
      ...snapshot,
      remoteAddress,
      localAddress,
      bundle: {
        registrationId: bundle.registrationId,
        deviceId: bundle.deviceId,
        preKeyId: bundle.preKeyId ?? null,
        preKeyPublicBase64: bundle.preKeyPublic ? bytesToBase64(bundle.preKeyPublic) : null,
        signedPreKeyId: bundle.signedPreKeyId,
        signedPreKeyPublicBase64: bytesToBase64(bundle.signedPreKeyPublic),
        signedPreKeySignatureBase64: bytesToBase64(bundle.signedPreKeySignature),
        identityKeyBase64: bytesToBase64(bundle.identityKey),
        kyberPreKeyId: bundle.kyberPreKeyId,
        kyberPreKeyPublicBase64: bytesToBase64(bundle.kyberPreKeyPublic),
        kyberPreKeySignatureBase64: bytesToBase64(bundle.kyberPreKeySignature),
      },
    });
    await applyMutations(stores, mutations);
  }

  async signalEncrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    plaintext: Uint8Array
  ): Promise<SignalCiphertext> {
    const snapshot = await buildBaseSnapshot(stores, { addresses: [remoteAddress] });
    const res = await this.native.signalEncrypt({
      ...snapshot,
      remoteAddress,
      localAddress,
      plaintextBase64: bytesToBase64(plaintext),
    });
    await applyMutations(stores, res.mutations);
    return {
      type: res.type,
      body: base64ToBytes(res.bodyBase64),
    };
  }

  async signalDecrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localAddress: SignalAddress,
    ciphertext: SignalCiphertext
  ): Promise<Uint8Array> {
    if (ciphertext.type === SignalCiphertextType.PREKEY) {
      const snapshot = await buildBaseSnapshot(stores, {
        addresses: [remoteAddress],
        includeAllPreKeys: true,
        includeAllSignedPreKeys: true,
        includeAllKyberPreKeys: true,
      });
      const res = await this.native.signalDecryptPreKey({
        ...snapshot,
        remoteAddress,
        localAddress,
        bodyBase64: bytesToBase64(ciphertext.body),
      });
      await applyMutations(stores, res.mutations);
      return base64ToBytes(res.plaintextBase64);
    }

    if (ciphertext.type === SignalCiphertextType.WHISPER) {
      const snapshot = await buildBaseSnapshot(stores, { addresses: [remoteAddress] });
      const res = await this.native.signalDecrypt({
        ...snapshot,
        remoteAddress,
        localAddress,
        bodyBase64: bytesToBase64(ciphertext.body),
      });
      await applyMutations(stores, res.mutations);
      return base64ToBytes(res.plaintextBase64);
    }

    throw new Error("Unsupported 1:1 ciphertext type: " + String(ciphertext.type));
  }

  async createSenderKeyDistributionMessage(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionId: string
  ): Promise<Uint8Array> {
    const snapshot = await buildBaseSnapshot(stores, {
      senderKeys: [{ sender: senderAddress, distributionId }],
    });
    const res = await this.native.createSenderKeyDistributionMessage({
      ...snapshot,
      senderAddress,
      distributionId,
    });
    await applyMutations(stores, res.mutations);
    return base64ToBytes(res.messageBase64);
  }

  async processSenderKeyDistributionMessage(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionMessage: Uint8Array
  ): Promise<void> {
    const snapshot = await buildBaseSnapshot(stores, { includeAllSenderKeys: true });
    const mutations = await this.native.processSenderKeyDistributionMessage({
      ...snapshot,
      senderAddress,
      messageBase64: bytesToBase64(distributionMessage),
    });
    await applyMutations(stores, mutations);
  }

  async groupEncrypt(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    distributionId: string,
    plaintext: Uint8Array
  ): Promise<SignalCiphertext> {
    const snapshot = await buildBaseSnapshot(stores, {
      senderKeys: [{ sender: senderAddress, distributionId }],
    });
    const res = await this.native.groupEncrypt({
      ...snapshot,
      senderAddress,
      distributionId,
      plaintextBase64: bytesToBase64(plaintext),
    });
    await applyMutations(stores, res.mutations);
    return {
      type: res.type,
      body: base64ToBytes(res.bodyBase64),
    };
  }

  async groupDecrypt(
    stores: SignalCryptoStores,
    senderAddress: SignalAddress,
    ciphertext: Uint8Array
  ): Promise<Uint8Array> {
    const snapshot = await buildBaseSnapshot(stores, { includeAllSenderKeys: true });
    const res = await this.native.groupDecrypt({
      ...snapshot,
      senderAddress,
      bodyBase64: bytesToBase64(ciphertext),
    });
    await applyMutations(stores, res.mutations);
    return base64ToBytes(res.plaintextBase64);
  }

  async validateSenderCertificate(
    certificateBytes: Uint8Array,
    trustRootPublicKey: Uint8Array,
    timestampMs: number
  ): Promise<SignalSenderCertificateInfo> {
    const res = await this.native.validateSenderCertificate(
      bytesToBase64(certificateBytes),
      bytesToBase64(trustRootPublicKey),
      timestampMs
    );
    return {
      valid: res.valid,
      senderUuid: res.senderUuid,
      senderE164: res.senderE164 ?? null,
      senderDeviceId: res.senderDeviceId,
      senderIdentityKey: base64ToBytes(res.senderIdentityKeyBase64),
      expiration: res.expiration,
      serverKeyId: res.serverKeyId,
    };
  }

  async sealedSenderEncryptMessage(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localUuid: string,
    localDeviceId: number,
    senderCertificate: Uint8Array,
    plaintext: Uint8Array
  ): Promise<Uint8Array> {
    const snapshot = await buildBaseSnapshot(stores, { addresses: [remoteAddress] });
    const res = await this.native.sealedSenderEncryptMessage({
      ...snapshot,
      remoteAddress,
      localUuid,
      localDeviceId,
      senderCertificateBase64: bytesToBase64(senderCertificate),
      plaintextBase64: bytesToBase64(plaintext),
    });
    await applyMutations(stores, res.mutations);
    return base64ToBytes(res.sealedBase64);
  }

  async sealedSenderEncrypt(
    stores: SignalCryptoStores,
    remoteAddress: SignalAddress,
    localUuid: string,
    localDeviceId: number,
    senderCertificate: Uint8Array,
    innerMessage: SignalCiphertext,
    options?: SignalSealedEncryptOptions
  ): Promise<Uint8Array> {
    const snapshot = await buildBaseSnapshot(stores, { addresses: [remoteAddress] });
    const res = await this.native.sealedSenderEncrypt({
      ...snapshot,
      remoteAddress,
      localUuid,
      localDeviceId,
      senderCertificateBase64: bytesToBase64(senderCertificate),
      innerType: innerMessage.type,
      innerBodyBase64: bytesToBase64(innerMessage.body),
      contentHint: options?.contentHint,
      groupIdBase64: options?.groupId ? bytesToBase64(options.groupId) : null,
    });
    await applyMutations(stores, res.mutations);
    return base64ToBytes(res.sealedBase64);
  }

  async sealedSenderMultiRecipientEncrypt(
    stores: SignalCryptoStores,
    recipients: SignalAddress[],
    localUuid: string,
    localDeviceId: number,
    senderCertificate: Uint8Array,
    innerMessage: SignalCiphertext,
    options?: SignalSealedEncryptOptions
  ): Promise<Uint8Array> {
    const snapshot = await buildBaseSnapshot(stores, { addresses: recipients });
    const res = await this.native.sealedSenderMultiRecipientEncrypt({
      ...snapshot,
      recipients,
      localUuid,
      localDeviceId,
      senderCertificateBase64: bytesToBase64(senderCertificate),
      innerType: innerMessage.type,
      innerBodyBase64: bytesToBase64(innerMessage.body),
      contentHint: options?.contentHint,
      groupIdBase64: options?.groupId ? bytesToBase64(options.groupId) : null,
    });
    await applyMutations(stores, res.mutations);
    return base64ToBytes(res.multiRecipientBase64);
  }

  async sealedSenderDecryptMessage(
    stores: SignalCryptoStores,
    localUuid: string,
    localDeviceId: number,
    trustRootPublicKey: Uint8Array,
    timestampMs: number,
    sealedMessage: Uint8Array
  ): Promise<SignalSealedSenderDecryptionResult> {
    const snapshot = await buildBaseSnapshot(stores, {
      includeAllSessions: true,
      includeAllIdentities: true,
      includeAllPreKeys: true,
      includeAllSignedPreKeys: true,
      includeAllKyberPreKeys: true,
      includeAllSenderKeys: true,
    });
    const res = await this.native.sealedSenderDecryptMessage({
      ...snapshot,
      localUuid,
      localDeviceId,
      trustRootBase64: bytesToBase64(trustRootPublicKey),
      timestampMs,
      sealedBase64: bytesToBase64(sealedMessage),
    });
    await applyMutations(stores, res.mutations);
    return {
      plaintext: base64ToBytes(res.plaintextBase64),
      senderUuid: res.senderUuid,
      senderE164: res.senderE164 ?? null,
      senderDeviceId: res.senderDeviceId,
      senderIdentityKey: res.senderIdentityKeyBase64 ? base64ToBytes(res.senderIdentityKeyBase64) : undefined,
      ciphertextMessageType: res.ciphertextMessageType,
      groupId: res.groupIdBase64 ? base64ToBytes(res.groupIdBase64) : null,
    };
  }
}
