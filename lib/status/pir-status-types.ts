export type StatusVisibility = "contacts" | "nobody";

export const DEFAULT_STATUS_VISIBILITY: StatusVisibility = "nobody";
/** Single source of truth for whole-contact-list foreground sweep cadence (1 minute). */
export const PIR_STATUS_POLL_INTERVAL_MS = 60_000;
/** Bounded concurrent PIR queries per sweep to avoid saturating mobile radio/CPU. */
export const PIR_STATUS_MAX_CONCURRENCY = 4;
/** Base backoff delay after a failed sweep (doubles on consecutive failures, capped at 5 min). */
export const PIR_STATUS_BACKOFF_BASE_MS = 15_000;
export const PIR_STATUS_BACKOFF_MAX_MS = 300_000;
export const PIR_STATUS_BUCKET_SECONDS = 300;
export const PIR_STATUS_SLOT_BYTES = 32;
export const DEFAULT_PADDED_BATCH_SIZE = 5;

/** Fixed 32-byte test key fallback used only when no real profile key exists yet. */
export const FIXED_TEST_PROFILE_KEY_HEX = "67646f742d7069722d746573742d6b65792d76312d7265706c6163652d6d6521";

export interface StatusKeyProvider {
  getOwnProfileKey(): Promise<Uint8Array | null>;
  getContactProfileKey(userId: string): Promise<Uint8Array | null>;
}

export interface PirStatusMeta {
  mode: "board" | "pir";
  packing: "c2plus";
  numSlots: number;
  entrySize: number;
  ringDim: number;
  shardSizeBytes: number;
  numShards: number;
  snapshotEpoch: number;
  wSeedHex: string;
  mySlotIndex: number;
}

export interface PirContactTarget {
  contactId: string;
  slotIndex: number;
  /** Null/undefined for home-server contacts (Registered mode); remote domain for federated contacts (Stateless mode). */
  serverDomain?: string | null;
}

export interface LiveStatusEntry {
  contactId: string;
  online: boolean;
  lastActiveBucketUnixS: number;
  fetchedAtMs: number;
}

export function createFixedTestKeyProvider(contactSlots: Readonly<Record<string, number>>): {
  getOwnProfileKeyHex(): string;
  getContactTarget(contactId: string): { contactId: string; profileKeyHex: string; slotIndex: number } | null;
} {
  return {
    getOwnProfileKeyHex: () => FIXED_TEST_PROFILE_KEY_HEX,
    getContactTarget: (contactId: string) => {
      const slotIndex = contactSlots[contactId];
      if (typeof slotIndex !== "number") return null;
      return { contactId, profileKeyHex: FIXED_TEST_PROFILE_KEY_HEX, slotIndex };
    },
  };
}
