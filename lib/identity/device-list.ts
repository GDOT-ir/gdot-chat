/**
 * Signed device list — build, sign, verify and derive the effective state (Phase 1 plan step 7).
 *
 * Building blocks used by registration (v1, MIK-signed), "set this phone up again" / recovery
 * (MIK instant add) and later QR linking (DSK-endorsed PENDING add, step 8). Verification is the
 * full transition chain (`validateChain`) plus an optional pinned MIK; the effective state applies
 * time-based activation with an injected clock so tests never depend on the wall clock.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { randomBytes } from "@noble/hashes/utils";

import { bytesEqual, concatBytes, utf8, uuidToBytes } from "./bytes";
import { encodeDeviceList, encodeSignedDeviceList, decodeSignedDeviceList } from "./codec";
import { DSK_ALIAS, type HardwareKeys } from "./hardware-keys";
import { dskCertMessage, dskEndorseMessage, listHash, listSigMessage, type DskCertFields } from "./hash";
import type { Mik } from "./mik";
import { certifyUsk, type Usk } from "./usk";
import { isActiveAt } from "./signatures";
import { PENDING_WINDOW_MS, classifyPolicyChange, validateChain, type TransitionErrorCode } from "./transition";
import { DEFAULT_POLICY, MAX_PENDING_WINDOW_HOURS, MIN_PENDING_WINDOW_HOURS, type DeviceEntry, type DeviceList, type DevicePolicy, type HwLevel, type ListSigner, type RemovalReason, type RemovedEntry, type SignedDeviceList } from "./types";

/** The public parts of a device that go into its list entry. */
export type DeviceKeys = {
  deviceId: string;
  /** libsignal identity public key (33 bytes). */
  identityKey: Uint8Array;
  /** DSK public key (65 bytes, P-256 uncompressed). */
  dskPublic: Uint8Array;
  hwLevel: HwLevel;
};

/** Account-level keys every version repeats. */
export type AccountKeys = {
  accountId: string;
  mikPublic: Uint8Array;
  uskPublic: Uint8Array;
  uskCertSig: Uint8Array;
};

export function certFields(accountId: string, d: DeviceKeys): DskCertFields {
  return { accountId, deviceId: d.deviceId, dskPublic: d.dskPublic, identityKey: d.identityKey, hwLevel: d.hwLevel };
}

// ---------- device names (encrypted to the account's own devices) ----------

const DEVICE_NAME_INFO = utf8("gdot/devname/v1");
const MAX_NAME_BYTES = 200;

function nameKey(uskSeed: Uint8Array): Uint8Array {
  return hkdf(sha256, uskSeed, new Uint8Array(0), DEVICE_NAME_INFO, 32);
}

/** AES-256-GCM(HKDF(USK seed)) — only devices holding the USK can read device names. */
export function sealDeviceName(uskSeed: Uint8Array, deviceId: string, name: string): Uint8Array {
  let bytes = utf8(name.trim());
  if (bytes.length > MAX_NAME_BYTES) bytes = bytes.slice(0, MAX_NAME_BYTES);
  const nonce = randomBytes(12);
  return concatBytes(nonce, gcm(nameKey(uskSeed), nonce, uuidToBytes(deviceId)).encrypt(bytes));
}

export function openDeviceName(uskSeed: Uint8Array, deviceId: string, encName: Uint8Array): string | null {
  if (encName.length < 12 + 16) return null;
  try {
    const plain = gcm(nameKey(uskSeed), encName.slice(0, 12), uuidToBytes(deviceId)).decrypt(encName.slice(12));
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    return null;
  }
}

// ---------- entries ----------

