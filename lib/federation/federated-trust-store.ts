import type { IDatabase } from "@/lib/db/database-types";
import {
  type KtCheckpoint,
  type KtWitnessConfig,
  verifyCheckpointQuorum,
} from "@/lib/identity/kt-witness-verifier";

import type {
  FederatedServerDescriptor,
  FederatedServerTrustRecord,
  RemoteKtWitnessPolicyResult,
  VerifyOrPinServerResult,
} from "./federation-types";
import { normalizeServerDomain } from "./handle-parser";

export interface IFederatedServerTrustStore {
  get(serverDomain: string): Promise<FederatedServerTrustRecord | null>;
  list(): Promise<FederatedServerTrustRecord[]>;
  upsert(record: FederatedServerTrustRecord): Promise<void>;
  remove(serverDomain: string): Promise<void>;
  verifyOrPinServer(
    descriptor: FederatedServerDescriptor,
    nowMs?: number,
  ): Promise<VerifyOrPinServerResult>;
}

function checkAntiDowngrade(
  existing: FederatedServerTrustRecord,
  incoming: FederatedServerDescriptor,
  nowMs: number,
): VerifyOrPinServerResult {
  if (existing.serverId !== incoming.serverId) {
    return {
      ok: false,
      reason: "server_id_changed",
      detail: "Pinned server_id for " + existing.serverDomain + " changed from " + existing.serverId + " to " + incoming.serverId + ".",
      existing,
    };
  }

  if (existing.federationPublicKey !== incoming.federationPublicKey) {
    return {
      ok: false,
      reason: "federation_key_changed",
      detail: "Pinned federation public key for " + existing.serverDomain + " changed unexpectedly.",
      existing,
    };
  }

  if (existing.ktPublicKey !== incoming.ktPublicKey) {
    return {
      ok: false,
      reason: "kt_key_changed",
      detail: "Pinned Key Transparency public key for " + existing.serverDomain + " changed unexpectedly.",
      existing,
    };
  }

  const nextSenderCert = incoming.senderCertPublicKey ?? null;
  if (existing.senderCertPublicKey !== null) {
    if (nextSenderCert === null) {
      return {
        ok: false,
        reason: "sender_cert_key_removed",
        detail: "Sealed Sender key for " + existing.serverDomain + " was unexpectedly removed (possible downgrade).",
        existing,
      };
    }
    if (existing.senderCertPublicKey !== nextSenderCert) {
      return {
        ok: false,
        reason: "sender_cert_key_changed",
        detail: "Sealed Sender key for " + existing.serverDomain + " changed unexpectedly.",
        existing,
      };
    }
  }

  const nextLibSignal = incoming.libSignalTrustRootPublicKey ?? null;
  if (existing.libSignalTrustRootPublicKey !== null) {
    if (nextLibSignal === null) {
      return {
        ok: false,
        reason: "libsignal_trust_root_removed",
        detail: "libsignal trust root for " + existing.serverDomain + " was unexpectedly removed (possible downgrade).",
        existing,
      };
    }
    if (existing.libSignalTrustRootPublicKey !== nextLibSignal) {
      return {
        ok: false,
        reason: "libsignal_trust_root_changed",
        detail: "libsignal trust root for " + existing.serverDomain + " changed unexpectedly.",
        existing,
      };
    }
  }

  const nextQuorum = Math.max(0, Math.floor(incoming.ktWitnessQuorum));
  if (nextQuorum < existing.ktWitnessQuorum) {
    return {
      ok: false,
      reason: "quorum_downgrade",
      detail: "KT witness quorum for " + existing.serverDomain + " downgraded from " + existing.ktWitnessQuorum + " to " + nextQuorum + ".",
      existing,
    };
  }

  const updated: FederatedServerTrustRecord = {
    ...existing,
    senderCertPublicKey: existing.senderCertPublicKey ?? nextSenderCert,
    libSignalTrustRootPublicKey: existing.libSignalTrustRootPublicKey ?? nextLibSignal,
    ktWitnessQuorum: Math.max(existing.ktWitnessQuorum, nextQuorum),
    lastVerifiedAt: nowMs,
  };

  return { ok: true, newlyPinned: false, record: updated };
}

interface TrustRow {
  server_domain: string;
  server_id: string;
  federation_public_key: string;
  kt_public_key: string;
  sender_cert_public_key: string | null;
  libsignal_trust_root_public_key: string | null;
  kt_witness_quorum: number;
  pinned_at: number;
  last_verified_at: number;
}

