import type { CosignRequestDto, LinkSessionDto, LinkSessionsApi } from "@/lib/api/link-sessions-api";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { currentServerIdForQr } from "@/lib/servers/qr-binding";
import { revealUskSeed } from "../account-setup";
import { bytesEqual, compareBytes, uuidToBytes, zeroize } from "../bytes";
import { decodeDeviceList, decodeSignedDeviceList, encodeSignedDeviceList } from "../codec";
import {
  accountKeysOf,
  buildDeviceList,
  deriveDeviceListState,
  endorsedPendingEntry,
  mikAddDevice,
  sealDeviceName,
  signListWithDsk,
  type DeviceKeys,
  type DeviceListState,
} from "../device-list";
import { listHash, listSigMessage } from "../hash";
import { withMik } from "../mik";
import { verifyP256 } from "../signatures";
import type { DeviceEntry, DeviceList, SignedDeviceList } from "../types";
import { holdsCurrentUsk } from "../usk";
import { sealApproval } from "./approval-crypto";
import { linkFingerprint, linkSafetyCode, parseLinkQr } from "./qr";
import {
  DeviceLinkError,
  encodeEntryKey,
  FALLBACK_LINKED_DEVICE_NAME,
  HW_BY_CODE,
  type ApprovalPayload,
  type ApproverDeps,
  type CosignCheck,
  type ScannedLink,
} from "./types";

/** Existing device: read the session for a scanned QR and check the keys against its fingerprint. */
export async function inspectLink(linkApi: Pick<LinkSessionsApi, "get">, qrText: string): Promise<ScannedLink> {
  const qr = parseLinkQr(qrText, currentServerIdForQr());
  let session: LinkSessionDto;
  try {
    session = await linkApi.get(qr.linkId, bytesToBase64(qr.secret));
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 404 || status === 410) throw new DeviceLinkError("EXPIRED", "This link code expired or was already used.");
    throw e;
  }
  const hwLevel = HW_BY_CODE[session.hwLevel];
  if (!hwLevel) throw new DeviceLinkError("FINGERPRINT_MISMATCH", "Unknown hardware level.");
  const keys: DeviceKeys = {
    deviceId: session.deviceId.toLowerCase(),
    identityKey: base64ToBytes(session.identityKeyBase64),
    dskPublic: base64ToBytes(session.dskPublicBase64),
    hwLevel,
  };
  const eph = base64ToBytes(session.ephemeralPublicBase64);
  const fp = linkFingerprint({ ...keys, ephemeralPublic: eph });
  if (!bytesEqual(fp, qr.fingerprint) || !bytesEqual(eph, qr.ephemeralPublic))
    throw new DeviceLinkError("FINGERPRINT_MISMATCH", "The server's copy of this device does not match the QR code. Do not link.");
  return { qr, session, keys, safetyCode: linkSafetyCode(fp) };
}

/** Fetch + verify our own chain (pinned to our MIK); this device must be ACTIVE in it. */
export async function verifiedOwnChain(
  d: Pick<ApproverDeps, "accountsApi" | "own" | "now">,
  opts: { requireActive?: boolean } = {},
): Promise<{ chain: SignedDeviceList[]; state: DeviceListState }> {
  const now = d.now ?? Date.now;
  const dtos = await d.accountsApi.getDeviceLists(d.own.userId, 1);
  const chain = dtos.map((x) => decodeSignedDeviceList(base64ToBytes(x.signedDeviceListBase64)));
  const state = deriveDeviceListState(chain, { now, pinnedMik: d.own.mikPublic });
  if (!state.ok) throw new DeviceLinkError("CHAIN_INVALID", `Your device list does not verify (${state.code}).`);
  if (opts.requireActive !== false) {
    const me = state.devices.find((x) => x.deviceId === d.own.deviceId);
    if (!me || me.effectiveState !== "ACTIVE") throw new DeviceLinkError("NOT_ACTIVE", "Only an active device can do this.");
  }
  return { chain, state };
}

async function payloadFor(d: ApproverDeps, mode: ApprovalPayload["mode"], list: DeviceList): Promise<ApprovalPayload> {
  let uskSeedBase64: string | null = null;
  // Round 8: never hand out a replaced (stale) USK — the new device asks for the current one.
  if (mode === "instant" && holdsCurrentUsk(d.own, list)) {
    const seed = await revealUskSeed(d.hardwareKeys, d.own);
    uskSeedBase64 = bytesToBase64(seed);
    zeroize(seed);
  }
  return {
    v: 1,
    mode,
    accountId: d.own.accountId,
    userId: d.own.userId,
    username: d.username,
    mikPublicBase64: bytesToBase64(d.own.mikPublic),
    uskSeedBase64,
    contacts: d.contacts ?? [],
  };
}

