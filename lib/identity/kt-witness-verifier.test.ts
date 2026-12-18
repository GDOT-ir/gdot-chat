import { describe, expect, it } from "vitest";
import { randomBytes } from "@noble/hashes/utils";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import type { KtInclusion, KtSource } from "@/lib/api/kt-api";
import { parseKtGossip } from "@/lib/protocol/payload";

import { IdentityAlertStore } from "./identity-alerts";
import { ktLeafHash, ktSthMessage, type KtHead } from "./kt";
import { KtVerifier, MemoryKtStateStore, ktHeadToGossip } from "./kt-verifier";
import {
  DEFAULT_WITNESS_MAX_AGE_MS,
  ktWitnessMessage,
  verifyCheckpointQuorum,
  verifyKtWitnessCosignature,
  witnessListsEqual,
  type KtCheckpoint,
  type KtWitnessConfig,
  type KtWitnessCosignature,
  type KtWitnessPolicy,
} from "./kt-witness-verifier";
import { merkleConsistencyProof, merkleInclusionProof, merkleRoot } from "./merkle";
import { ed25519PublicFromSeed, signEd25519 } from "./signatures";

function ed25519Keypair() {
  const privateKey = randomBytes(32);
  return { privateKey, publicKey: ed25519PublicFromSeed(privateKey) };
}

class FakeWitnessedLog implements KtSource {
  readonly kt = ed25519Keypair();
  readonly leaves: { accountId: string; version: number; listHash: Uint8Array; issuedAt: number; hash: Uint8Array }[] = [];
  cosignatures: KtWitnessCosignature[] = [];
  private now = 1_700_000_000_000;

  append(accountId: string, version: number, listHash = randomBytes(32)): { accountId: string; version: number; listHash: Uint8Array; issuedAt: number } {
    const issuedAt = ++this.now;
    const hash = ktLeafHash(accountId, version, listHash, issuedAt);
    this.leaves.push({ accountId, version, listHash, issuedAt, hash });
    return { accountId, version, listHash, issuedAt };
  }

  headAt(size = this.leaves.length, issuedAt = this.now): KtHead {
    const root = merkleRoot(this.leaves.slice(0, size).map((l) => l.hash));
    const sig = signEd25519(this.kt.privateKey, ktSthMessage(size, root, issuedAt));
    return { treeSize: size, root, issuedAt, signature: sig };
  }

  async getHead(): Promise<KtHead> {
    return this.headAt();
  }

  async getCheckpoint(): Promise<KtCheckpoint> {
    return { head: this.headAt(), cosignatures: [...this.cosignatures] };
  }

  async getInclusion(userId: string, version: number, treeSize?: number): Promise<KtInclusion> {
    const idx = this.leaves.findIndex((l) => l.accountId === userId && l.version === version);
    if (idx < 0) throw new Error("not found");
    const size = treeSize ?? this.leaves.length;
    if (idx >= size) throw new Error("leaf beyond treeSize");
    const hashes = this.leaves.slice(0, size).map((l) => l.hash);
    const leaf = this.leaves[idx]!;
    return {
      leafIndex: idx,
      treeSize: size,
      issuedAt: leaf.issuedAt,
      listHash: leaf.listHash,
      auditPath: merkleInclusionProof(hashes, idx, size),
      head: this.headAt(size),
      cosignatures: [...this.cosignatures],
    };
  }

  async getConsistency(from: number, to: number): Promise<Uint8Array[]> {
    return merkleConsistencyProof(this.leaves.slice(0, to).map((l) => l.hash), from, to);
  }
}

function makeCosig(
  witnessId: string,
  priv: Uint8Array,
  serverId: string,
  head: KtHead,
  cosignedAt: number,
): KtWitnessCosignature {
  const sig = signEd25519(priv, ktWitnessMessage(serverId, head.treeSize, head.root, head.issuedAt, cosignedAt));
  return { witnessId, cosignedAt, signature: sig };
}

