import { gcm } from "@noble/ciphers/aes.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { getRandomBytes } from "expo-crypto";

import { bytesToBase64, base64ToBytes } from "@/lib/crypto/encoding";
import { getSignalCurve } from "@/lib/crypto/init-signal";

/** Wire message type for group SenderKey ciphertext (server fan-out). */
export const SENDER_KEY_MESSAGE_TYPE = 4;

/**
 * Sender Keys wire/protocol version.
 *
 * v1 (legacy, REJECTED): chain key + symmetric HMAC key shared with every member,
 *   so any member could forge messages "from" any other member (SEC-05).
 * v2 (current): chain key + per-sender-key Curve25519 signing key pair. Only the
 *   public signing key is distributed; each ciphertext carries an XEdDSA signature
 *   over `0x02 ‖ u32be(keyId) ‖ u32be(iteration) ‖ nonce ‖ ciphertext`.
 *
 * Migration policy: SQLCipher migration 014 deletes every v1 sender-key state;
 * own keys are re-created as v2 on next send / start-up catch-up and redistributed,
 * peers' keys are re-requested. v1 distributions and v1 ciphertexts are consumed and
 * dropped (never stored, never decrypted). There is no mixed-mode window.
 */
export const SENDER_KEY_PROTOCOL_VERSION = 2 as const;

const CHAIN_INFO = new TextEncoder().encode("gdot-sender-chain-v1");
const MSG_INFO = new TextEncoder().encode("gdot-sender-msg-v1");
const SIGNATURE_DOMAIN_BYTE = 0x02;

/** libsignal DJB-encoded Curve25519 public key: 0x05 ‖ 32 bytes. */
export const SIGNING_PUBLIC_KEY_LENGTH = 33;
const SIGNATURE_LENGTH = 64;

export type SenderKeyState = {
  keyId: number;
  iteration: number;
  chainKey: Uint8Array;
  /** Public XEdDSA verification key (33-byte DJB form). Distributed to members. */
  signingPublicKey: Uint8Array;
  /** Private signing key — present ONLY for our own sending keys. Never distributed. */
  signingPrivateKey: Uint8Array | null;
};

export type SenderKeyDistribution = {
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  keyId: number;
  iteration: number;
  chainKey: Uint8Array;
  signingPublicKey: Uint8Array;
};

export type SenderKeyDistributionWire = {
  v: typeof SENDER_KEY_PROTOCOL_VERSION;
  t: "sender_key_distribution";
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  keyId: number;
  iteration: number;
  chainKeyB64: string;
  signingPublicKeyB64: string;
};

export type SenderKeyCiphertextWire = {
  v: typeof SENDER_KEY_PROTOCOL_VERSION;
  keyId: number;
  iteration: number;
  ciphertextB64: string;
  nonceB64: string;
  signatureB64: string;
};

export type ParsedDistribution =
  | { kind: "v2"; distribution: SenderKeyDistribution }
  /** Recognizable SKD of an older/unknown version — consume and drop. */
  | { kind: "unsupported"; version: unknown };

function hkdfLike(seed: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  const prk = hmac(sha256, new Uint8Array(32), seed);
  const out = hmac(sha256, prk, info);
  return out.slice(0, len);
}

function ratchetChainKey(chainKey: Uint8Array): {
  nextChain: Uint8Array;
  messageKey: Uint8Array;
} {
  const messageKey = hkdfLike(chainKey, MSG_INFO, 32);
  const nextChain = hkdfLike(chainKey, CHAIN_INFO, 32);
  return { nextChain, messageKey };
}

/** Advance a chain key `steps` times (used to check distribution consistency). */
export function advanceChainKey(chainKey: Uint8Array, steps: number): Uint8Array {
  let ck = new Uint8Array(chainKey);
  for (let i = 0; i < steps; i++) ck = new Uint8Array(ratchetChainKey(ck).nextChain);
  return ck;
}