async function sealedName(d: ApproverDeps, list: DeviceList, deviceId: string, name: string): Promise<Uint8Array> {
  if (!holdsCurrentUsk(d.own, list)) return new Uint8Array(0);
  const seed = await revealUskSeed(d.hardwareKeys, d.own);
  try {
    return sealDeviceName(seed, deviceId, name);
  } finally {
    zeroize(seed);
  }
}

async function remember(d: ApproverDeps, s: SignedDeviceList) {
  await d.deviceListStore?.save(d.own.userId, s, (d.now ?? Date.now)());
}

/** Pending add (the account's window — 48 h by default; vetoable) endorsed and signed by THIS device's DSK. */
export async function approveLinkPending(d: ApproverDeps, scanned: ScannedLink, name?: string) {
  const { chain } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  // Round 9: an account that asked for two devices (or the recovery code) never accepts a waiting-time add.
  if (prev.list.policy.addMode === "cosign")
    throw new DeviceLinkError("POLICY_REFUSES", "This account only adds a device when two of your devices approve it, or with your recovery code.");
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const entry = await endorsedPendingEntry({
    hardwareKeys: d.hardwareKeys,
    endorserDeviceId: d.own.deviceId,
    endorserAlias: d.own.dskAlias,
    accountId: d.own.accountId,
    device: scanned.keys,
    addedInVersion: prev.list.version + 1,
    issuedAt,
    windowMs: prev.list.policy.pendingWindowHours * 3600 * 1000,
    encName: await sealedName(d, prev.list, scanned.keys.deviceId, name ?? scanned.qr.name ?? FALLBACK_LINKED_DEVICE_NAME),
  });
  const next = await signListWithDsk(
    d.hardwareKeys,
    d.own.deviceId,
    buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt }),
    d.own.dskAlias,
  );
  const sealed = sealApproval(scanned.qr, await payloadFor(d, "pending", prev.list));
  const res = await d.linkApi.approve(scanned.qr.linkId, {
    secretBase64: bytesToBase64(scanned.qr.secret),
    signedDeviceListBase64: bytesToBase64(next.wire),
    approvalCiphertextBase64: bytesToBase64(sealed),
  });
  await remember(d, next.signed);
  return { result: res, activatesAt: entry.activatesAt!, list: next.signed };
}

/** Instant add with the 24-word recovery code (MIK). */
export async function approveLinkWithMik(
  d: ApproverDeps,
  scanned: ScannedLink,
  recovery: { entropy: Uint8Array; passphrase?: string },
  name?: string,
) {
  const { chain } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const encName = await sealedName(d, prev.list, scanned.keys.deviceId, name ?? scanned.qr.name ?? FALLBACK_LINKED_DEVICE_NAME);
  const next = await withMik(recovery.entropy, recovery.passphrase ?? "", (mik) =>
    mikAddDevice({ mik, prev, device: scanned.keys, encName, issuedAt: (d.now ?? Date.now)() }),
  );
  const sealed = sealApproval(scanned.qr, await payloadFor(d, "instant", prev.list));
  const res = await d.linkApi.approve(scanned.qr.linkId, {
    secretBase64: bytesToBase64(scanned.qr.secret),
    signedDeviceListBase64: bytesToBase64(next.wire),
    approvalCiphertextBase64: bytesToBase64(sealed),
  });
  await remember(d, next.signed);
  return { result: res, list: next.signed };
}

