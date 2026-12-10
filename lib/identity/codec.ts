/**
 * Canonical binary codec for device list v1 and its signed envelope.
 *
 * Wire format (all integers big-endian; mirrored byte-for-byte by
 * server/GdotChat.Application/Identity/DeviceListCodec.cs):
 *
 *   DeviceList body
 *     u8   formatVersion = 2
 *     16   accountId (UUID, string order)
 *     u64  version            1..2^53-1
 *     32   prevHash           all zero iff version == 1
 *     i64  issuedAt (unix ms) 0..2^53-1
 *     32   mikPublic (Ed25519)
 *     32   uskPublic (Ed25519)
 *     64   uskCertSig
 *     u16  pendingWindowHours  24..168
 *     u8   addMode             1 pending, 2 cosign
 *     u8   removeByDevices     1 off, 2 cosign
 *     u16  deviceCount        1..64, devices strictly ascending by deviceId bytes
 *       16  deviceId
 *       33  identityKey       0x05 || 32
 *       65  dskPublic         0x04 || X || Y
 *       u8  dskCertKind       1 = MIK, 2 = ENDORSED
 *       16  endorserDeviceId  (ENDORSED only; != deviceId)
 *       64  dskCertSig
 *       u8  hwLevel           1 SE, 2 STRONGBOX, 3 TEE, 4 SOFTWARE
 *       u8  state             1 PENDING, 2 ACTIVE
 *       u64 addedInVersion    1..version
 *       u8  hasActivatesAt    0 | 1   (PENDING requires 1)
 *       i64 activatesAt       (if hasActivatesAt) 0..2^53-1
 *       u16 encNameLen        0..256
 *       ..  encName
 *     u16  removedCount       0..64, strictly ascending, disjoint from devices
 *       16  deviceId
 *       u8  reason            1 VETO, 2 REVOKE
 *   (no trailing bytes; whole body <= 65536 bytes)
 *
 *   SignedDeviceList
 *     u8   formatVersion = 1
 *     u8   signerKind        1 MIK, 2 DSK, 3 DSK2
 *     16   signer deviceId   (DSK)            | 16 + 16 deviceIdA < deviceIdB (DSK2)
 *     u32  bodyLen           1..65536
 *     ..   body              (must decode)
 *     64   sig               (MIK, DSK)       | 64 + 64 sigA, sigB (DSK2)
 *
 * Decoding is strict and canonical: one list has exactly one encoding, and every
 * rejection carries a stable error code shared with C# (see test vectors).
 */
import { ByteReader, ByteWriter, bytesToUuid, compareBytes, uuidToBytes } from "./bytes";
import {
  ADD_MODE_CODES,
  DEVICE_LIST_FORMAT_VERSION,
  DEVICE_STATE_CODES,
  DSK_CERT_KIND_CODES,
  DSK_PUBLIC_LEN,
  DeviceListFormatError,
  ED25519_PUBLIC_LEN,
  HASH_LEN,
  HW_LEVEL_CODES,
  IDENTITY_KEY_LEN,
  MAX_BODY_BYTES,
  MAX_DEVICES,
  MAX_ENC_NAME,
  MAX_PENDING_WINDOW_HOURS,
  MAX_REMOVED,
  MIN_PENDING_WINDOW_HOURS,
  REMOVE_BY_DEVICES_CODES,
  MAX_SAFE,
  REMOVAL_REASON_CODES,
  SIGNED_DEVICE_LIST_FORMAT_VERSION,
  SIGNER_KIND_CODES,
  SIG_LEN,
  type DeviceEntry,
  type AddMode,
  type DeviceList,
  type DeviceState,
  type HwLevel,
  type ListSigner,
  type RemoveByDevices,
  type RemovalReason,
  type RemovedEntry,
  type SignedDeviceList,
  type SignerKind,
} from "./types";

function reverse<K extends string>(m: Record<K, number>): Map<number, K> {
  return new Map(Object.entries(m).map(([k, v]) => [v as number, k as K]));
}
const HW_BY_CODE = reverse<HwLevel>(HW_LEVEL_CODES);
const STATE_BY_CODE = reverse<DeviceState>(DEVICE_STATE_CODES);
const REASON_BY_CODE = reverse<RemovalReason>(REMOVAL_REASON_CODES);
const SIGNER_BY_CODE = reverse<SignerKind>(SIGNER_KIND_CODES);
const ADD_MODE_BY_CODE = reverse<AddMode>(ADD_MODE_CODES);
const REMOVE_BY_DEVICES_BY_CODE = reverse<RemoveByDevices>(REMOVE_BY_DEVICES_CODES);

