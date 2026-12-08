/**
 * Client side of the key-transparency log (Phase 1 step 5).
 *
 *  - Every head must be signed by the KT key pinned in the app (lib/config.ts KT_PUBLIC_KEY_BASE64).
 *  - The newest head we trust is persisted; a later head must be a consistent extension of it.
 *  - Gossip: our head rides (optionally) inside encrypted 1:1 and group text payloads; a received
 *    head is checked against ours. Same size + different root, or a failed consistency proof, is a
 *    split view → identity alert "transparency log fork".
 */
import { bytesToBase64Url, base64UrlToBytes } from "@/lib/crypto/encoding";
import type { KtSource } from "@/lib/api/kt-api";
import type { KtGossipHead } from "@/lib/protocol/payload";

import { bytesEqual, bytesToHex } from "./bytes";
import type { IdentityAlertStore } from "./identity-alerts";
import { ktLeafHash, verifyKtHead, type KtHead } from "./kt";
import { verifyMerkleConsistency, verifyMerkleInclusion } from "./merkle";

export interface KtStateStore {
  load(): Promise<KtHead | null>;
  save(head: KtHead): Promise<void>;
}

/** Until step 7 adds the `kt_heads` table. */
export class MemoryKtStateStore implements KtStateStore {
  private head: KtHead | null = null;
  async load(): Promise<KtHead | null> {
    return this.head;
  }
  async save(head: KtHead): Promise<void> {
    this.head = head;
  }
}

export type KtCheckResult = "ok" | "fork" | "invalid" | "error" | "disabled";

export type GossipSource = { userId?: string; deviceId?: string; channel?: string };

export class KtVerifier {
  private cached: KtHead | null = null;
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly opts: {
      source: KtSource;
      /** Pinned KT public key (32 bytes). null → KT checks are off (flag off / key not provisioned). */
      publicKey: Uint8Array | null;
      state: KtStateStore;
      alerts: IdentityAlertStore;
    },
  ) {}

  get enabled(): boolean {
    return this.opts.publicKey !== null;
  }

  /** Last trusted head (sync; for outgoing gossip). */
  cachedHead(): KtHead | null {
    return this.cached;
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

  private async adopt(head: KtHead): Promise<void> {
    this.cached = head;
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

  /** Fetch the server's head and check it extends the one we trust. */
  refreshHead(): Promise<KtCheckResult> {
    return this.serial(() => this.refreshInner());
  }

  private async refreshInner(): Promise<KtCheckResult> {
    if (!this.enabled) return "disabled";
    let head: KtHead;
    try {
      head = await this.opts.source.getHead();
    } catch {
      return "error";
    }
    if (!verifyKtHead(this.opts.publicKey!, head)) {
      this.opts.alerts.raise({ kind: "kt_bad_signature", key: bytesToHex(head.signature), detail: "server head not signed by the pinned KT key" });
      return "invalid";
    }
    const cur = await this.current();
    if (!cur) {
      await this.adopt(head);
      return "ok";
    }
    if (head.treeSize < cur.treeSize)
      return this.fork(cur, head, `server rolled the log back from ${cur.treeSize} to ${head.treeSize}`, { channel: "server" });
    return this.extend(cur, head, { channel: "server" });
  }

  /** cur.size ≤ next.size: equal → same root; larger → verified consistency proof. Adopts next on success. */
  private async extend(cur: KtHead, next: KtHead, source: GossipSource): Promise<KtCheckResult> {
    if (next.treeSize === cur.treeSize) {
      if (!bytesEqual(next.root, cur.root))
        return this.fork(cur, next, `two different roots for tree size ${cur.treeSize}`, source);
      if (next.issuedAt > cur.issuedAt) await this.adopt(next);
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
    await this.adopt(next);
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
        if (r !== "ok") return r;
        cur = await this.current();
        if (!cur) return "error";
      }
      if (head.treeSize >= cur.treeSize) return this.extend(cur, head, from);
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

  /** Is (accountId, version, listHash, issuedAt) in the log under the head we trust? */
  verifyInclusion(accountId: string, version: number, listHash: Uint8Array, issuedAt: number): Promise<boolean> {
    return this.serial(async () => {
      if (!this.enabled) return false;
      if ((await this.refreshInner()) !== "ok") return false;
      const cur = (await this.current())!;
      let inc;
      try {
        inc = await this.opts.source.getInclusion(accountId, version, cur.treeSize);
      } catch {
        return false;
      }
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

export function ktHeadToGossip(h: KtHead): KtGossipHead {
  return { s: h.treeSize, r: bytesToBase64Url(h.root), t: h.issuedAt, g: bytesToBase64Url(h.signature) };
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
      return h ? ktHeadToGossip(h) : undefined;
    },
    async incoming(g, from) {
      const h = ktHeadFromGossip(g);
      if (h) await verifier.compareGossip(h, from);
    },
  };
}
