import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "@noble/hashes/utils";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { ktLeafHash, ktSthMessage } from "./kt";
import { verifyKtWitnessCosignature } from "./kt-witness-verifier";
import { merkleConsistencyProof, merkleRoot } from "./merkle";
import { ed25519PublicFromSeed, signEd25519 } from "./signatures";

function ed25519Keypair() {
  const privateKey = randomBytes(32);
  return { privateKey, publicKey: ed25519PublicFromSeed(privateKey) };
}

// Import the standalone zero-dependency witness tool directly
import { initWitnessKey, loadSeedFromFile, loadWitnessState, verifyAndCosignHead } from "../../tools/kt-witness/kt-witness.mjs";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdot-kt-witness-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("tools/kt-witness standalone witness tool", () => {
  const serverId = "22222222-3333-4444-8555-666666666666";

  it("refuses to write witness keys inside the git repository and writes 0600 keys outside git", () => {
    const repoRoot = path.resolve(__dirname, "../..");
    expect(() =>
      initWitnessKey({ keyPath: path.join(repoRoot, "tools/kt-witness/should-not-exist.key"), repoRoot }),
    ).toThrow(/inside git repository/i);

    const extDir = makeTmpDir();
    const keyPath = path.join(extDir, "w1.key");
    const created = initWitnessKey({ keyPath, repoRoot });
    expect(fs.existsSync(created.keyPath)).toBe(true);
    expect(fs.existsSync(created.pubPath)).toBe(true);
    expect(base64ToBytes(created.publicKeyBase64)).toHaveLength(32);
    const mode = fs.statSync(created.keyPath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("verifies STH + consistency proofs, cross-verifies with TS client, and rejects rollbacks & split views", () => {
    const extDir = makeTmpDir();
    const keyPath = path.join(extDir, "witness.key");
    const statePath = path.join(extDir, "state.json");
    const { publicKeyBase64 } = initWitnessKey({ keyPath, repoRoot: path.resolve(__dirname, "../..") });
    const witnessSeed = loadSeedFromFile(keyPath);
    const witnessPub = base64ToBytes(publicKeyBase64);

    const kt = ed25519Keypair();
    const leaves = [
      ktLeafHash("00000000-0000-4000-8000-000000000001", 1, randomBytes(32), 1_700_000_001_000),
      ktLeafHash("00000000-0000-4000-8000-000000000002", 1, randomBytes(32), 1_700_000_002_000),
    ];

    const makeHead = (size: number, root: Uint8Array, issuedAt: number) => ({
      treeSize: size,
      rootHashBase64: bytesToBase64(root),
      issuedAt,
      signatureBase64: bytesToBase64(signEd25519(kt.privateKey, ktSthMessage(size, root, issuedAt))),
    });

    // 1. Accept initial head (size 1) and cross-verify cosignature with client verifier
    const root1 = merkleRoot(leaves.slice(0, 1));
    const head1 = makeHead(1, root1, 1_700_000_001_000);
    const r1 = verifyAndCosignHead({
      statePath,
      witnessId: "witness-1",
      witnessSeed,
      serverId,
      ktPublicKey: Buffer.from(kt.publicKey),
      head: head1,
      nowMs: 1_700_000_010_000,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok || !('cosignature' in r1)) throw new Error('expected cosignature');
    expect(
      verifyKtWitnessCosignature(
        witnessPub,
        serverId,
        { treeSize: 1, root: root1, issuedAt: head1.issuedAt, signature: base64ToBytes(head1.signatureBase64) },
        {
          witnessId: "witness-1",
          cosignedAt: r1.cosignature.cosignedAt,
          signature: base64ToBytes(r1.cosignature.signatureBase64),
        },
      ),
    ).toBe(true);

    // 2. Accept consistent growth to size 2
    const root2 = merkleRoot(leaves);
    const head2 = makeHead(2, root2, 1_700_000_002_000);
    const proof12 = merkleConsistencyProof(leaves, 1, 2).map((b) => bytesToBase64(b));
    const r2 = verifyAndCosignHead({
      statePath,
      witnessId: "witness-1",
      witnessSeed,
      serverId,
      ktPublicKey: Buffer.from(kt.publicKey),
      head: head2,
      consistencyProof: proof12,
      nowMs: 1_700_000_020_000,
    });
    expect(r2.ok).toBe(true);

    // 3. Reject rollback (size 2 -> 1) and record conflict
    const rRollback = verifyAndCosignHead({
      statePath,
      witnessId: "witness-1",
      witnessSeed,
      serverId,
      ktPublicKey: Buffer.from(kt.publicKey),
      head: head1,
      nowMs: 1_700_000_030_000,
    });
    expect(rRollback.ok).toBe(false);
    expect('reason' in rRollback ? rRollback.reason : undefined).toBe("rollback");

    // 4. Reject split view (same size 2, different root) and record conflict
    const forkedHead2 = makeHead(2, randomBytes(32), 1_700_000_002_500);
    const rFork = verifyAndCosignHead({
      statePath,
      witnessId: "witness-1",
      witnessSeed,
      serverId,
      ktPublicKey: Buffer.from(kt.publicKey),
      head: forkedHead2,
      nowMs: 1_700_000_040_000,
    });
    expect(rFork.ok).toBe(false);
    expect('reason' in rFork ? rFork.reason : undefined).toBe("split_view");

    const state = loadWitnessState(statePath);
    expect(state.lastHead.treeSize).toBe(2);
    expect(state.conflicts.map((c: { reason: string }) => c.reason)).toEqual(["rollback", "split_view"]);
  });
});
