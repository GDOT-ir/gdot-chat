/**
 * KtVerifier against an in-memory signed log (fresh keys and leaves per test) that can lie:
 * fork, roll back, mis-sign, or drop a list.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import type { KtInclusion, KtSource } from "@/lib/api/kt-api";
import { IdentityAlertStore } from "@/lib/identity/identity-alerts";
import { ktLeafHash, ktSthMessage, type KtHead } from "@/lib/identity/kt";
import {
  KtVerifier,
  MemoryKtStateStore,
  ktGossipFor,
  ktHeadFromGossip,
  ktHeadToGossip,
} from "@/lib/identity/kt-verifier";
import { merkleConsistencyProof, merkleInclusionProof, merkleLeafHash, merkleRoot } from "@/lib/identity/merkle";

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

class FakeLog implements KtSource {
  readonly seed = rand(32);
  readonly publicKey = ed25519.getPublicKey(this.seed);
  leaves: Uint8Array[] = [];
  entries: { accountId: string; version: number }[] = [];
  /** Extra leaf only this view sees (split view). */
  phantom: Uint8Array | null = null;
  signWith: Uint8Array | null = null;
  clock = 1_000;

  view(): Uint8Array[] {
    return this.phantom ? [...this.leaves, this.phantom] : this.leaves;
  }
  append(accountId = crypto.randomUUID(), version = 1, listHash = rand(32), issuedAt = 5_000): { accountId: string; listHash: Uint8Array; issuedAt: number } {
    this.leaves.push(ktLeafHash(accountId, version, listHash, issuedAt));
    this.entries.push({ accountId, version });
    return { accountId, listHash, issuedAt };
  }
  head(size = this.view().length): KtHead {
    const root = merkleRoot(this.view().slice(0, size));
    const issuedAt = ++this.clock;
    return { treeSize: size, root, issuedAt, signature: ed25519.sign(ktSthMessage(size, root, issuedAt), this.signWith ?? this.seed) };
  }
  async getHead(): Promise<KtHead> {
    return this.head();
  }
  async getInclusion(accountId: string, version: number, treeSize?: number): Promise<KtInclusion> {
    const i = this.entries.findIndex((e) => e.accountId === accountId && e.version === version);
    if (i < 0) throw new Error("404");
    const size = treeSize ?? this.view().length;
    return { leafIndex: i, treeSize: size, issuedAt: 0, listHash: new Uint8Array(32), auditPath: merkleInclusionProof(this.view(), i, size), head: this.head(size) };
  }
  async getConsistency(from: number, to: number): Promise<Uint8Array[]> {
    return merkleConsistencyProof(this.view(), from, to);
  }
}

function setup(log = new FakeLog()) {
  const alerts = new IdentityAlertStore();
  const state = new MemoryKtStateStore();
  const v = new KtVerifier({ source: log, publicKey: log.publicKey, state, alerts });
  return { log, alerts, state, v };
}

