import type { AccountsApi } from "@/lib/api/accounts-api";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { USK_PRIVATE_AAD, revealUskSeed } from "../account-setup";
import { bytesEqual, zeroize } from "../bytes";
import { mikRevokeDevice, mikRotateUsk } from "../device-list";
import type { IDeviceListStore } from "../device-list-store";
import { IDENTITY_WRAP_ALIAS } from "../hardware-keys";
import { withMik } from "../mik";
import type { IOwnIdentityStore, OwnIdentity } from "../own-identity-store";
import type { DeviceList, SignedDeviceList } from "../types";
import { generateUsk, holdsCurrentUsk } from "../usk";
import { verifiedOwnChain } from "./approver";
import {
  DeviceLinkError,
  type ApproverDeps,
  type PendingUskReconcileResult,
  type UskRotatedEvent,
} from "./types";

/**
 * Counts active MIK USK-rotation submissions so a concurrent `DeviceLinkService.refresh()`
 * cannot discard a freshly staged `pendingUsk` before the in-flight HTTP request finishes.
 */
let inFlightUskSubmits = 0;

/**
 * True when `err` is an explicit HTTP 4xx server rejection (excluding 408 Request Timeout),
 * meaning the server definitely did not commit the submitted device list.
 */
function isDefiniteClientRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

/**
 * P2-09: shared write-ahead staging + submit + commit flow for MIK-signed USK rotations.
 * Stages the hardware-wrapped new USK in `pending_usk` BEFORE submitting so a crash or dropped
 * response after server accept is recovered automatically on the next verified sync.
 */
async function stageSubmitAndCommitUskRotation(d: {
  own: OwnIdentity;
  hadCurrent: boolean;
  newUskPublic: Uint8Array;
  wrapped: Uint8Array;
  next: { wire: Uint8Array; signed: SignedDeviceList };
  submit: Pick<AccountsApi, "submitDeviceList">;
  ownIdentityStore: IOwnIdentityStore;
  deviceListStore?: IDeviceListStore;
  now?: () => number;
  onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
}) {
  let res;
  inFlightUskSubmits += 1;
  try {
    await d.ownIdentityStore.savePendingUsk({
      uskPublic: d.newUskPublic,
      uskPrivateWrapped: d.wrapped,
      listVersion: d.next.signed.list.version,
    });
    try {
      res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(d.next.wire) });
    } catch (err) {
      if (isDefiniteClientRejection(err)) {
        await d.ownIdentityStore.clearPendingUsk().catch(() => undefined);
      }
      throw err;
    }
    await d.ownIdentityStore.save({ ...d.own, uskPublic: d.newUskPublic, uskPrivateWrapped: d.wrapped });
    await d.ownIdentityStore.clearPendingUsk();
  } finally {
    inFlightUskSubmits -= 1;
  }
  await d.deviceListStore?.save(d.own.userId, d.next.signed, (d.now ?? Date.now)());
  try {
    await d.onUskRotated?.({
      oldUskPublic: d.hadCurrent ? d.own.uskPublic : null,
      newUskPublic: d.newUskPublic,
      listVersion: d.next.signed.list.version,
    });
  } catch {
    // best effort: other devices also ask for the new USK themselves
  }
  return res;
}

/**
 * P2-09: reconcile a write-ahead staged pending USK against a freshly verified own device list.
 * - Matches `latestList.uskPublic`: promotes into `own_identity`, clears the pending slot, and
 *   runs best-effort `onUskRotated` so contact cross-signatures re-sign and other devices sync.
 * - Does not match: discards the obsolete pending slot without touching the active USK.
 */
export async function reconcilePendingUsk(d: {
  ownIdentityStore: IOwnIdentityStore;
  own: OwnIdentity;
  latestList: DeviceList;
  onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
}): Promise<PendingUskReconcileResult> {
  if (inFlightUskSubmits > 0) return { outcome: "deferred" };
  const pending = await d.ownIdentityStore.getPendingUsk();
  if (!pending) return { outcome: "none" };
  const own = (await d.ownIdentityStore.get()) ?? d.own;
  if (bytesEqual(d.latestList.uskPublic, pending.uskPublic)) {
    if (holdsCurrentUsk(own, d.latestList)) {
      await d.ownIdentityStore.clearPendingUsk();
      return { outcome: "already-current" };
    }
    const updated: OwnIdentity = {
      ...own,
      uskPublic: pending.uskPublic,
      uskPrivateWrapped: pending.uskPrivateWrapped,
    };
    await d.ownIdentityStore.save(updated);
    await d.ownIdentityStore.clearPendingUsk();
    const event: UskRotatedEvent = {
      oldUskPublic: own.uskPrivateWrapped.length > 0 ? own.uskPublic : null,
      newUskPublic: pending.uskPublic,
      listVersion: d.latestList.version,
    };
    try {
      await d.onUskRotated?.(event);
    } catch {
      // best effort: other devices also ask for the new USK themselves
    }
    return { outcome: "promoted", own: updated, event };
  }
  await d.ownIdentityStore.clearPendingUsk();
  return { outcome: "discarded" };
}