function rowToRecord(row: TrustRow): FederatedServerTrustRecord {
  return {
    serverDomain: row.server_domain,
    serverId: row.server_id,
    federationPublicKey: row.federation_public_key,
    ktPublicKey: row.kt_public_key,
    senderCertPublicKey: row.sender_cert_public_key ?? null,
    libSignalTrustRootPublicKey: row.libsignal_trust_root_public_key ?? null,
    ktWitnessQuorum: Number(row.kt_witness_quorum),
    pinnedAt: Number(row.pinned_at),
    lastVerifiedAt: Number(row.last_verified_at),
  };
}

export class FederatedServerTrustStore implements IFederatedServerTrustStore {
  constructor(private readonly db: IDatabase) {}

  async get(serverDomain: string): Promise<FederatedServerTrustRecord | null> {
    const norm = normalizeServerDomain(serverDomain);
    if (!norm) return null;
    const row = await this.db.getFirst<TrustRow>(
      "SELECT server_domain, server_id, federation_public_key, kt_public_key, sender_cert_public_key, libsignal_trust_root_public_key, kt_witness_quorum, pinned_at, last_verified_at FROM federated_server_trust WHERE server_domain = ?",
      [norm],
    );
    return row ? rowToRecord(row) : null;
  }

  async list(): Promise<FederatedServerTrustRecord[]> {
    const rows = await this.db.getAll<TrustRow>(
      "SELECT server_domain, server_id, federation_public_key, kt_public_key, sender_cert_public_key, libsignal_trust_root_public_key, kt_witness_quorum, pinned_at, last_verified_at FROM federated_server_trust ORDER BY server_domain ASC",
    );
    return rows.map(rowToRecord);
  }

  async upsert(record: FederatedServerTrustRecord): Promise<void> {
    const norm = normalizeServerDomain(record.serverDomain);
    if (!norm) throw new Error("Invalid serverDomain: " + record.serverDomain);
    await this.db.run(
      "INSERT INTO federated_server_trust (server_domain, server_id, federation_public_key, kt_public_key, sender_cert_public_key, libsignal_trust_root_public_key, kt_witness_quorum, pinned_at, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(server_domain) DO UPDATE SET server_id = excluded.server_id, federation_public_key = excluded.federation_public_key, kt_public_key = excluded.kt_public_key, sender_cert_public_key = excluded.sender_cert_public_key, libsignal_trust_root_public_key = excluded.libsignal_trust_root_public_key, kt_witness_quorum = excluded.kt_witness_quorum, last_verified_at = excluded.last_verified_at",
      [
        norm,
        record.serverId,
        record.federationPublicKey,
        record.ktPublicKey,
        record.senderCertPublicKey,
        record.libSignalTrustRootPublicKey,
        record.ktWitnessQuorum,
        record.pinnedAt,
        record.lastVerifiedAt,
      ],
    );
  }

  async remove(serverDomain: string): Promise<void> {
    const norm = normalizeServerDomain(serverDomain);
    if (!norm) return;
    await this.db.run("DELETE FROM federated_server_trust WHERE server_domain = ?", [norm]);
  }

  async verifyOrPinServer(
    descriptor: FederatedServerDescriptor,
    nowMs: number = Date.now(),
  ): Promise<VerifyOrPinServerResult> {
    const norm = normalizeServerDomain(descriptor.serverDomain);
    if (!norm) throw new Error("Invalid serverDomain: " + descriptor.serverDomain);

    const existing = await this.get(norm);
    if (!existing) {
      const created: FederatedServerTrustRecord = {
        serverDomain: norm,
        serverId: descriptor.serverId,
        federationPublicKey: descriptor.federationPublicKey,
        ktPublicKey: descriptor.ktPublicKey,
        senderCertPublicKey: descriptor.senderCertPublicKey ?? null,
        libSignalTrustRootPublicKey: descriptor.libSignalTrustRootPublicKey ?? null,
        ktWitnessQuorum: Math.max(0, Math.floor(descriptor.ktWitnessQuorum)),
        pinnedAt: nowMs,
        lastVerifiedAt: nowMs,
      };
      await this.upsert(created);
      return { ok: true, newlyPinned: true, record: created };
    }

    const checked = checkAntiDowngrade(existing, descriptor, nowMs);
    if (checked.ok) {
      await this.upsert(checked.record);
    }
    return checked;
  }
}