/** MIK-certified, instantly ACTIVE entry (registration, recovery, "set this phone up again"). */
export function mikCertifiedEntry(mik: Mik, accountId: string, d: DeviceKeys, addedInVersion: number, encName: Uint8Array): DeviceEntry {
  return {
    deviceId: d.deviceId,
    identityKey: d.identityKey,
    dskPublic: d.dskPublic,
    dskCert: { kind: "MIK", sig: mik.sign(dskCertMessage(certFields(accountId, d))) },
    hwLevel: d.hwLevel,
    state: "ACTIVE",
    addedInVersion,
    activatesAt: null,
    encName,
  };
}

/** Entry endorsed by an active device's hardware DSK → PENDING for exactly the account's window (48 h by default; round 9: the policy's), QR link step 8. */
export async function endorsedPendingEntry(opts: {
  hardwareKeys: HardwareKeys;
  endorserDeviceId: string;
  accountId: string;
  device: DeviceKeys;
  addedInVersion: number;
  issuedAt: number;
  encName: Uint8Array;
  endorserAlias?: string;
  /** Round 9: the previous list's pending window in ms (default 48 h). */
  windowMs?: number;
}): Promise<DeviceEntry> {
  const sig = await opts.hardwareKeys.sign(
    opts.endorserAlias ?? DSK_ALIAS,
    dskEndorseMessage({ ...certFields(opts.accountId, opts.device), endorserDeviceId: opts.endorserDeviceId }),
  );
  return {
    deviceId: opts.device.deviceId,
    identityKey: opts.device.identityKey,
    dskPublic: opts.device.dskPublic,
    dskCert: { kind: "ENDORSED", endorserDeviceId: opts.endorserDeviceId, sig },
    hwLevel: opts.device.hwLevel,
    state: "PENDING",
    addedInVersion: opts.addedInVersion,
    activatesAt: opts.issuedAt + (opts.windowMs ?? PENDING_WINDOW_MS),
    encName: opts.encName,
  };
}

// ---------- lists ----------

/** Body of the next version (or v1 when `prev` is null). `removed` names only devices leaving now. */
export function buildDeviceList(opts: {
  prev: SignedDeviceList | null;
  account: AccountKeys;
  devices: DeviceEntry[];
  removed?: RemovedEntry[];
  issuedAt: number;
  /** Round 9: defaults to the previous version's policy (DEFAULT_POLICY for v1). */
  policy?: DevicePolicy;
}): { list: DeviceList; body: Uint8Array } {
  const prev = opts.prev;
  const issuedAt = prev ? Math.max(opts.issuedAt, prev.list.issuedAt + 1) : opts.issuedAt;
  const list: DeviceList = {
    accountId: opts.account.accountId,
    version: prev ? prev.list.version + 1 : 1,
    prevHash: prev ? listHash(prev.body) : new Uint8Array(32),
    issuedAt,
    mikPublic: opts.account.mikPublic,
    uskPublic: opts.account.uskPublic,
    uskCertSig: opts.account.uskCertSig,
    policy: { ...(opts.policy ?? prev?.list.policy ?? DEFAULT_POLICY) },
    devices: opts.devices,
    removed: opts.removed ?? [],
  };
  return { list, body: encodeDeviceList(list) };
}

export function accountKeysOf(list: DeviceList): AccountKeys {
  return { accountId: list.accountId, mikPublic: list.mikPublic, uskPublic: list.uskPublic, uskCertSig: list.uskCertSig };
}

function signed(body: Uint8Array, list: DeviceList, signer: ListSigner, sigs: Uint8Array[]) {
  const s: SignedDeviceList = { body, list, signer, sigs };
  return { signed: s, wire: encodeSignedDeviceList(body, signer, sigs) };
}

export function signListWithMik(mik: Mik, b: { list: DeviceList; body: Uint8Array }) {
  return signed(b.body, b.list, { kind: "MIK" }, [mik.sign(listSigMessage(b.body))]);
}

export async function signListWithDsk(hw: HardwareKeys, deviceId: string, b: { list: DeviceList; body: Uint8Array }, alias = DSK_ALIAS) {
  return signed(b.body, b.list, { kind: "DSK", deviceId }, [await hw.sign(alias, listSigMessage(b.body))]);
}

