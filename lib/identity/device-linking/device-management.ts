import { randomBytes } from "@noble/hashes/utils";
import type { AccountsApi } from "@/lib/api/accounts-api";
import { base64ToBytes, bytesToBase64, bytesToBase64Url } from "@/lib/crypto/encoding";
import { revealUskSeed } from "../account-setup";
import { bytesEqual, compareBytes, uuidToBytes, zeroize } from "../bytes";
import { decodeDeviceList, decodeSignedDeviceList, encodeSignedDeviceList } from "../codec";
import {
  accountKeysOf,
  assertValidPolicy,
  buildDeviceList,
  buildRemovalDraft,
  dskRenameDevice,
  dskStrengthenPolicy,
  endorserOf,
  mikSetPolicy,
  removalByDevicesBlocker,
  removalByDevicesEligibility,
  sealDeviceName,
  signListWithDsk,
} from "../device-list";
import type { IDeviceListStore } from "../device-list-store";
import { listHash, listSigMessage } from "../hash";
import { withMik } from "../mik";
import type { IOwnIdentityStore } from "../own-identity-store";
import { verifyP256 } from "../signatures";
import { classifyPolicyChange, samePolicy } from "../transition";
import type { DeviceList, DevicePolicy } from "../types";
import { holdsCurrentUsk } from "../usk";
import { verifiedOwnChain } from "./approver";
import {
  DeviceLinkError,
  encodeEntryKey,
  type ApproverDeps,
  type PolicyDeps,
  type RemovalCosignCheck,
  type RemovalCosignRequest,
  type RemovalDeps,
} from "./types";

/**
 * P2-08: rename any listed device (active or pending) by publishing a DSK-signed device-list
 * version with an updated `encName` sealed under the account's current USK. Refuses if this
 * phone's USK is stale or missing so a name is never sealed under an old key.
 */
export async function renameDevice(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "deviceListStore" | "now"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
    ownIdentityStore?: IOwnIdentityStore;
  },
  targetDeviceId: string,
  newName: string,
) {
  const trimmed = newName.trim();
  if (!trimmed) throw new DeviceLinkError("INVALID_NAME", "Enter a device name.");
  const own = (await d.ownIdentityStore?.get()) ?? d.own;
  const { chain, state } = await verifiedOwnChain({ ...d, own });
  const id = targetDeviceId.toLowerCase();
  if (!state.devices.some((x) => x.deviceId === id)) {
    throw new DeviceLinkError("NOT_IN_LIST", "That device is not in your list.");
  }
  const prev = chain[chain.length - 1]!;
  if (!holdsCurrentUsk(own, prev.list)) {
    throw new DeviceLinkError("STALE_USK", "This phone does not hold your account's current key yet. Wait for it to sync before renaming devices.");
  }
  const uskSeed = await revealUskSeed(d.hardwareKeys, own);
  try {
    const encName = sealDeviceName(uskSeed, id, trimmed);
    const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
    const next = await dskRenameDevice({
      hardwareKeys: d.hardwareKeys,
      prev,
      signerDeviceId: own.deviceId,
      targetDeviceId: id,
      encName,
      issuedAt,
      alias: own.dskAlias,
    });
    const res = await d.submit.submitDeviceList(own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
    await d.deviceListStore?.save(own.userId, next.signed, (d.now ?? Date.now)());
    return res;
  } finally {
    zeroize(uskSeed);
  }
}

/** Veto a PENDING device with this device's DSK (any active own device may). */
export async function vetoDevice(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "hardwareKeys" | "deviceListStore" | "now"> & {
    submit: Pick<AccountsApi, "submitDeviceList">;
  },
  deviceId: string,
) {
  const { chain, state } = await verifiedOwnChain(d);
  const target = state.devices.find((x) => x.deviceId === deviceId);
  if (!target || target.effectiveState !== "PENDING") throw new DeviceLinkError("NOT_IN_LIST", "Only a device that is still pending can be vetoed.");
  const prev = chain[chain.length - 1]!;
  const next = await signListWithDsk(
    d.hardwareKeys,
    d.own.deviceId,
    buildDeviceList({
      prev,
      account: accountKeysOf(prev.list),
      devices: prev.list.devices.filter((x) => x.deviceId !== deviceId),
      removed: [{ deviceId, reason: "VETO" }],
      issuedAt: (d.now ?? Date.now)(),
    }),
    d.own.dskAlias,
  );
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
  await d.deviceListStore?.save(d.own.userId, next.signed, (d.now ?? Date.now)());
  return res;
}

// ---------- round 9: approval policy ----------

/** Make the account stricter (longer wait, two devices to add, no removal by devices) with this one device. */
export async function strengthenPolicyWithDsk(d: PolicyDeps, policy: DevicePolicy) {
  const { chain } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const next = await dskStrengthenPolicy({ hardwareKeys: d.hardwareKeys, prev, deviceId: d.own.deviceId, policy, issuedAt: (d.now ?? Date.now)(), alias: d.own.dskAlias });
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
  await d.deviceListStore?.save(d.own.userId, next.signed, (d.now ?? Date.now)());
  return res;
}

/** Any policy change — the only way to make the account less strict — signed with the recovery code. */
export async function changePolicyWithMik(d: PolicyDeps, policy: DevicePolicy, recovery: { entropy: Uint8Array; passphrase?: string }) {
  const { chain } = await verifiedOwnChain(d, { requireActive: false });
  const prev = chain[chain.length - 1]!;
  const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) => mikSetPolicy({ mik, prev, policy, issuedAt: (d.now ?? Date.now)() }));
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
  await d.deviceListStore?.save(d.own.userId, next.signed, (d.now ?? Date.now)());
  return res;
}

