import {
  DEFAULT_PADDED_BATCH_SIZE,
  DEFAULT_STATUS_VISIBILITY,
  PIR_STATUS_BUCKET_SECONDS,
  type LiveStatusEntry,
  type StatusVisibility,
} from "./pir-status-types";

export interface PlannedQueryItem {
  slotIndex: number;
  isDummy: boolean;
  contactId: string | null;
}

/** Round a raw Unix timestamp down to 5-minute buckets to avoid exact-second tracking. */
export function roundLastActiveBucket(unixS: number): number {
  if (!Number.isFinite(unixS) || unixS <= 0) return 0;
  return Math.floor(unixS / PIR_STATUS_BUCKET_SECONDS) * PIR_STATUS_BUCKET_SECONDS;
}

/**
 * Build a fixed-size batch of slot indices padded with random dummy indices so the server
 * never learns how many contacts are currently visible on the user's screen.
 */
export function buildPaddedQueryPlan(
  visibleTargets: readonly { contactId: string; slotIndex: number }[],
  totalSlots: number,
  batchSize: number = DEFAULT_PADDED_BATCH_SIZE,
  randomInt: (maxExclusive: number) => number = (max) => Math.floor(Math.random() * max),
): PlannedQueryItem[] {
  if (totalSlots <= 0 || batchSize <= 0) return [];
  const items: PlannedQueryItem[] = [];
  for (const t of visibleTargets) {
    if (items.length >= batchSize) break;
    if (t.slotIndex >= 0 && t.slotIndex < totalSlots) {
      items.push({ slotIndex: t.slotIndex, isDummy: false, contactId: t.contactId });
    }
  }
  while (items.length < batchSize) {
    const dummyIdx = Math.abs(randomInt(totalSlots)) % totalSlots;
    items.push({ slotIndex: dummyIdx, isDummy: true, contactId: null });
  }
  return items;
}

/**
 * In-memory (RAM-only) live status store + reciprocal visibility and screen/BLE gating.
 * Live online flags are NEVER written to disk and are cleared immediately on lock/background.
 */
export class PirStatusControllerState {
  private visibility: StatusVisibility = DEFAULT_STATUS_VISIBILITY;
  private featureEnabled = false;
  private screenVisible = false;
  private bluetoothOnly = false;
  private readonly liveByContact = new Map<string, LiveStatusEntry>();
  private readonly roundedLastActiveByContact = new Map<string, number>();

  setFeatureEnabled(enabled: boolean): void {
    this.featureEnabled = enabled;
    if (!enabled) this.clearLiveMemory();
  }

  setVisibility(visibility: StatusVisibility): void {
    this.visibility = visibility;
    if (visibility === "nobody") {
      this.clearLiveMemory();
    }
  }

  getVisibility(): StatusVisibility {
    return this.visibility;
  }

  setScreenVisible(visible: boolean): void {
    this.screenVisible = visible;
    if (!visible) this.clearLiveMemory();
  }

  setBluetoothOnly(bleOnly: boolean): void {
    this.bluetoothOnly = bleOnly;
    if (bleOnly) this.clearLiveMemory();
  }

  /** Reciprocal + screen + BLE gate: true only when polling is allowed right now. */
  canPollNow(): boolean {
    return (
      this.featureEnabled &&
      this.visibility === "contacts" &&
      this.screenVisible &&
      !this.bluetoothOnly
    );
  }

  recordObservedStatus(entry: LiveStatusEntry): void {
    if (!this.canPollNow()) return;
    const bucket = roundLastActiveBucket(entry.lastActiveBucketUnixS);
    this.liveByContact.set(entry.contactId, { ...entry, lastActiveBucketUnixS: bucket });
    if (bucket > 0) {
      this.roundedLastActiveByContact.set(entry.contactId, bucket);
    }
  }

  getLiveStatus(contactId: string): LiveStatusEntry | null {
    if (!this.canPollNow()) return null;
    return this.liveByContact.get(contactId) ?? null;
  }

  getRoundedLastActive(contactId: string): number | null {
    if (this.visibility === "nobody") return null;
    return this.roundedLastActiveByContact.get(contactId) ?? null;
  }

  /** Called on app lock or backgrounding: wipes RAM-only live online flags immediately. */
  clearLiveMemory(): void {
    this.liveByContact.clear();
  }

  /** Called on emergency duress PIN wipe: clears both RAM live status and persisted rounded buckets. */
  wipeAllOnDuress(): void {
    this.liveByContact.clear();
    this.roundedLastActiveByContact.clear();
  }
}
