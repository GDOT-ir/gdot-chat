import { gcm } from "@noble/ciphers/aes.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { getRandomBytes } from "expo-crypto";

import { bytesToBase64, base64ToBytes } from "@/lib/crypto/encoding";
import { getSignalCryptoProvider } from "@/lib/crypto/resolve-signal-provider";
import { zeroize } from "@/lib/identity/bytes";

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

/**
 * SEC-19: default max forward ratchet steps a single received group message may
 * force (each step = 2 HKDF-like HMACs + 2 chain ratchets' worth of HMAC work).
 * Out-of-order bursts larger than this are reported as TOO_OLD; the group
 * sender-key service then recovers by adopting the sender's fresh distribution.
 */
export const DEFAULT_MAX_SKIP = 500;
/** SEC-19: absolute ceiling; a caller-supplied maxSkip can never exceed this. */
export const MAX_HARD_SKIP = 2000;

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
  // SEC-19: the intermediate PRK (and the full HKDF output once sliced) are
  // transient key material — wipe them even if HMAC throws.
  let prk: Uint8Array | null = null;
  let out: Uint8Array | null = null;
  try {
    prk = hmac(sha256, new Uint8Array(32), seed);
    out = hmac(sha256, prk, info);
    // slice() always copies, so the full output is never handed to the caller.
    return out.slice(0, len);
  } finally {
    zeroize(prk, out);
  }
}

function ratchetChainKey(chainKey: Uint8Array): {
  nextChain: Uint8Array;
  messageKey: Uint8Array;
} {
  const messageKey = hkdfLike(chainKey, MSG_INFO, 32);
  const nextChain = hkdfLike(chainKey, CHAIN_INFO, 32);
  return { nextChain, messageKey };
}

/**
 * Advance a chain key `steps` times (used to check distribution consistency).
 *
 * SEC-19: `steps` must be a non-negative integer and may not exceed
 * `min(maxSteps, MAX_HARD_SKIP)`, so no caller (or crafted distribution) can
 * make this loop unbounded. Every intermediate chain key and every discarded
 * message key is wiped, including when a step throws.
 */
export function advanceChainKey(
  chainKey: Uint8Array,
  steps: number,
  maxSteps: number = DEFAULT_MAX_SKIP,
): Uint8Array {
  if (!Number.isInteger(steps) || steps < 0) {
    throw new SenderKeyError(
      "INTERNAL",
      "Sender key advance steps must be a non-negative integer",
    );
  }
  const limit = Number.isInteger(maxSteps) && maxSteps >= 0
    ? Math.min(maxSteps, MAX_HARD_SKIP)
    : DEFAULT_MAX_SKIP;
  if (steps > limit) {
    throw new SenderKeyError("TOO_OLD", "Sender key advance steps exceed maximum bound");
  }
  let ck: Uint8Array = new Uint8Array(chainKey);
  let done = false;
  try {
    for (let i = 0; i < steps; i++) {
      const stepped = ratchetChainKey(ck);
      zeroize(ck, stepped.messageKey);
      ck = stepped.nextChain;
    }
    done = true;
    return ck;
  } finally {
    if (!done) zeroize(ck);
  }
}

/**
 * SEC-19: resolve the effective max skip. Default {@link DEFAULT_MAX_SKIP};
 * a supplied value must be a non-negative integer and is capped at
 * {@link MAX_HARD_SKIP}.
 */
export function resolveMaxSkip(requested: number | undefined): number {
  if (requested === undefined) return DEFAULT_MAX_SKIP;
  if (!Number.isInteger(requested) || requested < 0) {
    throw new SenderKeyError("INTERNAL", "maxSkip must be a non-negative integer");
  }
  return Math.min(requested, MAX_HARD_SKIP);
}

function randomKeyId(): number {
  const b = getRandomBytes(4);
  return (
    ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  );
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
  const pair = await getSignalCryptoProvider().generateEcKeyPair();
  return {
    keyId: keyId ?? randomKeyId(),
    iteration: 0,
    chainKey: getRandomBytes(32),
    signingPublicKey: pair.publicKey,
    signingPrivateKey: pair.privateKey,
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
  return getSignalCryptoProvider().xeddsaSign(privateKey, payload);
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
  try {
    return await getSignalCryptoProvider().xeddsaVerify(publicKey, payload, signature);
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
  let returned = false;
  try {
    const nonce = getRandomBytes(12);
    // SEC-19: use the derived key directly (no extra copies left in RAM).
    const ciphertext = gcm(messageKey, nonce).encrypt(plaintext);
    const iteration = state.iteration;
    const signature = await signPayload(
      state.signingPrivateKey,
      senderKeySignaturePayload(state.keyId, iteration, nonce, ciphertext),
    );
    const result = {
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
        chainKey: nextChain,
      },
    };
    returned = true;
    return result;
  } finally {
    // Wipe the one-time message key on success and failure; wipe the next chain
    // key only if it is not being returned as part of nextState.
    zeroize(messageKey);
    if (!returned) zeroize(nextChain);
  }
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

  const maxSkip = resolveMaxSkip(opts?.maxSkip);
  if (wire.iteration < state.iteration) {
    throw new SenderKeyError("DUPLICATE", "Sender key iteration already used");
  }
  if (wire.iteration - state.iteration > maxSkip) {
    throw new SenderKeyError("TOO_OLD", "Sender key iteration too far ahead");
  }

  // SEC-19: every intermediate chain key, every skipped message key and the
  // final message key are wiped in the finally block — on success and on
  // DECRYPT_FAILED / any other error. The final chain key is wiped unless it is
  // handed back (as a copy) inside nextState.
  let chainKey: Uint8Array = new Uint8Array(state.chainKey);
  let messageKey: Uint8Array | null = null;
  let returned = false;
  try {
    let iteration = state.iteration;
    while (iteration <= wire.iteration) {
      const stepped = ratchetChainKey(chainKey);
      zeroize(chainKey);
      chainKey = stepped.nextChain;
      if (iteration === wire.iteration) {
        messageKey = stepped.messageKey;
      } else {
        zeroize(stepped.messageKey);
      }
      iteration += 1;
    }
    if (!messageKey) {
      throw new SenderKeyError("INTERNAL", "Failed to derive message key");
    }

    let plaintext: Uint8Array;
    try {
      plaintext = gcm(messageKey, nonce).decrypt(ciphertext);
    } catch {
      throw new SenderKeyError("DECRYPT_FAILED", "Sender key AES-GCM decrypt failed");
    }
    const result = {
      plaintext: new Uint8Array(plaintext),
      nextState: {
        ...state,
        iteration: wire.iteration + 1,
        chainKey: new Uint8Array(chainKey),
      },
    };
    returned = true;
    return result;
  } finally {
    zeroize(messageKey);
    if (!returned) zeroize(chainKey);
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
  const ck = advanceChainKey(
    state.chainKey,
    iteration - state.iteration,
    MAX_HARD_SKIP,
  );
  let stepped: { nextChain: Uint8Array; messageKey: Uint8Array } | null = null;
  try {
    stepped = ratchetChainKey(ck);
    return new Uint8Array(stepped.messageKey);
  } finally {
    zeroize(ck, stepped?.nextChain, stepped?.messageKey);
  }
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