/** True when `to` can be applied by one device (it only makes the account stricter). */
export function policyNeedsRecoveryCode(from: DevicePolicy, to: DevicePolicy): boolean {
  assertValidPolicy(to);
  return classifyPolicyChange(from, to).weakens;
}

// ---------- round 9: removing a device with two other devices ----------

/**
 * Step 1 (first device): the account's policy must allow removal by devices; the target must be
 * another ACTIVE device that endorsed nobody still listed; at least one more active device must be
 * able to co-sign. Returns the request for the co-signing candidates (every other active device).
 */
export async function startRemovalCosign(d: RemovalDeps, deviceId: string): Promise<{ request: RemovalCosignRequest; candidates: string[] }> {
  const { chain, state } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const id = deviceId.toLowerCase();
  if (prev.list.policy.removeByDevices !== "cosign") throw new DeviceLinkError("POLICY_REFUSES", "Removing a device with two other devices is turned off for this account.");
  if (id === d.own.deviceId) throw new DeviceLinkError("NOT_IN_LIST", "Use Log out to remove this phone.");
  const check = removalByDevicesEligibility({
    policy: prev.list.policy,
    devices: state.devices.map((x) => ({ deviceId: x.deviceId, state: x.effectiveState, endorserDeviceId: endorserOf(x) })),
    ownDeviceId: d.own.deviceId,
    targetDeviceId: id,
  });
  if (!check.ok) {
    switch (check.reason) {
      case "NOT_ACTIVE":
        throw new DeviceLinkError("NOT_ACTIVE", "A device that is still waiting can be cancelled by any one of your devices.");
      case "ENDORSED_OTHERS":
        throw new DeviceLinkError("POLICY_REFUSES", "This device approved another device that is still in your list. Remove that one first, or use your recovery code.");
      case "NEED_THIRD_DEVICE":
        throw new DeviceLinkError("NOT_ACTIVE", "You need a third active device to remove this one without the recovery code.");
      default:
        throw new DeviceLinkError("NOT_IN_LIST", "That device is not in your list.");
    }
  }
  const candidates = check.cosigners;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const draft = buildRemovalDraft(prev, id, issuedAt);
  const sig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(draft.body));
  return {
    request: {
      requestId: bytesToBase64Url(randomBytes(12)),
      targetDeviceId: id,
      firstDeviceId: d.own.deviceId,
      draftBodyBase64: bytesToBase64(draft.body),
      firstSignatureBase64: bytesToBase64(sig),
    },
    candidates,
  };
}

