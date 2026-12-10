/**
 * Phase 1 step 10 — account recovery on a new phone, signed self-removal (logout) and
 * identity-key rotation. Everything the MIK signs happens inside `withMik`, so the recovery-code
 * key exists in memory only for the duration of one signature.
 *
 * Recovery (lost / stolen phones):
 *   recovery words (+ passphrase) → MIK → GET /accounts/recovery?mik= (anonymous) → the latest list
 *   → ONE MIK-signed version that removes every old device (VETO while pending, REVOKE once
 *   active), adds this phone ACTIVE with a MIK certificate and rotates the USK
 *   → POST device-lists with this phone's bundle → the caller persists keys and does the challenge login.
 * The server then kills every token of the removed devices and drops their mailboxes; contacts see
 * "device removed / added" alerts on their next fetch and rotate their group sender keys.
 */
import type { AccountsApi } from "@/lib/api/accounts-api";
import { ApiError } from "@/lib/api/api-client";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";

import type { CreatedAccount, PreparedDevice } from "./account-setup";
import { bytesEqual, zeroize } from "./bytes";
import { decodeSignedDeviceList } from "./codec";
import { dskRemoveSelf, mikCertifiedEntry, mikRemoveDevices, sealDeviceName } from "./device-list";
import type { IDeviceListStore } from "./device-list-store";
import type { HardwareKeys } from "./hardware-keys";
import { withMik } from "./mik";
import type { OwnIdentity } from "./own-identity-store";
import { isActiveAt, verifyListSignatures } from "./signatures";
import { validateTransition } from "./transition";
import type { SignedDeviceList } from "./types";
import { certifyUsk, generateUsk } from "./usk";

export type RecoveryErrorCode = "NO_ACCOUNT" | "LIST_INVALID";

const RECOVERY_MESSAGES: Record<RecoveryErrorCode, string> = {
  NO_ACCOUNT: "No account uses this recovery code. Check the words and the passphrase (if you set one).",
  LIST_INVALID: "The server sent a device list for this account that does not match your recovery code. Nothing was changed.",
};

export class RecoveryError extends Error {
  constructor(readonly code: RecoveryErrorCode) {
    super(RECOVERY_MESSAGES[code]);
    this.name = "RecoveryError";
  }
}

export type RecoveredAccount = CreatedAccount & { username: string; removedDeviceIds: string[] };

/**
 * Build, sign and submit the recovery version. Throws RecoveryError before anything is sent when
 * the code matches no account or the server's list is not this MIK's.
 */
export async function recoverMikAccount(opts: {
  recoveryEntropy: Uint8Array;
  passphrase?: string;
  deviceName: string;
  device: PreparedDevice;
  accountsApi: Pick<AccountsApi, "recoveryLookup" | "submitDeviceList">;
  now?: () => number;
}): Promise<RecoveredAccount> {
  const now = opts.now ?? Date.now;
  const usk = generateUsk();
  try {
    return await withMik(opts.recoveryEntropy, opts.passphrase ?? "", async (mik) => {
      let found;
      try {
        found = await opts.accountsApi.recoveryLookup(bytesToBase64(mik.publicKey));
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) throw new RecoveryError("NO_ACCOUNT");
        throw e;
      }
      let prev: SignedDeviceList;
      try {
        prev = decodeSignedDeviceList(base64ToBytes(found.signedDeviceListBase64));
      } catch {
        throw new RecoveryError("LIST_INVALID");
      }
      const p = prev.list;
      if (!bytesEqual(p.mikPublic, mik.publicKey) || p.accountId !== found.userId || p.version !== found.version) {
        throw new RecoveryError("LIST_INVALID");
      }
      const accountId = p.accountId;
      const version = p.version + 1;
      const issuedAt = Math.max(now(), p.issuedAt + 1);
      const entry = mikCertifiedEntry(mik, accountId, opts.device.keys, version, sealDeviceName(usk.seed, opts.device.deviceId, opts.deviceName));
      const removedDeviceIds = p.devices.map((d) => d.deviceId);
      const next = mikRemoveDevices({
        mik,
        prev,
        deviceIds: removedDeviceIds,
        issuedAt,
        add: [entry],
        account: { accountId, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskCertSig: certifyUsk(mik, accountId, usk.publicKey) },
      });
      // Same rules as the server; a refusal here means our own build is wrong, not the server.
      const check = validateTransition(prev, next.signed);
      if (!check.ok) throw new Error(`recovery list rejected locally (${check.code})`);
      const res = await opts.accountsApi.submitDeviceList(accountId, {
        signedDeviceListBase64: bytesToBase64(next.wire),
        addedDevices: [opts.device.bundle],
      });
      return {
        result: { userId: res.userId, deviceId: opts.device.deviceId, deviceListVersion: res.version, listHashBase64: res.listHashBase64 },
        accountId,
        list: next.signed,
        mikPublic: mik.publicKey,
        uskPublic: usk.publicKey,
        uskSeed: usk.seed,
        username: found.username,
        removedDeviceIds,
      };
    });
  } catch (e) {
    zeroize(usk.seed);
    throw e;
  }
}

