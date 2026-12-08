/**
 * Deterministic key-transparency vectors (Phase 1 step 5), shared with .NET
 * (server/GdotChat.Tests/Transparency/KtVectorTests.cs). Regenerate with
 * `GDOT_WRITE_VECTORS=1 npx vitest run lib/identity/kt.test.ts -t "committed"`.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { bytesToHex, utf8 } from "@/lib/identity/bytes";
import { ktLeafData, ktLeafHash, ktSthMessage } from "@/lib/identity/kt";
import { merkleConsistencyProof, merkleInclusionProof, merkleRoot } from "@/lib/identity/merkle";

export type KtVectors = {
  description: string;
  signingSeedHex: string;
  publicKeyHex: string;
  leaves: { accountId: string; version: number; listHashHex: string; issuedAt: number; leafDataHex: string; leafHashHex: string }[];
  roots: string[];
  inclusion: { index: number; treeSize: number; proofHex: string[] }[];
  consistency: { from: number; to: number; proofHex: string[] }[];
  heads: { treeSize: number; rootHex: string; issuedAt: number; messageHex: string; signatureHex: string }[];
};

const N = 13;
const T0 = 1_780_000_000_000;

export function generateKtVectors(): KtVectors {
  const seed = sha256(utf8("gdot kt vector seed v1"));
  const pub = ed25519.getPublicKey(seed);
  const leaves = Array.from({ length: N }, (_, i) => {
    const accountId = `00000000-0000-4000-8000-${(0x100 + (i % 4)).toString(16).padStart(12, "0")}`;
    const version = Math.floor(i / 4) + 1;
    const listHash = sha256(utf8(`list ${i}`));
    const issuedAt = T0 + i * 1000;
    return {
      accountId,
      version,
      listHashHex: bytesToHex(listHash),
      issuedAt,
      leafDataHex: bytesToHex(ktLeafData(accountId, version, listHash, issuedAt)),
      leafHashHex: bytesToHex(ktLeafHash(accountId, version, listHash, issuedAt)),
    };
  });
  const hashes = leaves.map((l) => ktLeafHash(l.accountId, l.version, Uint8Array.from(Buffer.from(l.listHashHex, "hex")), l.issuedAt));
  const roots = Array.from({ length: N + 1 }, (_, n) => bytesToHex(merkleRoot(hashes.slice(0, n))));
  const inclusion: KtVectors["inclusion"] = [];
  const consistency: KtVectors["consistency"] = [];
  for (let n = 1; n <= N; n++) {
    for (let i = 0; i < n; i++) inclusion.push({ index: i, treeSize: n, proofHex: merkleInclusionProof(hashes, i, n).map(bytesToHex) });
    for (let m = 0; m <= n; m++) consistency.push({ from: m, to: n, proofHex: merkleConsistencyProof(hashes, m, n).map(bytesToHex) });
  }
  const heads = [0, 1, 7, N].map((n) => {
    const root = merkleRoot(hashes.slice(0, n));
    const issuedAt = T0 + 60_000 + n;
    const msg = ktSthMessage(n, root, issuedAt);
    return { treeSize: n, rootHex: bytesToHex(root), issuedAt, messageHex: bytesToHex(msg), signatureHex: bytesToHex(ed25519.sign(msg, seed)) };
  });
  return {
    description: "gdot KT v1: RFC 9162 leaf/node hashing over gdot/kt-leaf/v1 leaves, gdot/kt-sth/v1 tree heads (Ed25519)",
    signingSeedHex: bytesToHex(seed),
    publicKeyHex: bytesToHex(pub),
    leaves,
    roots,
    inclusion,
    consistency,
    heads,
  };
}
