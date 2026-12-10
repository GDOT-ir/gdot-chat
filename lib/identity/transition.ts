/**
 * Device-list transition rules (Phase 1 §1 "Transition rules"), enforced by the server
 * (server/GdotChat.Application/Identity/DeviceListValidator.cs) AND every client. The two
 * implementations check the same rules in the same order and return the same codes; they are
 * locked by test-vectors/identity/device-list-transitions-v2.json.
 *
 * Clock freshness of `issuedAt` (server acknowledgement) is not part of this pure function:
 * the server checks it separately against its own clock.
 */
import { bytesEqual } from "./bytes";
import { listHash } from "./hash";
import { isActiveAt, verifyAllCerts, verifyListSignatures } from "./signatures";
import { DEFAULT_POLICY, type DeviceEntry, type DevicePolicy, type SignedDeviceList } from "./types";

/** How a policy change compares with the old policy (round 9). */
export function classifyPolicyChange(from: DevicePolicy, to: DevicePolicy): { changed: boolean; weakens: boolean; strengthens: boolean } {
  const weakens = to.pendingWindowHours < from.pendingWindowHours || (from.addMode === "cosign" && to.addMode === "pending") || (from.removeByDevices === "off" && to.removeByDevices === "cosign");
  const strengthens = to.pendingWindowHours > from.pendingWindowHours || (from.addMode === "pending" && to.addMode === "cosign") || (from.removeByDevices === "cosign" && to.removeByDevices === "off");
  const changed = to.pendingWindowHours !== from.pendingWindowHours || to.addMode !== from.addMode || to.removeByDevices !== from.removeByDevices;
  return { changed, weakens, strengthens };
}

export const samePolicy = (a: DevicePolicy, b: DevicePolicy) => !classifyPolicyChange(a, b).changed;

/** Default pending window (48 h). Since round 9 the window is the previous list's policy: activatesAt = issuedAt + pendingWindowHours exactly. */
export const PENDING_WINDOW_MS = 48 * 3600 * 1000;
export const HOUR_MS = 3600 * 1000;

export const TRANSITION_ERROR_CODES = [
  "GENESIS_INVALID",
  "ACCOUNT_MISMATCH",
  "VERSION_NOT_NEXT",
  "PREV_HASH_MISMATCH",
  "ISSUED_AT_NOT_INCREASING",
  "MIK_CHANGED",
  "SIGNER_NOT_ACTIVE",
  "BAD_SIGNATURE",
  "USK_CHANGE_NEEDS_MIK",
  "REMOVED_SET_MISMATCH",
  "VETO_NOT_PENDING",
  "DSK_CANNOT_REVOKE",
  "DEVICE_IMMUTABLE_CHANGED",
  "ENDORSER_REMOVED_NOT_RECERTIFIED",
  "CERT_CHANGE_NEEDS_MIK",
  "ILLEGAL_STATE_CHANGE",
  "EARLY_ACTIVATION_NEEDS_MIK_OR_TWO_DEVICES",
  "BAD_ADDED_IN_VERSION",
  "INSTANT_ADD_NEEDS_MIK_OR_TWO_DEVICES",
  "BAD_PENDING_WINDOW",
  "BAD_CERT",
  "USK_ROTATION_NAMES_NOT_RESEALED",
  "POLICY_WEAKEN_NEEDS_MIK",
  "PENDING_ADD_FORBIDDEN_BY_POLICY",
  "REMOVAL_REMOVES_SIGNER",
] as const;
export type TransitionErrorCode = (typeof TRANSITION_ERROR_CODES)[number];

export type TransitionResult = { ok: true } | { ok: false; code: TransitionErrorCode; detail: string };

const fail = (code: TransitionErrorCode, detail: string): TransitionResult => ({ ok: false, code, detail });
const OK: TransitionResult = { ok: true };

function certEqual(a: DeviceEntry["dskCert"], b: DeviceEntry["dskCert"]): boolean {
  if (a.kind !== b.kind || !bytesEqual(a.sig, b.sig)) return false;
  return a.kind === "MIK" || (b.kind === "ENDORSED" && a.endorserDeviceId === b.endorserDeviceId);
}

