/**
 * Recovery code (Phase 1 step 3): 256-bit entropy ⇄ 24 BIP39 English words, tolerant input
 * normalisation, and Shamir k-of-n backup shares of the same entropy.
 *
 * The entropy is the root secret; the MIK is derived from it (plus the optional passphrase)
 * in ./mik.ts. Shares never contain the passphrase.
 *
 * Share text format (v1):  gdot-s1-<threshold>-<x>-<tag> <24 words>
 *   threshold 2..255, x = Shamir x-coordinate 1..255, tag = hex(SHA256("gdot/shamir/v1"||entropy)[0..4])
 *   The 24 words are BIP39 of the 32-byte y-values (so each share has its own checksum).
 */
import { sha256 } from "@noble/hashes/sha256";
import { randomBytes } from "@noble/hashes/utils";
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { combine, split } from "shamir-secret-sharing";

import { bytesEqual, bytesToHex, concatBytes, utf8, zeroize } from "./bytes";

export const RECOVERY_ENTROPY_BYTES = 32;
export const RECOVERY_WORD_COUNT = 24;
export const DEFAULT_SHARE_COUNT = 3;
export const DEFAULT_SHARE_THRESHOLD = 2;
const DOMAIN_SHAMIR_TAG = "gdot/shamir/v1";
const SHARE_PREFIX = "gdot-s1";

export type RecoveryCodeErrorCode =
  | "WRONG_WORD_COUNT"
  | "UNKNOWN_WORD"
  | "AMBIGUOUS_WORD"
  | "BAD_CHECKSUM"
  | "BAD_SHARE_HEADER"
  | "NOT_ENOUGH_SHARES"
  | "DUPLICATE_SHARE"
  | "SHARE_MISMATCH"
  | "BAD_ENTROPY"
  | "BAD_SHARE_PARAMS";

export class RecoveryCodeError extends Error {
  constructor(
    readonly code: RecoveryCodeErrorCode,
    message: string,
    /** 0-based word position for word errors. */
    readonly wordIndex?: number,
  ) {
    super(message);
    this.name = "RecoveryCodeError";
  }
}

const WORD_SET = new Set(wordlist);

/** New random 256-bit recovery entropy (crypto.getRandomValues). */
export function generateRecoveryEntropy(): Uint8Array {
  return randomBytes(RECOVERY_ENTROPY_BYTES);
}

function assertEntropy(entropy: Uint8Array): void {
  if (!(entropy instanceof Uint8Array) || entropy.length !== RECOVERY_ENTROPY_BYTES) {
    throw new RecoveryCodeError("BAD_ENTROPY", `entropy must be ${RECOVERY_ENTROPY_BYTES} bytes`);
  }
}

export function entropyToWords(entropy: Uint8Array): string[] {
  assertEntropy(entropy);
  return entropyToMnemonic(entropy, wordlist).split(" ");
}

/** Words → entropy; words must already be canonical (see normalizeRecoveryWords). */
export function wordsToEntropy(words: readonly string[]): Uint8Array {
  if (words.length !== RECOVERY_WORD_COUNT) {
    throw new RecoveryCodeError("WRONG_WORD_COUNT", `expected ${RECOVERY_WORD_COUNT} words, got ${words.length}`);
  }
  words.forEach((w, i) => {
    if (!WORD_SET.has(w)) throw new RecoveryCodeError("UNKNOWN_WORD", `word ${i + 1} is not in the word list`, i);
  });
  const phrase = words.join(" ");
  if (!validateMnemonic(phrase, wordlist)) {
    throw new RecoveryCodeError("BAD_CHECKSUM", "the words do not form a valid recovery code (checksum)");
  }
  return mnemonicToEntropy(phrase, wordlist);
}

/** Expand one typed token to a word-list word: exact match or a unique prefix of ≥ 4 letters. */
export function expandWord(token: string): string | null {
  if (WORD_SET.has(token)) return token;
  if (token.length < 4) return null;
  const hits = wordlist.filter((w) => w.startsWith(token));
  return hits.length === 1 ? hits[0]! : null;
}

