/**
 * Phase 2 round 9: removing a device with two OTHER devices (account policy `removeByDevices:
 * "cosign"`), without the recovery code.
 *
 *   first device  → startRemovalCosign (draft list + its signature) → sends the request over the
 *                   end-to-end encrypted own-device Signal channel to every other active device
 *   second device → receives it, re-checks it against its own verified chain, shows it; on approval
 *                   co-signs and submits the two-device list (the server runs the same rules)
 *
 * The server never sees the request; requests live in memory only and expire (the first device
 * can ask again). Nothing here replaces the USK — only the recovery code can (round 8).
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

/** A request older than this is dropped (the draft's issuedAt must also stay fresh for the server). */
export const REMOVAL_REQUEST_TTL_MS = 5 * 60 * 1000;

export type IncomingRemoval = { requestId: string; targetDeviceId: string; firstDeviceId: string; receivedAt: number };

export type RemovalCosignState = { incoming: IncomingRemoval[] };

export type RemovalCosignServiceDeps = {
  accountsApi: Pick<AccountsApi, "getDeviceLists" | "submitDeviceList">;
  ownIdentityStore: IOwnIdentityStore;
  hardwareKeys: HardwareKeys;
  deviceListStore?: IDeviceListStore;
  distribute: (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => Promise<void>;
  now?: () => number;
  onRemoved?: () => Promise<unknown> | void;
};

export class RemovalCosignService {
  readonly store = createStore<RemovalCosignState>(() => ({ incoming: [] }));
  private readonly checks = new Map<string, RemovalCosignCheck>();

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
    this.checks.set(request.requestId, check);
    const entry: IncomingRemoval = { requestId: request.requestId, targetDeviceId: check.targetDeviceId, firstDeviceId: check.firstDeviceId, receivedAt: this.now() };
    this.store.setState((s) => ({ incoming: [...s.incoming.filter((x) => x.requestId !== entry.requestId), entry] }));
  }

  private prune() {
    const t = this.now();
    const keep = this.store.getState().incoming.filter((x) => t - x.receivedAt < REMOVAL_REQUEST_TTL_MS);
    if (keep.length !== this.store.getState().incoming.length) {
      for (const id of [...this.checks.keys()]) if (!keep.some((x) => x.requestId === id)) this.checks.delete(id);
      this.store.setState({ incoming: keep });
    }
  }

  /** Current requests, expired ones dropped. */
  incoming(): IncomingRemoval[] {
    this.prune();
    return this.store.getState().incoming;
  }

  dismiss(requestId: string): void {
    this.checks.delete(requestId);
    this.store.setState((s) => ({ incoming: s.incoming.filter((x) => x.requestId !== requestId) }));
  }

  /** Second device: the user approved. Re-checks against the chain once more, then co-signs + submits. */
  async approve(requestId: string): Promise<void> {
    const stored = this.checks.get(requestId);
    if (!stored || !this.incoming().some((x) => x.requestId === requestId)) throw new DeviceLinkError("BAD_DRAFT", "This request expired. Ask again from the other device.");
    const deps = await this.deps();
    const check = await checkRemovalCosign(deps, stored.request); // the list may have moved on meanwhile
    try {
      await cosignRemoval({ ...deps, submit: this.d.accountsApi, deviceListStore: this.d.deviceListStore }, check);
    } finally {
      this.dismiss(requestId);
    }
    await this.d.onRemoved?.();
  }

  reset(): void {
    this.checks.clear();
    this.store.setState({ incoming: [] });
  }
}
