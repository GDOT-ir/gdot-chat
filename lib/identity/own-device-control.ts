/**
 * Own-device control channel (Phase 1 step 8): a device linked PENDING gets no USK in its QR
 * approval. Once it is ACTIVE it asks its other own devices over the end-to-end encrypted Signal
 * session; an active own device answers with the USK seed only after checking — against the
 * verified, MIK-pinned device list — that the requester is an ACTIVE device of the same account.
 *
 * Phase 2 round 8: removing a device with the recovery code replaces the USK. The removing device
 * pushes the new seed (`usk_update`) to every remaining active own device; a device that was
 * offline, or missed it, sees that its USK no longer matches the verified list ("stale") and asks
 * again. A seed is only ever adopted when its public key is the one the MIK certified in the
 * freshly fetched, verified list and it came from an active own device — an old or forged seed is
 * refused. Only a device holding the CURRENT USK answers requests.
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { DELIVERY_ACCESS_KEY_BYTES } from "@/lib/crypto/sealed-sender";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import { USK_PRIVATE_AAD, revealUskSeed } from "./account-setup";
import { bytesEqual, zeroize } from "./bytes";
import { verifiedOwnChain, type RemovalCosignRequest } from "./device-linking";
import { holdsCurrentUsk } from "./usk";
import { IDENTITY_WRAP_ALIAS, type HardwareKeys } from "./hardware-keys";
import type { IOwnIdentityStore } from "./own-identity-store";
import { ed25519PublicFromSeed } from "./signatures";

export const USK_REQUEST_TYPE = "gdot.own.usk_request.v1";
export const USK_SHARE_TYPE = "gdot.own.usk_share.v1";
/** Round 8: "the USK was replaced, here is the new one" (pushed by the device that rotated it). */
export const USK_UPDATE_TYPE = "gdot.own.usk_update.v1";

/**
 * Phase 2 round 9: one device asks another to co-sign the removal of a third (account policy
 * `removeByDevices: "cosign"`). The request is a draft device list plus the first signature; the
 * receiver re-checks everything against its own verified chain before showing it.
 */
export const REMOVAL_COSIGN_TYPE = "gdot.own.remove_cosign.v1";
/** GAP-2: sync an active own device's rotatable 1:1 sealed-sender delivery key (dk). */
export const OWN_DELIVERY_KEY_TYPE = "gdot.own.delivery_key.v1";

export type OwnDeviceControlDeps = {
  ownIdentityStore: IOwnIdentityStore;
  hardwareKeys: HardwareKeys;
  accountsApi: Pick<AccountsApi, "getDeviceLists">;
  /** Encrypt `plaintext` over the Signal session to one device and send it. */
  distribute: (args: { recipientUserId: string; recipientDeviceId: string; plaintext: string }) => Promise<void>;
  now?: () => number;
  onUskReceived?: () => void;
  /** After the USK went to a newly active own device (step 9: send it our cross-signatures too). */
  onUskShared?: (deviceId: string) => Promise<unknown> | void;
  /**
   * Round 8: this device just stored a USK. `oldUskPublic` is the key it replaced (null when it
   * had none) — used to re-sign contact cross-signatures made with the old key.
   */
  onUskAdopted?: (e: { oldUskPublic: Uint8Array | null }) => Promise<unknown> | void;
  /** Round 9: a removal co-sign request from another own device (already known to come from that device's Signal session). */
  onRemovalCosign?: (request: RemovalCosignRequest, senderDeviceId: string) => Promise<unknown> | void;
  /** GAP-2: optional own-device 1:1 delivery key (dk) sync hooks. */
  deliveryKeySync?: OwnDeliveryKeySyncDeps;
};

export type OwnDeliveryKeySyncDeps = {
  getOwnDeliveryKey: () => Promise<string | null>;
  rememberOwnDeviceDeliveryKey: (deviceId: string, keyBase64: string, updatedAt: number) => Promise<boolean>;
};

type Msg = { t: string; uskSeedBase64?: string; listVersion?: number; request?: RemovalCosignRequest; dk?: string; updatedAt?: number };

function parse(plaintext: string): Msg | null {
  if (!plaintext.startsWith("{") || !plaintext.includes("gdot.own.")) return null;
  try {
    const m = JSON.parse(plaintext) as Msg;
    return m && (m.t === USK_REQUEST_TYPE || m.t === USK_SHARE_TYPE || m.t === USK_UPDATE_TYPE || m.t === REMOVAL_COSIGN_TYPE || m.t === OWN_DELIVERY_KEY_TYPE) ? m : null;
  } catch {
    return null;
  }
}