function randomKeyId(): number {
  const b = getRandomBytes(4);
  return (
    ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function isValidSigningPublicKey(key: Uint8Array): boolean {
  return key.length === SIGNING_PUBLIC_KEY_LENGTH && key[0] === 0x05;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a[i]! ^ b[i]!;
  return x === 0;
}

export async function createSendingSenderKeyState(
  keyId?: number,
): Promise<SenderKeyState> {
  const curve = await getSignalCurve();
  const pair = curve.generateKeyPair();
  return {
    keyId: keyId ?? randomKeyId(),
    iteration: 0,
    chainKey: getRandomBytes(32),
    signingPublicKey: new Uint8Array(pair.pubKey),
    signingPrivateKey: new Uint8Array(pair.privKey),
  };
}

export function toDistribution(
  groupId: string,
  senderUserId: string,
  senderDeviceId: string,
  state: SenderKeyState,
): SenderKeyDistribution {
  return {
    groupId,
    senderUserId,
    senderDeviceId,
    keyId: state.keyId,
    iteration: state.iteration,
    chainKey: new Uint8Array(state.chainKey),
    // Public half only — the private signing key never leaves this device.
    signingPublicKey: new Uint8Array(state.signingPublicKey),
  };
}

export function serializeDistribution(d: SenderKeyDistribution): string {
  const wire: SenderKeyDistributionWire = {
    v: SENDER_KEY_PROTOCOL_VERSION,
    t: "sender_key_distribution",
    groupId: d.groupId,
    senderUserId: d.senderUserId,
    senderDeviceId: d.senderDeviceId,
    keyId: d.keyId,
    iteration: d.iteration,
    chainKeyB64: bytesToBase64(d.chainKey),
    signingPublicKeyB64: bytesToBase64(d.signingPublicKey),
  };
  return JSON.stringify(wire);
}

/**
 * Classify a 1:1 control plaintext as a sender-key distribution.
 * Returns null when it is not an SKD at all (so callers can try other kinds).
 */
export function parseDistributionMessage(plaintext: string): ParsedDistribution | null {
  let j: Partial<SenderKeyDistributionWire> & { v?: unknown; t?: unknown };
  try {
    j = JSON.parse(plaintext) as typeof j;
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || j.t !== "sender_key_distribution") return null;
  if (j.v !== SENDER_KEY_PROTOCOL_VERSION) {
    return { kind: "unsupported", version: j.v };
  }
  if (
    typeof j.groupId !== "string" ||
    typeof j.senderUserId !== "string" ||
    typeof j.senderDeviceId !== "string" ||
    typeof j.keyId !== "number" ||
    typeof j.iteration !== "number" ||
    !Number.isInteger(j.keyId) ||
    !Number.isInteger(j.iteration) ||
    j.iteration < 0 ||
    typeof j.chainKeyB64 !== "string" ||
    typeof j.signingPublicKeyB64 !== "string"
  ) {
    return { kind: "unsupported", version: j.v };
  }
  let chainKey: Uint8Array;
  let signingPublicKey: Uint8Array;
  try {
    chainKey = base64ToBytes(j.chainKeyB64);
    signingPublicKey = base64ToBytes(j.signingPublicKeyB64);
  } catch {
    return { kind: "unsupported", version: j.v };
  }
  if (chainKey.length !== 32 || !isValidSigningPublicKey(signingPublicKey)) {
    return { kind: "unsupported", version: j.v };
  }
  return {
    kind: "v2",
    distribution: {
      groupId: j.groupId,
      senderUserId: j.senderUserId,
      senderDeviceId: j.senderDeviceId,
      keyId: j.keyId,
      iteration: j.iteration,
      chainKey,
      signingPublicKey,
    },
  };
}

/** v2 distribution or null (legacy/invalid/not an SKD). */
export function parseDistribution(plaintext: string): SenderKeyDistribution | null {
  const parsed = parseDistributionMessage(plaintext);
  return parsed?.kind === "v2" ? parsed.distribution : null;
}

export function stateFromDistribution(d: SenderKeyDistribution): SenderKeyState {
  return {
    keyId: d.keyId,
    iteration: d.iteration,
    chainKey: new Uint8Array(d.chainKey),
    signingPublicKey: new Uint8Array(d.signingPublicKey),
    signingPrivateKey: null,
  };
}

/** Bytes covered by the per-message signature (exported for adversarial tests). */
export function senderKeySignaturePayload(
  keyId: number,
  iteration: number,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const header = new Uint8Array(9);
  const view = new DataView(header.buffer);
  header[0] = SIGNATURE_DOMAIN_BYTE;
  view.setUint32(1, keyId >>> 0, false);
  view.setUint32(5, iteration >>> 0, false);
  const out = new Uint8Array(header.length + nonce.length + ciphertext.length);
  out.set(header, 0);
  out.set(nonce, header.length);
  out.set(ciphertext, header.length + nonce.length);
  return out;
}

async function signPayload(privateKey: Uint8Array, payload: Uint8Array): Promise<Uint8Array> {
  const curve = await getSignalCurve();
  return new Uint8Array(
    curve.calculateSignature(toArrayBuffer(privateKey), toArrayBuffer(payload)),
  );
}

/** True only for a valid XEdDSA signature. */
export async function verifySenderKeySignature(
  publicKey: Uint8Array,
  payload: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (!isValidSigningPublicKey(publicKey) || signature.length !== SIGNATURE_LENGTH) {
    return false;
  }
  const curve = await getSignalCurve();
  try {
    // NOTE: libsignal-protocol-typescript's verifySignature returns TRUE when the
    // signature is INVALID (it mirrors curve25519 "verify failed" semantics).
    const invalid = curve.verifySignature(
      toArrayBuffer(publicKey),
      toArrayBuffer(payload),
      toArrayBuffer(signature),
    );
    return invalid === false;
  } catch {
    return false;
  }
}

export async function encryptSenderKey(
  state: SenderKeyState,
  plaintext: Uint8Array,
): Promise<{ wire: SenderKeyCiphertextWire; nextState: SenderKeyState }> {
  if (!state.signingPrivateKey) {
    throw new SenderKeyError("INTERNAL", "Cannot send with a receive-only sender key");
  }
  const { nextChain, messageKey } = ratchetChainKey(state.chainKey);
  const nonce = getRandomBytes(12);
  const aes = gcm(new Uint8Array(messageKey), new Uint8Array(nonce));
  const ciphertext = aes.encrypt(new Uint8Array(plaintext));
  const iteration = state.iteration;
  const signature = await signPayload(
    state.signingPrivateKey,
    senderKeySignaturePayload(state.keyId, iteration, nonce, ciphertext),
  );
  return {
    wire: {
      v: SENDER_KEY_PROTOCOL_VERSION,
      keyId: state.keyId,
      iteration,
      ciphertextB64: bytesToBase64(ciphertext),
      nonceB64: bytesToBase64(nonce),
      signatureB64: bytesToBase64(signature),
    },
    nextState: {
      ...state,
      iteration: iteration + 1,
      chainKey: new Uint8Array(nextChain),
    },
  };
}

export function serializeSenderKeyCiphertext(wire: SenderKeyCiphertextWire): string {
  return JSON.stringify(wire);
}

export type ParsedSenderKeyCiphertext =
  | { kind: "v2"; wire: SenderKeyCiphertextWire }
  | { kind: "unsupported"; version: unknown };

export function parseSenderKeyCiphertextMessage(
  raw: string,
): ParsedSenderKeyCiphertext | null {
  let j: Partial<SenderKeyCiphertextWire> & { v?: unknown };
  try {
    j = JSON.parse(raw) as typeof j;
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  if (j.v !== SENDER_KEY_PROTOCOL_VERSION) return { kind: "unsupported", version: j.v };
  if (
    typeof j.keyId !== "number" ||
    typeof j.iteration !== "number" ||
    !Number.isInteger(j.iteration) ||
    j.iteration < 0 ||
    typeof j.ciphertextB64 !== "string" ||
    typeof j.nonceB64 !== "string" ||
    typeof j.signatureB64 !== "string"
  ) {
    // Unsigned / malformed v2 — never decrypt.
    return { kind: "unsupported", version: j.v };
  }
  return { kind: "v2", wire: j as SenderKeyCiphertextWire };
}

/** v2 signed ciphertext or null (legacy v1 MAC-only / unsigned / malformed). */
export function parseSenderKeyCiphertext(raw: string): SenderKeyCiphertextWire | null {
  const parsed = parseSenderKeyCiphertextMessage(raw);
  return parsed?.kind === "v2" ? parsed.wire : null;
}

export async function decryptSenderKey(
  state: SenderKeyState,
  wire: SenderKeyCiphertextWire,
  opts?: { maxSkip?: number },
): Promise<{ plaintext: Uint8Array; nextState: SenderKeyState }> {
  if (wire.v !== SENDER_KEY_PROTOCOL_VERSION) {
    throw new SenderKeyError("UNSUPPORTED_VERSION", "Unsupported sender key version");
  }
  if (wire.keyId !== state.keyId) {
    throw new SenderKeyError("UNKNOWN_KEY_ID", "Sender key id mismatch");
  }

  let nonce: Uint8Array;
  let ciphertext: Uint8Array;
  let signature: Uint8Array;
  try {
    nonce = base64ToBytes(wire.nonceB64);
    ciphertext = base64ToBytes(wire.ciphertextB64);
    signature = base64ToBytes(wire.signatureB64);
  } catch {
    throw new SenderKeyError("BAD_SIGNATURE", "Sender key message is malformed");
  }
  // Authenticate the sender BEFORE touching the chain: holders of the chain key
  // (every member) can derive message keys, but only the owner can sign.
  const ok = await verifySenderKeySignature(
    state.signingPublicKey,
    senderKeySignaturePayload(wire.keyId, wire.iteration, nonce, ciphertext),
    signature,
  );
  if (!ok) {
    throw new SenderKeyError("BAD_SIGNATURE", "Sender key signature invalid");
  }

  const maxSkip = opts?.maxSkip ?? 2000;
  if (wire.iteration < state.iteration) {
    throw new SenderKeyError("DUPLICATE", "Sender key iteration already used");
  }
  if (wire.iteration - state.iteration > maxSkip) {
    throw new SenderKeyError("TOO_OLD", "Sender key iteration too far ahead");
  }

  let chainKey = new Uint8Array(state.chainKey);
  let iteration = state.iteration;
  let messageKey: Uint8Array | null = null;
  while (iteration <= wire.iteration) {
    const stepped = ratchetChainKey(chainKey);
    chainKey = new Uint8Array(stepped.nextChain);
    if (iteration === wire.iteration) messageKey = new Uint8Array(stepped.messageKey);
    iteration += 1;
  }
  if (!messageKey) {
    throw new SenderKeyError("INTERNAL", "Failed to derive message key");
  }

  try {
    const aes = gcm(new Uint8Array(messageKey), new Uint8Array(nonce));
    const plaintext = aes.decrypt(ciphertext);
    return {
      plaintext: new Uint8Array(plaintext),
      nextState: {
        ...state,
        iteration: wire.iteration + 1,
        chainKey: new Uint8Array(chainKey),
      },
    };
  } catch {
    throw new SenderKeyError("DECRYPT_FAILED", "Sender key AES-GCM decrypt failed");
  }
}

/**
 * Test/adversary helper: derive the AES message key for `iteration` from a
 * receiving state. Exists so tests can prove that a member who holds the chain
 * key still cannot produce an accepted ciphertext without the signing key.
 */
export function deriveMessageKeyForTests(
  state: Pick<SenderKeyState, "chainKey" | "iteration">,
  iteration: number,
): Uint8Array {
  const ck = advanceChainKey(state.chainKey, iteration - state.iteration);
  return new Uint8Array(ratchetChainKey(ck).messageKey);
}

export class SenderKeyError extends Error {
  constructor(
    public readonly code:
      | "UNKNOWN_KEY_ID"
      | "DUPLICATE"
      | "TOO_OLD"
      | "BAD_SIGNATURE"
      | "DECRYPT_FAILED"
      | "MISSING_KEY"
      | "UNSUPPORTED_VERSION"
      | "INTERNAL",
    message: string,
  ) {
    super(message);
    this.name = "SenderKeyError";
  }
}
