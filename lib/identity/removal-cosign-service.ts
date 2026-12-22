/**
 * Phase 2 round 9 / P2-13: removing a device with two OTHER devices (account policy
 * `removeByDevices: "cosign"`), without the recovery code.
 *
 *   first device  → startRemovalCosign (draft list + its signature) → sends the request over the
 *                   end-to-end encrypted own-device Signal channel to every other active device
 *   second device → receives it, re-checks it against its own verified chain, persists it in
 *                   SQLCipher across locks/restarts, alerts the user, and on approval re-checks
 *                   the chain once more, co-signs, and submits the two-device list
 *
 * The server never sees the request; persisted rows expire automatically after
 * REMOVAL_REQUEST_TTL_MS (matching the server's MaxIssuedAtSkewSeconds = 300s freshness limit).
 * Nothing here replaces the USK — only the recovery code can (round 8).
 */
import { createStore } from "zustand/vanilla";

import type { AccountsApi } from "@/lib/api/accounts-api";
import { REMOVAL_COSIGN_TYPE } from "./own-device-control";
import {
  DeviceLinkError,
  checkRemovalCosign,
  cosignRemoval,
  startRemovalCosign,
  type ApproverDeps,
  type RemovalCosignCheck,
  type RemovalCosignRequest,
} from "./device-linking";
import type { IDeviceListStore } from "./device-list-store";
import type { HardwareKeys } from "./hardware-keys";
import type { IOwnIdentityStore } from "./own-identity-store";
import type { IRemovalCosignStore } from "./removal-cosign-store";

/**
 * A request older than this is dropped. Matches the server's `Identity:MaxIssuedAtSkewSeconds`
 * (300 s = 5 min) so we never hold a draft that the server would reject as stale.
 */
export const REMOVAL_REQUEST_TTL_MS = 5 * 60 * 1000;

export type IncomingRemoval = { requestId: string; targetDeviceId: string; firstDeviceId: string; receivedAt: number };

export type RemovalCosignState = { incoming: IncomingRemoval[] };