/** Instant add by two devices, step 1: this device endorses + signs; another own device co-signs. */
export async function startCosign(d: ApproverDeps, scanned: ScannedLink, name?: string) {
  const { chain, state } = await verifiedOwnChain(d);
  if (state.active.filter((x) => x.deviceId !== d.own.deviceId).length === 0)
    throw new DeviceLinkError("NOT_ACTIVE", "You need a second active device to approve instantly.");
  const prev = chain[chain.length - 1]!;
  const issuedAt = Math.max((d.now ?? Date.now)(), prev.list.issuedAt + 1);
  const pendingShape = await endorsedPendingEntry({
    hardwareKeys: d.hardwareKeys,
    endorserDeviceId: d.own.deviceId,
    endorserAlias: d.own.dskAlias,
    accountId: d.own.accountId,
    device: scanned.keys,
    addedInVersion: prev.list.version + 1,
    issuedAt,
    encName: await sealedName(d, prev.list, scanned.keys.deviceId, name ?? scanned.qr.name ?? FALLBACK_LINKED_DEVICE_NAME),
  });
  const entry: DeviceEntry = { ...pendingShape, state: "ACTIVE", activatesAt: null };
  const draft = buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt });
  const sig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(draft.body));
  const sealed = sealApproval(scanned.qr, await payloadFor(d, "instant", prev.list));
  await d.linkApi.cosignDraft(scanned.qr.linkId, {
    secretBase64: bytesToBase64(scanned.qr.secret),
    draftBodyBase64: bytesToBase64(draft.body),
    firstSignatureBase64: bytesToBase64(sig),
    approvalCiphertextBase64: bytesToBase64(sealed),
  });
  return { draft };
}

/**
 * Second device: check a co-sign request before showing it — the draft must extend OUR verified
 * latest list, add exactly the requested device and change nothing else, and the first
 * signature must be a valid signature by the (active) first device.
 */
export async function checkCosignRequest(d: Pick<ApproverDeps, "accountsApi" | "own" | "now">, request: CosignRequestDto): Promise<CosignCheck> {
  const { chain, state } = await verifiedOwnChain(d);
  const prev = chain[chain.length - 1]!;
  const body = base64ToBytes(request.draftBodyBase64);
  let list;
  try {
    list = decodeDeviceList(body);
  } catch {
    throw new DeviceLinkError("BAD_DRAFT", "The request is malformed.");
  }
  const fail = (why: string) => new DeviceLinkError("BAD_DRAFT", why);
  if (list.accountId !== prev.list.accountId || list.version !== prev.list.version + 1 || !bytesEqual(list.prevHash, listHash(prev.body)))
    throw fail("The request does not extend your current device list.");
  if (list.removed.length) throw fail("The request removes devices.");
  const added = list.devices.filter((x) => !prev.list.devices.some((p) => p.deviceId === x.deviceId));
  if (added.length !== 1 || list.devices.length !== prev.list.devices.length + 1) throw fail("The request must add exactly one device.");
  for (const p of prev.list.devices) {
    const same = list.devices.find((x) => x.deviceId === p.deviceId);
    if (!same || !bytesEqual(encodeEntryKey(same), encodeEntryKey(p))) throw fail("The request changes other devices.");
  }
  const nd = added[0]!;
  if (nd.deviceId !== request.newDevice.deviceId.toLowerCase() || !bytesEqual(nd.identityKey, base64ToBytes(request.newDevice.identityKeyBase64)) ||
      !bytesEqual(nd.dskPublic, base64ToBytes(request.newDevice.dskPublicBase64)))
    throw fail("The request does not match the device that asked to link.");
  const first = state.active.find((x) => x.deviceId === request.firstDeviceId.toLowerCase());
  if (!first || first.deviceId === d.own.deviceId) throw fail("The first approval is not from another active device.");
  if (!verifyP256(first.dskPublic, listSigMessage(body), base64ToBytes(request.firstSignatureBase64)))
    throw fail("The first approval's signature is invalid.");
  return { request, newDevice: nd, firstDeviceId: first.deviceId };
}

/** Second device, step 2: co-sign a checked request (→ DSK2 list, new device ACTIVE). */
export async function cosignLink(d: ApproverDeps, check: CosignCheck) {
  const body = base64ToBytes(check.request.draftBodyBase64);
  const sig = await d.hardwareKeys.sign(d.own.dskAlias, listSigMessage(body));
  const res = await d.linkApi.cosign(check.request.linkId, bytesToBase64(sig));
  if (d.deviceListStore) {
    const [a, b] = [check.firstDeviceId, d.own.deviceId].sort((x, y) => compareBytes(uuidToBytes(x), uuidToBytes(y)));
    const sigs = a === d.own.deviceId ? [sig, base64ToBytes(check.request.firstSignatureBase64)] : [base64ToBytes(check.request.firstSignatureBase64), sig];
    const signer = { kind: "DSK2" as const, deviceIdA: a!, deviceIdB: b! };
    await remember(d, decodeSignedDeviceList(encodeSignedDeviceList(body, signer, sigs)));
  }
  return res;
}