/**
 * Remove any other own device (ACTIVE or PENDING) with the 24-word recovery code (MIK).
 *
 * Phase 2 round 8: the removal also replaces the USK in the same list version — a new key pair,
 * certified by the MIK, with every remaining device name re-sealed under it — so the removed
 * device's copy of the USK no longer signs anything we trust and cannot read the new names.
 * Order (P2-09): wrap the new seed, stage it in `pending_usk` without touching the active USK,
 * submit, then promote into `own_identity` and clear `pending_usk`. `onUskRotated` then
 * re-signs contact cross-signatures and pushes the new USK to our other devices; it never blocks
 * or undoes the removal (offline devices catch up when they come online).
 */
export async function revokeDeviceWithMik(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "deviceListStore" | "now" | "hardwareKeys"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
    ownIdentityStore: IOwnIdentityStore;
    onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
  },
  deviceId: string,
  recovery: { entropy: Uint8Array; passphrase?: string },
) {
  const own = (await d.ownIdentityStore.get()) ?? d.own;
  const { chain, state } = await verifiedOwnChain({ ...d, own }, { requireActive: false });
  const id = deviceId.toLowerCase();
  if (id === own.deviceId) throw new DeviceLinkError("NOT_IN_LIST", "Use Log out to remove this phone.");
  if (!state.devices.some((x) => x.deviceId === id)) throw new DeviceLinkError("NOT_IN_LIST", "That device is not in your list.");
  const prev = chain[chain.length - 1]!;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const hadCurrent = holdsCurrentUsk(own, prev.list);
  const oldSeed = hadCurrent ? await revealUskSeed(d.hardwareKeys, own) : null;
  const newUsk = generateUsk();
  try {
    const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) =>
      mikRevokeDevice({ mik, prev, deviceId: id, issuedAt, rotateUsk: { newUsk, oldSeed } }),
    );
    const wrapped = await d.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, newUsk.seed, USK_PRIVATE_AAD);
    return await stageSubmitAndCommitUskRotation({
      own,
      hadCurrent,
      newUskPublic: newUsk.publicKey,
      wrapped,
      next,
      submit: d.submit,
      ownIdentityStore: d.ownIdentityStore,
      deviceListStore: d.deviceListStore,
      now: d.now,
      onUskRotated: d.onUskRotated,
    });
  } finally {
    if (oldSeed) zeroize(oldSeed);
    zeroize(newUsk.seed);
  }
}

/**
 * Standalone USK rotation with the 24-word recovery code (P2-06): keeps every device and the
 * approval policy unchanged, certifies a new USK with the MIK, and re-seals every device name
 * under it (or clears unreadable names when this device does not hold the current USK).
 * Order mirrors `revokeDeviceWithMik` (P2-09): wrap, stage in `pending_usk`, submit, promote
 * into `own_identity` and clear `pending_usk`, then best-effort `onUskRotated`.
 */
export async function rotateUskWithRecoveryCode(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "deviceListStore" | "now" | "hardwareKeys"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
    ownIdentityStore: IOwnIdentityStore;
    onUskRotated?: (e: UskRotatedEvent) => Promise<unknown>;
  },
  recovery: { entropy: Uint8Array; passphrase?: string },
) {
  const own = (await d.ownIdentityStore.get()) ?? d.own;
  const { chain } = await verifiedOwnChain({ ...d, own }, { requireActive: false });
  const prev = chain[chain.length - 1]!;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const hadCurrent = holdsCurrentUsk(own, prev.list);
  const oldSeed = hadCurrent ? await revealUskSeed(d.hardwareKeys, own) : null;
  const newUsk = generateUsk();
  try {
    const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) =>
      mikRotateUsk({ mik, prev, issuedAt, rotateUsk: { newUsk, oldSeed } }),
    );
    const wrapped = await d.hardwareKeys.wrap(IDENTITY_WRAP_ALIAS, newUsk.seed, USK_PRIVATE_AAD);
    return await stageSubmitAndCommitUskRotation({
      own,
      hadCurrent,
      newUskPublic: newUsk.publicKey,
      wrapped,
      next,
      submit: d.submit,
      ownIdentityStore: d.ownIdentityStore,
      deviceListStore: d.deviceListStore,
      now: d.now,
      onUskRotated: d.onUskRotated,
    });
  } finally {
    if (oldSeed) zeroize(oldSeed);
    zeroize(newUsk.seed);
  }
}
