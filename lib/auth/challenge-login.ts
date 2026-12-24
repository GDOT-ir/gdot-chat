/**
 * Challenge-response login (Phase 1 step 6, SEC-08). The device proves possession of BOTH its
 * Signal identity key (XEdDSA) and its hardware device-signing key (DSK, P-256): a copy of the
 * identity key lifted from JS memory is not enough to log in.
 *
 *   message = "gdot-login-v1" || nonce(32) || deviceId(16) || u16 BE len(origin) || origin || issuedAtMs (i64 BE)
 *
 * Twin: server/GdotChat.Application/Identity/LoginChallengeMessage.cs, locked by
 * test-vectors/identity/login-v1.json.
 */
import type { AuthResult } from "@/lib/api/api-types";
import type { AuthApi, LoginChallenge } from "@/lib/api/auth-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { getSignalCryptoProvider } from "@/lib/crypto/resolve-signal-provider";
import { ByteWriter, utf8, uuidToBytes, zeroize } from "@/lib/identity/bytes";
import { DSK_ALIAS, type HardwareKeys } from "@/lib/identity/hardware-keys";

export const LOGIN_DOMAIN = "gdot-login-v1";
export const ACCOUNT_DELETE_DOMAIN = "gdot-account-delete-v1";
export const LOGIN_NONCE_LENGTH = 32;

export class ChallengeLoginError extends Error {
  constructor(
    readonly code: "BAD_CHALLENGE" | "WRONG_ORIGIN" | "NO_IDENTITY_KEY",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ChallengeLoginError";
  }
}

export function loginChallengeMessage(nonce: Uint8Array, deviceId: string, origin: string, issuedAtMs: number): Uint8Array {
  if (nonce.length !== LOGIN_NONCE_LENGTH) throw new ChallengeLoginError("BAD_CHALLENGE", "nonce must be 32 bytes");
  const o = utf8(origin);
  if (o.length > 0xffff) throw new ChallengeLoginError("BAD_CHALLENGE", "origin too long");
  return new ByteWriter().bytes(utf8(LOGIN_DOMAIN)).bytes(nonce).bytes(uuidToBytes(deviceId)).u16(o.length).bytes(o).i64(issuedAtMs).finish();
}


export type ChallengeSigner = {
  deviceId: string;
  /** Plaintext Signal identity private key (hardware-unwrapped); zeroised after use. */
  identityPrivateKey: () => Promise<Uint8Array | null>;
  hardwareKeys: HardwareKeys;
  dskAlias?: string;
  /** The origin this app trusts (lib/config LOGIN_ORIGIN). */
  expectedOrigin: string;
};

/** Sign a challenge the server handed out (after checking it is for us and for our origin). */
export async function signLoginChallenge(ch: LoginChallenge, s: ChallengeSigner) {
  if (ch.origin !== s.expectedOrigin)
    throw new ChallengeLoginError("WRONG_ORIGIN", `server asked to sign for "${ch.origin}"`);
  const nonce = base64ToBytes(ch.nonceBase64);
  const msg = loginChallengeMessage(nonce, s.deviceId, ch.origin, ch.issuedAtMs);
  const priv = await s.identityPrivateKey();
  if (!priv) throw new ChallengeLoginError("NO_IDENTITY_KEY", "no identity private key on this device");
  let identitySig: Uint8Array;
  try {
    identitySig = await getSignalCryptoProvider().xeddsaSign(priv, msg);
  } finally {
    zeroize(priv);
  }
  // Hardware-bound: HARDWARE_FAILED here is a hard error (decision 2026-12-06 (3)).
  const dskSig = await s.hardwareKeys.sign(s.dskAlias ?? DSK_ALIAS, msg);
  return {
    challengeId: ch.challengeId,
    deviceId: s.deviceId,
    nonceBase64: ch.nonceBase64,
    identitySignatureBase64: bytesToBase64(identitySig),
    dskSignatureBase64: bytesToBase64(dskSig),
  };
}

/** The two calls the login needs (AuthApi, or the ApiClient's raw re-login transport). */
export type ChallengeTransport = Pick<AuthApi, "createChallenge" | "verifyChallenge">;

/** Full login: challenge → sign with identity key + DSK → tokens. */
export async function challengeLogin(authApi: ChallengeTransport, signer: ChallengeSigner): Promise<AuthResult> {
  const ch = await authApi.createChallenge(signer.deviceId);
  return authApi.verifyChallenge(await signLoginChallenge(ch, signer));
}


/**
 * SEC-24: domain-separated bytes signed by the active device to authorize permanent account
 * deletion, twice: XEdDSA with the Signal identity key AND ECDSA P-256 with the hardware DSK.
 *
 *   message = "gdot-account-delete-v1" || nonce(32) || userId(16) || deviceId(16) || u16 BE len(origin) || origin || issuedAtMs (i64 BE)
 *
 * Twin: server/GdotChat.Application/Identity/AccountDeleteChallengeMessage.cs.
 */
export function accountDeleteChallengeMessage(
  nonce: Uint8Array,
  userId: string,
  deviceId: string,
  origin: string,
  issuedAtMs: number,
): Uint8Array {
  if (nonce.length !== LOGIN_NONCE_LENGTH) throw new ChallengeLoginError("BAD_CHALLENGE", "nonce must be 32 bytes");
  const o = utf8(origin);
  if (o.length > 0xffff) throw new ChallengeLoginError("BAD_CHALLENGE", "origin too long");
  return new ByteWriter()
    .bytes(utf8(ACCOUNT_DELETE_DOMAIN))
    .bytes(nonce)
    .bytes(uuidToBytes(userId))
    .bytes(uuidToBytes(deviceId))
    .u16(o.length)
    .bytes(o)
    .i64(issuedAtMs)
    .finish();
}

export type AccountDeleteChallengeProof = {
  challengeId: string;
  nonceBase64: string;
  identitySignatureBase64: string;
  dskSignatureBase64: string;
};

/** SEC-24: sign an account-deletion step-up challenge with identity key (XEdDSA) + hardware DSK (P-256). */
export async function signAccountDeleteChallenge(
  ch: LoginChallenge,
  userId: string,
  s: ChallengeSigner,
): Promise<AccountDeleteChallengeProof> {
  if (ch.origin !== s.expectedOrigin)
    throw new ChallengeLoginError("WRONG_ORIGIN", `server asked to sign for "${ch.origin}"`);
  const nonce = base64ToBytes(ch.nonceBase64);
  const msg = accountDeleteChallengeMessage(nonce, userId, s.deviceId, ch.origin, ch.issuedAtMs);
  const priv = await s.identityPrivateKey();
  if (!priv) throw new ChallengeLoginError("NO_IDENTITY_KEY", "no identity private key on this device");
  let identitySig: Uint8Array;
  try {
    identitySig = await getSignalCryptoProvider().xeddsaSign(priv, msg);
  } finally {
    zeroize(priv);
  }
  // Hardware-bound: HARDWARE_FAILED here is a hard error (decision 2026-12-06 (3)).
  const dskSig = await s.hardwareKeys.sign(s.dskAlias ?? DSK_ALIAS, msg);
  return {
    challengeId: ch.challengeId,
    nonceBase64: ch.nonceBase64,
    identitySignatureBase64: bytesToBase64(identitySig),
    dskSignatureBase64: bytesToBase64(dskSig),
  };
}