/** Registration: v1 with `device` as the only (MIK-certified, ACTIVE) device. */
export function genesisDeviceList(opts: { mik: Mik; account: AccountKeys; device: DeviceKeys; encName: Uint8Array; issuedAt: number }) {
  const entry = mikCertifiedEntry(opts.mik, opts.account.accountId, opts.device, 1, opts.encName);
  return signListWithMik(opts.mik, buildDeviceList({ prev: null, account: opts.account, devices: [entry], issuedAt: opts.issuedAt }));
}

/** MIK instant add of `device` on top of `prev` (recovery / "set this phone up again"). */
export function mikAddDevice(opts: { mik: Mik; prev: SignedDeviceList; device: DeviceKeys; encName: Uint8Array; issuedAt: number }) {
  if (!bytesEqual(opts.mik.publicKey, opts.prev.list.mikPublic)) throw new Error("recovery code does not belong to this account");
  const entry = mikCertifiedEntry(opts.mik, opts.prev.list.accountId, opts.device, opts.prev.list.version + 1, opts.encName);
  return signListWithMik(
    opts.mik,
    buildDeviceList({ prev: opts.prev, account: accountKeysOf(opts.prev.list), devices: [...opts.prev.list.devices, entry], issuedAt: opts.issuedAt }),
  );
}

// ---------- round 9: approval policy ----------

export class PolicyError extends Error {
  constructor(
    readonly code: "BAD_POLICY" | "UNCHANGED" | "NEEDS_RECOVERY_CODE",
    message: string,
  ) {
    super(message);
    this.name = "PolicyError";
  }
}

export function assertValidPolicy(p: DevicePolicy): void {
  if (!Number.isInteger(p.pendingWindowHours) || p.pendingWindowHours < MIN_PENDING_WINDOW_HOURS || p.pendingWindowHours > MAX_PENDING_WINDOW_HOURS)
    throw new PolicyError("BAD_POLICY", `The waiting time must be between ${MIN_PENDING_WINDOW_HOURS} and ${MAX_PENDING_WINDOW_HOURS} hours.`);
  if (p.addMode !== "pending" && p.addMode !== "cosign") throw new PolicyError("BAD_POLICY", "Unknown add mode.");
  if (p.removeByDevices !== "off" && p.removeByDevices !== "cosign") throw new PolicyError("BAD_POLICY", "Unknown removal mode.");
}

/** The next list with `policy` replacing the old one (devices unchanged). */
function policyList(prev: SignedDeviceList, policy: DevicePolicy, issuedAt: number) {
  assertValidPolicy(policy);
  if (!classifyPolicyChange(prev.list.policy, policy).changed) throw new PolicyError("UNCHANGED", "That is already your policy.");
  return buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: prev.list.devices, issuedAt, policy });
}

/** Any policy change, signed with the recovery code (the only way to make the account weaker). */
export function mikSetPolicy(opts: { mik: Mik; prev: SignedDeviceList; policy: DevicePolicy; issuedAt: number }) {
  if (!bytesEqual(opts.mik.publicKey, opts.prev.list.mikPublic)) throw new Error("recovery code does not belong to this account");
  return signListWithMik(opts.mik, policyList(opts.prev, opts.policy, opts.issuedAt));
}

/** A change that only makes the account stricter, signed by this one active device. */
export async function dskStrengthenPolicy(opts: { hardwareKeys: HardwareKeys; prev: SignedDeviceList; deviceId: string; policy: DevicePolicy; issuedAt: number; alias?: string }) {
  const c = classifyPolicyChange(opts.prev.list.policy, opts.policy);
  if (c.weakens) throw new PolicyError("NEEDS_RECOVERY_CODE", "Making your account less strict needs your recovery code.");
  return signListWithDsk(opts.hardwareKeys, opts.deviceId, policyList(opts.prev, opts.policy, opts.issuedAt), opts.alias);
}