export class MemoryFederatedServerTrustStore implements IFederatedServerTrustStore {
  private readonly records = new Map<string, FederatedServerTrustRecord>();

  async get(serverDomain: string): Promise<FederatedServerTrustRecord | null> {
    const norm = normalizeServerDomain(serverDomain);
    if (!norm) return null;
    return this.records.get(norm) ?? null;
  }

  async list(): Promise<FederatedServerTrustRecord[]> {
    return Array.from(this.records.values()).sort((a, b) =>
      a.serverDomain.localeCompare(b.serverDomain),
    );
  }

  async upsert(record: FederatedServerTrustRecord): Promise<void> {
    const norm = normalizeServerDomain(record.serverDomain);
    if (!norm) throw new Error("Invalid serverDomain: " + record.serverDomain);
    this.records.set(norm, { ...record, serverDomain: norm });
  }

  async remove(serverDomain: string): Promise<void> {
    const norm = normalizeServerDomain(serverDomain);
    if (!norm) return;
    this.records.delete(norm);
  }

  async verifyOrPinServer(
    descriptor: FederatedServerDescriptor,
    nowMs: number = Date.now(),
  ): Promise<VerifyOrPinServerResult> {
    const norm = normalizeServerDomain(descriptor.serverDomain);
    if (!norm) throw new Error("Invalid serverDomain: " + descriptor.serverDomain);

    const existing = this.records.get(norm) ?? null;
    if (!existing) {
      const created: FederatedServerTrustRecord = {
        serverDomain: norm,
        serverId: descriptor.serverId,
        federationPublicKey: descriptor.federationPublicKey,
        ktPublicKey: descriptor.ktPublicKey,
        senderCertPublicKey: descriptor.senderCertPublicKey ?? null,
        libSignalTrustRootPublicKey: descriptor.libSignalTrustRootPublicKey ?? null,
        ktWitnessQuorum: Math.max(0, Math.floor(descriptor.ktWitnessQuorum)),
        pinnedAt: nowMs,
        lastVerifiedAt: nowMs,
      };
      this.records.set(norm, created);
      return { ok: true, newlyPinned: true, record: created };
    }

    const checked = checkAntiDowngrade(existing, descriptor, nowMs);
    if (checked.ok) {
      this.records.set(norm, checked.record);
    }
    return checked;
  }
}

/**
 * Evaluate the approved Round 9 remote Key Transparency witness policy:
 *  - When M > 0: FAIL-CLOSED unless at least M fresh valid witness cosignatures verify.
 *  - When M = 0: ALLOW with explicit unwitnessedWarning: true so intranet/LAN servers
 *    without third-party witnesses can still federate transparently.
 */
export function evaluateRemoteKtWitnessPolicy(params: {
  serverId: string | null;
  witnesses: readonly KtWitnessConfig[];
  quorum: number;
  checkpoint: KtCheckpoint | null;
  maxAgeMs?: number;
  nowMs?: number;
}): RemoteKtWitnessPolicyResult {
  const quorum = Math.max(0, Math.floor(params.quorum));

  if (quorum === 0) {
    return {
      allowed: true,
      unwitnessedWarning: true,
      state: "no_witnesses",
      validCount: 0,
      freshCount: 0,
      quorum: 0,
      reason: "Remote server has no independent Key Transparency witnesses configured (M = 0).",
    };
  }

  if (!params.checkpoint) {
    return {
      allowed: false,
      unwitnessedWarning: false,
      state: "quorum_failed",
      validCount: 0,
      freshCount: 0,
      quorum,
      reason: "Remote server requires " + quorum + " KT witness cosignature(s), but no checkpoint was provided.",
    };
  }

  const status = verifyCheckpointQuorum(
    params.checkpoint,
    {
      serverId: params.serverId,
      witnesses: params.witnesses,
      quorum,
      maxAgeMs: params.maxAgeMs,
    },
    params.nowMs ?? Date.now(),
  );

  if (status.state === "verified") {
    return {
      allowed: true,
      unwitnessedWarning: false,
      state: "verified",
      validCount: status.validCount,
      freshCount: status.freshCount,
      quorum: status.quorum,
    };
  }

  const failedState = status.state === "stale" ? "stale" : "quorum_failed";
  return {
    allowed: false,
    unwitnessedWarning: false,
    state: failedState,
    validCount: status.validCount,
    freshCount: status.freshCount,
    quorum: status.quorum,
    reason: status.detail ?? "Remote KT witness quorum not met (" + status.freshCount + "/" + status.quorum + ").",
  };
}