function fixed(b: Uint8Array, len: number, what: string): Uint8Array {
  if (!(b instanceof Uint8Array) || b.length !== len) {
    throw new DeviceListFormatError("BAD_LENGTH", `${what} must be ${len} bytes`);
  }
  return b;
}

function safeInt(v: number, what: string): number {
  if (!Number.isSafeInteger(v) || v < 0 || v > MAX_SAFE) {
    throw new DeviceListFormatError("BAD_VALUE", `${what} must be a safe non-negative integer`);
  }
  return v;
}

function isAllZero(b: Uint8Array): boolean {
  for (const x of b) if (x !== 0) return false;
  return true;
}

/**
 * Write the fields exactly as given — no sorting and no semantic checks. Only for building
 * negative test vectors; production code uses `encodeDeviceList`.
 */
export function encodeDeviceListUnchecked(list: DeviceList): Uint8Array {
  const w = new ByteWriter()
    .u8(DEVICE_LIST_FORMAT_VERSION)
    .bytes(uuidToBytes(list.accountId))
    .u64(safeInt(list.version, "version"))
    .bytes(fixed(list.prevHash, HASH_LEN, "prevHash"))
    .i64(safeInt(list.issuedAt, "issuedAt"))
    .bytes(fixed(list.mikPublic, ED25519_PUBLIC_LEN, "mikPublic"))
    .bytes(fixed(list.uskPublic, ED25519_PUBLIC_LEN, "uskPublic"))
    .bytes(fixed(list.uskCertSig, SIG_LEN, "uskCertSig"))
    .u16(safeInt(list.policy.pendingWindowHours, "pendingWindowHours"))
    .u8(ADD_MODE_CODES[list.policy.addMode])
    .u8(REMOVE_BY_DEVICES_CODES[list.policy.removeByDevices]);
  if (list.devices.length > 0xffff) throw new DeviceListFormatError("TOO_MANY", "devices");
  w.u16(list.devices.length);
  for (const d of list.devices) {
    w.bytes(uuidToBytes(d.deviceId))
      .bytes(fixed(d.identityKey, IDENTITY_KEY_LEN, "identityKey"))
      .bytes(fixed(d.dskPublic, DSK_PUBLIC_LEN, "dskPublic"))
      .u8(DSK_CERT_KIND_CODES[d.dskCert.kind]);
    if (d.dskCert.kind === "ENDORSED") w.bytes(uuidToBytes(d.dskCert.endorserDeviceId));
    w.bytes(fixed(d.dskCert.sig, SIG_LEN, "dskCertSig"))
      .u8(HW_LEVEL_CODES[d.hwLevel])
      .u8(DEVICE_STATE_CODES[d.state])
      .u64(safeInt(d.addedInVersion, "addedInVersion"));
    if (d.activatesAt === null) {
      w.u8(0);
    } else {
      w.u8(1).i64(safeInt(d.activatesAt, "activatesAt"));
    }
    if (d.encName.length > 0xffff) throw new DeviceListFormatError("BAD_LENGTH", "encName");
    w.u16(d.encName.length).bytes(d.encName);
  }
  if (list.removed.length > 0xffff) throw new DeviceListFormatError("TOO_MANY", "removed");
  w.u16(list.removed.length);
  for (const r of list.removed) {
    w.bytes(uuidToBytes(r.deviceId)).u8(REMOVAL_REASON_CODES[r.reason]);
  }
  return w.finish();
}

const byId = <T extends { deviceId: string }>(a: T, b: T) =>
  compareBytes(uuidToBytes(a.deviceId), uuidToBytes(b.deviceId));

/**
 * Canonical encoding: sorts devices/removed by id, then round-trips through the strict
 * decoder so an encoded list is always one the decoder (and the server) accepts.
 */
export function encodeDeviceList(list: DeviceList): Uint8Array {
  const canonical: DeviceList = {
    ...list,
    devices: [...list.devices].sort(byId),
    removed: [...list.removed].sort(byId),
  };
  const body = encodeDeviceListUnchecked(canonical);
  decodeDeviceList(body);
  return body;
}

function readId(r: ByteReader, what: string): { bytes: Uint8Array; id: string } {
  const bytes = r.bytes(16, what);
  return { bytes, id: bytesToUuid(bytes) };
}

function checkOrder(prev: Uint8Array | null, cur: Uint8Array, what: string): void {
  if (!prev) return;
  const c = compareBytes(prev, cur);
  if (c === 0) throw new DeviceListFormatError("DUPLICATE_ID", `${what} repeated`);
  if (c > 0) throw new DeviceListFormatError("NOT_CANONICAL_ORDER", `${what} not ascending`);
}