export class OwnDeviceControl {
  private deliveryKeySync: OwnDeliveryKeySyncDeps | null;
  private lastOwnDkUpdatedAt = 0;

  constructor(private readonly d: OwnDeviceControlDeps) {
    this.deliveryKeySync = d.deliveryKeySync ?? null;
  }

  setDeliveryKeySync(sync: OwnDeliveryKeySyncDeps | null): void {
    this.deliveryKeySync = sync;
  }

  private nextDkUpdatedAt(): number {
    const now = Math.floor((this.d.now ?? Date.now)());
    const next = Math.max(now, this.lastOwnDkUpdatedAt + 1);
    this.lastOwnDkUpdatedAt = next;
    return next;
  }

  private isValidDkBase64(dk: unknown): dk is string {
    if (typeof dk !== "string" || dk.length === 0 || dk.length > 64) return false;
    try {
      return base64ToBytes(dk).length === DELIVERY_ACCESS_KEY_BYTES;
    } catch {
      return false;
    }
  }

  /** True when the plaintext was own-device control (consumed, never shown as chat text). */
  async handle(plaintext: string, ctx: ControlPlaintextContext): Promise<boolean> {
    const msg = parse(plaintext);
    if (!msg) return false;
    const own = await this.d.ownIdentityStore.get();
    // Only our own devices, over a direct Signal session; anything else is dropped (but consumed).
    if (!own || ctx.channel !== "direct" || ctx.senderUserId !== own.userId || ctx.senderDeviceId === own.deviceId) return true;
    try {
      if (msg.t === USK_REQUEST_TYPE) await this.answerRequest(own, ctx.senderDeviceId);
      else if (msg.t === REMOVAL_COSIGN_TYPE) {
        if (msg.request) await this.d.onRemovalCosign?.(msg.request, ctx.senderDeviceId);
      } else if (msg.t === OWN_DELIVERY_KEY_TYPE) {
        await this.acceptOwnDeliveryKey(own, ctx.senderDeviceId, msg.dk, msg.updatedAt);
      }
      else await this.acceptShare(own, ctx.senderDeviceId, msg.uskSeedBase64); // share or update: same checks
    } catch {
      // Unverifiable chain / transient errors: the requester asks again later.
    }
    return true;
  }