/** Up to `limit` word-list words starting with `prefix` (for autocomplete). */
export function suggestWords(prefix: string, limit = 4): string[] {
  const p = prefix.normalize("NFKD").toLowerCase().trim();
  if (!p) return [];
  const out: string[] = [];
  for (const w of wordlist) {
    if (w.startsWith(p)) {
      out.push(w);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * Tolerant normalisation of a typed or pasted phrase: NFKD, lower case, any non-letter is a
 * separator, list numbering ("1.", "12)") dropped, 4-letter prefixes expanded.
 * Throws UNKNOWN_WORD / AMBIGUOUS_WORD with the position of the first bad token.
 */
export function normalizeRecoveryWords(input: string): string[] {
  const tokens = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  return tokens.map((t, i) => {
    const w = expandWord(t);
    if (w) return w;
    const ambiguous = t.length >= 4 ? false : wordlist.some((x) => x.startsWith(t));
    throw new RecoveryCodeError(
      ambiguous ? "AMBIGUOUS_WORD" : "UNKNOWN_WORD",
      ambiguous ? `word ${i + 1} ("${t}") is too short — type at least 4 letters` : `word ${i + 1} ("${t}") is not in the word list`,
      i,
    );
  });
}

/** Typed / pasted phrase → entropy (normalises, then checks count and checksum). */
export function parseRecoveryPhrase(input: string): Uint8Array {
  return wordsToEntropy(normalizeRecoveryWords(input));
}

// ── Shamir shares ──────────────────────────────────────────────────────────

export type RecoveryShare = {
  threshold: number;
  /** Shamir x-coordinate (1..255); not an ordinal. */
  x: number;
  /** 8 hex chars, identical for all shares of one secret. */
  tag: string;
  words: string[];
};

export function shareTag(entropy: Uint8Array): string {
  const h = sha256(concatBytes(utf8(DOMAIN_SHAMIR_TAG), entropy));
  return bytesToHex(h.slice(0, 4));
}

export function formatShare(s: RecoveryShare): string {
  return `${SHARE_PREFIX}-${s.threshold}-${s.x}-${s.tag} ${s.words.join(" ")}`;
}

/** Parses one share (header + 24 words; words tolerant like the phrase). */
export function parseShare(input: string): RecoveryShare {
  const trimmed = input.trim();
  const m = /^gdot-s1-(\d{1,3})-(\d{1,3})-([0-9a-f]{8})\b([\s\S]*)$/i.exec(trimmed);
  if (!m) throw new RecoveryCodeError("BAD_SHARE_HEADER", "share must start with gdot-s1-<threshold>-<x>-<tag>");
  const threshold = Number(m[1]);
  const x = Number(m[2]);
  if (threshold < 2 || threshold > 255 || x < 1 || x > 255) {
    throw new RecoveryCodeError("BAD_SHARE_HEADER", "share header values out of range");
  }
  const words = normalizeRecoveryWords(m[4]!);
  wordsToEntropy(words); // count + checksum of this share
  return { threshold, x, tag: m[3]!.toLowerCase(), words };
}

export async function splitRecoveryEntropy(
  entropy: Uint8Array,
  opts: { shares?: number; threshold?: number } = {},
): Promise<RecoveryShare[]> {
  assertEntropy(entropy);
  const n = opts.shares ?? DEFAULT_SHARE_COUNT;
  const k = opts.threshold ?? DEFAULT_SHARE_THRESHOLD;
  if (!Number.isInteger(n) || !Number.isInteger(k) || k < 2 || n < k || n > 255) {
    throw new RecoveryCodeError("BAD_SHARE_PARAMS", `invalid ${k}-of-${n} share parameters`);
  }
  const raw = await split(entropy, n, k);
  const tag = shareTag(entropy);
  return raw.map((r) => {
    const y = r.slice(0, RECOVERY_ENTROPY_BYTES);
    const share = { threshold: k, x: r[RECOVERY_ENTROPY_BYTES]!, tag, words: entropyToWords(y) };
    zeroize(y, r);
    return share;
  });
}

/** Rebuilds the entropy from ≥ threshold shares of the same secret; verifies the tag. */
export async function combineRecoveryShares(shares: readonly RecoveryShare[]): Promise<Uint8Array> {
  if (shares.length === 0) throw new RecoveryCodeError("NOT_ENOUGH_SHARES", "no shares");
  const { threshold, tag } = shares[0]!;
  for (const s of shares) {
    if (s.threshold !== threshold || s.tag !== tag) {
      throw new RecoveryCodeError("SHARE_MISMATCH", "shares belong to different recovery codes");
    }
  }
  if (new Set(shares.map((s) => s.x)).size !== shares.length) {
    throw new RecoveryCodeError("DUPLICATE_SHARE", "the same share was entered twice");
  }
  if (shares.length < threshold) {
    throw new RecoveryCodeError("NOT_ENOUGH_SHARES", `need ${threshold} shares, got ${shares.length}`);
  }
  const raw = shares.map((s) => concatBytes(wordsToEntropy(s.words), Uint8Array.of(s.x)));
  const entropy = await combine(raw);
  zeroize(...raw);
  if (!bytesEqual(utf8(shareTag(entropy)), utf8(tag))) {
    zeroize(entropy);
    throw new RecoveryCodeError("SHARE_MISMATCH", "shares do not reconstruct the recovery code");
  }
  return entropy;
}
