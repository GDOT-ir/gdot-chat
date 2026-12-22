/**
 * What the user does with a contact's identity (Phase 1 step 9): see the MIK-based safety number,
 * mark the contact verified (USK cross-signature, synced to our other devices), turn strict mode
 * on / off, acknowledge device changes and accept a MIK change.
 *
 * Verified = a cross-signature by OUR USK over (us, them, their pinned MIK) that checks against
 * our USK public key. It does not depend on the contact's devices, so it survives device changes;
 * it is void when their MIK changes.
 */
import { protocolAddressId } from "@/lib/crypto/signal-address";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { IIdentityStore } from "@/lib/db/identity-store";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";

import { revealUskSeed } from "./account-setup";
import { bytesEqual, zeroize } from "./bytes";
import { checkContactSig, mikSafetyNumber, signContact } from "./contact-verification";
import type { ContactTrust, IContactTrustStore } from "./contact-trust-store";
import type { HardwareKeys } from "./hardware-keys";
import type { IdentityAlert, IdentityAlertStore } from "./identity-alerts";
import type { IOwnIdentityStore, OwnIdentity } from "./own-identity-store";
import type { BlockReason, PeerDirectory } from "./peer-directory";

export const CONTACT_VERIFIED_TYPE = "gdot.own.contact_verified.v1";
export const CONTACT_UNVERIFIED_TYPE = "gdot.own.contact_unverified.v1";
/** Sent by a newly linked device of ours: "send me every cross-signature you hold". */
export const CONTACT_SYNC_REQUEST_TYPE = "gdot.own.contact_sync_request.v1";

export type ContactTrustStatus = {
  userId: string;
  /** 60 digits; null until both MIKs are known. */
  safetyNumber: string | null;
  verified: boolean;
  strict: boolean;
  mikChanged: boolean;
  /**
   * Why sending to this contact is blocked right now (peer directory), or null. Phase 2 round 0:
   * `identity_changed` (device list re-keyed) blocks sends just like `mikChanged` but was not
   * visible to the UI before.
   */
  sendBlocked: BlockReason | null;
  /** Devices that get messages / withheld by strict mode. */
  deviceCount: number;
  withheldCount: number;
  unseenAlerts: IdentityAlert[];
};

