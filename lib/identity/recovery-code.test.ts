import { hkdfSync, pbkdf2Sync } from "node:crypto";
import { mnemonicToSeed } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { describe, expect, it } from "vitest";

import { bytesToHex, hexToBytes } from "./bytes";
import { deriveMik, deriveMikSeed, MIK_HKDF_INFO, withMik } from "./mik";
import {
  combineRecoveryShares,
  entropyToWords,
  expandWord,
  formatShare,
  generateRecoveryEntropy,
  normalizeRecoveryWords,
  parseRecoveryPhrase,
  parseShare,
  RecoveryCodeError,
  splitRecoveryEntropy,
  suggestWords,
  wordsToEntropy,
} from "./recovery-code";
import { verifyEd25519 } from "./signatures";

/** Official BIP39 (Trezor) 256-bit vectors, passphrase "TREZOR". */
const BIP39_VECTORS = [
  {
    entropy: "00".repeat(32),
    mnemonic: `${"abandon ".repeat(23)}art`,
    seed: "bda85446c68413707090a52022edd26a1c9462295029f2e60cd7c4f2bbd3097170af7a4d73245cafa9c3cca8d561a7c3de6f5d4a10be8ed2a5e608d68f92fcc8",
  },
  {
    entropy: "7f".repeat(32),
    mnemonic:
      "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title",
    seed: "bc09fca1804f7e69da93c2f2028eb238c227f2e9dda30cd63699232578480a4021b146ad717fbb7e451ce9eb835f43620bf5c514db0f8add49f5d121449d3e87",
  },
];

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof RecoveryCodeError ? e.code : `other:${String(e)}`;
  }
  return undefined;
}
async function codeAsync(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return e instanceof RecoveryCodeError ? e.code : `other:${String(e)}`;
  }
  return undefined;
}

/** Independent reference: node PBKDF2 + node HKDF (not the libraries under test). */
function referenceMikSeed(words: string[], passphrase: string): Uint8Array {
  const seed64 = pbkdf2Sync(
    Buffer.from(words.join(" ").normalize("NFKD")),
    Buffer.from(`mnemonic${passphrase}`.normalize("NFKD")),
    2048,
    64,
    "sha512",
  );
  return new Uint8Array(hkdfSync("sha256", seed64, Buffer.alloc(0), Buffer.from(MIK_HKDF_INFO), 32));
}