/**
 * Step 2 (second device): trust nothing in the request. It must extend OUR verified latest list,
 * remove exactly the named active device (REVOKE) and change nothing else (same policy, same USK,
 * every other entry byte for byte), the first signer must be another active device, and its
 * signature must verify.
 */
export async function checkRemovalCosign(d: RemovalDeps, request: RemovalCosignRequest): Promise<RemovalCosignCheck> {
  const { chain, state } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const fail = (why: string) => new DeviceLinkError("BAD_DRAFT", why);
  if (prev.list.policy.removeByDevices !== "cosign") throw new DeviceLinkError("POLICY_REFUSES", "Removing a device with two other devices is turned off for this account.");
  const body = base64ToBytes(request.draftBodyBase64);
  let list: DeviceList;
  try {
    list = decodeDeviceList(body);
  } catch {
    throw fail("The request is malformed.");
  }
  if (list.accountId !== prev.list.accountId || list.version !== prev.list.version + 1 || !bytesEqual(list.prevHash, listHash(prev.body)))
    throw fail("The request does not extend your current device list.");
  const target = request.targetDeviceId.toLowerCase();
  const first = request.firstDeviceId.toLowerCase();
  const tEntry = state.devices.find((x) => x.deviceId === target);
  if (!tEntry || tEntry.effectiveState !== "ACTIVE") throw fail("The device to remove is not an active device of yours.");
  if (target === d.own.deviceId || target === first) throw fail("A device cannot take part in its own removal.");
  if (list.removed.length !== 1 || list.removed[0]!.deviceId !== target || list.removed[0]!.reason !== "REVOKE") throw fail("The request removes something else.");
  if (!samePolicy(list.policy, prev.list.policy) || !bytesEqual(list.uskPublic, prev.list.uskPublic) || !bytesEqual(list.uskCertSig, prev.list.uskCertSig))
    throw fail("The request changes more than one device.");
  const keep = prev.list.devices.filter((x) => x.deviceId !== target);
  if (list.devices.length !== keep.length) throw fail("The request changes other devices.");
  for (const p of keep) {
    const same = list.devices.find((x) => x.deviceId === p.deviceId);
    const certSame = same && same.dskCert.kind === p.dskCert.kind && bytesEqual(same.dskCert.sig, p.dskCert.sig) &&
      (p.dskCert.kind === "MIK" || (same.dskCert.kind === "ENDORSED" && same.dskCert.endorserDeviceId === p.dskCert.endorserDeviceId));
    if (!same || !certSame || !bytesEqual(encodeEntryKey(same), encodeEntryKey(p)) || same.addedInVersion !== p.addedInVersion)
      throw fail("The request changes other devices.");
  }
  if (removalByDevicesBlocker(prev.list, target) !== null) throw fail("That device approved another device that is still listed.");
  const firstEntry = state.active.find((x) => x.deviceId === first);
  if (!firstEntry || first === d.own.deviceId) throw fail("The first approval is not from another active device.");
  if (!verifyP256(firstEntry.dskPublic, listSigMessage(body), base64ToBytes(request.firstSignatureBase64)))
    throw fail("The first approval's signature is invalid.");
  return { request, targetDeviceId: target, firstDeviceId: first, draft: list, prev };
}

/** Step 3 (second device): co-sign a checked request and submit the two-device list. */
export async function cosignRemoval(
  d: RemovalDeps & { submit: Pick<AccountsApi, "submitDeviceList">; deviceListStore?: IDeviceListStore },
  check: RemovalCosignCheck,
) {
  const body = base64ToBytes(check.request.draftBodyBase64);
  const mySig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(body));
  const firstSig = base64ToBytes(check.request.firstSignatureBase64);
  const [a, b] = [check.firstDeviceId, d.own.deviceId].sort((x, y) => compareBytes(uuidToBytes(x), uuidToBytes(y)));
  const sigs = a === d.own.deviceId ? [mySig, firstSig] : [firstSig, mySig];
  const wire = encodeSignedDeviceList(body, { kind: "DSK2", deviceIdA: a!, deviceIdB: b! }, sigs);
  const res = await d.submit.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(wire) });
  await d.deviceListStore?.save(d.own.userId, decodeSignedDeviceList(wire), (d.now ?? Date.now)());
  return res;
}
