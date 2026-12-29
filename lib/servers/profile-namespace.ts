/**
 * Round 4: where each profile keeps its things. The default profile keeps every old name (no
 * migration of files, keychain entries or hardware keys); every other profile gets its own
 * database file, keychain entries, hardware-key aliases, media folders and AsyncStorage prefixes.
 *
 * The app lock (PIN, duress PIN, lockout, lock settings, the hardware wrap key of the local key
 * envelope) is shared by every profile on purpose: one PIN for the phone. Each profile's database
 * key is derived from the unlocked passphrase and the profile id (profileDbKey), so one unlock
 * opens every profile and destroying the app-lock key makes every profile unreadable.
 */
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

import { bytesToAsciiHexBytes } from "@/lib/db/sql-utils";
import { DEFAULT_PROFILE_ID, isValidProfileId } from "./profile-types";

export type ProfileNames = {
  profileId: string;
  dbName: string;
  dskAlias: string;
  idWrapAlias: string;
  mediaDir: string;
  mediaTmpDir: string;
  /** SecureStore key for a per-account value. */
  secureKey(base: string): string;
  /** AsyncStorage key prefix for per-account values (base ends with "."). */
  asyncPrefix(base: string): string;
};

export const LEGACY_NAMES = {
  dbName: "gdot.db",
  dskAlias: "gdot.dsk.v1",
  idWrapAlias: "gdot.idwrap.v1",
  mediaDir: "gdot-media",
  mediaTmpDir: "gdot-media-tmp",
} as const;

/** Per-account SecureStore keys (deleted when one profile is wiped). */
export const ACCOUNT_SECURE_KEYS = [
  "gdot.auth.sealed",
  "gdot.auth.notify",
  "gdot.auth.notifyExpires",
  "gdot.auth.access",
  "gdot.auth.refresh",
  "gdot.auth.accessExpires",
  "gdot.auth.userId",
  "gdot.auth.deviceId",
  "gdot.auth.acc.v1",
  "gdot.auth.pendingRevoke",
  "gdot.device.removal",
  // stores/auth-store persisted user (SecureStore; AsyncStorage on web).
  "smash_auth_v1",
] as const;

/** Per-account AsyncStorage prefixes. */
export const ACCOUNT_ASYNC_PREFIXES = ["gdot.sk.share.", "gdot.link.groupsCaughtUp.", "gdot.push.mode.", "gdot.prefs."] as const;

export function namesFor(profileId: string): ProfileNames {
  if (!isValidProfileId(profileId)) throw new Error("bad profile id");
  if (profileId === DEFAULT_PROFILE_ID) {
    return { profileId, ...LEGACY_NAMES, secureKey: (b) => b, asyncPrefix: (b) => b };
  }
  return {
    profileId,
    dbName: "gdot-p-" + profileId + ".db",
    dskAlias: LEGACY_NAMES.dskAlias + ".p." + profileId,
    idWrapAlias: LEGACY_NAMES.idWrapAlias + ".p." + profileId,
    mediaDir: LEGACY_NAMES.mediaDir + "-p-" + profileId,
    mediaTmpDir: LEGACY_NAMES.mediaTmpDir + "-p-" + profileId,
    secureKey: (b) => b + ".p." + profileId,
    asyncPrefix: (b) => b + "p." + profileId + ".",
  };
}

const DB_KEY_SALT = new TextEncoder().encode("gdot/profile-db/v1");

/** The SQLCipher passphrase of a profile's database: the unlocked passphrase itself for the default profile. */
export function profileDbKey(passphrase: string, profileId: string): string {
  if (profileId === DEFAULT_PROFILE_ID) return passphrase;
  if (!isValidProfileId(profileId)) throw new Error("bad profile id");
  const out = hkdf(sha256, new TextEncoder().encode(passphrase), DB_KEY_SALT, new TextEncoder().encode(profileId), 32);
  let hex = "";
  for (const b of out) hex += b.toString(16).padStart(2, "0");
  out.fill(0);
  return hex;
}

/**
 * SEC-09 Phase 2: byte-only equivalent of {@link profileDbKey}.
 *
 * When `key` is the 32-byte raw DB key `Uint8Array`, encodes it to 64 lowercase ASCII hex bytes
 * directly (no JS string). SQLCipher is keyed through {@link profileSqlCipherKeyBytes}.
 * Caller must `.fill(0)` the returned buffer.
 */
export function profileDbKeyBytes(key: Uint8Array | string, profileId: string): Uint8Array {
  if (profileId !== DEFAULT_PROFILE_ID && !isValidProfileId(profileId)) {
    throw new Error("bad profile id");
  }
  const baseBytes =
    typeof key === "string" ? new TextEncoder().encode(key) : bytesToAsciiHexBytes(key);
  if (profileId === DEFAULT_PROFILE_ID) {
    return baseBytes;
  }
  try {
    const derived = hkdf(sha256, baseBytes, DB_KEY_SALT, new TextEncoder().encode(profileId), 32);
    try {
      return bytesToAsciiHexBytes(derived);
    } finally {
      derived.fill(0);
    }
  } finally {
    baseBytes.fill(0);
  }
}

const RAW_KEY_HEX_LENGTH = 64;
const isHexByte = (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66) || (b >= 0x41 && b <= 0x46);

/** True when the master key is a 256-bit key (32 raw bytes or 64 hex chars), not a human passphrase. */
function isRaw256BitKey(key: Uint8Array | string): boolean {
  if (typeof key !== "string") return key.length === 32;
  return key.length === RAW_KEY_HEX_LENGTH && /^[0-9a-fA-F]+$/.test(key);
}

/**
 * The exact bytes handed to `sqlite3_key_v2`. A 256-bit random key is wrapped as SQLCipher's
 * raw-key literal `x'<64 hex>'`, which skips the redundant 256,000-round PBKDF2. Must match
 * GdotNativeKeyVault on Android and iOS byte for byte. Anything that is not a 256-bit key keeps
 * SQLCipher's passphrase KDF. Caller must `.fill(0)` the returned buffer.
 */
export function profileSqlCipherKeyBytes(key: Uint8Array | string, profileId: string): Uint8Array {
  const derived = profileDbKeyBytes(key, profileId);
  if (!isRaw256BitKey(key) || derived.length !== RAW_KEY_HEX_LENGTH || !derived.every(isHexByte)) return derived;
  const out = new Uint8Array(RAW_KEY_HEX_LENGTH + 3);
  out[0] = 0x78; // x
  out[1] = 0x27; // '
  out.set(derived, 2);
  out[out.length - 1] = 0x27;
  derived.fill(0);
  return out;
}

/** String form of {@link profileSqlCipherKeyBytes} for the PRAGMA fallback path. */
export function profileSqlCipherKey(passphrase: string, profileId: string): string {
  const derived = profileDbKey(passphrase, profileId);
  return isRaw256BitKey(passphrase) ? `x'${derived}'` : derived;
}