describe("recovery words (BIP39, 24 words)", () => {
  it.each(BIP39_VECTORS)("matches the BIP39 vector for $entropy", async (v) => {
    const words = entropyToWords(hexToBytes(v.entropy));
    expect(words.join(" ")).toBe(v.mnemonic);
    expect(bytesToHex(wordsToEntropy(words))).toBe(v.entropy);
    expect(bytesToHex(await mnemonicToSeed(v.mnemonic, "TREZOR"))).toBe(v.seed);
  });

  it("round-trips fresh random entropy and always yields 24 list words", () => {
    for (let i = 0; i < 50; i++) {
      const e = generateRecoveryEntropy();
      const words = entropyToWords(e);
      expect(words).toHaveLength(24);
      expect(words.every((w) => wordlist.includes(w))).toBe(true);
      expect(wordsToEntropy(words)).toEqual(e);
    }
  });

  it("rejects a wrong checksum, wrong count, unknown words and bad entropy", () => {
    const words = entropyToWords(generateRecoveryEntropy());
    // Swap the last word for another one until the checksum breaks (most swaps do).
    const broken = [...words];
    broken[23] = wordlist[(wordlist.indexOf(words[23]!) + 1) % 2048]!;
    expect(code(() => wordsToEntropy(broken))).toBe("BAD_CHECKSUM");
    expect(code(() => wordsToEntropy(words.slice(0, 23)))).toBe("WRONG_WORD_COUNT");
    expect(code(() => entropyToWords(new Uint8Array(16)))).toBe("BAD_ENTROPY");
    expect(code(() => wordsToEntropy([...words.slice(0, 23), "notaword"]))).toBe("UNKNOWN_WORD");
  });

  it("detects any single-word typo (random positions, fresh codes)", () => {
    let detected = 0;
    for (let i = 0; i < 40; i++) {
      const words = entropyToWords(generateRecoveryEntropy());
      const pos = Math.floor(Math.random() * 24);
      const typo = [...words];
      typo[pos] = wordlist[(wordlist.indexOf(words[pos]!) + 1 + Math.floor(Math.random() * 2000)) % 2048]!;
      if (code(() => wordsToEntropy(typo)) === "BAD_CHECKSUM") detected++;
    }
    // 8-bit checksum: ~1/256 typos slip through; 40 tries should essentially all be caught.
    expect(detected).toBeGreaterThanOrEqual(38);
  });

  it("normalises numbering, case, punctuation, accents and 4-letter prefixes", () => {
    const e = generateRecoveryEntropy();
    const words = entropyToWords(e);
    const pasted = words.map((w, i) => `${i + 1}) ${i % 2 ? w.toUpperCase() : w.slice(0, 4)}`).join(",\n  ");
    expect(parseRecoveryPhrase(pasted)).toEqual(e);
    expect(parseRecoveryPhrase(words.join("   ").replace(/a/g, "á"))).toEqual(e);
  });

  it("reports the position of an unknown or too-short word", () => {
    const words = entropyToWords(generateRecoveryEntropy());
    const bad = [...words];
    bad[5] = "zzzzq";
    try {
      normalizeRecoveryWords(bad.join(" "));
      throw new Error("expected failure");
    } catch (e) {
      expect(e).toBeInstanceOf(RecoveryCodeError);
      expect((e as RecoveryCodeError).code).toBe("UNKNOWN_WORD");
      expect((e as RecoveryCodeError).wordIndex).toBe(5);
    }
    expect(code(() => normalizeRecoveryWords("ab"))).toBe("AMBIGUOUS_WORD");
  });

  it("expands unique prefixes and suggests words", () => {
    for (const w of wordlist) expect(expandWord(w.slice(0, 4))).toBe(w.length >= 4 ? w : expandWord(w));
    expect(expandWord("aba")).toBeNull();
    expect(suggestWords("aba")).toEqual(["abandon"]);
    expect(suggestWords("ab", 3)).toEqual(["abandon", "ability", "able"]);
    expect(suggestWords("")).toEqual([]);
    expect(suggestWords("qqq")).toEqual([]);
  });
});

