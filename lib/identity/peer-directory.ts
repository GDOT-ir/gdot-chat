/**
 * Verified device directory (Phase 1 step 9, replaces `GET users/{id}/devices`).
 *
 * For every account we talk to (contacts and our own), the devices that may receive ciphertext
 * come only from that account's signed device-list chain:
 *  - fetched incrementally (`accounts/{id}/device-lists?fromVersion=`, paged), the whole chain
 *    v1 → latest re-verified whenever it grows;
 *  - pinned to the account's master identity key (own MIK for ourselves; trust-on-first-use for
 *    contacts, kept in `contact_trust`);
 *  - when key transparency is on, every new version must be provably in the KT log under a head
 *    that is a consistent extension of the one we trust; otherwise it is not adopted.
 *
 * Changes raise identity alerts (always on). Sending is restricted to ACTIVE devices; per-contact
 * strict mode additionally withholds devices added after the version the user acknowledged, and
 * a MIK switch blocks sending to that contact until the user accepts it.
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import { base64ToBytes } from "@/lib/crypto/encoding";

import { bytesEqual, bytesToHex } from "./bytes";
import { decodeSignedDeviceList } from "./codec";
import type { ContactTrust, IContactTrustStore } from "./contact-trust-store";
import { deriveDeviceListState, effectiveDevices, type DeviceListState, type EffectiveDevice } from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import { listHash } from "./hash";
import { extractPolicyHistory, type PolicyHistoryEntry } from "./policy-history";
import { classifyPolicyChange } from "./transition";
import type { IdentityAlertStore } from "./identity-alerts";
import type { IOwnIdentityStore } from "./own-identity-store";
import type { SignedDeviceList } from "./types";

/** Server page size (`limit` is clamped to 1..100 server side). */
export const DEVICE_LIST_PAGE = 100;

export type BlockReason = "mik_changed" | "identity_changed" | "no_verified_list";

export class UnverifiedDeviceError extends Error {
  constructor(
    readonly userId: string,
    readonly deviceId: string,
    readonly reason: BlockReason | "not_active" | "withheld" | "identity_key_mismatch",
  ) {
    super(
      reason === "mik_changed"
        ? "This contact's identity changed. Check the safety number before sending."
        : reason === "identity_changed"
          ? "This contact rotated a device key. Check the safety number and accept it before sending."
          : reason === "withheld"
          ? "This contact has a new device you have not approved yet (strict mode)."
          : reason === "identity_key_mismatch"
            ? "This device's key does not match the contact's verified device list."
            : "This device is not an active device in the contact's verified device list.",
    );
    this.name = "UnverifiedDeviceError";
  }
}

/** Thrown by SignalService.decryptIncoming when the sender device is not verified. */
export class UnverifiedSenderError extends Error {
  constructor(
    readonly userId: string,
    readonly deviceId: string,
    /** true → could not check right now (keep the envelope, retry); false → drop it. */
    readonly transient: boolean,
    readonly reason: "unknown_device" | "unavailable" | "identity_key_mismatch",
  ) {
    super(`sender device not verified (${reason})`);
    this.name = "UnverifiedSenderError";
  }
}

export type VerifiedDevices = {
  userId: string;
  /** Devices that may receive ciphertext right now. */
  devices: EffectiveDevice[];
  /** Active devices withheld by strict mode until the user acknowledges them. */
  withheld: EffectiveDevice[];
  /** All devices sending is blocked for, or null. */
  blocked: BlockReason | null;
  /** Latest verified version (0 when none). */
  version: number;
};

export type KtInclusionChecker = {
  readonly enabled: boolean;
  verifyInclusion(accountId: string, version: number, listHash: Uint8Array, issuedAt: number): Promise<boolean>;
};

