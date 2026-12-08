/**
 * KT byte formats + Merkle proofs: shared vectors (same file runs in .NET) and property tests.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";

import { bytesToHex, hexToBytes } from "@/lib/identity/bytes";
import { ktLeafHash, ktSthMessage, verifyKtHead } from "@/lib/identity/kt";
import {
  merkleConsistencyProof,
  merkleEmptyRoot,
  merkleInclusionProof,
  merkleLeafHash,
  merkleNodeHash,
  merkleRoot,
  verifyMerkleConsistency,
  verifyMerkleInclusion,
} from "@/lib/identity/merkle";
import { generateKtVectors, type KtVectors } from "@/lib/test/kt-vectors";

const FILE = path.resolve(__dirname, "../../test-vectors/identity/kt-v1.json");

describe("KT shared vectors", () => {
  it("the committed vectors are exactly what the generator produces", () => {
    const fresh = `${JSON.stringify(generateKtVectors(), null, 2)}\n`;
    if (process.env.GDOT_WRITE_VECTORS === "1") {
      mkdirSync(path.dirname(FILE), { recursive: true });
      writeFileSync(FILE, fresh);
    }
    expect(readFileSync(FILE, "utf8")).toBe(fresh);
  });

  const v = JSON.parse(readFileSync(FILE, "utf8")) as KtVectors;
  const leaves = (v.leaves ?? []).map((l) => hexToBytes(l.leafHashHex));

  it("leaf hashes, roots and proofs verify", () => {
    for (const l of v.leaves) {
      expect(bytesToHex(ktLeafHash(l.accountId, l.version, hexToBytes(l.listHashHex), l.issuedAt))).toBe(l.leafHashHex);
    }
    v.roots.forEach((r, n) => expect(bytesToHex(merkleRoot(leaves.slice(0, n)))).toBe(r));
    for (const c of v.inclusion) {
      expect(verifyMerkleInclusion(c.index, c.treeSize, leaves[c.index], c.proofHex.map(hexToBytes), hexToBytes(v.roots[c.treeSize]))).toBe(true);
    }
    for (const c of v.consistency) {
      expect(
        verifyMerkleConsistency(c.from, c.to, hexToBytes(v.roots[c.from]), hexToBytes(v.roots[c.to]), c.proofHex.map(hexToBytes)),
      ).toBe(true);
    }
  });

  it("tree heads are signed by the vector key", () => {
    const pub = hexToBytes(v.publicKeyHex);
    for (const h of v.heads) {
      const head = { treeSize: h.treeSize, root: hexToBytes(h.rootHex), issuedAt: h.issuedAt, signature: hexToBytes(h.signatureHex) };
      expect(bytesToHex(ktSthMessage(h.treeSize, head.root, h.issuedAt))).toBe(h.messageHex);
      expect(verifyKtHead(pub, head)).toBe(true);
      expect(verifyKtHead(pub, { ...head, treeSize: h.treeSize + 1 })).toBe(false);
      expect(verifyKtHead(pub, { ...head, issuedAt: h.issuedAt + 1 })).toBe(false);
      expect(verifyKtHead(ed25519.getPublicKey(sha256(Uint8Array.of(1))), head)).toBe(false);
    }
  });
});

describe("Merkle property tests (vs a bottom-up reference)", () => {
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const randomLeaves = (n: number) => Array.from({ length: n }, () => merkleLeafHash(Uint8Array.from({ length: 12 }, () => rnd() & 0xff)));
  const refRoot = (ls: Uint8Array[]): Uint8Array => {
    if (ls.length === 0) return sha256(new Uint8Array(0));
    let level = ls;
    while (level.length > 1) {
      const next: Uint8Array[] = [];
      for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? merkleNodeHash(level[i], level[i + 1]) : level[i]);
      level = next;
    }
    return level[0];
  };

  it("hashing is RFC 9162 domain separated", () => {
    expect(bytesToHex(merkleLeafHash(Uint8Array.of(0xab)))).toBe(bytesToHex(sha256(Uint8Array.of(0, 0xab))));
    expect(bytesToHex(merkleEmptyRoot())).toBe(bytesToHex(sha256(new Uint8Array(0))));
  });

  it("roots match the reference; every inclusion and consistency proof verifies; forks do not", () => {
    for (let n = 0; n <= 40; n++) {
      const ls = randomLeaves(n);
      const root = merkleRoot(ls);
      expect(bytesToHex(root)).toBe(bytesToHex(refRoot(ls)));
      for (let i = 0; i < n; i++) {
        const p = merkleInclusionProof(ls, i, n);
        expect(verifyMerkleInclusion(i, n, ls[i], p, root)).toBe(true);
        expect(verifyMerkleInclusion(i, n, merkleLeafHash(Uint8Array.of(9)), p, root)).toBe(false);
        if (n > 1) expect(verifyMerkleInclusion((i + 1) % n, n, ls[i], p, root)).toBe(false);
      }
      for (let m = 0; m <= n; m++) {
        const rootM = merkleRoot(ls.slice(0, m));
        const p = merkleConsistencyProof(ls, m, n);
        expect(verifyMerkleConsistency(m, n, rootM, root, p)).toBe(true);
        if (m > 0 && m < n) {
          const forked = ls.slice(0, m);
          forked[rnd() % m] = merkleLeafHash(Uint8Array.of(7, 7));
          expect(verifyMerkleConsistency(m, n, merkleRoot(forked), root, p)).toBe(false);
          expect(verifyMerkleConsistency(m, n, rootM, root, [])).toBe(false);
        }
      }
      if (n > 0) expect(verifyMerkleConsistency(n, n, root, merkleLeafHash(Uint8Array.of(1)), [])).toBe(false);
    }
  });

  it("rejects non-integer / out-of-range sizes", () => {
    const ls = randomLeaves(3);
    const root = merkleRoot(ls);
    expect(verifyMerkleInclusion(0.5, 3, ls[0], [], root)).toBe(false);
    expect(verifyMerkleInclusion(3, 3, ls[0], [], root)).toBe(false);
    expect(verifyMerkleConsistency(4, 3, root, root, [])).toBe(false);
  });
});