/** v1 (registration): MIK-signed, every device ACTIVE and MIK-certified, nothing removed. */
export function validateGenesis(next: SignedDeviceList): TransitionResult {
  const n = next.list;
  if (n.version !== 1) return fail("GENESIS_INVALID", "first version must be 1");
  if (next.signer.kind !== "MIK") return fail("GENESIS_INVALID", "first version must be MIK-signed");
  if (n.removed.length > 0) return fail("GENESIS_INVALID", "first version removes nothing");
  if (!samePolicy(n.policy, DEFAULT_POLICY)) return fail("GENESIS_INVALID", "first version carries the default policy");
  for (const d of n.devices) {
    if (d.state !== "ACTIVE" || d.activatesAt !== null || d.addedInVersion !== 1 || d.dskCert.kind !== "MIK") {
      return fail("GENESIS_INVALID", `device ${d.deviceId} must be ACTIVE, MIK-certified, added in v1`);
    }
  }
  if (!verifyListSignatures(next, { mikPublic: n.mikPublic })) return fail("BAD_SIGNATURE", "MIK signature");
  if (!verifyAllCerts(n)) return fail("BAD_CERT", "USK or DSK certificate");
  return OK;
}

/** prev → next. `prev` must itself have been accepted (the caller walks the chain). */
export function validateTransition(prev: SignedDeviceList | null, next: SignedDeviceList): TransitionResult {
  if (!prev) return validateGenesis(next);
  const p = prev.list;
  const n = next.list;
  const signer = next.signer;
  const t = n.issuedAt;

  if (n.accountId !== p.accountId) return fail("ACCOUNT_MISMATCH", "accountId differs");
  if (n.version !== p.version + 1) return fail("VERSION_NOT_NEXT", `expected version ${p.version + 1}`);
  if (!bytesEqual(n.prevHash, listHash(prev.body))) return fail("PREV_HASH_MISMATCH", "prevHash != listHash(prev)");
  if (n.issuedAt <= p.issuedAt) return fail("ISSUED_AT_NOT_INCREASING", "issuedAt must grow");
  if (!bytesEqual(n.mikPublic, p.mikPublic)) return fail("MIK_CHANGED", "the MIK cannot change");

  const prevById = new Map(p.devices.map((d) => [d.deviceId, d]));
  const activeInPrev = (id: string) => {
    const d = prevById.get(id);
    return d && isActiveAt(d, t) ? d : null;
  };
  const signerIds = signer.kind === "DSK" ? [signer.deviceId] : signer.kind === "DSK2" ? [signer.deviceIdA, signer.deviceIdB] : [];
  for (const id of signerIds) {
    if (!activeInPrev(id)) return fail("SIGNER_NOT_ACTIVE", `signer ${id} is not ACTIVE in the previous version`);
  }
  if (!verifyListSignatures(next, { mikPublic: p.mikPublic, dskPublicFor: (id) => activeInPrev(id)?.dskPublic ?? null })) {
    return fail("BAD_SIGNATURE", "list signature");
  }
  const byMik = signer.kind === "MIK";
  const strong = byMik || signer.kind === "DSK2";

  if (!bytesEqual(n.uskPublic, p.uskPublic) || !bytesEqual(n.uskCertSig, p.uskCertSig)) {
    if (!byMik) return fail("USK_CHANGE_NEEDS_MIK", "only the MIK may rotate the USK");
  }
  // Phase 2 round 8: a new USK must come with every carried-over device name re-sealed under the
  // new seed (or cleared), so a removed device that kept the old seed cannot read them. The
  // validator cannot decrypt names; it refuses names copied byte-for-byte from the old version.
  if (!bytesEqual(n.uskPublic, p.uskPublic)) {
    for (const d of n.devices) {
      const old = prevById.get(d.deviceId);
      if (old && old.encName.length > 0 && d.encName.length > 0 && bytesEqual(d.encName, old.encName)) {
        return fail("USK_ROTATION_NAMES_NOT_RESEALED", `device ${d.deviceId} name is still sealed under the old USK`);
      }
    }
  }

  // Round 9: a policy change that makes the account easier to attack (shorter wait, pending adds
  // again, removal by devices) is the recovery code's call; making it stricter takes any device.
  // Everything else in this version is judged under the PREVIOUS policy.
  const change = classifyPolicyChange(p.policy, n.policy);
  if (change.weakens && !byMik) return fail("POLICY_WEAKEN_NEEDS_MIK", "weakening the approval policy needs the recovery code");
  const windowMs = p.policy.pendingWindowHours * HOUR_MS;

  const nextIds = new Set(n.devices.map((d) => d.deviceId));
  const vanished = p.devices.filter((d) => !nextIds.has(d.deviceId)).map((d) => d.deviceId);
  const removedIds = new Set(n.removed.map((r) => r.deviceId));
  if (vanished.length !== removedIds.size || vanished.some((id) => !removedIds.has(id))) {
    return fail("REMOVED_SET_MISMATCH", "removed list must name exactly the devices that left");
  }
  for (const r of n.removed) {
    const d = prevById.get(r.deviceId)!;
    if (r.reason === "VETO") {
      if (isActiveAt(d, t)) return fail("VETO_NOT_PENDING", `device ${r.deviceId} is already active; revoke it with the MIK`);
    } else if (!byMik && !(signer.kind === "DSK" && signer.deviceId === r.deviceId)) {
      // Step 11: a device may always remove itself (signed logout); anything else needs the MIK —
      // or, when the policy says so (round 9), two OTHER active devices signing together.
      if (!(signer.kind === "DSK2" && p.policy.removeByDevices === "cosign")) {
        return fail("DSK_CANNOT_REVOKE", `only the MIK may revoke device ${r.deviceId}`);
      }
      if (signerIds.includes(r.deviceId)) return fail("REMOVAL_REMOVES_SIGNER", `device ${r.deviceId} cannot take part in its own removal`);
    }
  }

  for (const d of n.devices) {
    const old = prevById.get(d.deviceId);
    if (!old) continue;
    // Step 10: the MIK may re-key a device's Signal identity key (identity-key rotation), and only
    // together with a fresh MIK certificate over the new key.
    const rekeyed = !bytesEqual(d.identityKey, old.identityKey);
    if (
      (rekeyed && (!byMik || certEqual(d.dskCert, old.dskCert))) ||
      !bytesEqual(d.dskPublic, old.dskPublic) ||
      d.hwLevel !== old.hwLevel ||
      d.addedInVersion !== old.addedInVersion
    ) {
      return fail("DEVICE_IMMUTABLE_CHANGED", `device ${d.deviceId} keys / level / addedInVersion changed`);
    }
    // Decision 2026-12-06: removing an endorser forces MIK re-certification of what it endorsed.
    if (old.dskCert.kind === "ENDORSED" && removedIds.has(old.dskCert.endorserDeviceId) && certEqual(d.dskCert, old.dskCert)) {
      return fail("ENDORSER_REMOVED_NOT_RECERTIFIED", `device ${d.deviceId} was endorsed by a removed device; re-certify it with the MIK`);
    }
    if (!certEqual(d.dskCert, old.dskCert) && !byMik) return fail("CERT_CHANGE_NEEDS_MIK", `device ${d.deviceId} certificate changed`);
    if (old.state === "ACTIVE") {
      if (d.state !== "ACTIVE") return fail("ILLEGAL_STATE_CHANGE", `device ${d.deviceId} cannot go back to PENDING`);
      if (d.activatesAt !== old.activatesAt) return fail("DEVICE_IMMUTABLE_CHANGED", `device ${d.deviceId} activatesAt changed`);
    } else {
      if (d.activatesAt !== old.activatesAt) return fail("ILLEGAL_STATE_CHANGE", `device ${d.deviceId} pending window changed`);
      if (d.state === "ACTIVE" && !isActiveAt(old, t) && !strong) {
        return fail("EARLY_ACTIVATION_NEEDS_MIK_OR_TWO_DEVICES", `device ${d.deviceId} activated before its window ended`);
      }
    }
  }

  for (const d of n.devices) {
    if (prevById.has(d.deviceId)) continue;
    if (d.addedInVersion !== n.version) return fail("BAD_ADDED_IN_VERSION", `device ${d.deviceId} must say addedInVersion ${n.version}`);
    if (d.state === "ACTIVE") {
      if (!strong) return fail("INSTANT_ADD_NEEDS_MIK_OR_TWO_DEVICES", `device ${d.deviceId} added ACTIVE`);
      if (d.activatesAt !== null) return fail("BAD_PENDING_WINDOW", `instantly added device ${d.deviceId} has no window`);
    } else if (p.policy.addMode === "cosign") {
      return fail("PENDING_ADD_FORBIDDEN_BY_POLICY", `device ${d.deviceId}: this account only adds devices with two devices or the recovery code`);
    } else if (d.activatesAt !== t + windowMs) {
      return fail("BAD_PENDING_WINDOW", `device ${d.deviceId} must activate exactly ${p.policy.pendingWindowHours} h after issuedAt`);
    }
  }

  if (!verifyAllCerts(n)) return fail("BAD_CERT", "USK or DSK certificate");
  return OK;
}

/** Validate a whole chain from v1; returns the index of the first bad version. */
export function validateChain(chain: readonly SignedDeviceList[]): { ok: true } | { ok: false; at: number; code: TransitionErrorCode; detail: string } {
  for (let i = 0; i < chain.length; i++) {
    const r = validateTransition(i === 0 ? null : chain[i - 1]!, chain[i]!);
    if (!r.ok) return { ok: false, at: i, code: r.code, detail: r.detail };
  }
  return { ok: true };
}