/** Why a device cannot be removed by two other devices (null = it can). */
export function removalByDevicesBlocker(list: DeviceList, deviceId: string): "NOT_IN_LIST" | "ENDORSED_OTHERS" | null {
  const target = list.devices.find((d) => d.deviceId === deviceId);
  if (!target) return "NOT_IN_LIST";
  if (list.devices.some((d) => d.deviceId !== deviceId && d.dskCert.kind === "ENDORSED" && d.dskCert.endorserDeviceId === deviceId)) return "ENDORSED_OTHERS";
  return null;
}

/** P2-12: why two-device removal cannot be started from this device (null reason = it can). */
export type RemovalByDevicesReason = "POLICY_OFF" | "SELF" | "NOT_IN_LIST" | "NOT_ACTIVE" | "ENDORSED_OTHERS" | "NEED_THIRD_DEVICE";

/** Minimal device shape shared by the verified list state and the Devices screen view. */
export type RemovalEligibilityDevice = { deviceId: string; state: "ACTIVE" | "PENDING"; endorserDeviceId?: string | null };

export type RemovalByDevicesEligibility = { ok: true; cosigners: string[] } | { ok: false; reason: RemovalByDevicesReason };

/**
 * P2-12 (pure): can this device start a two-device removal of target? Mirrors the validator: the
 * policy must be "cosign", the target must be another ACTIVE device, it must not have endorsed a
 * device that is still listed (ENDORSED_OTHERS), and at least one more active device besides this
 * one and the target must be able to co-sign (a device never co-signs its own removal).
 * Used by startRemovalCosign and the Devices screen so the two never drift.
 */
export function removalByDevicesEligibility(opts: {
  policy: Pick<DevicePolicy, "removeByDevices">;
  devices: readonly RemovalEligibilityDevice[];
  ownDeviceId: string;
  targetDeviceId: string;
}): RemovalByDevicesEligibility {
  const own = opts.ownDeviceId.toLowerCase();
  const id = opts.targetDeviceId.toLowerCase();
  if (opts.policy.removeByDevices !== "cosign") return { ok: false, reason: "POLICY_OFF" };
  if (id === own) return { ok: false, reason: "SELF" };
  const target = opts.devices.find((d) => d.deviceId.toLowerCase() === id);
  if (!target) return { ok: false, reason: "NOT_IN_LIST" };
  if (target.state !== "ACTIVE") return { ok: false, reason: "NOT_ACTIVE" };
  if (opts.devices.some((d) => d.deviceId.toLowerCase() !== id && (d.endorserDeviceId ?? "").toLowerCase() === id)) return { ok: false, reason: "ENDORSED_OTHERS" };
  const cosigners = opts.devices.filter((d) => d.state === "ACTIVE" && d.deviceId.toLowerCase() !== own && d.deviceId.toLowerCase() !== id).map((d) => d.deviceId);
  if (cosigners.length === 0) return { ok: false, reason: "NEED_THIRD_DEVICE" };
  return { ok: true, cosigners };
}

/** Endorser of a list entry (null when MIK-certified). */
export function endorserOf(d: DeviceEntry): string | null {
  return d.dskCert.kind === "ENDORSED" ? d.dskCert.endorserDeviceId : null;
}

/** Unsigned next version that removes one device (REVOKE) and changes nothing else — the two-device removal draft. */
export function buildRemovalDraft(prev: SignedDeviceList, deviceId: string, issuedAt: number) {
  const target = prev.list.devices.find((d) => d.deviceId === deviceId);
  if (!target) throw new Error(`device ${deviceId} is not in the list`);
  return buildDeviceList({
    prev,
    account: accountKeysOf(prev.list),
    devices: prev.list.devices.filter((d) => d.deviceId !== deviceId),
    removed: [{ deviceId, reason: removalReasonAt(target, issuedAt) }],
    issuedAt,
  });
}

