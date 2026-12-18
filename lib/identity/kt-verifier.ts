/**
 * Client side of the key-transparency log (Phase 1 step 5 + Round 6 Part 6b witnesses).
 *
 *  - Every head must be signed by the KT key pinned in the app (lib/config.ts KT_PUBLIC_KEY_BASE64).
 *  - When the active server profile pins independent witnesses with quorum M > 0, every new head
 *    must also carry >= M fresh, valid gdot/kt-witness/v1 cosignatures from GET /v1/kt/checkpoint.
 *    If quorum fails or cosignatures are stale, the new head is NOT adopted and new trust decisions
 *    (new contacts / new devices) fail closed while existing chats keep working with a warning.
 *  - Gossip: our head (and cosignatures when present) rides inside encrypted 1:1 and group text
 *    payloads; a received head is checked against ours.
 */
import { bytesToBase64Url, base64UrlToBytes } from "@/lib/crypto/encoding";
import type { KtSource } from "@/lib/api/kt-api";
import type { KtGossipHead } from "@/lib/protocol/payload";

import { bytesEqual, bytesToHex } from "./bytes";
import type { IdentityAlertStore } from "./identity-alerts";
import { ktLeafHash, verifyKtHead, type KtHead } from "./kt";
import {
  verifyCheckpointQuorum,
  type KtWitnessCosignature,
  type KtWitnessPolicy,
  type KtWitnessStatus,
} from "./kt-witness-verifier";
import { verifyMerkleConsistency, verifyMerkleInclusion } from "./merkle";

export interface KtStateStore {
  load(): Promise<KtHead | null>;
  save(head: KtHead): Promise<void>;
}

/** Until step 7 adds the kt_heads table. */
export class MemoryKtStateStore implements KtStateStore {
  private head: KtHead | null = null;
  async load(): Promise<KtHead | null> {
    return this.head;
  }
  async save(head: KtHead): Promise<void> {
    this.head = head;
  }
}

export type KtCheckResult = "ok" | "fork" | "invalid" | "error" | "disabled" | "unwitnessed";

export type KtWitnessStatusListener = (status: KtWitnessStatus) => void;

export type GossipSource = { userId?: string; deviceId?: string; channel?: string };

export class KtVerifier {
  private cached: KtHead | null = null;
  private cachedCosigs: KtWitnessCosignature[] = [];
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  private witness: KtWitnessStatus | null = null;
  private readonly witnessListeners = new Set<KtWitnessStatusListener>();

  constructor(
    private readonly opts: {
      source: KtSource;
      /** Pinned KT public key (32 bytes). null -> KT checks are off (flag off / key not provisioned). */
      publicKey: Uint8Array | null;
      state: KtStateStore;
      alerts: IdentityAlertStore;
      /** Round 6 Part 6b: active server profile's pinned witnesses & quorum M (0 = intranet / no witnesses). */
      witnessPolicy?: () => KtWitnessPolicy | null;
      now?: () => number;
    },
  ) {}

  get enabled(): boolean {
    return this.opts.publicKey !== null;
  }

  /** Last trusted head (sync; for outgoing gossip). */
  cachedHead(): KtHead | null {
    return this.cached;
  }

  /** Latest verified witness cosignatures matching cachedHead() (for outgoing gossip). */
  cachedCosignatures(): readonly KtWitnessCosignature[] {
    return this.cachedCosigs;
  }

  private policy(): KtWitnessPolicy | null {
    return this.opts.witnessPolicy?.() ?? null;
  }

  private witnessRequired(): boolean {
    const p = this.policy();
    return !!p && p.quorum > 0;
  }

  /** Latest witness quorum status (or derived default when not yet fetched). */
  witnessStatus(): KtWitnessStatus {
    if (!this.enabled) {
      return { state: "disabled", validCount: 0, freshCount: 0, quorum: 0, configuredCount: 0, newestCosignedAt: null };
    }
    if (this.witness) return this.witness;
    const p = this.policy();
    if (!p || p.quorum <= 0) {
      return {
        state: "no_witnesses",
        validCount: 0,
        freshCount: 0,
        quorum: 0,
        configuredCount: p?.witnesses.length ?? 0,
        newestCosignedAt: null,
        detail: "Key log: no independent witnesses (M = 0)",
      };
    }
    return {
      state: "quorum_failed",
      validCount: 0,
      freshCount: 0,
      quorum: p.quorum,
      configuredCount: p.witnesses.length,
      newestCosignedAt: null,
      detail: "Waiting for witness confirmation",
    };
  }

  onWitnessStatus(fn: KtWitnessStatusListener): () => void {
    this.witnessListeners.add(fn);
    return () => this.witnessListeners.delete(fn);
  }

