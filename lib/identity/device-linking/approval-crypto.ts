import { gcm } from "@noble/ciphers/aes.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { randomBytes } from "@noble/hashes/utils";
import { concatBytes, utf8, uuidToBytes, zeroize } from "../bytes";
import { DeviceLinkError, type ApprovalPayload, type LinkQr } from "./types";

const SEAL_INFO = utf8("gdot/link-seal/v1");

function sealKey(shared: Uint8Array, secret: Uint8Array, linkId: string): Uint8Array {
  return hkdf(sha256, shared, secret, concatBytes(SEAL_INFO, uuidToBytes(linkId)), 32);
}

/** approverEphPub(32) ‖ nonce(12) ‖ AES-GCM(payload JSON), AAD = linkId. */
export function sealApproval(qr: Pick<LinkQr, "linkId" | "secret" | "ephemeralPublic">, payload: ApprovalPayload): Uint8Array {
  const priv = x25519.utils.randomSecretKey();
  try {
    const pub = x25519.getPublicKey(priv);
    const shared = x25519.getSharedSecret(priv, qr.ephemeralPublic);
    const key = sealKey(shared, qr.secret, qr.linkId);
    const nonce = randomBytes(12);
    const ct = gcm(key, nonce, uuidToBytes(qr.linkId)).encrypt(utf8(JSON.stringify(payload)));
    zeroize(shared, key);
    return concatBytes(pub, nonce, ct);
  } finally {
    zeroize(priv);
  }
}

export function openApproval(
  linkId: string,
  secret: Uint8Array,
  ephemeralPrivate: Uint8Array,
  sealed: Uint8Array,
): ApprovalPayload {
  if (sealed.length < 32 + 12 + 16) throw new DeviceLinkError("BAD_APPROVAL", "The approval is malformed.");
  let plain: Uint8Array;
  try {
    const shared = x25519.getSharedSecret(ephemeralPrivate, sealed.slice(0, 32));
    const key = sealKey(shared, secret, linkId);
    plain = gcm(key, sealed.slice(32, 44), uuidToBytes(linkId)).decrypt(sealed.slice(44));
    zeroize(shared, key);
  } catch {
    throw new DeviceLinkError("BAD_APPROVAL", "The approval could not be decrypted.");
  }
  let p: ApprovalPayload;
  try {
    p = JSON.parse(new TextDecoder().decode(plain)) as ApprovalPayload;
  } catch {
    throw new DeviceLinkError("BAD_APPROVAL", "The approval is not readable.");
  } finally {
    zeroize(plain);
  }
  if (p?.v !== 1 || (p.mode !== "pending" && p.mode !== "instant") || !p.accountId || !p.userId || !p.username || !p.mikPublicBase64)
    throw new DeviceLinkError("BAD_APPROVAL", "The approval is incomplete.");
  if (!Array.isArray(p.contacts)) p.contacts = [];
  return p;
}