export type RemovalCosignServiceDeps = {
  accountsApi: Pick<AccountsApi, "getDeviceLists" | "submitDeviceList">;
  ownIdentityStore: IOwnIdentityStore;
  hardwareKeys: HardwareKeys;
  deviceListStore?: IDeviceListStore;
  /** P2-13: optional SQLCipher persistence so incoming requests survive app lock / restart. */
  store?: IRemovalCosignStore;
  distribute: (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => Promise<void>;
  now?: () => number;
  onRemoved?: () => Promise<unknown> | void;
  /** P2-13: best-effort hook when a new verified incoming request is accepted (e.g. privacy-safe local notification). */
  onIncomingRequest?: (entry: IncomingRemoval) => Promise<unknown> | void;
};

export class RemovalCosignService {
  readonly store = createStore<RemovalCosignState>(() => ({ incoming: [] }));
  private readonly requests = new Map<string, RemovalCosignRequest>();

  constructor(private readonly d: RemovalCosignServiceDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  private async deps(): Promise<Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "now">> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) throw new DeviceLinkError("NO_ACCOUNT", "No account on this phone.");
    return { accountsApi: this.d.accountsApi, own, hardwareKeys: this.d.hardwareKeys, now: this.d.now };
  }

  /** First device: draft + sign + ask every other active device. Returns how many were asked. */
  async request(targetDeviceId: string): Promise<number> {
    const deps = await this.deps();
    const { request, candidates } = await startRemovalCosign(deps, targetDeviceId);
    const plaintext = JSON.stringify({ t: REMOVAL_COSIGN_TYPE, request });
    let sent = 0;
    for (const id of candidates) {
      try {
        await this.d.distribute({ recipientUserId: deps.own.userId, recipientDeviceId: id, plaintext });
        sent++;
      } catch {
        // offline / no session: the others may still answer
      }
    }
    if (sent === 0) throw new DeviceLinkError("NOT_ACTIVE", "None of your other devices could be reached right now.");
    return sent;
  }

  /**
   * P2-13: Reload unexpired persisted requests from SQLCipher after unlock / app restart.
   * Expired rows are pruned from the database first.
   */
  async hydrate(): Promise<number> {
    if (!this.d.store) return this.incoming().length;
    const t = this.now();
    const cutoff = t - REMOVAL_REQUEST_TTL_MS;
    await this.d.store.pruneBefore(cutoff).catch(() => undefined);
    const rows = await this.d.store.list().catch(() => []);
    const live = rows.filter((r) => t - r.receivedAt < REMOVAL_REQUEST_TTL_MS);

    const byId = new Map<string, IncomingRemoval>();
    for (const existing of this.store.getState().incoming) {
      if (t - existing.receivedAt < REMOVAL_REQUEST_TTL_MS) {
        byId.set(existing.requestId, existing);
      }
    }
    for (const row of live) {
      this.requests.set(row.requestId, row.request);
      if (!byId.has(row.requestId)) {
        byId.set(row.requestId, {
          requestId: row.requestId,
          targetDeviceId: row.targetDeviceId,
          firstDeviceId: row.firstDeviceId,
          receivedAt: row.receivedAt,
        });
      }
    }
    const merged = [...byId.values()].sort((a, b) => a.receivedAt - b.receivedAt);
    this.store.setState({ incoming: merged });
    return merged.length;
  }

  /** Called by OwnDeviceControl for a request that arrived from `senderDeviceId`. Bad requests are dropped silently. */
  async receive(request: RemovalCosignRequest, senderDeviceId: string): Promise<void> {
    if (!request || typeof request.requestId !== "string" || request.requestId.length > 64) return;
    if (request.firstDeviceId.toLowerCase() !== senderDeviceId.toLowerCase()) return; // only the signer itself may ask
    let check: RemovalCosignCheck;
    try {
      check = await checkRemovalCosign(await this.deps(), request);
    } catch {
      return;
    }
    const isNew = !this.requests.has(request.requestId);
    const entry: IncomingRemoval = {
      requestId: request.requestId,
      targetDeviceId: check.targetDeviceId,
      firstDeviceId: check.firstDeviceId,
      receivedAt: this.now(),
    };
    this.requests.set(request.requestId, request);
    await this.d.store?.save({ ...entry, request }).catch(() => undefined);
    this.store.setState((s) => ({ incoming: [...s.incoming.filter((x) => x.requestId !== entry.requestId), entry] }));
    if (isNew && this.d.onIncomingRequest) {
      try {
        await this.d.onIncomingRequest(entry);
      } catch {
        // best-effort notification hook
      }
    }
  }

  private prune() {
    const t = this.now();
    const keep = this.store.getState().incoming.filter((x) => t - x.receivedAt < REMOVAL_REQUEST_TTL_MS);
    if (keep.length !== this.store.getState().incoming.length) {
      for (const id of [...this.requests.keys()]) if (!keep.some((x) => x.requestId === id)) this.requests.delete(id);
      this.store.setState({ incoming: keep });
      void this.d.store?.pruneBefore(t - REMOVAL_REQUEST_TTL_MS).catch(() => undefined);
    }
  }

  /** Current requests, expired ones dropped. */
  incoming(): IncomingRemoval[] {
    this.prune();
    return this.store.getState().incoming;
  }

  dismiss(requestId: string): void {
    this.requests.delete(requestId);
    this.store.setState((s) => ({ incoming: s.incoming.filter((x) => x.requestId !== requestId) }));
    void this.d.store?.delete(requestId).catch(() => undefined);
  }

  /** Second device: the user approved. Re-checks against the chain once more, then co-signs + submits. */
  async approve(requestId: string): Promise<void> {
    const stored = this.requests.get(requestId);
    if (!stored || !this.incoming().some((x) => x.requestId === requestId)) {
      throw new DeviceLinkError("BAD_DRAFT", "This request expired. Ask again from the other device.");
    }
    const deps = await this.deps();
    const check = await checkRemovalCosign(deps, stored); // the list may have moved on meanwhile
    try {
      await cosignRemoval({ ...deps, submit: this.d.accountsApi, deviceListStore: this.d.deviceListStore }, check);
    } finally {
      this.requests.delete(requestId);
      this.store.setState((s) => ({ incoming: s.incoming.filter((x) => x.requestId !== requestId) }));
      await this.d.store?.delete(requestId).catch(() => undefined);
    }
    await this.d.onRemoved?.();
  }

  reset(): void {
    this.requests.clear();
    this.store.setState({ incoming: [] });
  }
}