describe("KtVerifier", () => {
  it("adopts the first head, then only consistent extensions", async () => {
    const { log, v, alerts, state } = setup();
    log.append();
    expect(await v.refreshHead()).toBe("ok");
    expect((await state.load())!.treeSize).toBe(1);
    for (let i = 0; i < 6; i++) log.append();
    expect(await v.refreshHead()).toBe("ok");
    expect(v.cachedHead()!.treeSize).toBe(7);
    expect(alerts.list()).toEqual([]);
  });

  it("raises a fork alert when history is rewritten or rolled back", async () => {
    const { log, v, alerts } = setup();
    log.append();
    log.append();
    await v.refreshHead();
    log.leaves[0] = merkleLeafHash(Uint8Array.of(1)); // rewrite
    log.append();
    expect(await v.refreshHead()).toBe("fork");
    expect(alerts.list("kt_fork")).toHaveLength(1);
    expect(alerts.list("kt_fork")[0].title).toBe("transparency log fork");

    const b = setup();
    b.log.append();
    b.log.append();
    await b.v.refreshHead();
    b.log.leaves.pop();
    expect(await b.v.refreshHead()).toBe("fork");
    expect(b.alerts.list("kt_fork")[0].detail).toMatch(/rolled the log back/);
  });

  it("rejects heads not signed by the pinned key", async () => {
    const { log, v, alerts } = setup();
    log.append();
    log.signWith = rand(32);
    expect(await v.refreshHead()).toBe("invalid");
    expect(alerts.list("kt_bad_signature")).toHaveLength(1);
    expect(v.cachedHead()).toBeNull();
  });

  it("gossip: same view is fine, a split view on either side raises the fork alert once", async () => {
    const log = new FakeLog();
    for (let i = 0; i < 3; i++) log.append();
    const a = setup(log);
    const b = setup(log);
    await a.v.refreshHead();
    await b.v.refreshHead();
    expect(await a.v.compareGossip(b.v.cachedHead()!, { userId: "b" })).toBe("ok");

    // Server serves A and B different 4th leaves (same size, different roots).
    log.phantom = merkleLeafHash(Uint8Array.of(0xa));
    await a.v.refreshHead();
    log.phantom = merkleLeafHash(Uint8Array.of(0xb));
    await b.v.refreshHead();
    const headA = a.v.cachedHead()!;
    const headB = b.v.cachedHead()!;
    expect(headA.treeSize).toBe(headB.treeSize);

    expect(await a.v.compareGossip(headB, { userId: "b", channel: "direct" })).toBe("fork");
    expect(await a.v.compareGossip(headB, { userId: "b", channel: "group" })).toBe("fork");
    expect(a.alerts.list("kt_fork")).toHaveLength(1);
    expect(a.alerts.list("kt_fork")[0].source).toEqual({ userId: "b", channel: "direct" });
    expect(await b.v.compareGossip(headA, { userId: "a" })).toBe("fork");
    expect(b.alerts.list("kt_fork")).toHaveLength(1);
  });

  it("gossip: an older or newer honest head is checked with a consistency proof", async () => {
    const log = new FakeLog();
    log.append();
    const old = log.head();
    for (let i = 0; i < 4; i++) log.append();
    const { v, alerts } = setup(log);
    await v.refreshHead();
    expect(await v.compareGossip(old, {})).toBe("ok");
    log.append();
    log.append();
    expect(await v.compareGossip(log.head(), {})).toBe("ok");
    expect(v.cachedHead()!.treeSize).toBe(7);
    expect(alerts.list()).toEqual([]);
  });

  it("gossip: unsigned or malformed heads are ignored without alerts", async () => {
    const { log, v, alerts } = setup();
    log.append();
    await v.refreshHead();
    const forged = { ...log.head(), root: rand(32) };
    expect(await v.compareGossip(forged, {})).toBe("invalid");
    expect(ktHeadFromGossip({ s: 1, r: "!!", t: 1, g: "x" })).toBeNull();
    await ktGossipFor(v).incoming({ s: 1, r: "!!", t: 1, g: "x" }, {});
    await ktGossipFor(v).incoming({ s: 1, r: "AAAA", t: 1, g: "AAAA" }, {});
    expect(alerts.list()).toEqual([]);
  });

  it("verifies inclusion of a list and alerts when it is missing", async () => {
    const { log, v, alerts } = setup();
    const mine = log.append();
    log.append();
    expect(await v.verifyInclusion(mine.accountId, 1, mine.listHash, mine.issuedAt)).toBe(true);
    expect(await v.verifyInclusion(mine.accountId, 1, rand(32), mine.issuedAt)).toBe(false);
    expect(alerts.list("kt_inclusion_failed")).toHaveLength(1);
  });

  it("is off without a pinned key", async () => {
    const log = new FakeLog();
    log.append();
    const v = new KtVerifier({ source: log, publicKey: null, state: new MemoryKtStateStore(), alerts: new IdentityAlertStore() });
    expect(await v.refreshHead()).toBe("disabled");
    expect(ktGossipFor(v).outgoing()).toBeUndefined();
  });

  it("gossip adapter round-trips heads through the payload shape", async () => {
    const { log, v } = setup();
    log.append();
    await v.refreshHead();
    const g = ktGossipFor(v).outgoing()!;
    expect(g.s).toBe(1);
    const back = ktHeadFromGossip(g)!;
    expect(back.root).toEqual(v.cachedHead()!.root);
    expect(ktHeadToGossip(back)).toEqual(g);
  });
});

describe("IdentityAlertStore", () => {
  it("dedupes by kind+key and notifies listeners (a throwing listener does not block others)", () => {
    const s = new IdentityAlertStore(() => 7);
    const seen: string[] = [];
    s.subscribe(() => {
      throw new Error("bad listener");
    });
    const off = s.subscribe((a) => seen.push(a.kind));
    s.raise({ kind: "kt_fork", key: "k", detail: "d" });
    s.raise({ kind: "kt_fork", key: "k", detail: "again" });
    s.raise({ kind: "kt_bad_signature", key: "k", detail: "d" });
    off();
    s.raise({ kind: "kt_fork", key: "other", detail: "d" });
    expect(seen).toEqual(["kt_fork", "kt_bad_signature"]);
    expect(s.list("kt_fork").map((a) => a.key)).toEqual(["k", "other"]);
    expect(s.list()[0].createdAt).toBe(7);
  });
});