describe("MIK derivation", () => {
  it("matches an independent PBKDF2+HKDF reference, with and without a passphrase", async () => {
    const e = generateRecoveryEntropy();
    const words = entropyToWords(e);
    const pass = `pass ${Math.random()} ñ`;
    expect(await deriveMikSeed(e)).toEqual(referenceMikSeed(words, ""));
    expect(await deriveMikSeed(e, pass)).toEqual(referenceMikSeed(words, pass));
  });

  it("pins the all-zero-entropy MIK seed (no-drift vector)", async () => {
    const pinned = "e7180e9563a4fa607b025f62ca2ac21024f94926e4b3af06ea10248316104c3c";
    expect(bytesToHex(await deriveMikSeed(new Uint8Array(32)))).toBe(pinned);
    expect(bytesToHex(referenceMikSeed(entropyToWords(new Uint8Array(32)), ""))).toBe(pinned);
  });

  it("a passphrase changes the key; the same inputs always give the same key", async () => {
    const e = generateRecoveryEntropy();
    const a = await deriveMik(e, "");
    const b = await deriveMik(e, "x");
    const a2 = await deriveMik(e, "");
    expect(a.publicKey).not.toEqual(b.publicKey);
    expect(a.publicKey).toEqual(a2.publicKey);
    const msg = new TextEncoder().encode(`m ${Math.random()}`);
    expect(verifyEd25519(a.publicKey, msg, a.sign(msg))).toBe(true);
    expect(verifyEd25519(b.publicKey, msg, a.sign(msg))).toBe(false);
  });

  it("withMik zeroises the key afterwards, also on error", async () => {
    const e = generateRecoveryEntropy();
    let leaked: Awaited<ReturnType<typeof deriveMik>> | null = null;
    const pub = await withMik(e, "", (m) => {
      leaked = m;
      return m.publicKey;
    });
    expect(pub).toHaveLength(32);
    expect(leaked!.destroyed).toBe(true);
    expect(() => leaked!.sign(new Uint8Array(1))).toThrow(/destroyed/);
    await expect(
      withMik(e, "", (m) => {
        leaked = m;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(leaked!.destroyed).toBe(true);
  });
});

describe("Shamir shares", () => {
  it("2-of-3 by default: every pair reconstructs; one share does not", async () => {
    const e = generateRecoveryEntropy();
    const shares = await splitRecoveryEntropy(e);
    expect(shares).toHaveLength(3);
    expect(new Set(shares.map((s) => s.tag)).size).toBe(1);
    for (const [i, j] of [[0, 1], [0, 2], [1, 2], [2, 0]] as const) {
      expect(await combineRecoveryShares([shares[i]!, shares[j]!])).toEqual(e);
    }
    expect(await codeAsync(combineRecoveryShares([shares[0]!]))).toBe("NOT_ENOUGH_SHARES");
    expect(await codeAsync(combineRecoveryShares([]))).toBe("NOT_ENOUGH_SHARES");
    // No single share equals the secret's words.
    for (const s of shares) expect(s.words).not.toEqual(entropyToWords(e));
  });

  it("supports other k-of-n and rejects bad parameters", async () => {
    const e = generateRecoveryEntropy();
    const shares = await splitRecoveryEntropy(e, { shares: 5, threshold: 3 });
    expect(await combineRecoveryShares([shares[4]!, shares[1]!, shares[2]!])).toEqual(e);
    expect(await codeAsync(combineRecoveryShares(shares.slice(0, 2)))).toBe("NOT_ENOUGH_SHARES");
    for (const opts of [{ threshold: 1 }, { shares: 2, threshold: 3 }, { shares: 300 }, { shares: 2.5 }]) {
      expect(await codeAsync(splitRecoveryEntropy(e, opts))).toBe("BAD_SHARE_PARAMS");
    }
    expect(await codeAsync(splitRecoveryEntropy(new Uint8Array(31)))).toBe("BAD_ENTROPY");
  });

  it("text format round-trips and is typo-tolerant", async () => {
    const e = generateRecoveryEntropy();
    const shares = await splitRecoveryEntropy(e);
    const texts = shares.map(formatShare);
    expect(texts[0]).toMatch(/^gdot-s1-2-\d{1,3}-[0-9a-f]{8}( [a-z]+){24}$/);
    const parsed = texts.map((t) => parseShare(`  ${t.toUpperCase().replace(/ /g, "\n")}  `));
    expect(parsed).toEqual(shares);
    expect(await combineRecoveryShares([parsed[2]!, parsed[0]!])).toEqual(e);
  });

  it("rejects bad headers, mixed codes, duplicates and tampered words", async () => {
    const e1 = generateRecoveryEntropy();
    const e2 = generateRecoveryEntropy();
    const [a, b] = await splitRecoveryEntropy(e1);
    const [c] = await splitRecoveryEntropy(e2);
    expect(code(() => parseShare(a!.words.join(" ")))).toBe("BAD_SHARE_HEADER");
    expect(code(() => parseShare(`gdot-s1-1-3-${a!.tag} ${a!.words.join(" ")}`))).toBe("BAD_SHARE_HEADER");
    expect(code(() => parseShare(`gdot-s1-2-0-${a!.tag} ${a!.words.join(" ")}`))).toBe("BAD_SHARE_HEADER");
    expect(code(() => parseShare(`gdot-s1-2-1-${a!.tag} ${a!.words.slice(1).join(" ")}`))).toBe("WRONG_WORD_COUNT");
    expect(await codeAsync(combineRecoveryShares([a!, c!]))).toBe("SHARE_MISMATCH");
    expect(await codeAsync(combineRecoveryShares([a!, a!]))).toBe("DUPLICATE_SHARE");
    // A share of the other secret relabelled with this tag: reconstructs garbage → tag check.
    expect(await codeAsync(combineRecoveryShares([a!, { ...c!, tag: a!.tag, x: b!.x }]))).toBe("SHARE_MISMATCH");
  });
});