describe("kt-witness-verifier (gdot/kt-witness/v1)", () => {
  const serverId = "11111111-2222-4333-8444-555555555555";
  const otherServerId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  it("verifies valid cosignatures and rejects any tampered field", () => {
    const log = new FakeWitnessedLog();
    log.append("00000000-0000-4000-8000-000000000001", 1);
    const head = log.headAt();
    const w = ed25519Keypair();
    const cosig = makeCosig("w1", w.privateKey, serverId, head, 1_700_000_010_000);

    expect(verifyKtWitnessCosignature(w.publicKey, serverId, head, cosig)).toBe(true);
    expect(verifyKtWitnessCosignature(w.publicKey, otherServerId, head, cosig)).toBe(false);
    expect(verifyKtWitnessCosignature(w.publicKey, serverId, { ...head, treeSize: head.treeSize + 1 }, cosig)).toBe(false);
    expect(verifyKtWitnessCosignature(w.publicKey, serverId, { ...head, root: randomBytes(32) }, cosig)).toBe(false);
    expect(verifyKtWitnessCosignature(w.publicKey, serverId, head, { ...cosig, cosignedAt: cosig.cosignedAt + 1 })).toBe(false);
    expect(verifyKtWitnessCosignature(ed25519Keypair().publicKey, serverId, head, cosig)).toBe(false);
  });

  it("enforces M-of-N distinct witnesses, freshness window, and explicit M=0 intranet mode", () => {
    const log = new FakeWitnessedLog();
    log.append("00000000-0000-4000-8000-000000000001", 1);
    const head = log.headAt();
    const w1 = ed25519Keypair();
    const w2 = ed25519Keypair();
    const witnesses: KtWitnessConfig[] = [
      { id: "w1", publicKey: bytesToBase64(w1.publicKey) },
      { id: "w2", publicKey: bytesToBase64(w2.publicKey) },
    ];
    const now = 1_700_000_100_000;

    // M = 0 intranet mode
    const m0 = verifyCheckpointQuorum({ head, cosignatures: [] }, { serverId, witnesses, quorum: 0 }, now);
    expect(m0.state).toBe("no_witnesses");

    // Duplicate witness w1 does NOT satisfy quorum 2
    const c1a = makeCosig("w1", w1.privateKey, serverId, head, now - 1000);
    const c1b = makeCosig("w1", w1.privateKey, serverId, head, now - 500);
    const dup = verifyCheckpointQuorum({ head, cosignatures: [c1a, c1b] }, { serverId, witnesses, quorum: 2 }, now);
    expect(dup.state).toBe("quorum_failed");
    expect(dup.freshCount).toBe(1);

    // 2 distinct fresh witnesses -> verified
    const c2 = makeCosig("w2", w2.privateKey, serverId, head, now - 2000);
    const ok = verifyCheckpointQuorum({ head, cosignatures: [c1a, c2] }, { serverId, witnesses, quorum: 2 }, now);
    expect(ok.state).toBe("verified");
    expect(ok.freshCount).toBe(2);

    // Stale cosignatures (> 24h old) -> stale
    const stale = verifyCheckpointQuorum(
      { head, cosignatures: [c1a, c2] },
      { serverId, witnesses, quorum: 2, maxAgeMs: DEFAULT_WITNESS_MAX_AGE_MS },
      now + DEFAULT_WITNESS_MAX_AGE_MS + 10_000,
    );
    expect(stale.state).toBe("stale");
    expect(stale.validCount).toBe(2);
    expect(stale.freshCount).toBe(0);
  });

  it("blocks new trust decisions on witness quorum failure while keeping existing verified entries working", async () => {
    const log = new FakeWitnessedLog();
    const w1 = ed25519Keypair();
    const w2 = ed25519Keypair();
    const policy: KtWitnessPolicy = {
      serverId,
      witnesses: [
        { id: "w1", publicKey: bytesToBase64(w1.publicKey) },
        { id: "w2", publicKey: bytesToBase64(w2.publicKey) },
      ],
      quorum: 2,
    };
    let clock = 1_700_000_100_000;
    const alerts = new IdentityAlertStore(() => clock);
    const verifier = new KtVerifier({
      source: log,
      publicKey: log.kt.publicKey,
      state: new MemoryKtStateStore(),
      alerts,
      witnessPolicy: () => policy,
      now: () => clock,
    });

    // Entry 1 (existing contact) is witnessed by both w1 and w2
    const existing = log.append("00000000-0000-4000-8000-000000000001", 1);
    const h1 = log.headAt();
    log.cosignatures = [
      makeCosig("w1", w1.privateKey, serverId, h1, clock - 1000),
      makeCosig("w2", w2.privateKey, serverId, h1, clock - 500),
    ];

    expect(await verifier.refreshHead()).toBe("ok");
    expect(verifier.witnessStatus().state).toBe("verified");
    expect(verifier.canMakeNewTrustDecision()).toBe(true);
    expect(await verifier.verifyInclusion(existing.accountId, 1, existing.listHash, existing.issuedAt)).toBe(true);

    // Gossip preserves cosignatures
    const gossip = ktHeadToGossip(verifier.cachedHead()!, verifier.cachedCosignatures());
    const parsed = parseKtGossip(gossip);
    expect(parsed?.w).toHaveLength(2);

    // Entry 2 (new contact) is appended, but witnesses have NOT cosigned the new head yet (quorum fails)
    const newcomer = log.append("00000000-0000-4000-8000-000000000002", 1);
    log.cosignatures = []; // unwitnessed head

    expect(await verifier.refreshHead()).toBe("unwitnessed");
    expect(verifier.witnessStatus().state).toBe("quorum_failed");
    expect(verifier.canMakeNewTrustDecision()).toBe(false);
    // Head was NOT adopted (still at treeSize 1)
    expect(verifier.cachedHead()!.treeSize).toBe(1);
    expect(alerts.list("kt_witness_quorum_failed").length).toBeGreaterThan(0);

    // Existing contact still verifies against last witnessed head (size 1)
    expect(await verifier.verifyInclusion(existing.accountId, 1, existing.listHash, existing.issuedAt)).toBe(true);
    // New contact FAILS CLOSED until witnesses confirm head size 2
    expect(await verifier.verifyInclusion(newcomer.accountId, 1, newcomer.listHash, newcomer.issuedAt)).toBe(false);

    // Once both witnesses cosign head size 2, new contact verifies cleanly
    const h2 = log.headAt();
    log.cosignatures = [
      makeCosig("w1", w1.privateKey, serverId, h2, clock),
      makeCosig("w2", w2.privateKey, serverId, h2, clock),
    ];
    expect(await verifier.verifyInclusion(newcomer.accountId, 1, newcomer.listHash, newcomer.issuedAt)).toBe(true);
    expect(verifier.cachedHead()!.treeSize).toBe(2);
    expect(verifier.canMakeNewTrustDecision()).toBe(true);
  });

  it("compares witness lists order-independently", () => {
    expect(
      witnessListsEqual(
        [
          { id: "a", publicKey: "pkA" },
          { id: "b", publicKey: "pkB" },
        ],
        [
          { id: "b", publicKey: "pkB" },
          { id: "a", publicKey: "pkA" },
        ],
      ),
    ).toBe(true);
    expect(witnessListsEqual([{ id: "a", publicKey: "pkA" }], [{ id: "a", publicKey: "pkB" }])).toBe(false);
  });
});