export type PeerDirectoryDeps = {
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  deviceListStore: IDeviceListStore;
  trustStore: IContactTrustStore;
  ownIdentityStore: IOwnIdentityStore;
  alerts: IdentityAlertStore;
  kt?: KtInclusionChecker | null;
  now?: () => number;
  /** Re-fetch the delta when the cached copy is older than this (default 30 s; 0 = always). */
  maxAgeMs?: number;
  /** Called after a contact's chain was (re)verified — e.g. to migrate legacy verification. */
  afterRefresh?: (userId: string) => Promise<void>;
  /**
   * Devices of `userId` (a contact or ourselves) were removed or re-keyed in a newly verified
   * version — the app rotates its own group sender keys in the groups shared with that account.
   * Runs in the background (never inside the refresh).
   */
  onDevicesShrunk?: (userId: string, change: { removed: string[]; rekeyed: string[] }) => Promise<void>;
};

/** Devices present in both versions whose identity key differs. */
function rekeyedBetween(a: DeviceListState | { list: { devices: { deviceId: string; identityKey: Uint8Array }[] } }, b: { list: { devices: { deviceId: string; identityKey: Uint8Array }[] } }): string[] {
  const before = new Map(a.list.devices.map((d) => [d.deviceId, d.identityKey]));
  return b.list.devices.filter((d) => before.has(d.deviceId) && !bytesEqual(before.get(d.deviceId)!, d.identityKey)).map((d) => d.deviceId);
}

type Entry = { chain: SignedDeviceList[]; state: DeviceListState | null; fetchedAt: number };

export class PeerDirectory {
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  private readonly listeners = new Set<(userId: string) => void>();
  private readonly pendingAfter = new Set<string>();
  private background: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: PeerDirectoryDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** Resolves when post-refresh hooks (legacy migration) scheduled so far have run. */
  async settled(): Promise<void> {
    await this.background;
  }

  /** Drop the cached copy (e.g. a DeviceListChanged push); the next read fetches the delta. */
  invalidate(userId: string): void {
    const e = this.cache.get(userId);
    if (e) e.fetchedAt = -Infinity;
  }