  private async answerRequest(own: NonNullable<Awaited<ReturnType<IOwnIdentityStore["get"]>>>, requesterDeviceId: string) {
    if (own.uskPrivateWrapped.length === 0) return;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now });
    if (!holdsCurrentUsk(own, state.list)) return; // our copy was replaced: never hand out a stale USK
    const requester = state.active.find((x) => x.deviceId === requesterDeviceId);
    if (!requester) return; // pending, vetoed, revoked or unknown → never
    const seed = await revealUskSeed(this.d.hardwareKeys, own);
    try {
      await this.d.distribute({
        recipientUserId: own.userId,
        recipientDeviceId: requesterDeviceId,
        plaintext: JSON.stringify({ t: USK_SHARE_TYPE, uskSeedBase64: bytesToBase64(seed) }),
      });
    } finally {
      zeroize(seed);
    }
    try {
      await this.d.onUskShared?.(requesterDeviceId);
    } catch {
      // best effort
    }
    try {
      await this.sendOwnDeliveryKeyTo(requesterDeviceId);
    } catch {
      // best effort
    }
  }

  private async acceptOwnDeliveryKey(
    own: NonNullable<Awaited<ReturnType<IOwnIdentityStore["get"]>>>,
    senderDeviceId: string,
    dk: string | undefined,
    updatedAt: number | undefined,
  ): Promise<void> {
    if (!this.deliveryKeySync) return;
    if (!this.isValidDkBase64(dk)) return;
    if (typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt <= 0) return;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now });
    if (!state.active.some((x) => x.deviceId === senderDeviceId)) return;
    await this.deliveryKeySync.rememberOwnDeviceDeliveryKey(senderDeviceId, dk, updatedAt);
  }

  /** GAP-2: send our current device's delivery key to one verified ACTIVE own device. */
  async sendOwnDeliveryKeyTo(targetDeviceId: string, keyBase64?: string): Promise<boolean> {
    if (!this.deliveryKeySync) return false;
    const own = await this.d.ownIdentityStore.get();
    if (!own || targetDeviceId === own.deviceId) return false;
    const dk = keyBase64 ?? (await this.deliveryKeySync.getOwnDeliveryKey());
    if (!this.isValidDkBase64(dk)) return false;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
    if (!state.active.some((x) => x.deviceId === targetDeviceId)) return false;
    const plaintext = JSON.stringify({ t: OWN_DELIVERY_KEY_TYPE, dk, updatedAt: this.nextDkUpdatedAt() });
    await this.d.distribute({ recipientUserId: own.userId, recipientDeviceId: targetDeviceId, plaintext });
    return true;
  }

  /** GAP-2: push our current device's delivery key to every other ACTIVE own device. */
  async pushOwnDeliveryKeyUpdate(keyBase64?: string): Promise<number> {
    if (!this.deliveryKeySync) return 0;
    const own = await this.d.ownIdentityStore.get();
    if (!own) return 0;
    const dk = keyBase64 ?? (await this.deliveryKeySync.getOwnDeliveryKey());
    if (!this.isValidDkBase64(dk)) return 0;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
    const plaintext = JSON.stringify({ t: OWN_DELIVERY_KEY_TYPE, dk, updatedAt: this.nextDkUpdatedAt() });
    let sent = 0;
    for (const dev of state.active) {
      if (dev.deviceId === own.deviceId) continue;
      try {
        await this.d.distribute({ recipientUserId: own.userId, recipientDeviceId: dev.deviceId, plaintext });
        sent++;
      } catch {
        // Offline / no session: synced later when device comes online.
      }
    }
    return sent;
  }

  private async acceptShare(
    own: NonNullable<Awaited<ReturnType<IOwnIdentityStore["get"]>>>,
    senderDeviceId: string,
    seedB64: string | undefined,
  ) {
    if (!seedB64) return;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now });
    // Accept only when we have no USK or ours was replaced (stale) — never overwrite a current one.
    if (holdsCurrentUsk(own, state.list)) return;
    if (!state.active.some((x) => x.deviceId === senderDeviceId)) return;
    const seed = base64ToBytes(seedB64);
    try {
      // Must be the USK the MIK certified in the verified latest list (old / forged seeds refused).
      if (!bytesEqual(ed25519PublicFromSeed(seed), state.list.uskPublic)) return;
      const wrapped = await this.d.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, seed, USK_PRIVATE_AAD);
      await this.d.ownIdentityStore.save({ ...own, uskPublic: state.list.uskPublic, uskPrivateWrapped: wrapped });
    } finally {
      zeroize(seed);
    }
    try {
      await this.d.onUskAdopted?.({ oldUskPublic: own.uskPrivateWrapped.length > 0 ? own.uskPublic : null });
    } catch {
      // best effort
    }
    try {
      await this.pushOwnDeliveryKeyUpdate();
    } catch {
      // best effort
    }
    this.d.onUskReceived?.();
  }

  /**
   * Round 8, after this device replaced the USK: send the new seed to every other ACTIVE own
   * device in the verified list (the removed device is no longer in it). Returns how many got it.
   */
  async pushUskUpdate(): Promise<number> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) return 0;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
    if (!holdsCurrentUsk(own, state.list)) return 0;
    const seed = await revealUskSeed(this.d.hardwareKeys, own);
    let sent = 0;
    try {
      const plaintext = JSON.stringify({ t: USK_UPDATE_TYPE, uskSeedBase64: bytesToBase64(seed), listVersion: state.version });
      for (const dev of state.active) {
        if (dev.deviceId === own.deviceId) continue;
        try {
          await this.d.distribute({ recipientUserId: own.userId, recipientDeviceId: dev.deviceId, plaintext });
          sent++;
        } catch {
          // Offline / no session: that device asks for it itself once it sees its USK is stale.
        }
      }
    } finally {
      zeroize(seed);
    }
    return sent;
  }

  /**
   * Linked device: once ACTIVE and without the current USK (none yet, or ours was replaced by a
   * recovery-code removal), ask every other active own device.
   * Returns how many devices were asked (0 = nothing to do yet).
   */
  async requestUskIfMissing(): Promise<number> {
    const own = await this.d.ownIdentityStore.get();
    if (!own) return 0;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
    if (holdsCurrentUsk(own, state.list)) return 0;
    if (!state.active.some((x) => x.deviceId === own.deviceId)) return 0;
    let asked = 0;
    for (const dev of state.active) {
      if (dev.deviceId === own.deviceId) continue;
      try {
        await this.d.distribute({ recipientUserId: own.userId, recipientDeviceId: dev.deviceId, plaintext: JSON.stringify({ t: USK_REQUEST_TYPE }) });
        asked++;
      } catch {
        // Try the others.
      }
    }
    return asked;
  }
}
