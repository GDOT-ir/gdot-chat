import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "./allowlist-caps";
import { scanRepoForNobleImports, scanSourceForNobleImports } from "./noble-crypto-guard";
import { NOBLE_CRYPTO_ALLOWLIST, NOBLE_CRYPTO_ALLOWLIST_CAPS } from "./noble-crypto-guard.allowlist";

const repoRoot = path.resolve(__dirname, "..", "..");

describe("@noble crypto layer guard (PERF-32)", () => {
  it("synthetic positive fixtures allow fast-crypto, tests, type imports, comments, and @noble/curves", () => {
    expect(
      scanSourceForNobleImports(
        "lib/crypto/fast-crypto.ts",
        'import { gcm } from "@noble/ciphers/aes.js";',
      ),
    ).toEqual([]);
    expect(
      scanSourceForNobleImports(
        "lib/crypto/fast-crypto.web.ts",
        'import { sha256 } from "@noble/hashes/sha2.js";',
      ),
    ).toEqual([]);
    expect(
      scanSourceForNobleImports(
        "lib/media/media.test.ts",
        'import { gcm } from "@noble/ciphers/aes.js";',
      ),
    ).toEqual([]);
    expect(
      scanSourceForNobleImports(
        "lib/media/clean.ts",
        `
        // import { gcm } from "@noble/ciphers/aes.js";
        import type { CHash } from "@noble/hashes/utils.js";
        import { ed25519 } from "@noble/curves/ed25519.js";
        import { aes256GcmEncrypt } from "@/lib/crypto/fast-crypto";
        `,
      ),
    ).toEqual([]);
  });

  it("synthetic negative fixtures catch static, dynamic, and require @noble/{ciphers,hashes} imports", () => {
    const bad = `
      import { gcm } from "@noble/ciphers/aes.js";
      const h = await import("@noble/hashes/sha2.js");
      const r = require("@noble/hashes/hmac.js");
    `;
    const hits = scanSourceForNobleImports("lib/media/bad.ts", bad);
    expect(hits.map((h) => `${h.line}:${h.pkg}`)).toEqual([
      "2:@noble/ciphers/aes.js",
      "3:@noble/hashes/sha2.js",
      "4:@noble/hashes/hmac.js",
    ]);
  });

  it("allow-list caps match reviewed non-PERF-32 entries", () => {
    const capResult = checkAllowlistCaps(
      Object.values(NOBLE_CRYPTO_ALLOWLIST).map((e) => e.category),
      NOBLE_CRYPTO_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(capResult)).toEqual([]);
  });

  it("no production file outside allow-list imports @noble/ciphers or @noble/hashes (catches PERF-32)", () => {
    const violations = scanRepoForNobleImports(repoRoot);
    const byFile = new Map<string, typeof violations>();
    for (const v of violations) {
      const list = byFile.get(v.file) ?? [];
      list.push(v);
      byFile.set(v.file, list);
    }

    const stale = Object.keys(NOBLE_CRYPTO_ALLOWLIST).filter((f) => !byFile.has(f)).sort();
    expect(stale, "Stale @noble allow-list entries (remove and lower cap): " + stale.join(", ")).toEqual([]);

    const unallowlisted = violations.filter((v) => !(v.file in NOBLE_CRYPTO_ALLOWLIST));
    const formatted = unallowlisted.map(
      (v) => `  [${v.findingId ?? "NOBLE-DIRECT"}] ${v.file}:${v.line} (${v.pkg}) — Fix: ${v.fixHint}`,
    );
    expect(
      unallowlisted,
      "Direct @noble/{ciphers,hashes} imports outside lib/crypto/fast-crypto*.ts:\n" + formatted.join("\n"),
    ).toEqual([]);
  });
});

