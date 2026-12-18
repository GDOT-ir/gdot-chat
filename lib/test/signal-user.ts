/** A real libsignal user (in-memory stores) for crypto-level tests. */
import type { PreKeyBundleDto } from "@/lib/api/api-types";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { protocolAddressId, sessionStoreKey } from "@/lib/crypto/signal-address";
import {
  MemoryCryptoKeyStore,
  MemoryIdentityStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

export type Wire = { ciphertext: Uint8Array; messageType: 2 | 3 };

export interface SignalUser {
  label: string;
  engine: LibSignalAdapter;
  sessions: MemorySessionStore;
  identity: MemoryIdentityStore;
  userId: string;
  deviceId: string;
  addr: string;
  bundle(): PreKeyBundleDto;
  initiateTo(peer: SignalUser): Promise<void>;
  resetSessionWith(peer: SignalUser): Promise<void>;
  rawSession(peer: SignalUser): Promise<string>;
  send(peer: SignalUser, text: string): Promise<Wire>;
  receive(from: SignalUser, msg: Wire): Promise<string>;
}

export async function buildSignalUser(label: string, oneTimePreKeys = 12): Promise<SignalUser> {
  await ensureSignalInitialized();
  const identity = new MemoryIdentityStore();
  const cryptoKeys = new MemoryCryptoKeyStore();
  const sessions = new MemorySessionStore();
  const engine = new LibSignalAdapter(identity, cryptoKeys, sessions);
  const idPair = await engine.generateIdentityKeyPair();
  const registrationId = await engine.generateRegistrationId();
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  await cryptoKeys.saveIdentityPrivateKey(idPair.privateKey);
  await identity.saveLocalIdentity({
    userId,
    deviceId,
    username: `${label}_${crypto.randomUUID().slice(0, 6)}`,
    registrationId,
    identityKeyPublic: idPair.publicKey,
  });
  const spk = await engine.generateSignedPreKey(idPair, 1);
  await cryptoKeys.saveSignedPreKey(spk);
  const otks = await engine.generatePreKeys(1, oneTimePreKeys);
  await cryptoKeys.saveOneTimePreKeys(otks);
  const kyber = await engine.generateKyberPreKey(idPair, 1);
  await cryptoKeys.saveKyberPreKey({
    keyId: kyber.keyId,
    isLastResort: true,
    record: kyber.record,
    publicKey: kyber.publicKey,
    signature: kyber.signature,
  });
  const addr = protocolAddressId(userId, deviceId);
  let nextOtk = 0;
  return {
    label,
    engine,
    sessions,
    identity,
    userId,
    deviceId,
    addr,
    /** A fresh bundle (consumes the next one-time pre-key, like the server does). */
    bundle(): PreKeyBundleDto {
      const otk = otks[nextOtk++ % otks.length]!;
      return {
        userId,
        deviceId,
        registrationId,
        identityKeyPublicBase64: bytesToBase64(idPair.publicKey),
        signedPreKey: {
          keyId: spk.keyId,
          publicKeyBase64: bytesToBase64(spk.publicKey),
          signatureBase64: bytesToBase64(spk.signature),
        },
        oneTimePreKey: { keyId: otk.keyId, publicKeyBase64: bytesToBase64(otk.publicKey) },
        kyberPreKey: {
          keyId: kyber.keyId,
          publicKeyBase64: bytesToBase64(kyber.publicKey),
          signatureBase64: bytesToBase64(kyber.signature),
        },
      };
    },
    /** Start a session to `peer` (like SignalService.ensureSession). */
    async initiateTo(peer: SignalUser) {
      await engine.ensureSession(peer.addr, peer.bundle());
    },
    /** What SyncService.handleSessionResetRequested does: drop the stored session. */
    async resetSessionWith(peer: SignalUser) {
      await sessions.delete(sessionStoreKey(peer.userId, peer.deviceId));
      await sessions.delete(peer.deviceId + ".1");
      await sessions.delete(peer.addr);
      engine.clearCache();
    },
    /** Raw persisted session record for `peer` (to assert nothing was written). */
    async rawSession(peer: SignalUser): Promise<string> {
      const rec =
        (await sessions.get(peer.deviceId + ".1")) ??
        (await sessions.get(sessionStoreKey(peer.userId, peer.deviceId)));
      return rec ? Buffer.from(rec.serialized).toString("base64") : "";
    },
    send(peer: SignalUser, text: string) {
      return engine.encrypt(peer.addr, text);
    },
    async receive(from: SignalUser, msg: { ciphertext: Uint8Array; messageType: 2 | 3 }) {
      return engine.decrypt(from.addr, msg.ciphertext, msg.messageType);
    },
  };
}