/** The removal reason the transition rules accept at `atMs`: VETO while pending, REVOKE once active. */
export function removalReasonAt(d: DeviceEntry, atMs: number): RemovalReason {
  return isActiveAt(d, atMs) ? "REVOKE" : "VETO";
}

/**
 * Remaining devices whose DSK was endorsed by a device that is leaving get a fresh MIK
 * certificate over the same keys (state, window, name unchanged) — the transition rules refuse
 * a list that leaves them hanging on a removed endorser.
 */
export function recertifyOrphans(mik: Mik, accountId: string, devices: DeviceEntry[], removedIds: ReadonlySet<string>): DeviceEntry[] {
  return devices.map((d) =>
    d.dskCert.kind === "ENDORSED" && removedIds.has(d.dskCert.endorserDeviceId)
      ? { ...d, dskCert: { kind: "MIK" as const, sig: mik.sign(dskCertMessage(certFields(accountId, d))) } }
      : d,
  );
}

/**
 * Phase 2 round 8: re-seal every device name under a new USK seed. Names the old seed cannot open
 * (or when this device has no current USK) are cleared rather than copied, so nothing stays
 * readable with the old seed.
 */
export function resealDeviceNames(devices: DeviceEntry[], oldSeed: Uint8Array | null, newSeed: Uint8Array): DeviceEntry[] {
  return devices.map((d) => {
    if (d.encName.length === 0) return d;
    const name = oldSeed ? openDeviceName(oldSeed, d.deviceId, d.encName) : null;
    return { ...d, encName: name !== null ? sealDeviceName(newSeed, d.deviceId, name) : new Uint8Array(0) };
  });
}

/** New USK for a removal: the fresh key pair and the seed the current names are sealed with (if known). */
export type UskRotation = { newUsk: Usk; oldSeed: Uint8Array | null };

/**
 * MIK removal of one or more devices (revoke with the recovery code, account recovery):
 * pending devices are vetoed, active ones revoked, devices they endorsed are re-certified by the
 * MIK. `add` may append new entries (recovery adds the new phone); `account` may rotate the USK.
 * `rotateUsk` (round 8): in the same version, a new MIK-certified USK and every remaining
 * device's name re-sealed under it.
 */
export function mikRemoveDevices(opts: {
  mik: Mik;
  prev: SignedDeviceList;
  deviceIds: readonly string[];
  issuedAt: number;
  add?: DeviceEntry[];
  account?: AccountKeys;
  rotateUsk?: UskRotation;
}) {
  const p = opts.prev.list;
  if (!bytesEqual(opts.mik.publicKey, p.mikPublic)) throw new Error("recovery code does not belong to this account");
  const ids = new Set(opts.deviceIds);
  for (const id of ids) if (!p.devices.some((d) => d.deviceId === id)) throw new Error(`device ${id} is not in the list`);
  const t = Math.max(opts.issuedAt, p.issuedAt + 1);
  const removed: RemovedEntry[] = p.devices.filter((d) => ids.has(d.deviceId)).map((d) => ({ deviceId: d.deviceId, reason: removalReasonAt(d, t) }));
  let kept = recertifyOrphans(opts.mik, p.accountId, p.devices.filter((d) => !ids.has(d.deviceId)), ids);
  let account = opts.account ?? accountKeysOf(p);
  if (opts.rotateUsk) {
    const { newUsk, oldSeed } = opts.rotateUsk;
    kept = resealDeviceNames(kept, oldSeed, newUsk.seed);
    // (An explicit `account` still wins — only tests use that, to build refused transitions.)
    account = opts.account ?? { accountId: p.accountId, mikPublic: p.mikPublic, uskPublic: newUsk.publicKey, uskCertSig: certifyUsk(opts.mik, p.accountId, newUsk.publicKey) };
  }
  return signListWithMik(opts.mik, buildDeviceList({ prev: opts.prev, account, devices: [...kept, ...(opts.add ?? [])], removed, issuedAt: t }));
}

