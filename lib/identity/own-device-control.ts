/**
 * Own-device control channel (Phase 1 step 8): a device linked PENDING gets no USK in its QR
 * approval. Once it is ACTIVE it asks its other own devices over the end-to-end encrypted Signal
 * session; an active own device answers with the USK seed only after checking — against the
 * verified, MIK-pinned device list — that the requester is an ACTIVE device of the same account.
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import { USK_PRIVATE_AAD, revealUskSeed } from "./account-setup";
import { bytesEqual, zeroize } from "./bytes";
import { verifiedOwnChain } from "./device-linking";
import { IDENTITY_WRAP_ALIAS, type HardwareKeys } from "./hardware-keys";
import type { IOwnIdentityStore } from "./own-identity-store";
import { ed25519PublicFromSeed } from "./signatures";

export const USK_REQUEST_TYPE = "gdot.own.usk_request.v1";
export const USK_SHARE_TYPE = "gdot.own.usk_share.v1";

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
};

type Msg = { t: string; uskSeedBase64?: string };

function parse(plaintext: string): Msg | null {
  if (!plaintext.startsWith("{") || !plaintext.includes("gdot.own.")) return null;
  try {
    const m = JSON.parse(plaintext) as Msg;
    return m && (m.t === USK_REQUEST_TYPE || m.t === USK_SHARE_TYPE) ? m : null;
  } catch {
    return null;
  }
}

export class OwnDeviceControl {
  constructor(private readonly d: OwnDeviceControlDeps) {}

  /** True when the plaintext was own-device control (consumed, never shown as chat text). */
  async handle(plaintext: string, ctx: ControlPlaintextContext): Promise<boolean> {
    const msg = parse(plaintext);
    if (!msg) return false;
    const own = await this.d.ownIdentityStore.get();
    // Only our own devices, over a direct Signal session; anything else is dropped (but consumed).
    if (!own || ctx.channel !== "direct" || ctx.senderUserId !== own.userId || ctx.senderDeviceId === own.deviceId) return true;
    try {
      if (msg.t === USK_REQUEST_TYPE) await this.answerRequest(own, ctx.senderDeviceId);
      else await this.acceptShare(own, ctx.senderDeviceId, msg.uskSeedBase64);
    } catch {
      // Unverifiable chain / transient errors: the requester asks again later.
    }
    return true;
  }

  private async answerRequest(own: NonNullable<Awaited<ReturnType<IOwnIdentityStore["get"]>>>, requesterDeviceId: string) {
    if (own.uskPrivateWrapped.length === 0) return;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now });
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
  }

  private async acceptShare(
    own: NonNullable<Awaited<ReturnType<IOwnIdentityStore["get"]>>>,
    senderDeviceId: string,
    seedB64: string | undefined,
  ) {
    if (own.uskPrivateWrapped.length > 0 || !seedB64) return;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now });
    if (!state.active.some((x) => x.deviceId === senderDeviceId)) return;
    const seed = base64ToBytes(seedB64);
    try {
      if (!bytesEqual(ed25519PublicFromSeed(seed), state.list.uskPublic)) return;
      const wrapped = await this.d.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, seed, USK_PRIVATE_AAD);
      await this.d.ownIdentityStore.save({ ...own, uskPublic: state.list.uskPublic, uskPrivateWrapped: wrapped });
    } finally {
      zeroize(seed);
    }
    this.d.onUskReceived?.();
  }

  /**
   * Linked device: once ACTIVE and still without the USK, ask every other active own device.
   * Returns how many devices were asked (0 = nothing to do yet).
   */
  async requestUskIfMissing(): Promise<number> {
    const own = await this.d.ownIdentityStore.get();
    if (!own || own.uskPrivateWrapped.length > 0) return 0;
    const { state } = await verifiedOwnChain({ accountsApi: this.d.accountsApi, own, now: this.d.now }, { requireActive: false });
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
