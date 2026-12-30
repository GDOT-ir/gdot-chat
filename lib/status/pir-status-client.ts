import {
  PIR_STATUS_BACKOFF_BASE_MS,
  PIR_STATUS_BACKOFF_MAX_MS,
  PIR_STATUS_MAX_CONCURRENCY,
  PIR_STATUS_POLL_INTERVAL_MS,
  type LiveStatusEntry,
  type PirContactTarget,
  type PirStatusMeta,
  type StatusKeyProvider,
} from "./pir-status-types";
import type { PirStatusControllerState } from "./pir-status-scheduler";

export interface PirNativeCryptoAdapter {
  createSession(wSeedHex: string): Promise<{ sessionHandle: number; yBodyBase64: string }>;
  buildRegisteredQuery(sessionHandle: number, numSlots: number, slotIndex: number): string;
  buildStatelessQuery(sessionHandle: number, numSlots: number, slotIndex: number): string;
  extractSlot(sessionHandle: number, responseBase64: string): string;
  encryptSlot?(profileKey: Uint8Array, slotIndex: number, online: boolean, unixS: number): string;
  decryptSlot(profileKey: Uint8Array, slotIndex: number, slotBase64: string): { online: boolean; lastActiveBucketUnixS: number };
  freeSession(sessionHandle: number): void;
}

export interface PirTransportAdapter {
  getMeta(): Promise<PirStatusMeta>;
  registerSessionKey(yBodyBase64: string): Promise<void>;
  evictSessionKey(): Promise<void>;
  putSlot?(slotBase64: string): Promise<void>;
  deleteSlot?(): Promise<{ newSlotIndex?: number } | void>;
  /** Registered mode (home server). Returns status 404 when key expired. */
  queryHomeRegistered(queryBase64: string): Promise<{ status: number; responseBase64?: string }>;
  /** Stateless mode (federated remote server). */
  queryFederatedStateless(serverDomain: string, queryBase64: string): Promise<{ status: number; responseBase64?: string }>;
}

export interface PirStatusClientHooks {
  onServerSlotObserved?: (serverSlotIndex: number) => Promise<void> | void;
  shouldSkipPublish?: () => Promise<boolean> | boolean;
}

export interface SweepSummary {
  attempted: number;
  succeeded: number;
  failed: number;
  skippedBecauseBackoff: boolean;
}

/**
 * Option C2+ PIR status client:
 * - Generates a fresh ephemeral RLWE session key ONCE per app session (never persisted; rotated on restart/lock/background).
 * - Registers y_body (~54 KB) once per session with the home server (Registered mode).
 * - Uses Stateless mode for federated contacts.
 * - Publishes own 32-byte encrypted slot and sweeps the whole contact list every PIR_STATUS_POLL_INTERVAL_MS (60s).
 */
export class PirStatusClient {
  private sessionHandle: number | null = null;
  private sessionYBodyBase64: string | null = null;
  private meta: PirStatusMeta | null = null;
  private sessionInitPromise: Promise<{ handle: number; meta: PirStatusMeta }> | null = null;
  private consecutiveFailures = 0;
  private backoffUntilMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;

  constructor(
    private readonly state: PirStatusControllerState,
    private readonly crypto: PirNativeCryptoAdapter,
    private readonly transport: PirTransportAdapter,
    private readonly keys: StatusKeyProvider,
    private readonly maxConcurrency: number = PIR_STATUS_MAX_CONCURRENCY,
    private readonly clock: () => number = () => Date.now(),
    private readonly onStatusObserved?: (entry: LiveStatusEntry) => void,
    private readonly hooks?: PirStatusClientHooks,
  ) {}

  hasActiveSession(): boolean { return this.sessionHandle !== null; }
  getConsecutiveFailures(): number { return this.consecutiveFailures; }
  getBackoffUntilMs(): number { return this.backoffUntilMs; }

  /** Create a brand-new ephemeral session key (rotated every session, never persisted) and register y_body once. */
  async ensureSession(): Promise<{ handle: number; meta: PirStatusMeta }> {
    if (this.sessionHandle !== null && this.meta !== null) {
      return { handle: this.sessionHandle, meta: this.meta };
    }
    if (this.sessionInitPromise) return this.sessionInitPromise;
    this.sessionInitPromise = (async () => {
      const meta = await this.transport.getMeta();
      const created = await this.crypto.createSession(meta.wSeedHex);
      await this.transport.registerSessionKey(created.yBodyBase64);
      this.sessionHandle = created.sessionHandle;
      this.sessionYBodyBase64 = created.yBodyBase64;
      this.meta = meta;
      return { handle: created.sessionHandle, meta };
    })();
    try {
      return await this.sessionInitPromise;
    } finally {
      this.sessionInitPromise = null;
    }
  }