/** MIK revocation of a device (vetoes it while still pending; re-certifies what it endorsed; optionally replaces the USK). */
export function mikRevokeDevice(opts: { mik: Mik; prev: SignedDeviceList; deviceId: string; issuedAt: number; rotateUsk?: UskRotation }) {
  return mikRemoveDevices({ mik: opts.mik, prev: opts.prev, deviceIds: [opts.deviceId], issuedAt: opts.issuedAt, rotateUsk: opts.rotateUsk });
}

/**
 * Standalone MIK-signed USK rotation (P2-06): keeps every listed device (`removed = []`) and the
 * approval policy unchanged, certifies a new USK with the MIK, and re-seals every device name
 * under the new USK seed (or clears unreadable names when `oldSeed` is null).
 */
export function mikRotateUsk(opts: { mik: Mik; prev: SignedDeviceList; issuedAt: number; rotateUsk: UskRotation }) {
  const p = opts.prev.list;
  if (!bytesEqual(opts.mik.publicKey, p.mikPublic)) throw new Error("recovery code does not belong to this account");
  const { newUsk, oldSeed } = opts.rotateUsk;
  if (bytesEqual(newUsk.publicKey, p.uskPublic)) throw new Error("new USK must differ from the current USK");
  const t = Math.max(opts.issuedAt, p.issuedAt + 1);
  const devices = resealDeviceNames(p.devices, oldSeed, newUsk.seed);
  const account: AccountKeys = {
    accountId: p.accountId,
    mikPublic: p.mikPublic,
    uskPublic: newUsk.publicKey,
    uskCertSig: certifyUsk(opts.mik, p.accountId, newUsk.publicKey),
  };
  return signListWithMik(opts.mik, buildDeviceList({ prev: opts.prev, account, devices, removed: [], issuedAt: t }));
}

/**
 * MIK re-key of one device's Signal identity key (identity-key rotation): same DSK, level and
 * name, new identity key under a fresh MIK certificate.
 */
export function mikRekeyDevice(opts: { mik: Mik; prev: SignedDeviceList; deviceId: string; identityKey: Uint8Array; issuedAt: number }) {
  const p = opts.prev.list;
  if (!bytesEqual(opts.mik.publicKey, p.mikPublic)) throw new Error("recovery code does not belong to this account");
  if (!p.devices.some((d) => d.deviceId === opts.deviceId)) throw new Error(`device ${opts.deviceId} is not in the list`);
  const devices = p.devices.map((d) => {
    if (d.deviceId !== opts.deviceId) return d;
    const next = { ...d, identityKey: opts.identityKey };
    return { ...next, dskCert: { kind: "MIK" as const, sig: opts.mik.sign(dskCertMessage(certFields(p.accountId, next))) } };
  });
  return signListWithMik(opts.mik, buildDeviceList({ prev: opts.prev, account: accountKeysOf(p), devices, issuedAt: opts.issuedAt }));
}

/**
 * P2-08: rename a listed device (update its USK-sealed `encName` only), signed by this active
 * device's DSK — no recovery code needed.
 */
export async function dskRenameDevice(opts: {
  hardwareKeys: HardwareKeys;
  prev: SignedDeviceList;
  signerDeviceId: string;
  targetDeviceId: string;
  encName: Uint8Array;
  issuedAt: number;
  alias?: string;
}) {
  const p = opts.prev.list;
  const targetId = opts.targetDeviceId.toLowerCase();
  if (!p.devices.some((d) => d.deviceId === targetId)) {
    throw new Error(`device ${opts.targetDeviceId} is not in the list`);
  }
  const t = Math.max(opts.issuedAt, p.issuedAt + 1);
  const devices = p.devices.map((d) => (d.deviceId === targetId ? { ...d, encName: opts.encName } : d));
  return signListWithDsk(
    opts.hardwareKeys,
    opts.signerDeviceId,
    buildDeviceList({ prev: opts.prev, account: accountKeysOf(p), devices, removed: [], issuedAt: t }),
    opts.alias,
  );
}

