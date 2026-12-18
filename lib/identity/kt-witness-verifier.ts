/**
 * Round 6 Part 6b: Key Transparency witness cosignature verification (gdot/kt-witness/v1).
 *
 * Phones NEVER contact witnesses directly — cosignatures arrive bundled from the user's own
 * server at GET /v1/kt/checkpoint (and optionally inside E2EE gossip). This keeps Intranet mode
 * 100% free of external calls while defending against split-view attacks when M > 0.
 */
import { base64ToBytes } from "@/lib/crypto/encoding";

import { ByteWriter, utf8, uuidToBytes } from "./bytes";
import type { KtHead } from "./kt";
import { verifyEd25519 } from "./signatures";

export const KT_WITNESS_DOMAIN = "gdot/kt-witness/v1";
export const DEFAULT_WITNESS_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_WITNESS_FUTURE_SKEW_MS = 5 * 60 * 1000; // 5 minutes

export type KtWitnessConfig = {
  id: string;
  /** Base64-encoded 32-byte raw Ed25519 public key. */
  publicKey: string;
};

export type KtWitnessCosignature = {
  witnessId: string;
  cosignedAt: number;
  signature: Uint8Array;
};

export type KtCheckpoint = {
  head: KtHead;
  cosignatures: KtWitnessCosignature[];
};

export type KtWitnessPolicy = {
  serverId: string | null;
  witnesses: readonly KtWitnessConfig[];
  /** Required distinct valid witness cosignatures (0 = explicit intranet / no-witness mode). */
  quorum: number;
  /** Maximum age of a cosignature in ms (default 24h). */
  maxAgeMs?: number;
};

export type KtWitnessStatusState =
  | "disabled"
  | "no_witnesses"
  | "verified"
  | "quorum_failed"
  | "stale";

export type KtWitnessStatus = {
  state: KtWitnessStatusState;
  validCount: number;
  freshCount: number;
  quorum: number;
  configuredCount: number;
  newestCosignedAt: number | null;
  detail?: string;
};

/**
 * "gdot/kt-witness/v1" || serverId(16, RFC 4122) || treeSize(u64 BE) || root(32) || sthIssuedAt(i64 BE) || cosignedAt(i64 BE).
 * Mirrors server/GdotChat.Application/Transparency/KtMessages.cs and tools/kt-witness/kt-witness.mjs.
 */
export function ktWitnessMessage(
  serverId: string,
  treeSize: number,
  root: Uint8Array,
  sthIssuedAt: number,
  cosignedAt: number,
): Uint8Array {
  if (root.length !== 32) throw new Error("root must be 32 bytes");
  return new ByteWriter()
    .bytes(utf8(KT_WITNESS_DOMAIN))
    .bytes(uuidToBytes(serverId))
    .u64(treeSize)
    .bytes(root)
    .i64(sthIssuedAt)
    .i64(cosignedAt)
    .finish();
}

export function verifyKtWitnessCosignature(
  witnessPublicKey: Uint8Array,
  serverId: string,
  head: KtHead,
  cosig: KtWitnessCosignature,
): boolean {
  if (witnessPublicKey.length !== 32 || head.root.length !== 32 || cosig.signature.length !== 64) {
    return false;
  }
  if (!Number.isSafeInteger(head.treeSize) || head.treeSize < 0) return false;
  if (!Number.isSafeInteger(head.issuedAt) || head.issuedAt < 0) return false;
  if (!Number.isSafeInteger(cosig.cosignedAt) || cosig.cosignedAt < 0) return false;
  try {
    const msg = ktWitnessMessage(serverId, head.treeSize, head.root, head.issuedAt, cosig.cosignedAt);
    return verifyEd25519(witnessPublicKey, msg, cosig.signature);
  } catch {
    return false;
  }
}

export function verifyCheckpointQuorum(
  checkpoint: KtCheckpoint,
  policy: KtWitnessPolicy,
  nowMs: number = Date.now(),
): KtWitnessStatus {
  const configuredCount = policy.witnesses.length;
  const quorum = Math.max(0, Math.floor(policy.quorum));

  if (quorum === 0) {
    return {
      state: "no_witnesses",
      validCount: 0,
      freshCount: 0,
      quorum: 0,
      configuredCount,
      newestCosignedAt: null,
      detail: "Key log: no independent witnesses (M = 0)",
    };
  }

  if (!policy.serverId) {
    return {
      state: "quorum_failed",
      validCount: 0,
      freshCount: 0,
      quorum,
      configuredCount,
      newestCosignedAt: null,
      detail: "Server identity is not bound yet; cannot verify witness cosignatures.",
    };
  }

  const maxAgeMs = policy.maxAgeMs ?? DEFAULT_WITNESS_MAX_AGE_MS;
  const keyMap = new Map<string, Uint8Array>();
  for (const w of policy.witnesses) {
    try {
      const pk = base64ToBytes(w.publicKey);
      if (pk.length === 32 && w.id.trim().length > 0) {
        keyMap.set(w.id.trim(), pk);
      }
    } catch {
      // Ignore malformed witness entry
    }
  }

  const validWitnessIds = new Set<string>();
  const freshWitnessIds = new Set<string>();
  let newestCosignedAt: number | null = null;

  for (const cosig of checkpoint.cosignatures) {
    const wid = cosig.witnessId.trim();
    const pk = keyMap.get(wid);
    if (!pk) continue;
    if (!verifyKtWitnessCosignature(pk, policy.serverId, checkpoint.head, cosig)) continue;

    validWitnessIds.add(wid);
    if (newestCosignedAt === null || cosig.cosignedAt > newestCosignedAt) {
      newestCosignedAt = cosig.cosignedAt;
    }

    const age = nowMs - cosig.cosignedAt;
    const isFresh = age <= maxAgeMs && cosig.cosignedAt <= nowMs + MAX_WITNESS_FUTURE_SKEW_MS;
    if (isFresh) {
      freshWitnessIds.add(wid);
    }
  }

  const validCount = validWitnessIds.size;
  const freshCount = freshWitnessIds.size;

  if (freshCount >= quorum) {
    return {
      state: "verified",
      validCount,
      freshCount,
      quorum,
      configuredCount,
      newestCosignedAt,
    };
  }

  if (validCount >= quorum) {
    return {
      state: "stale",
      validCount,
      freshCount,
      quorum,
      configuredCount,
      newestCosignedAt,
      detail: `Witness cosignatures are stale (${freshCount}/${quorum} fresh within ${Math.round(maxAgeMs / 3_600_000)}h).`,
    };
  }

  return {
    state: "quorum_failed",
    validCount,
    freshCount,
    quorum,
    configuredCount,
    newestCosignedAt,
    detail: `Key log not confirmed by witnesses (${freshCount}/${quorum} valid cosignatures).`,
  };
}

export function witnessListsEqual(
  a: readonly KtWitnessConfig[] | undefined | null,
  b: readonly KtWitnessConfig[] | undefined | null,
): boolean {
  const norm = (list: readonly KtWitnessConfig[] | undefined | null) =>
    (list ?? [])
      .map((w) => `${w.id.trim()}:${w.publicKey.trim()}`)
      .sort();
  const na = norm(a);
  const nb = norm(b);
  if (na.length !== nb.length) return false;
  return na.every((v, i) => v === nb[i]);
}
