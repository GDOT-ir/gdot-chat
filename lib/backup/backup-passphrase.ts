/**
 * Phase 3 round 3 — rules for the backup passphrase (the only thing protecting a backup file that
 * leaves the phone, so it gets stricter rules than the app PIN):
 *  - at least 12 characters (after NFKC normalisation and trimming);
 *  - not the app PIN (compared case-insensitively), not only digits, not one repeated character
 *    or a short repeated piece, not a keyboard / alphabet / number run, not a well-known password;
 *  - a rough strength estimate: "weak" is refused, "fair" is allowed after a warning, "strong" ok.
 * The optional generated passphrase is 6 random words from the EFF short list (≈ 62 bits).
 */
import { randomBytes } from "@noble/hashes/utils";

import { EFF_SHORT_WORDLIST } from "./eff-short-wordlist";

/** NFKC + trim, so the same passphrase typed on two keyboards derives the same key. (No crypto imports here: screens use this file.) */
export function normalizePassphrase(p: string): string {
  return p.normalize("NFKC").trim();
}

export const BACKUP_PASSPHRASE_MIN = 12;
export const BACKUP_PASSPHRASE_MAX = 256;
export const GENERATED_WORDS = 6;

export type PassphraseStrength = "weak" | "fair" | "strong";
export type PassphraseCheck = { strength: PassphraseStrength; ok: boolean; reason: string | null; bits: number };

const COMMON = [
  "password",
  "passphrase",
  "passw0rd",
  "qwerty",
  "letmein",
  "iloveyou",
  "admin",
  "welcome",
  "monkey",
  "dragon",
  "football",
  "baseball",
  "sunshine",
  "princess",
  "trustno1",
  "secret",
  "backup",
  "gdotchat",
  "gdot",
  "abc123",
];

const EFF_SET = new Set(EFF_SHORT_WORDLIST);

const RUNS = ["abcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnm", "01234567890", "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p"];

function isRunLike(s: string): boolean {
  // The whole thing (letters / digits only) is part of one keyboard, alphabet or number run,
  // forwards or backwards, possibly repeated.
  const t = s.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (t.length < 4) return false;
  for (const run of RUNS) {
    const both = [run + run, [...run].reverse().join("") + [...run].reverse().join("")];
    for (const r of both) {
      let i = 0;
      let ok = true;
      while (i < t.length) {
        let best = 0;
        for (let L = Math.min(t.length - i, r.length); L >= 3; L--) {
          if (r.includes(t.slice(i, i + L))) {
            best = L;
            break;
          }
        }
        if (best === 0) {
          ok = false;
          break;
        }
        i += best;
      }
      if (ok) return true;
    }
  }
  return false;
}

/** "abcabcabcabc", "aaaaaaaaaaaa", "ha ha ha ha …": the text is one short piece repeated. */
function isRepeated(s: string): boolean {
  const cps = [...s];
  for (let len = 1; len <= Math.min(6, Math.floor(cps.length / 2)); len++) {
    let all = true;
    for (let i = len; i < cps.length; i++) {
      if (cps[i] !== cps[i % len]) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}

function entropyBits(s: string): number {
  const words = s.split(/[\s\-_.]+/).filter((w) => w.length >= 3);
  // Several separate words: count ~11 bits a distinct word (a conservative dictionary guess).
  const wordBits = new Set(words.map((w) => w.toLowerCase())).size * 11;
  let pool = 0;
  if (/[a-z]/.test(s)) pool += 26;
  if (/[A-Z]/.test(s)) pool += 26;
  if (/[0-9]/.test(s)) pool += 10;
  if (/[^A-Za-z0-9\s]/.test(s)) pool += 33;
  if (/\s/.test(s)) pool += 1;
  if (/[^\x00-\x7f]/.test(s)) pool += 100; // other scripts (e.g. Persian letters)
  const cps = [...s];
  const distinct = new Set(cps).size;
  // Repeats add little: count every code point, but a repeated one at a quarter of the weight.
  const charBits = Math.log2(Math.max(pool, 2)) * (distinct + (cps.length - distinct) * 0.25);
  return Math.round(Math.max(charBits * 0.6, wordBits));
}

/** Check a candidate passphrase. Pass the app PIN the user just confirmed so it can be refused. */
export function checkBackupPassphrase(raw: string, opts: { pin?: string | null } = {}): PassphraseCheck {
  const s = normalizePassphrase(raw);
  const weak = (reason: string, bits = 0): PassphraseCheck => ({ strength: "weak", ok: false, reason, bits });
  const len = [...s].length;
  if (len < BACKUP_PASSPHRASE_MIN) return weak("Use at least " + BACKUP_PASSPHRASE_MIN + " characters.");
  if (len > BACKUP_PASSPHRASE_MAX) return weak("Use at most " + BACKUP_PASSPHRASE_MAX + " characters.");
  if (opts.pin && normalizePassphrase(opts.pin).toLowerCase() === s.toLowerCase()) return weak("Do not use your app PIN. Pick a different passphrase.");
  if (/^[0-9\s]+$/.test(s)) return weak("Only digits is too easy to guess. Use words or letters too.");
  if (new Set([...s]).size <= 2 || isRepeated(s)) return weak("A repeated character or pattern is too easy to guess.");
  if (isRunLike(s)) return weak("Keyboard or alphabet sequences are too easy to guess.");
  const core = s.toLowerCase().replace(/[^a-z]/g, "");
  if (COMMON.some((c) => core === c || (core.startsWith(c) && core.length - c.length <= 4) || core === c + c)) {
    return weak("This is a well-known password. Pick something less common.");
  }
  let bits = entropyBits(s);
  // A generated passphrase (or one made the same way): distinct words from the EFF list.
  const ws = s.toLowerCase().split(/\s+/);
  if (ws.length >= GENERATED_WORDS && new Set(ws).size === ws.length && ws.every((w) => EFF_SET.has(w))) {
    bits = Math.max(bits, Math.floor(ws.length * Math.log2(EFF_SHORT_WORDLIST.length)));
  }
  if (bits < 40) return weak("Too easy to guess. Add more words or characters.", bits);
  if (bits < 60) return { strength: "fair", ok: true, reason: "Fair. A longer passphrase (for example 5 or 6 random words) is safer.", bits };
  return { strength: "strong", ok: true, reason: null, bits };
}

/** Unbiased random index below n (rejection sampling on 16-bit values). */
function randomIndex(n: number, rand: (k: number) => Uint8Array): number {
  const limit = 65536 - (65536 % n);
  for (;;) {
    const b = rand(2);
    const v = (b[0]! << 8) | b[1]!;
    if (v < limit) return v % n;
  }
}

/** Six different random words separated by spaces (≈ 62 bits). */
export function generateBackupPassphrase(rand: (k: number) => Uint8Array = randomBytes): string {
  const out: string[] = [];
  // Distinct words (a repeat would be easier to guess and to mistype).
  for (let guard = 0; out.length < GENERATED_WORDS && guard < 1000; guard++) {
    const w = EFF_SHORT_WORDLIST[randomIndex(EFF_SHORT_WORDLIST.length, rand)]!;
    if (!out.includes(w)) out.push(w);
  }
  return out.join(" ");
}

/** Typed twice: must be identical after normalisation. */
export function passphrasesMatch(a: string, b: string): boolean {
  return normalizePassphrase(a) === normalizePassphrase(b);
}