/** A device's own signed removal (logout): DSK-signed list without this device. */
export async function dskRemoveSelf(opts: { hardwareKeys: HardwareKeys; prev: SignedDeviceList; deviceId: string; issuedAt: number; alias?: string }) {
  const p = opts.prev.list;
  return signListWithDsk(
    opts.hardwareKeys,
    opts.deviceId,
    buildDeviceList({
      prev: opts.prev,
      account: accountKeysOf(p),
      devices: p.devices.filter((d) => d.deviceId !== opts.deviceId),
      removed: [{ deviceId: opts.deviceId, reason: "REVOKE" }],
      issuedAt: opts.issuedAt,
    }),
    opts.alias,
  );
}

export function parseSignedDeviceList(wire: Uint8Array): SignedDeviceList {
  return decodeSignedDeviceList(wire);
}

// ---------- verification + effective state ----------

export type EffectiveDevice = DeviceEntry & {
  /** State after time-based activation at the injected `now`. */
  effectiveState: "ACTIVE" | "PENDING";
};

export type DeviceListState = {
  ok: true;
  list: DeviceList;
  version: number;
  devices: EffectiveDevice[];
  active: EffectiveDevice[];
  pending: EffectiveDevice[];
  /** Every device removed anywhere in the chain (veto or revoke), latest reason wins. */
  removed: RemovedEntry[];
  /** Earliest future activation, or null — when the caller should re-derive. */
  nextActivationAt: number | null;
};

export type DeviceListStateError = {
  ok: false;
  /** Index into the chain of the first bad version (-1 = pinned MIK mismatch / empty chain). */
  at: number;
  code: TransitionErrorCode | "EMPTY_CHAIN" | "PINNED_MIK_MISMATCH";
  detail: string;
};

/** Effective device states of one (already verified) list at time `nowMs`. */
export function effectiveDevices(list: DeviceList, nowMs: number): EffectiveDevice[] {
  return list.devices.map((d) => ({ ...d, effectiveState: isActiveAt(d, nowMs) ? "ACTIVE" : "PENDING" }));
}

/**
 * Verify a whole chain (v1 → latest) and derive what it means now. `now` is injected so
 * pending → active is testable without waiting 48 h. A pinned MIK (e.g. from the contact's
 * first-seen list or this phone's own identity) must match v1's MIK.
 */
export function deriveDeviceListState(
  chain: readonly SignedDeviceList[],
  opts: { now: () => number; pinnedMik?: Uint8Array | null },
): DeviceListState | DeviceListStateError {
  if (chain.length === 0) return { ok: false, at: -1, code: "EMPTY_CHAIN", detail: "no device list" };
  if (opts.pinnedMik && !bytesEqual(opts.pinnedMik, chain[0]!.list.mikPublic)) {
    return { ok: false, at: -1, code: "PINNED_MIK_MISMATCH", detail: "the account's MIK differs from the pinned one" };
  }
  const v = validateChain(chain);
  if (!v.ok) return v;
  const list = chain[chain.length - 1]!.list;
  const nowMs = opts.now();
  const devices = effectiveDevices(list, nowMs);
  const removedById = new Map<string, RemovedEntry>();
  for (const s of chain) for (const r of s.list.removed) removedById.set(r.deviceId, r);
  for (const d of list.devices) removedById.delete(d.deviceId);
  const future = devices
    .filter((d) => d.effectiveState === "PENDING" && d.activatesAt !== null)
    .map((d) => d.activatesAt as number);
  return {
    ok: true,
    list,
    version: list.version,
    devices,
    active: devices.filter((d) => d.effectiveState === "ACTIVE"),
    pending: devices.filter((d) => d.effectiveState === "PENDING"),
    removed: [...removedById.values()],
    nextActivationAt: future.length ? Math.min(...future) : null,
  };
}
