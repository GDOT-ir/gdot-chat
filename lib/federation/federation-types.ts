import type { KtWitnessConfig } from "@/lib/identity/kt-witness-verifier";

export interface ParsedHandle {
  /** Normalized lowercase username (without @domain). */
  username: string;
  /** Normalized lowercase server domain, or null when local shorthand was given without a localServerDomain. */
  serverDomain: string | null;
  /** True when the handle targets the current profile's own home server (or has no @domain). */
  isLocal: boolean;
  /** True when the handle targets a remote federated server. */
  isRemote: boolean;
  /** Canonical display form: username@serverDomain if domain is known, otherwise username. */
  canonicalHandle: string;
}

export interface FederatedServerTrustRecord {
  serverDomain: string;
  serverId: string;
  federationPublicKey: string;
  ktPublicKey: string;
  senderCertPublicKey: string | null;
  libSignalTrustRootPublicKey: string | null;
  ktWitnessQuorum: number;
  pinnedAt: number;
  lastVerifiedAt: number;
}

export interface FederatedServerDescriptor {
  serverDomain: string;
  serverId: string;
  federationPublicKey: string;
  ktPublicKey: string;
  senderCertPublicKey?: string | null;
  libSignalTrustRootPublicKey?: string | null;
  ktWitnesses?: readonly KtWitnessConfig[];
  ktWitnessQuorum: number;
}

export type TrustPinMismatchReason =
  | "server_id_changed"
  | "federation_key_changed"
  | "kt_key_changed"
  | "sender_cert_key_changed"
  | "sender_cert_key_removed"
  | "libsignal_trust_root_changed"
  | "libsignal_trust_root_removed"
  | "quorum_downgrade";

export type VerifyOrPinServerResult =
  | {
      ok: true;
      newlyPinned: boolean;
      record: FederatedServerTrustRecord;
    }
  | {
      ok: false;
      reason: TrustPinMismatchReason;
      detail: string;
      existing: FederatedServerTrustRecord;
    };

export interface RemoteKtWitnessPolicyResult {
  allowed: boolean;
  unwitnessedWarning: boolean;
  state: "verified" | "no_witnesses" | "quorum_failed" | "stale";
  validCount: number;
  freshCount: number;
  quorum: number;
  reason?: string;
}