function enumOf<K>(m: Map<number, K>, code: number, what: string): K {
  const v = m.get(code);
  if (v === undefined) throw new DeviceListFormatError("BAD_ENUM", `${what} = ${code}`);
  return v;
}

export function decodeDeviceList(body: Uint8Array): DeviceList {
  if (body.length > MAX_BODY_BYTES) {
    throw new DeviceListFormatError("BAD_LENGTH", `body is ${body.length} bytes`);
  }
  const r = new ByteReader(body);
  const format = r.u8("formatVersion");
  if (format !== DEVICE_LIST_FORMAT_VERSION) {
    throw new DeviceListFormatError("UNKNOWN_FORMAT_VERSION", `device list format ${format}`);
  }
  const accountId = readId(r, "accountId").id;
  const version = r.u64("version");
  if (version < 1) throw new DeviceListFormatError("BAD_VALUE", "version must be >= 1");
  const prevHash = r.bytes(HASH_LEN, "prevHash");
  if (version === 1 && !isAllZero(prevHash)) {
    throw new DeviceListFormatError("BAD_VALUE", "version 1 must have a zero prevHash");
  }
  if (version > 1 && isAllZero(prevHash)) {
    throw new DeviceListFormatError("BAD_VALUE", "version > 1 needs prevHash");
  }
  const issuedAt = r.i64NonNegative("issuedAt");
  const mikPublic = r.bytes(ED25519_PUBLIC_LEN, "mikPublic");
  const uskPublic = r.bytes(ED25519_PUBLIC_LEN, "uskPublic");
  const uskCertSig = r.bytes(SIG_LEN, "uskCertSig");
  const pendingWindowHours = r.u16("pendingWindowHours");
  if (pendingWindowHours < MIN_PENDING_WINDOW_HOURS || pendingWindowHours > MAX_PENDING_WINDOW_HOURS) {
    throw new DeviceListFormatError("BAD_VALUE", `pendingWindowHours ${pendingWindowHours} outside ${MIN_PENDING_WINDOW_HOURS}..${MAX_PENDING_WINDOW_HOURS}`);
  }
  const addMode = enumOf(ADD_MODE_BY_CODE, r.u8("addMode"), "addMode");
  const removeByDevices = enumOf(REMOVE_BY_DEVICES_BY_CODE, r.u8("removeByDevices"), "removeByDevices");

  const deviceCount = r.u16("deviceCount");
  if (deviceCount === 0) throw new DeviceListFormatError("BAD_VALUE", "a list needs at least one device");
  if (deviceCount > MAX_DEVICES) throw new DeviceListFormatError("TOO_MANY", `${deviceCount} devices`);

  const devices: DeviceEntry[] = [];
  const deviceIds: Uint8Array[] = [];
  let prevId: Uint8Array | null = null;
  for (let i = 0; i < deviceCount; i++) {
    const { bytes: idBytes, id: deviceId } = readId(r, "deviceId");
    checkOrder(prevId, idBytes, "deviceId");
    prevId = idBytes;
    deviceIds.push(idBytes);

    const identityKey = r.bytes(IDENTITY_KEY_LEN, "identityKey");
    if (identityKey[0] !== 0x05) throw new DeviceListFormatError("BAD_KEY_PREFIX", "identityKey");
    const dskPublic = r.bytes(DSK_PUBLIC_LEN, "dskPublic");
    if (dskPublic[0] !== 0x04) throw new DeviceListFormatError("BAD_KEY_PREFIX", "dskPublic");

    const certKind = r.u8("dskCertKind");
    let dskCert: DeviceEntry["dskCert"];
    if (certKind === DSK_CERT_KIND_CODES.MIK) {
      dskCert = { kind: "MIK", sig: r.bytes(SIG_LEN, "dskCertSig") };
    } else if (certKind === DSK_CERT_KIND_CODES.ENDORSED) {
      const endorser = readId(r, "endorserDeviceId");
      if (compareBytes(endorser.bytes, idBytes) === 0) {
        throw new DeviceListFormatError("BAD_VALUE", "a device cannot endorse itself");
      }
      dskCert = { kind: "ENDORSED", endorserDeviceId: endorser.id, sig: r.bytes(SIG_LEN, "dskCertSig") };
    } else {
      throw new DeviceListFormatError("BAD_ENUM", `dskCertKind = ${certKind}`);
    }

    const hwLevel = enumOf(HW_BY_CODE, r.u8("hwLevel"), "hwLevel");
    const state = enumOf(STATE_BY_CODE, r.u8("state"), "state");
    const addedInVersion = r.u64("addedInVersion");
    if (addedInVersion < 1 || addedInVersion > version) {
      throw new DeviceListFormatError("BAD_VALUE", "addedInVersion must be in 1..version");
    }
    const flag = r.u8("hasActivatesAt");
    if (flag > 1) throw new DeviceListFormatError("BAD_FLAG", `hasActivatesAt = ${flag}`);
    const activatesAt = flag === 1 ? r.i64NonNegative("activatesAt") : null;
    if (state === "PENDING" && activatesAt === null) {
      throw new DeviceListFormatError("BAD_VALUE", "a PENDING device needs activatesAt");
    }
    const nameLen = r.u16("encNameLen");
    if (nameLen > MAX_ENC_NAME) throw new DeviceListFormatError("BAD_LENGTH", `encName is ${nameLen} bytes`);
    const encName = r.bytes(nameLen, "encName");

    devices.push({ deviceId, identityKey, dskPublic, dskCert, hwLevel, state, addedInVersion, activatesAt, encName });
  }

  const removedCount = r.u16("removedCount");
  if (removedCount > MAX_REMOVED) throw new DeviceListFormatError("TOO_MANY", `${removedCount} removed`);
  const removed: RemovedEntry[] = [];
  prevId = null;
  for (let i = 0; i < removedCount; i++) {
    const { bytes: idBytes, id: deviceId } = readId(r, "removed.deviceId");
    checkOrder(prevId, idBytes, "removed.deviceId");
    prevId = idBytes;
    if (deviceIds.some((d) => compareBytes(d, idBytes) === 0)) {
      throw new DeviceListFormatError("DUPLICATE_ID", "a removed device is still listed");
    }
    const reason = enumOf(REASON_BY_CODE, r.u8("removed.reason"), "removed.reason");
    removed.push({ deviceId, reason });
  }
  r.end();

  return { accountId, version, prevHash, issuedAt, mikPublic, uskPublic, uskCertSig, policy: { pendingWindowHours, addMode, removeByDevices }, devices, removed };
}

