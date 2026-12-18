/**
 * Generator for test-vectors/identity/login-v1.json (Phase 1 step 6 challenge login).
 *
 * Keys come from SHA-256("gdot-test-vector/" + label); the message bytes and the P-256 DSK
 * signature (RFC 6979) are deterministic. XEdDSA signatures are randomised, so the identity
 * signature is carried over from the committed file when it still verifies (and freshly made
 * otherwise). Regenerate with:
 *   GDOT_WRITE_VECTORS=1 npx vitest run lib/auth/challenge-login.test.ts
 * Consumed by server/GdotChat.Tests/Identity/LoginVectorTests.cs.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { p256 } from "@noble/curves/nist.js";

import { loginChallengeMessage } from "@/lib/auth/challenge-login";
import { getLegacySignalCurve } from "@/lib/test/legacy/signal-curve";
import { bytesToHex, hexToBytes, utf8 } from "@/lib/identity/bytes";
import { p256PublicFromPrivate, signP256Software } from "@/lib/identity/signatures";

const seed = (label: string) => sha256(utf8(`gdot-test-vector/${label}`));
function p256Private(label: string): Uint8Array {
  let k = seed(label);
  while (!p256.utils.isValidPrivateKey(k)) k = sha256(k);
  return k;
}
const ab = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export type LoginVectorCase = {
  name: string;
  nonceHex: string;
  deviceId: string;
  origin: string;
  issuedAtMs: number;
  messageHex: string;
  identityPublicHex: string;
  identitySignatureHex: string;
  dskPublicHex: string;
  dskSignatureHex: string;
};
export type LoginVectors = { version: 1; domain: "gdot-login-v1"; cases: LoginVectorCase[] };

const INPUTS = [
  { name: "basic", deviceId: "00112233-4455-6677-8899-aabbccddeeff", origin: "gdot-chat", issuedAtMs: 1_765_000_000_123 },
  { name: "unicode-origin", deviceId: "f0e1d2c3-b4a5-4697-8879-6a5b4c3d2e1f", origin: "گدات.example", issuedAtMs: 1 },
  { name: "empty-origin", deviceId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", origin: "", issuedAtMs: 4_102_444_800_000 },
];

export async function generateLoginVectors(previous?: LoginVectors): Promise<LoginVectors> {
  const curve = await getLegacySignalCurve();
  const cases: LoginVectorCase[] = [];
  for (const i of INPUTS) {
    const nonce = seed(`login/${i.name}/nonce`);
    const msg = loginChallengeMessage(nonce, i.deviceId, i.origin, i.issuedAtMs);
    const idPair = curve.createKeyPair(ab(seed(`login/${i.name}/identity`)));
    const idPub = new Uint8Array(idPair.pubKey);
    const dskPriv = p256Private(`login/${i.name}/dsk`);
    const prev = previous?.cases.find((c) => c.name === i.name);
    let idSig: Uint8Array | null = null;
    if (prev && prev.messageHex === bytesToHex(msg) && prev.identityPublicHex === bytesToHex(idPub)) {
      const candidate = hexToBytes(prev.identitySignatureHex);
      // libsignal-protocol-typescript's verifySignature returns TRUE when INVALID.
      if (!curve.verifySignature(ab(idPub), ab(msg), ab(candidate))) idSig = candidate;
    }
    idSig ??= new Uint8Array(curve.calculateSignature(idPair.privKey, ab(msg)));
    cases.push({
      ...i,
      nonceHex: bytesToHex(nonce),
      messageHex: bytesToHex(msg),
      identityPublicHex: bytesToHex(idPub),
      identitySignatureHex: bytesToHex(idSig),
      dskPublicHex: bytesToHex(p256PublicFromPrivate(dskPriv)),
      dskSignatureHex: bytesToHex(signP256Software(dskPriv, msg)),
    });
  }
  return { version: 1, domain: "gdot-login-v1", cases };
}
