import {
  KeyHelper,
  SessionBuilder,
  SessionCipher,
  SignalProtocolAddress,
  FingerprintGenerator,
  type DeviceType,
} from "@privacyresearch/libsignal-protocol-typescript";

import type { PreKeyBundleDto } from "@/lib/api/api-types";
import { DbLockedError } from "@/lib/db/db-errors";
import type { ICryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { ISessionStore } from "@/lib/db/session-store";

import { base64ToBytes } from "@/lib/crypto/encoding";
import {
  arrayBufferToBytes,
  arrayBufferToUtf8,
  binaryStringToBytes,
  bytesToArrayBuffer,
  utf8ToArrayBuffer,
} from "@/lib/crypto/buffer-utils";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { yieldToEventLoop } from "@/lib/crypto/yield-to-event-loop";
import { SignalProtocolStore } from "./signal-protocol-store";
import type { GeneratePreKeysOptions, IdentityKeyPair, PreKey, SignedPreKey } from "@/lib/crypto/types";
import { SIGNAL_ADDRESS_DEVICE_ID } from "@/lib/crypto/signal-address";

function addressFor(peerAddressId: string): SignalProtocolAddress {
  return new SignalProtocolAddress(peerAddressId, SIGNAL_ADDRESS_DEVICE_ID);
}

function bundleToDevice(bundle: PreKeyBundleDto): DeviceType {
  return {
    identityKey: bytesToArrayBuffer(base64ToBytes(bundle.identityKeyPublicBase64)),
    registrationId: bundle.registrationId,
    signedPreKey: {
      keyId: bundle.signedPreKey.keyId,
      publicKey: bytesToArrayBuffer(
        base64ToBytes(bundle.signedPreKey.publicKeyBase64),
      ),
      signature: bytesToArrayBuffer(
        base64ToBytes(bundle.signedPreKey.signatureBase64),
      ),
    },
    preKey: bundle.oneTimePreKey
      ? {
          keyId: bundle.oneTimePreKey.keyId,
          publicKey: bytesToArrayBuffer(
            base64ToBytes(bundle.oneTimePreKey.publicKeyBase64),
          ),
        }
      : undefined,
  };
}

function keyPairToIdentity(pair: {
  pubKey: ArrayBuffer;
  privKey: ArrayBuffer;
}): IdentityKeyPair {
  return {
    publicKey: arrayBufferToBytes(pair.pubKey),
    privateKey: arrayBufferToBytes(pair.privKey),
  };
}

export class SignalEngine {
  private store: SignalProtocolStore | null = null;

  constructor(
    private readonly identityStore: IIdentityStore,
    private readonly cryptoKeyStore: ICryptoKeyStore,
    private readonly sessionStore: ISessionStore,
  ) {}

  private getProtocolStore(): SignalProtocolStore {
    if (!this.store) {
      this.store = new SignalProtocolStore(
        this.identityStore,
        this.cryptoKeyStore,
        this.sessionStore,
      );
    }
    return this.store;
  }

  async generateIdentityKeyPair(): Promise<IdentityKeyPair> {
    await ensureSignalInitialized();
    const pair = await KeyHelper.generateIdentityKeyPair();
    return keyPairToIdentity(pair);
  }

  async generateRegistrationId(): Promise<number> {
    await ensureSignalInitialized();
    return KeyHelper.generateRegistrationId();
  }

  async generateSignedPreKey(
    identity: IdentityKeyPair,
    keyId: number,
  ): Promise<SignedPreKey> {
    await ensureSignalInitialized();
    const pair = {
      pubKey: bytesToArrayBuffer(identity.publicKey),
      privKey: bytesToArrayBuffer(identity.privateKey),
    };
    const spk = await KeyHelper.generateSignedPreKey(pair, keyId);
    return {
      keyId: spk.keyId,
      publicKey: arrayBufferToBytes(spk.keyPair.pubKey),
      privateKey: arrayBufferToBytes(spk.keyPair.privKey),
      signature: arrayBufferToBytes(spk.signature),
    };
  }

  async generatePreKeys(
    startId: number,
    count: number,
    opts?: GeneratePreKeysOptions,
  ): Promise<PreKey[]> {
    await ensureSignalInitialized();
    const yieldEvery = opts?.yieldEvery ?? 0;
    const keys: PreKey[] = [];
    for (let i = 0; i < count; i++) {
      if (yieldEvery > 0 && i > 0 && i % yieldEvery === 0) {
        // Each key is a CPU-bound curve operation on the single JS thread: give taps a turn.
        await yieldToEventLoop();
        if (opts?.shouldContinue && !opts.shouldContinue()) {
          // Same quiet-cancel signal a lock mid-operation produces (callers already ignore it).
          throw new DbLockedError();
        }
      }
      const pk = await KeyHelper.generatePreKey(startId + i);
      keys.push({
        keyId: pk.keyId,
        publicKey: arrayBufferToBytes(pk.keyPair.pubKey),
        privateKey: arrayBufferToBytes(pk.keyPair.privKey),
      });
    }
    return keys;
  }

  async hasSession(peerAddressId: string): Promise<boolean> {
    await ensureSignalInitialized();
    const store = this.getProtocolStore();
    const session = await store.loadSession(
      addressFor(peerAddressId).toString(),
    );
    return Boolean(session);
  }

  async ensureSession(
    peerAddressId: string,
    bundle: PreKeyBundleDto,
  ): Promise<void> {
    await ensureSignalInitialized();
    const store = this.getProtocolStore();
    const address = addressFor(peerAddressId);
    const session = await store.loadSession(address.toString());
    if (session) return;

    const builder = new SessionBuilder(store, address);
    await builder.processPreKey(bundleToDevice(bundle));
  }

  async encrypt(
    peerAddressId: string,
    plaintext: string,
  ): Promise<{ ciphertext: Uint8Array; messageType: 2 | 3 }> {
    await ensureSignalInitialized();
    const store = this.getProtocolStore();
    const cipher = new SessionCipher(store, addressFor(peerAddressId));
    const result = await cipher.encrypt(utf8ToArrayBuffer(plaintext));
    const rawBody = result.body as ArrayBuffer | string | undefined;
    // libsignal returns body as a binary string (byte = charCode). TextEncoder would
    // UTF-8-expand high bytes and break decrypt; map char codes 1:1 instead.
    const body =
      rawBody instanceof ArrayBuffer
        ? arrayBufferToBytes(rawBody)
        : typeof rawBody === "string"
          ? binaryStringToBytes(rawBody)
          : new Uint8Array(0);
    // libsignal-protocol-typescript reports WhisperMessage as type 1 once the
    // session is acknowledged; our wire/server use 2 (Whisper) / 3 (PreKeyWhisper).
    return {
      ciphertext: body,
      messageType: result.type === 3 ? 3 : 2,
    };
  }

  async decrypt(
    peerAddressId: string,
    messageType: 2 | 3,
    ciphertext: Uint8Array,
  ): Promise<string> {
    await ensureSignalInitialized();
    const store = this.getProtocolStore();
    const cipher = new SessionCipher(store, addressFor(peerAddressId));
    const buf = bytesToArrayBuffer(ciphertext);
    let plaintext: ArrayBuffer;
    if (messageType === 3) {
      plaintext = await cipher.decryptPreKeyWhisperMessage(buf, "binary");
    } else {
      plaintext = await cipher.decryptWhisperMessage(buf, "binary");
    }
    return arrayBufferToUtf8(plaintext);
  }

  async computeSafetyNumber(
    localPublic: Uint8Array,
    remotePublic: Uint8Array,
    localUserId: string,
    remoteUserId: string,
  ): Promise<string> {
    await ensureSignalInitialized();
    const gen = new FingerprintGenerator(5200);
    return gen.createFor(
      localUserId,
      bytesToArrayBuffer(localPublic),
      remoteUserId,
      bytesToArrayBuffer(remotePublic),
    );
  }
}