/** Assemble the signed envelope (no signature verification here — see signatures.ts). */
export function encodeSignedDeviceList(body: Uint8Array, signer: ListSigner, sigs: Uint8Array[]): Uint8Array {
  if (body.length < 1 || body.length > MAX_BODY_BYTES) {
    throw new DeviceListFormatError("BAD_LENGTH", `body is ${body.length} bytes`);
  }
  const w = new ByteWriter().u8(SIGNED_DEVICE_LIST_FORMAT_VERSION).u8(SIGNER_KIND_CODES[signer.kind]);
  const expected = signer.kind === "DSK2" ? 2 : 1;
  if (sigs.length !== expected) {
    throw new DeviceListFormatError("BAD_LENGTH", `${signer.kind} needs ${expected} signature(s)`);
  }
  if (signer.kind === "DSK") w.bytes(uuidToBytes(signer.deviceId));
  if (signer.kind === "DSK2") {
    const a = uuidToBytes(signer.deviceIdA);
    const b = uuidToBytes(signer.deviceIdB);
    checkOrder(a, b, "DSK2 signer");
    w.bytes(a).bytes(b);
  }
  w.u32(body.length).bytes(body);
  for (const s of sigs) w.bytes(fixed(s, SIG_LEN, "signature"));
  const out = w.finish();
  decodeSignedDeviceList(out);
  return out;
}

export function decodeSignedDeviceList(bytes: Uint8Array): SignedDeviceList {
  const r = new ByteReader(bytes);
  const format = r.u8("signed.formatVersion");
  if (format !== SIGNED_DEVICE_LIST_FORMAT_VERSION) {
    throw new DeviceListFormatError("UNKNOWN_FORMAT_VERSION", `signed format ${format}`);
  }
  const kind = enumOf(SIGNER_BY_CODE, r.u8("signerKind"), "signerKind");
  let signer: ListSigner;
  if (kind === "MIK") {
    signer = { kind };
  } else if (kind === "DSK") {
    signer = { kind, deviceId: readId(r, "signer.deviceId").id };
  } else {
    const a = readId(r, "signer.deviceIdA");
    const b = readId(r, "signer.deviceIdB");
    checkOrder(a.bytes, b.bytes, "DSK2 signer");
    signer = { kind, deviceIdA: a.id, deviceIdB: b.id };
  }
  const bodyLen = r.u32("bodyLen");
  if (bodyLen < 1 || bodyLen > MAX_BODY_BYTES) {
    throw new DeviceListFormatError("BAD_LENGTH", `bodyLen ${bodyLen}`);
  }
  const body = r.bytes(bodyLen, "body");
  const list = decodeDeviceList(body);
  const sigs: Uint8Array[] = [r.bytes(SIG_LEN, "signature")];
  if (kind === "DSK2") sigs.push(r.bytes(SIG_LEN, "signatureB"));
  r.end();
  return { body, list, signer, sigs };
}
