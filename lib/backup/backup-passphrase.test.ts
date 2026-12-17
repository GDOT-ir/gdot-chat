/**
 * Phase 3 round 3 — backup passphrase rules and the generated 6-word passphrase.
 */
import { describe, expect, it } from "vitest";

import { checkBackupPassphrase, generateBackupPassphrase, passphrasesMatch } from "@/lib/backup/backup-passphrase";
import { EFF_SHORT_WORDLIST } from "@/lib/backup/eff-short-wordlist";

describe("backup passphrase", () => {
  it("needs at least 12 characters (counted after normalising and trimming)", () => {
    expect(checkBackupPassphrase("Tr0ub4dor&3").ok).toBe(false);
    expect(checkBackupPassphrase("   short one   ").ok).toBe(false);
    expect(checkBackupPassphrase("x".repeat(300)).ok).toBe(false);
  });

  it("refuses the app PIN, digits only, repeats, runs and well-known passwords", () => {
    const pin = "my app pin 2026!";
    expect(checkBackupPassphrase(pin, { pin }).reason).toMatch(/app PIN/);
    expect(checkBackupPassphrase("MY APP PIN 2026!", { pin }).ok).toBe(false);
    for (const weak of ["123456789012", "0000 0000 0000", "aaaaaaaaaaaaaa", "abcabcabcabc", "hahahahahahaha", "abcdefghijklmnop", "qwertyuiopasdf", "zyxwvutsrqponm", "password1234", "Passw0rd!!!!", "iloveyou2026"]) {
      expect(checkBackupPassphrase(weak).strength, weak).toBe("weak");
      expect(checkBackupPassphrase(weak).ok, weak).toBe(false);
    }
  });

  it("rates fair and strong passphrases", () => {
    // Two common words are too easy; three are at least fair.
    expect(checkBackupPassphrase("sunflower garden").ok).toBe(false);
    const fair = checkBackupPassphrase("sunflower garden kettle");
    expect(fair.ok).toBe(true);
    expect(["fair", "strong"]).toContain(fair.strength);
    expect(checkBackupPassphrase("blue Kettle 7 wander $ orbit").strength).toBe("strong");
    expect(checkBackupPassphrase("کتاب سبز روی میز چوبی").ok).toBe(true);
  });

  it("generates six random words from the EFF short list, strong and different each time", () => {
    expect(EFF_SHORT_WORDLIST.length).toBe(1296);
    expect(new Set(EFF_SHORT_WORDLIST).size).toBe(1296);
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = generateBackupPassphrase();
      const words = p.split(" ");
      expect(words.length).toBe(6);
      for (const w of words) expect(EFF_SHORT_WORDLIST).toContain(w);
      expect(checkBackupPassphrase(p).strength).toBe("strong");
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });

  it("picks words without bias (rejection sampling) from the given random source", () => {
    let n = 0;
    // 0xFFFF is above the largest multiple of 1296 and must be rejected; 0x0000..0x0005 → words 0..5.
    const seq = [0xff, 0xff, 0, 0, 0xff, 0xff, 0, 1, 0, 1, 0, 2, 0, 3, 0, 4, 0, 5];
    const rand = (k: number) => new Uint8Array(Array.from({ length: k }, () => seq[n++ % seq.length]!));
    // The repeated word 1 is skipped (words are distinct).
    expect(generateBackupPassphrase(rand).split(" ")).toEqual(EFF_SHORT_WORDLIST.slice(0, 6));
  });

  it("the two typed copies must match after normalisation", () => {
    expect(passphrasesMatch(" blue kettle orbit ", "blue kettle orbit")).toBe(true);
    expect(passphrasesMatch("blue kettle orbit", "blue kettle orbiT")).toBe(false);
    expect(passphrasesMatch("ﬁne fish river lamp", "fine fish river lamp")).toBe(true);
  });
});