export type SelfRemovalOutcome =
  | "signed"
  /** Not in the list any more (already removed). */
  | "not-listed"
  /** The account's only device: an empty list is not valid; the server-side logout is enough. */
  | "last-device"
  /** Still pending: only active devices sign; the server-side logout is enough. */
  | "not-active"
  /** Removing this device would orphan devices it endorsed (they need the MIK). */
  | "endorser"
  /** The chain could not be fetched / verified, or the submit failed. */
  | "failed";

/**
 * Step 11 / round-6 decision 3: a logging-out device signs its own removal with its DSK, so the
 * signed list (and contacts) learn it left — not just the server. Best effort: the caller still
 * does the server logout whatever this returns.
 */
export async function signSelfRemoval(d: {
  /** Only these fields are needed (round 3: also available while the DB is locked). */
  own: Pick<OwnIdentity, "userId" | "deviceId" | "mikPublic" | "dskAlias">;
  accountsApi: Pick<AccountsApi, "getDeviceLists" | "submitDeviceList">;
  hardwareKeys: HardwareKeys;
  deviceListStore?: Pick<IDeviceListStore, "save">;
  now?: () => number;
}): Promise<SelfRemovalOutcome> {
  const now = d.now ?? Date.now;
  try {
    const dtos = await d.accountsApi.getDeviceLists(d.own.userId, 1);
    if (dtos.length === 0) return "failed";
    const chain = dtos.map((x) => decodeSignedDeviceList(base64ToBytes(x.signedDeviceListBase64)));
    const prev = chain[chain.length - 1]!;
    if (!bytesEqual(chain[0]!.list.mikPublic, d.own.mikPublic)) return "failed";
    const me = prev.list.devices.find((x) => x.deviceId === d.own.deviceId);
    if (!me) return "not-listed";
    if (prev.list.devices.length === 1) return "last-device";
    const issuedAt = Math.max(now(), prev.list.issuedAt + 1);
    if (!isActiveAt(me, issuedAt)) return "not-active";
    if (prev.list.devices.some((x) => x.dskCert.kind === "ENDORSED" && x.dskCert.endorserDeviceId === d.own.deviceId)) return "endorser";
    const next = await dskRemoveSelf({ hardwareKeys: d.hardwareKeys, prev, deviceId: d.own.deviceId, issuedAt, alias: d.own.dskAlias });
    const check = validateTransition(prev, next.signed);
    if (!check.ok) return check.code === "ENDORSER_REMOVED_NOT_RECERTIFIED" ? "endorser" : "failed";
    await d.accountsApi.submitDeviceList(d.own.userId, { signedDeviceListBase64: bytesToBase64(next.wire) });
    await d.deviceListStore?.save(d.own.userId, next.signed, now());
    return "signed";
  } catch {
    return "failed";
  }
}

/**
 * A device that was revoked can no longer authenticate, so it asks the anonymous recovery lookup
 * (keyed by its own pinned MIK) for the latest list. It only reports "removed" when that list is
 * MIK-signed with our pinned MIK — or signed by a device we already know from our verified chain —
 * and no longer contains this device. The caller then wipes the phone (destructive sign-out).
 */
export async function isThisDeviceRemoved(d: {
  own: OwnIdentity;
  accountsApi: Pick<AccountsApi, "recoveryLookup">;
  knownLatest: SignedDeviceList | null;
}): Promise<boolean> {
  let found;
  try {
    found = await d.accountsApi.recoveryLookup(bytesToBase64(d.own.mikPublic));
  } catch {
    // 404: no account has our MIK any more — only possible if the server lies; never wipe on that.
    return false;
  }
  let latest: SignedDeviceList;
  try {
    latest = decodeSignedDeviceList(base64ToBytes(found.signedDeviceListBase64));
  } catch {
    return false;
  }
  const l = latest.list;
  if (l.accountId !== d.own.accountId || !bytesEqual(l.mikPublic, d.own.mikPublic)) return false;
  if (l.devices.some((x) => x.deviceId === d.own.deviceId)) return false;
  return signedByKnownKey(latest, d.own, d.knownLatest);
}

function signedByKnownKey(s: SignedDeviceList, own: OwnIdentity, known: SignedDeviceList | null): boolean {
  const dskFor = (id: string) => known?.list.devices.find((x) => x.deviceId === id)?.dskPublic ?? null;
  return verifyListSignatures(s, { mikPublic: own.mikPublic, dskPublicFor: dskFor });
}