export type ContactTrustDeps = {
  directory: PeerDirectory;
  trustStore: IContactTrustStore;
  ownIdentityStore: IOwnIdentityStore;
  hardwareKeys: HardwareKeys;
  alerts: IdentityAlertStore;
  /** Legacy per-device "verified" flags (remote_identities) to migrate once. */
  identityStore?: Pick<IIdentityStore, "getRemoteIdentity">;
  /** Encrypt + send to one of our own devices (cross-signature sync). */
  distribute?: (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => Promise<void>;
  /**
   * Devices of `userId` that just became sendable because the user acknowledged them, turned
   * strict mode off or accepted a new identity (wired to: share our group sender keys with them).
   */
  onDevicesReleased?: (userId: string, deviceIds: string[]) => Promise<unknown>;
  /**
   * The user accepted this contact's current identity (accepted a new identity key or marked the
   * safety number verified). Round 2b: groups record that key as accepted for the member.
   */
  onIdentityAccepted?: (userId: string) => Promise<unknown>;
  now?: () => number;
};

type SyncMsg = { t: string; peerUserId?: string; mikBase64?: string; at?: number; sigBase64?: string };

function parse(plaintext: string): SyncMsg | null {
  if (!plaintext.startsWith("{") || !plaintext.includes("gdot.own.contact_")) return null;
  try {
    const m = JSON.parse(plaintext) as SyncMsg;
    return m && (m.t === CONTACT_VERIFIED_TYPE || m.t === CONTACT_UNVERIFIED_TYPE || m.t === CONTACT_SYNC_REQUEST_TYPE) ? m : null;
  } catch {
    return null;
  }
}

export class ContactTrustService {
  constructor(private readonly d: ContactTrustDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  isVerified(trust: ContactTrust | null, own: OwnIdentity | null): boolean {
    if (!trust || !own || !trust.crossSig || trust.crossSignedAt == null || trust.mikChangedTo) return false;
    return checkContactSig(own.uskPublic, own.userId, trust.userId, trust.mikPublic, trust.crossSignedAt, trust.crossSig);
  }

  async status(userId: string): Promise<ContactTrustStatus> {
    const v = await this.d.directory.verifiedDevices(userId);
    const own = await this.d.ownIdentityStore.get();
    const trust = await this.d.trustStore.get(userId);
    return {
      userId,
      safetyNumber:
        own && trust ? mikSafetyNumber({ userId: own.userId, mikPublic: own.mikPublic }, { userId, mikPublic: trust.mikChangedTo ?? trust.mikPublic }) : null,
      verified: this.isVerified(trust, own),
      strict: trust?.strict ?? false,
      mikChanged: !!trust?.mikChangedTo,
      sendBlocked: v.blocked,
      deviceCount: v.devices.length,
      withheldCount: v.withheld.length,
      unseenAlerts: this.d.alerts.unseenFor(userId),
    };
  }

  /** Cross-sign the contact with our USK and tell our other devices. */
  async markVerified(userId: string): Promise<void> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) throw new Error("Not signed in.");
    if (own.uskPrivateWrapped.length === 0) {
      throw new Error("This device can't verify contacts yet. It gets its signing key once it's fully active.");
    }
    await this.d.directory.state(userId).catch(() => null);
    const trust = await this.d.trustStore.get(userId);
    if (!trust) throw new Error("This contact's devices could not be verified yet.");
    if (trust.mikChangedTo) throw new Error("Accept the contact's new identity first.");
    const at = this.now();
    const seed = await revealUskSeed(this.d.hardwareKeys, own);
    let sig: Uint8Array;
    try {
      sig = signContact(seed, own.userId, userId, trust.mikPublic, at);
    } finally {
      zeroize(seed);
    }
    const version = (await this.d.directory.state(userId).catch(() => null))?.version ?? trust.ackVersion;
    await this.d.trustStore.save({ ...trust, crossSig: sig, crossSignedAt: at, ackVersion: Math.max(trust.ackVersion, version), legacyChecked: true });
    this.d.alerts.markSeenFor(userId, ["contact_device_added", "contact_device_removed", "unknown_sender_device", "contact_policy_changed"]);
    await this.broadcast(own, { t: CONTACT_VERIFIED_TYPE, peerUserId: userId, mikBase64: bytesToBase64(trust.mikPublic), at, sigBase64: bytesToBase64(sig) });
    await this.d.onIdentityAccepted?.(userId)?.catch(() => undefined);
  }

  async unverify(userId: string): Promise<void> {
    const own = await this.d.ownIdentityStore.get();
    const trust = await this.d.trustStore.get(userId);
    if (!trust || !own) return;
    await this.d.trustStore.save({ ...trust, crossSig: null, crossSignedAt: null, legacyChecked: true });
    await this.broadcast(own, { t: CONTACT_UNVERIFIED_TYPE, peerUserId: userId });
  }

  acknowledge(userId: string) {
    return this.releasing(userId, () => this.d.directory.acknowledge(userId));
  }

  setStrict(userId: string, strict: boolean) {
    return this.releasing(userId, () => this.d.directory.setStrict(userId, strict));
  }

  async acceptMikChange(userId: string): Promise<void> {
    await this.releasing(userId, () => this.d.directory.acceptMikChange(userId));
    await this.d.onIdentityAccepted?.(userId)?.catch(() => undefined);
  }

  /** Runs `fn`, then reports devices that were not sendable before and are now. */
  private async releasing(userId: string, fn: () => Promise<void>): Promise<void> {
    const ids = async () => (await this.d.directory.verifiedDevices(userId).catch(() => null))?.devices.map((d) => d.deviceId) ?? [];
    const before = new Set(await ids());
    await fn();
    if (!this.d.onDevicesReleased) return;
    const released = (await ids()).filter((id) => !before.has(id));
    if (released.length > 0) await this.d.onDevicesReleased(userId, released).catch(() => undefined);
  }

  private async broadcast(own: OwnIdentity, msg: SyncMsg, only?: string): Promise<number> {
    if (!this.d.distribute) return 0;
    const v = await this.d.directory.verifiedDevices(own.userId).catch(() => null);
    let sent = 0;
    for (const dev of v?.devices ?? []) {
      if (dev.deviceId === own.deviceId || (only && dev.deviceId !== only)) continue;
      try {
        await this.d.distribute({ recipientUserId: own.userId, recipientDeviceId: dev.deviceId, plaintext: JSON.stringify(msg) });
        sent++;
      } catch {
        // The other device catches up next time we verify / share.
      }
    }
    return sent;
  }

  /** A newly linked (now ACTIVE) device asks our other devices for their cross-signatures. */
  async requestSync(): Promise<number> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) return 0;
    return this.broadcast(own, { t: CONTACT_SYNC_REQUEST_TYPE });
  }

  /** Send every cross-signature we hold to one of our own devices (e.g. it just became active). */
  async shareAllWith(deviceId: string): Promise<number> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) return 0;
    let n = 0;
    for (const t of await this.d.trustStore.list()) {
      if (!this.isVerified(t, own)) continue;
      n += await this.broadcast(
        own,
        { t: CONTACT_VERIFIED_TYPE, peerUserId: t.userId, mikBase64: bytesToBase64(t.mikPublic), at: t.crossSignedAt!, sigBase64: bytesToBase64(t.crossSig!) },
        deviceId,
      );
    }
    return n;
  }

  /**
   * Phase 2 round 8: our USK was replaced (a device was removed with the recovery code). Every
   * cross-signature we hold that checks under the OLD key is re-signed with the new one, keeping
   * its time, so verified contacts stay verified; anything still signed with the old key (e.g.
   * sent later by the removed device) no longer checks. When `opts.broadcast` is true (P2-11: a
   * stale device just adopted the new USK), each re-signed verification is also broadcast to our
   * other active devices so any contact verified while stale catches up everywhere. Returns how
   * many were re-signed.
   */
  async resignAfterUskRotation(oldUskPublic: Uint8Array | null, opts?: { broadcast?: boolean }): Promise<number> {
    const own = await this.d.ownIdentityStore.get();
    if (!own || !oldUskPublic || own.uskPrivateWrapped.length === 0 || bytesEqual(oldUskPublic, own.uskPublic)) return 0;
    const seed = await revealUskSeed(this.d.hardwareKeys, own);
    const resigned: { peerUserId: string; mikPublic: Uint8Array; at: number; sig: Uint8Array; mikChanged: boolean }[] = [];
    try {
      for (const t of await this.d.trustStore.list()) {
        if (!t.crossSig || t.crossSignedAt === null) continue;
        if (!checkContactSig(oldUskPublic, own.userId, t.userId, t.mikPublic, t.crossSignedAt, t.crossSig)) continue;
        const sig = signContact(seed, own.userId, t.userId, t.mikPublic, t.crossSignedAt);
        // Read-modify-write: keep anything else that changed meanwhile.
        const cur = (await this.d.trustStore.get(t.userId)) ?? t;
        await this.d.trustStore.save({ ...cur, crossSig: sig, crossSignedAt: t.crossSignedAt });
        resigned.push({ peerUserId: t.userId, mikPublic: t.mikPublic, at: t.crossSignedAt, sig, mikChanged: !!cur.mikChangedTo });
      }
    } finally {
      zeroize(seed);
    }
    if (opts?.broadcast) {
      for (const r of resigned) {
        if (r.mikChanged) continue;
        await this.broadcast(own, {
          t: CONTACT_VERIFIED_TYPE,
          peerUserId: r.peerUserId,
          mikBase64: bytesToBase64(r.mikPublic),
          at: r.at,
          sigBase64: bytesToBase64(r.sig),
        });
      }
    }
    return resigned.length;
  }

  /** Own-device control: a cross-signature (or its removal) from another of our devices. */
  async handleControl(plaintext: string, ctx: ControlPlaintextContext): Promise<boolean> {
    const msg = parse(plaintext);
    if (!msg) return false;
    const own = await this.d.ownIdentityStore.get();
    if (!own || ctx.channel !== "direct" || ctx.senderUserId !== own.userId || ctx.senderDeviceId === own.deviceId) return true;
    try {
      // Only an ACTIVE device of our own verified list may change what we trust.
      if (!(await this.d.directory.verifySender(own.userId, ctx.senderDeviceId)).ok) return true;
      if (msg.t === CONTACT_SYNC_REQUEST_TYPE) {
        await this.shareAllWith(ctx.senderDeviceId);
        return true;
      }
      const peerUserId = typeof msg.peerUserId === "string" ? msg.peerUserId : "";
      if (!peerUserId || peerUserId === own.userId) return true;
      await this.d.directory.state(peerUserId).catch(() => null);
      const trust = await this.d.trustStore.get(peerUserId);
      if (!trust || trust.mikChangedTo) return true;
      if (msg.t === CONTACT_UNVERIFIED_TYPE) {
        await this.d.trustStore.save({ ...trust, crossSig: null, crossSignedAt: null });
        return true;
      }
      if (typeof msg.mikBase64 !== "string" || typeof msg.sigBase64 !== "string" || typeof msg.at !== "number") return true;
      const mik = base64ToBytes(msg.mikBase64);
      const sig = base64ToBytes(msg.sigBase64);
      // Must be about the MIK we pinned, and signed by our account's USK.
      if (!bytesEqual(mik, trust.mikPublic)) return true;
      if (!checkContactSig(own.uskPublic, own.userId, peerUserId, mik, msg.at, sig)) return true;
      const version = (await this.d.directory.state(peerUserId).catch(() => null))?.version ?? trust.ackVersion;
      await this.d.trustStore.save({ ...trust, crossSig: sig, crossSignedAt: msg.at, ackVersion: Math.max(trust.ackVersion, version), legacyChecked: true });
    } catch {
      // Consumed; never shown as chat text.
    }
    return true;
  }

  /** Read-modify-write so a concurrent cross-signature save is never overwritten. */
  private async markLegacyChecked(userId: string): Promise<void> {
    const cur = await this.d.trustStore.get(userId);
    if (cur && !cur.legacyChecked) await this.d.trustStore.save({ ...cur, legacyChecked: true });
  }

  /**
   * One-time migration of the old per-device "verified" flag: if a key the user verified the old
   * way is still an ACTIVE device in the contact's verified chain, cross-sign the contact now
   * (needs this device's USK; otherwise retried later).
   */
  async migrateLegacy(userId: string): Promise<boolean> {
    const trust = await this.d.trustStore.get(userId);
    const own = await this.d.ownIdentityStore.get();
    if (!trust || !own || trust.legacyChecked || !this.d.identityStore) return false;
    if (this.isVerified(trust, own)) {
      await this.markLegacyChecked(userId);
      return false;
    }
    const st = await this.d.directory.state(userId).catch(() => null);
    if (!st) return false;
    let match = false;
    const bare = await this.d.identityStore.getRemoteIdentity(userId);
    for (const dev of st.active) {
      const r = await this.d.identityStore.getRemoteIdentity(protocolAddressId(userId, dev.deviceId));
      for (const rec of [r, bare]) {
        if (rec?.verified && bytesEqual(rec.identityKeyPublic, dev.identityKey)) match = true;
      }
    }
    if (!match) {
      await this.markLegacyChecked(userId);
      return false;
    }
    if (own.uskPrivateWrapped.length === 0) return false; // retry once this device has its USK
    await this.markVerified(userId);
    return true;
  }
}