  /**
   * Decision 5: adding new contacts / approving new devices is blocked while witness quorum fails
   * (fail closed for new trust). Existing chats keep working from the last confirmed head.
   */
  canMakeNewTrustDecision(): boolean {
    if (!this.enabled || !this.witnessRequired()) return true;
    return this.witness?.state === "verified";
  }

  private setWitness(status: KtWitnessStatus): void {
    this.witness = status;
    for (const fn of this.witnessListeners) {
      try {
        fn(status);
      } catch {
        /* listener errors never break verification */
      }
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async current(): Promise<KtHead | null> {
    if (!this.loaded) {
      this.cached = await this.opts.state.load();
      this.loaded = true;
    }
    return this.cached;
  }

  private async adopt(head: KtHead, cosigs: KtWitnessCosignature[] = []): Promise<void> {
    this.cached = head;
    this.cachedCosigs = cosigs;
    await this.opts.state.save(head);
  }

  private fork(a: KtHead, b: KtHead, detail: string, source?: GossipSource): KtCheckResult {
    const [x, y] = [bytesToHex(a.root), bytesToHex(b.root)].sort();
    this.opts.alerts.raise({
      kind: "kt_fork",
      key: `${Math.min(a.treeSize, b.treeSize)}:${Math.max(a.treeSize, b.treeSize)}:${x}:${y}`,
      detail,
      source,
    });
    return "fork";
  }

  /** Fetch the server's head (or checkpoint when M > 0) and check it extends the one we trust. */
  refreshHead(): Promise<KtCheckResult> {
    return this.serial(() => this.refreshInner());
  }

  private async refreshInner(): Promise<KtCheckResult> {
    if (!this.enabled) return "disabled";
    const policy = this.policy();
    let head: KtHead;
    let cosigs: KtWitnessCosignature[] = [];
    let witnessOk = true;

    if (policy && policy.quorum > 0) {
      if (!this.opts.source.getCheckpoint) return "error";
      let cp;
      try {
        cp = await this.opts.source.getCheckpoint();
      } catch {
        return "error";
      }
      head = cp.head;
      cosigs = cp.cosignatures;
      if (!verifyKtHead(this.opts.publicKey!, head)) {
        this.opts.alerts.raise({
          kind: "kt_bad_signature",
          key: bytesToHex(head.signature),
          detail: "server head not signed by the pinned KT key",
        });
        return "invalid";
      }
      const status = verifyCheckpointQuorum(cp, policy, (this.opts.now ?? Date.now)());
      this.setWitness(status);
      witnessOk = status.state === "verified";
      if (!witnessOk) {
        this.opts.alerts.raise({
          kind: "kt_witness_quorum_failed",
          key: `${head.treeSize}:${status.state}:${status.freshCount}/${status.quorum}`,
          detail: status.detail ?? "Key log not confirmed by witnesses",
          source: { channel: "server" },
        });
      }
    } else {
      try {
        head = await this.opts.source.getHead();
      } catch {
        return "error";
      }
      if (!verifyKtHead(this.opts.publicKey!, head)) {
        this.opts.alerts.raise({
          kind: "kt_bad_signature",
          key: bytesToHex(head.signature),
          detail: "server head not signed by the pinned KT key",
        });
        return "invalid";
      }
      if (policy) {
        this.setWitness(verifyCheckpointQuorum({ head, cosignatures: [] }, policy, (this.opts.now ?? Date.now)()));
      }
    }

    const cur = await this.current();
    if (!cur) {
      if (!witnessOk) return "unwitnessed";
      await this.adopt(head, cosigs);
      return "ok";
    }
    if (head.treeSize < cur.treeSize)
      return this.fork(cur, head, `server rolled the log back from ${cur.treeSize} to ${head.treeSize}`, { channel: "server" });
    // Fork / consistency checks still run on an unwitnessed head, but it is never adopted.
    const r = await this.extend(cur, head, { channel: "server" }, witnessOk, cosigs);
    if (r === "ok" && !witnessOk) return "unwitnessed";
    return r;
  }

  /** cur.size <= next.size: equal -> same root; larger -> verified consistency proof. Adopts next on success when adopt=true. */
  private async extend(
    cur: KtHead,
    next: KtHead,
    source: GossipSource,
    adopt = true,
    cosigs: KtWitnessCosignature[] = [],
  ): Promise<KtCheckResult> {
    if (next.treeSize === cur.treeSize) {
      if (!bytesEqual(next.root, cur.root))
        return this.fork(cur, next, `two different roots for tree size ${cur.treeSize}`, source);
      if (adopt && (next.issuedAt > cur.issuedAt || cosigs.length > this.cachedCosigs.length)) {
        await this.adopt(next, cosigs);
      }
      return "ok";
    }
    let proof: Uint8Array[];
    try {
      proof = await this.opts.source.getConsistency(cur.treeSize, next.treeSize);
    } catch {
      return "error";
    }
    if (!verifyMerkleConsistency(cur.treeSize, next.treeSize, cur.root, next.root, proof))
      return this.fork(cur, next, `head ${next.treeSize} is not an extension of ${cur.treeSize}`, source);
    if (adopt) await this.adopt(next, cosigs);
    return "ok";
  }

  /** Compare a head another device gossiped to us (already E2EE-authenticated by the message). */
  compareGossip(head: KtHead, from: GossipSource): Promise<KtCheckResult> {
    return this.serial(async () => {
      if (!this.enabled) return "disabled";
      // Garbage or a head the KT key never signed proves nothing about the server: ignore.
      if (!verifyKtHead(this.opts.publicKey!, head)) return "invalid";
      let cur = await this.current();
      if (!cur) {
        const r = await this.refreshInner();
        if (r !== "ok" && r !== "unwitnessed") return r;
        cur = await this.current();
        if (!cur) return "error";
      }
      // With witnesses required (M > 0), gossip is checked for forks but only a witnessed checkpoint is adopted.
      if (head.treeSize >= cur.treeSize) return this.extend(cur, head, from, !this.witnessRequired());
      let proof: Uint8Array[];
      try {
        proof = await this.opts.source.getConsistency(head.treeSize, cur.treeSize);
      } catch {
        return "error";
      }
      if (!verifyMerkleConsistency(head.treeSize, cur.treeSize, head.root, cur.root, proof))
        return this.fork(head, cur, `peer head ${head.treeSize} is not a prefix of ours (${cur.treeSize})`, from);
      return "ok";
    });
  }

  /**
   * Is (accountId, version, listHash, issuedAt) in the log under the head we trust?
   * When witness quorum fails (M > 0), only entries already included in the last witnessed head
   * verify — new contacts / new device lists fail closed until witnesses confirm the newer head.
   */
  verifyInclusion(accountId: string, version: number, listHash: Uint8Array, issuedAt: number): Promise<boolean> {
    return this.serial(async () => {
      if (!this.enabled) return false;
      const r = await this.refreshInner();
      if (r !== "ok" && r !== "unwitnessed") return false;
      const cur = await this.current();
      if (!cur) return false;
      let inc;
      try {
        inc = await this.opts.source.getInclusion(accountId, version, cur.treeSize);
      } catch {
        return false;
      }
      if (r === "unwitnessed" && inc.leafIndex >= cur.treeSize) return false;
      const ok =
        inc.treeSize === cur.treeSize &&
        verifyMerkleInclusion(inc.leafIndex, cur.treeSize, ktLeafHash(accountId, version, listHash, issuedAt), inc.auditPath, cur.root);
      if (!ok)
        this.opts.alerts.raise({
          kind: "kt_inclusion_failed",
          key: `${accountId}:${version}:${bytesToHex(listHash)}`,
          userId: accountId,
          detail: `list v${version} of ${accountId} is not in the log at size ${cur.treeSize}`,
        });
      return ok;
    });
  }
}

export function ktHeadToGossip(h: KtHead, cosigs?: readonly KtWitnessCosignature[]): KtGossipHead {
  const out: KtGossipHead = { s: h.treeSize, r: bytesToBase64Url(h.root), t: h.issuedAt, g: bytesToBase64Url(h.signature) };
  if (cosigs && cosigs.length > 0) {
    out.w = cosigs.slice(0, 16).map((c) => ({ i: c.witnessId, t: c.cosignedAt, g: bytesToBase64Url(c.signature) }));
  }
  return out;
}

export function ktHeadFromGossip(g: KtGossipHead): KtHead | null {
  try {
    return { treeSize: g.s, root: base64UrlToBytes(g.r), issuedAt: g.t, signature: base64UrlToBytes(g.g) };
  } catch {
    return null;
  }
}

/** SyncService hook: what to attach to outgoing payloads and what to do with incoming heads. */
export interface KtGossip {
  outgoing(): KtGossipHead | undefined;
  incoming(head: KtGossipHead, from: GossipSource): Promise<void>;
}

export function ktGossipFor(verifier: KtVerifier): KtGossip {
  return {
    outgoing() {
      const h = verifier.enabled ? verifier.cachedHead() : null;
      return h ? ktHeadToGossip(h, verifier.cachedCosignatures()) : undefined;
    },
    async incoming(g, from) {
      const h = ktHeadFromGossip(g);
      if (h) await verifier.compareGossip(h, from);
    },
  };
}