  subscribe(fn: (userId: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(userId: string) {
    for (const l of [...this.listeners]) {
      try {
        l(userId);
      } catch {
        // ignore listener bugs
      }
    }
  }

  /** Verified state of an account (refreshed when stale). null = no verifiable list. */
  async state(userId: string, opts: { force?: boolean } = {}): Promise<DeviceListState | null> {
    const e = await this.entry(userId, opts.force ?? false);
    if (!e.state) return null;
    // Re-evaluate time-based activation without re-verifying signatures.
    const devices = effectiveDevices(e.state.list, this.now());
    const future = devices.filter((x) => x.effectiveState === "PENDING" && x.activatesAt !== null).map((x) => x.activatesAt as number);
    return {
      ...e.state,
      devices,
      active: devices.filter((x) => x.effectiveState === "ACTIVE"),
      pending: devices.filter((x) => x.effectiveState === "PENDING"),
      nextActivationAt: future.length ? Math.min(...future) : null,
    };
  }

  private async entry(userId: string, force: boolean): Promise<Entry> {
    const cached = this.cache.get(userId);
    const maxAge = this.d.maxAgeMs ?? 30_000;
    if (!force && cached && this.now() - cached.fetchedAt < maxAge && cached.fetchedAt !== -Infinity) return cached;
    const running = this.inflight.get(userId);
    if (running) return running;
    const p = this.refresh(userId).finally(() => {
      this.inflight.delete(userId);
      // Outside the in-flight slot so the hook may read the directory itself.
      if (this.pendingAfter.delete(userId) && this.d.afterRefresh) {
        const hook = this.d.afterRefresh;
        this.background = this.background.then(() => hook(userId)).catch(() => undefined);
      }
    });
    this.inflight.set(userId, p);
    return p;
  }

  private async loadStored(userId: string, pinned: Uint8Array | null): Promise<Entry> {
    const cached = this.cache.get(userId);
    if (cached) return cached;
    const chain = (await this.d.deviceListStore.chain(userId)).map((s) => s.signed);
    if (chain.length === 0) return { chain: [], state: null, fetchedAt: -Infinity };
    const st = deriveDeviceListState(chain, { now: () => this.now(), pinnedMik: pinned });
    // A stored chain that no longer verifies (should not happen) is ignored and re-fetched.
    return st.ok ? { chain, state: st, fetchedAt: -Infinity } : { chain: [], state: null, fetchedAt: -Infinity };
  }

  private async fetchFrom(userId: string, fromVersion: number): Promise<SignedDeviceList[]> {
    const out: SignedDeviceList[] = [];
    let from = fromVersion;
    for (let page = 0; page < 1000; page++) {
      const dtos = await this.d.accountsApi.getDeviceLists(userId, from);
      for (const dto of dtos) {
        const s = decodeSignedDeviceList(base64ToBytes(dto.signedDeviceListBase64));
        // The server must serve this account's lists, in order, without gaps.
        if (s.list.accountId !== userId || s.list.version !== from) {
          throw new Error(`device list out of order for ${userId} (expected v${from}, got v${s.list.version})`);
        }
        out.push(s);
        from++;
      }
      if (dtos.length < DEVICE_LIST_PAGE) break;
    }
    return out;
  }

  private async refresh(userId: string): Promise<Entry> {
    const own = await this.d.ownIdentityStore.get();
    const isSelf = own?.userId === userId;
    let trust = isSelf ? null : await this.d.trustStore.get(userId);
    const pinned = isSelf ? own!.mikPublic : (trust?.mikPublic ?? null);
    const prev = await this.loadStored(userId, pinned);
    const now = this.now();

    let fresh: SignedDeviceList[];
    try {
      fresh = await this.fetchFrom(userId, prev.chain.length + 1);
    } catch (e) {
      if (!prev.state) throw e;
      // Offline / server error: keep using the last verified devices for now.
      return prev;
    }
    if (fresh.length === 0) {
      const e = { ...prev, fetchedAt: now };
      this.cache.set(userId, e);
      return e;
    }

    const candidate = [...prev.chain, ...fresh];
    const st = deriveDeviceListState(candidate, { now: () => now, pinnedMik: pinned });
    if (!st.ok) {
      await this.handleInvalid(userId, isSelf, trust, prev, candidate);
      const e = { ...prev, fetchedAt: now };
      this.cache.set(userId, e);
      return e;
    }

    if (this.d.kt?.enabled) {
      for (const s of fresh) {
        const ok = await this.d.kt.verifyInclusion(userId, s.list.version, listHash(s.body), s.list.issuedAt);
        if (!ok) {
          // The KT verifier already raised the alert (for this user). Do not adopt.
          const e = { ...prev, fetchedAt: now };
          this.cache.set(userId, e);
          return e;
        }
      }
    }

    // Re-read: another writer (cross-signature sync, strict toggle) may have saved meanwhile.
    if (!isSelf && !trust) trust = await this.d.trustStore.get(userId);
    if (!isSelf && !trust) {
      trust = {
        userId,
        mikPublic: candidate[0]!.list.mikPublic.slice(),
        pinnedAt: now,
        ackVersion: st.version,
        crossSig: null,
        crossSignedAt: null,
        strict: false,
        mikChangedTo: null,
        legacyChecked: false,
      };
      await this.d.trustStore.save(trust);
    } else if (!isSelf && prev.state) {
      this.raiseDeviceChanges(userId, prev.state, st);
    }
    if (prev.state) this.notifyShrunk(userId, prev.state, st);

    for (const s of fresh) await this.d.deviceListStore.save(userId, s, now);
    const e: Entry = { chain: candidate, state: st, fetchedAt: now };
    this.cache.set(userId, e);
    if (!isSelf) this.pendingAfter.add(userId);
    this.changed(userId);
    return e;
  }

  private notifyShrunk(userId: string, before: DeviceListState, after: DeviceListState) {
    if (!this.d.onDevicesShrunk) return;
    const afterIds = new Set(after.devices.map((x) => x.deviceId));
    const removed = before.devices.filter((x) => !afterIds.has(x.deviceId)).map((x) => x.deviceId);
    const rekeyed = rekeyedBetween(before, after);
    if (removed.length === 0 && rekeyed.length === 0) return;
    const hook = this.d.onDevicesShrunk;
    this.background = this.background.then(() => hook(userId, { removed, rekeyed })).catch(() => undefined);
  }

  /** Devices re-keyed in any version after the one the user acknowledged (still in the list). */
  private rekeyedSinceAck(userId: string, ackVersion: number): string[] {
    const chain = this.cache.get(userId)?.chain ?? [];
    const out = new Set<string>();
    for (let i = 1; i < chain.length; i++) {
      if (chain[i]!.list.version <= ackVersion) continue;
      for (const id of rekeyedBetween(chain[i - 1]!, chain[i]!)) out.add(id);
    }
    const last = chain[chain.length - 1];
    return last ? last.list.devices.filter((d) => out.has(d.deviceId)).map((d) => d.deviceId) : [];
  }

  private raiseDeviceChanges(userId: string, before: DeviceListState, after: DeviceListState) {
    for (const deviceId of rekeyedBetween(before, after)) {
      this.d.alerts.raise({
        kind: "contact_identity_key_changed",
        key: `${userId}:${deviceId}:${after.version}`,
        userId,
        version: after.version,
        detail:
          "This contact's device key was rotated by its owner (signed with their recovery code). Messages to them are paused until you check the safety number and accept.",
        source: { userId, deviceId, channel: "server" },
      });
    }
    const policy = classifyPolicyChange(before.list.policy, after.list.policy);
    if (policy.changed) {
      this.d.alerts.raise({
        kind: "contact_policy_changed",
        key: `${userId}:${after.version}`,
        userId,
        version: after.version,
        severity: policy.weakens ? "warning" : "info",
        detail: policy.weakens
          ? "This contact made it easier to add or remove their devices (signed with their recovery code)."
          : "This contact made adding or removing their devices stricter.",
        source: { userId, channel: "server" },
      });
    }
    const beforeIds = new Set(before.devices.map((x) => x.deviceId));
    const afterIds = new Set(after.devices.map((x) => x.deviceId));
    const single = before.devices.length <= 1;
    for (const dev of after.devices) {
      if (beforeIds.has(dev.deviceId)) continue;
      this.d.alerts.raise({
        kind: "contact_device_added",
        key: `${userId}:${dev.deviceId}`,
        userId,
        version: dev.addedInVersion,
        severity: single ? "critical" : "warning",
        detail: single
          ? "This contact used a single device and now has another one. If you didn't expect this, check the safety number."
          : dev.effectiveState === "PENDING"
            ? "This contact added a device. It will get messages once it activates."
            : "This contact added a device.",
        source: { userId, deviceId: dev.deviceId, channel: "server" },
      });
    }
    for (const dev of before.devices) {
      if (afterIds.has(dev.deviceId)) continue;
      this.d.alerts.raise({
        kind: "contact_device_removed",
        key: `${userId}:${dev.deviceId}`,
        userId,
        version: after.version,
        severity: after.devices.length === 0 || single ? "warning" : "info",
        detail: "This contact removed a device. It no longer gets your messages.",
        source: { userId, deviceId: dev.deviceId, channel: "server" },
      });
    }
  }

  private async handleInvalid(
    userId: string,
    isSelf: boolean,
    trust: ContactTrust | null,
    prev: Entry,
    candidate: SignedDeviceList[],
  ): Promise<void> {
    // Look at what the server claims from v1: a different MIK, or a rewritten / broken history?
    let full: SignedDeviceList[] = candidate;
    try {
      if (prev.chain.length > 0) full = await this.fetchFrom(userId, 1);
    } catch {
      // fall through with what we have
    }
    const serverMik = full[0]?.list.mikPublic;
    const pinned = trust?.mikPublic;
    if (!isSelf && trust && serverMik && pinned && !bytesEqual(serverMik, pinned)) {
      const unpinned = deriveDeviceListState(full, { now: () => this.now() });
      if (unpinned.ok) {
        const cur = (await this.d.trustStore.get(userId)) ?? trust;
        if (!cur.mikChangedTo || !bytesEqual(cur.mikChangedTo, serverMik)) {
          await this.d.trustStore.save({ ...cur, mikChangedTo: serverMik.slice() });
        }
        this.d.alerts.raise({
          kind: "contact_mik_changed",
          key: `${userId}:${bytesToHex(serverMik)}`,
          userId,
          version: unpinned.version,
          detail: "This contact's identity key changed. Messages to them are paused until you check the new safety number.",
          source: { userId, channel: "server" },
        });
        this.changed(userId);
        return;
      }
    }
    const last = candidate[candidate.length - 1]!;
    this.d.alerts.raise({
      kind: "contact_chain_invalid",
      key: `${userId}:${last.list.version}:${bytesToHex(listHash(last.body))}`,
      userId,
      version: last.list.version,
      detail: "The server sent a device list for this account that does not verify. The last verified devices stay in use.",
      source: { userId, channel: "server" },
    });
    this.changed(userId);
  }

  /** Devices of `userId` that may receive ciphertext (ACTIVE; strict / MIK rules applied). */
  async verifiedDevices(userId: string, opts: { force?: boolean } = {}): Promise<VerifiedDevices> {
    let st: DeviceListState | null;
    try {
      st = await this.state(userId, opts);
    } catch {
      st = null;
    }
    if (!st) return { userId, devices: [], withheld: [], blocked: "no_verified_list", version: 0 };
    const own = await this.d.ownIdentityStore.get();
    if (own?.userId === userId) return { userId, devices: st.active, withheld: [], blocked: null, version: st.version };
    const trust = await this.d.trustStore.get(userId);
    if (trust?.mikChangedTo) return { userId, devices: [], withheld: st.active, blocked: "mik_changed", version: st.version };
    // Round-6 decision 1: a changed device identity key always blocks until the user accepts it.
    if (trust && this.rekeyedSinceAck(userId, trust.ackVersion).length > 0) {
      return { userId, devices: [], withheld: st.active, blocked: "identity_changed", version: st.version };
    }
    if (trust?.strict) {
      const ok = st.active.filter((x) => x.addedInVersion <= trust.ackVersion);
      const withheld = st.active.filter((x) => x.addedInVersion > trust.ackVersion);
      return { userId, devices: ok, withheld, blocked: null, version: st.version };
    }
    return { userId, devices: st.active, withheld: [], blocked: null, version: st.version };
  }

  /**
   * Fan-out targets (1:1, group sender keys, own-device sync). Throws when sending to the account
   * is blocked (MIK changed); an empty array means nothing may receive right now.
   */
  async sendableDevices(userId: string): Promise<EffectiveDevice[]> {
    const v = await this.verifiedDevices(userId);
    if (v.blocked === "mik_changed" || v.blocked === "identity_changed") throw new UnverifiedDeviceError(userId, "", v.blocked);
    return v.devices;
  }

  /**
   * Gate for every encryption: returns the identity key the verified list binds to the device,
   * or throws UnverifiedDeviceError. An unknown device triggers one forced refresh first.
   */
  async requireSendable(userId: string, deviceId: string): Promise<Uint8Array> {
    let v = await this.verifiedDevices(userId);
    let hit = v.devices.find((x) => x.deviceId === deviceId);
    if (!hit && !v.blocked && !v.withheld.some((x) => x.deviceId === deviceId)) {
      v = await this.verifiedDevices(userId, { force: true });
      hit = v.devices.find((x) => x.deviceId === deviceId);
    }
    if (hit) return hit.identityKey;
    if (v.blocked === "mik_changed" || v.blocked === "identity_changed") throw new UnverifiedDeviceError(userId, deviceId, v.blocked);
    if (v.withheld.some((x) => x.deviceId === deviceId)) throw new UnverifiedDeviceError(userId, deviceId, "withheld");
    throw new UnverifiedDeviceError(userId, deviceId, v.blocked ?? "not_active");
  }

  /**
   * Inbound check: is (userId, deviceId) an ACTIVE device in the sender's verified list?
   *  - ok → the identity key the list binds to it;
   *  - unknown_device → the list verified and the device is not active in it (alert raised);
   *  - unavailable → no verified list could be fetched right now (retry later, do not drop).
   */
  async verifySender(
    userId: string,
    deviceId: string,
  ): Promise<{ ok: true; identityKey: Uint8Array } | { ok: false; reason: "unknown_device" | "unavailable" }> {
    let sawList = false;
    for (const force of [false, true]) {
      let st: DeviceListState | null = null;
      try {
        st = await this.state(userId, { force });
      } catch {
        st = null;
      }
      if (!st) continue;
      sawList = true;
      const hit = st.active.find((x) => x.deviceId === deviceId);
      if (hit) return { ok: true, identityKey: hit.identityKey };
    }
    if (!sawList) return { ok: false, reason: "unavailable" };
    this.d.alerts.raise({
      kind: "unknown_sender_device",
      key: `${userId}:${deviceId}`,
      userId,
      detail: "A message arrived from a device that is not in this account's verified device list. It was not shown.",
      source: { userId, deviceId, channel: "server" },
    });
    return { ok: false, reason: "unknown_device" };
  }

  /** User acknowledged the current devices (strict mode lets them receive messages). */
  async acknowledge(userId: string): Promise<void> {
    const trust = await this.d.trustStore.get(userId);
    const st = await this.state(userId).catch(() => null);
    if (trust && st && !trust.mikChangedTo) {
      await this.d.trustStore.save({ ...trust, ackVersion: Math.max(trust.ackVersion, st.version) });
    }
    this.d.alerts.markSeenFor(userId, ["contact_device_added", "contact_device_removed", "contact_identity_key_changed", "unknown_sender_device", "contact_policy_changed"]);
    this.changed(userId);
  }

  async setStrict(userId: string, strict: boolean): Promise<void> {
    await this.state(userId).catch(() => null);
    const trust = await this.d.trustStore.get(userId);
    if (!trust) throw new Error("No verified device list for this contact yet.");
    // Turning strict on keeps the devices the user already has; only later additions wait.
    const st = await this.state(userId).catch(() => null);
    await this.d.trustStore.save({ ...trust, strict, ackVersion: strict && st ? Math.max(trust.ackVersion, st.version) : trust.ackVersion });
    this.changed(userId);
  }

  /** Re-pin after a MIK change the user checked out of band. Drops the old chain and cross-signature. */
  async acceptMikChange(userId: string): Promise<void> {
    const trust = await this.d.trustStore.get(userId);
    if (!trust?.mikChangedTo) return;
    await this.d.deviceListStore.clear(userId);
    this.cache.delete(userId);
    await this.d.trustStore.save({
      ...trust,
      mikPublic: trust.mikChangedTo.slice(),
      mikChangedTo: null,
      pinnedAt: this.now(),
      ackVersion: 0,
      crossSig: null,
      crossSignedAt: null,
    });
    // Re-fetch from v1 under the new pin (a further switch raises a new alert and blocks again).
    const st = await this.state(userId, { force: true }).catch(() => null);
    const after = await this.d.trustStore.get(userId);
    if (after && st && !after.mikChangedTo) await this.d.trustStore.save({ ...after, ackVersion: st.version });
    this.d.alerts.markSeenFor(userId);
    this.changed(userId);
  }

  /** The latest verified chain for `userId` (no fetch). */
  cachedVersion(userId: string): number {
    return this.cache.get(userId)?.state?.version ?? 0;
  }

  /**
   * P2-14: verified approval-rule change history for `userId`, derived from the locally cached
   * signed `device_lists` chain (newest first). Never includes device names.
   */
  async policyHistoryFor(userId: string): Promise<PolicyHistoryEntry[]> {
    const stored = await this.d.deviceListStore.chain(userId);
    return extractPolicyHistory(stored.map((s) => s.signed));
  }
}