  /** Encrypt and publish own 32-byte status slot after refreshing meta so slot index is never stale. */
  async publishOwnStatus(online: boolean): Promise<boolean> {
    if (!this.state.canPollNow()) return false;
    if (!this.crypto.encryptSlot || !this.transport.putSlot) return false;
    try {
      if (this.hooks?.shouldSkipPublish && (await this.hooks.shouldSkipPublish())) {
        return false;
      }
      const ownKey = await this.keys.getOwnProfileKey();
      if (!ownKey || ownKey.length !== 32) return false;
      const meta = await this.transport.getMeta();
      this.meta = meta;
      const unixS = Math.floor(this.clock() / 1000);
      const slotBase64 = this.crypto.encryptSlot(ownKey, meta.mySlotIndex, online, unixS);
      await this.transport.putSlot(slotBase64);
      if (this.hooks?.onServerSlotObserved) {
        await this.hooks.onServerSlotObserved(meta.mySlotIndex);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Best-effort DELETE /v1/status/slot when switching privacy to Nobody, rotating, or signing out. */
  async deleteOwnSlot(): Promise<number | null> {
    if (!this.transport.deleteSlot) return null;
    try {
      const res = await this.transport.deleteSlot();
      this.meta = null;
      return typeof res?.newSlotIndex === "number" ? res.newSlotIndex : null;
    } catch {
      return null;
    }
  }

  /** Destroy ephemeral session key in RAM and best-effort evict y_body on the home server. */
  async closeSession(): Promise<void> {
    this.stopPolling();
    if (this.sessionHandle !== null) {
      const handle = this.sessionHandle;
      this.sessionHandle = null;
      this.sessionYBodyBase64 = null;
      this.meta = null;
      this.crypto.freeSession(handle);
    }
    try {
      await this.transport.evictSessionKey();
    } catch {
      // Best-effort server session key eviction.
    }
  }

  /** Sweep the entire contact list once using bounded concurrency and the cached session key. */
  async sweepContacts(contacts: readonly PirContactTarget[]): Promise<SweepSummary> {
    const now = this.clock();
    if (!this.state.canPollNow() || contacts.length === 0) {
      return { attempted: 0, succeeded: 0, failed: 0, skippedBecauseBackoff: false };
    }
    if (now < this.backoffUntilMs) {
      return { attempted: 0, succeeded: 0, failed: 0, skippedBecauseBackoff: true };
    }
    if (this.sweeping) {
      return { attempted: 0, succeeded: 0, failed: 0, skippedBecauseBackoff: false };
    }
    this.sweeping = true;
    try {
      const { handle, meta } = await this.ensureSession();
      let cursor = 0;
      let succeeded = 0;
      let failed = 0;

      const worker = async (): Promise<void> => {
        while (cursor < contacts.length) {
          if (!this.state.canPollNow()) return;
          const target = contacts[cursor++];
          try {
            const ok = await this.querySingleContact(handle, meta, target);
            if (ok) succeeded++;
            else failed++;
          } catch {
            failed++;
          }
        }
      };

      const workers = Array.from({ length: Math.min(this.maxConcurrency, contacts.length) }, () => worker());
      await Promise.all(workers);

      if (succeeded > 0) {
        this.consecutiveFailures = 0;
        this.backoffUntilMs = 0;
      } else if (failed > 0) {
        this.recordFailure(now);
      }
      return { attempted: succeeded + failed, succeeded, failed, skippedBecauseBackoff: false };
    } catch {
      this.recordFailure(now);
      return { attempted: contacts.length, succeeded: 0, failed: contacts.length, skippedBecauseBackoff: false };
    } finally {
      this.sweeping = false;
    }
  }

  private recordFailure(nowMs: number): void {
    this.consecutiveFailures += 1;
    const delay = Math.min(
      PIR_STATUS_BACKOFF_BASE_MS * Math.pow(2, this.consecutiveFailures - 1),
      PIR_STATUS_BACKOFF_MAX_MS,
    );
    this.backoffUntilMs = nowMs + delay;
  }

  private async querySingleContact(
    handle: number,
    meta: PirStatusMeta,
    target: PirContactTarget,
  ): Promise<boolean> {
    const key = await this.keys.getContactProfileKey(target.contactId);
    if (!key) return false;

    let responseBase64: string | undefined;
    if (target.serverDomain) {
      const q = this.crypto.buildStatelessQuery(handle, meta.numSlots, target.slotIndex);
      const res = await this.transport.queryFederatedStateless(target.serverDomain, q);
      if (res.status !== 200 || !res.responseBase64) return false;
      responseBase64 = res.responseBase64;
    } else {
      const q = this.crypto.buildRegisteredQuery(handle, meta.numSlots, target.slotIndex);
      let res = await this.transport.queryHomeRegistered(q);
      if (res.status === 404 && this.sessionYBodyBase64) {
        await this.transport.registerSessionKey(this.sessionYBodyBase64);
        res = await this.transport.queryHomeRegistered(q);
      }
      if (res.status !== 200 || !res.responseBase64) return false;
      responseBase64 = res.responseBase64;
    }

    const slotBase64 = this.crypto.extractSlot(handle, responseBase64);
    const dec = this.crypto.decryptSlot(key, target.slotIndex, slotBase64);
    const entry: LiveStatusEntry = {
      contactId: target.contactId,
      online: dec.online,
      lastActiveBucketUnixS: dec.lastActiveBucketUnixS,
      fetchedAtMs: this.clock(),
    };
    this.state.recordObservedStatus(entry);
    this.onStatusObserved?.(entry);
    return true;
  }

  /** Start foreground periodic whole-list polling & own-status publishing using PIR_STATUS_POLL_INTERVAL_MS (60s). */
  startPolling(getContacts: () => readonly PirContactTarget[]): void {
    this.stopPolling();
    const tick = async () => {
      if (!this.state.canPollNow()) return;
      try { await this.ensureSession(); } catch { return; }
      await this.publishOwnStatus(true);
      await this.sweepContacts(getContacts());
    };
    void tick();
    this.timer = setInterval(() => {
      void tick();
    }, PIR_STATUS_POLL_INTERVAL_MS);
  }

  stopPolling(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
