/**
 * Deterministic generator for test-vectors/identity/device-list-v2.json.
 *
 * Every key comes from SHA-256("gdot-test-vector/" + label) and every signature is
 * deterministic (Ed25519; P-256 with RFC 6979), so regenerating must reproduce the
 * committed file byte for byte (lib/identity/device-list-vectors.test.ts checks that).
 * Regenerate after an intentional format change with:
 *   GDOT_WRITE_VECTORS=1 npx vitest run lib/identity/device-list-vectors.test.ts
 * The same file is consumed by server/GdotChat.Tests/Identity/*.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { p256 } from "@noble/curves/nist.js";

import { ByteWriter, bytesToHex, concatBytes, utf8, uuidToBytes } from "@/lib/identity/bytes";
import {
  decodeDeviceList,
  encodeDeviceList,
  encodeDeviceListUnchecked,
  encodeSignedDeviceList,
} from "@/lib/identity/codec";
import {
  DOMAIN_DSK_CERT,
  DOMAIN_DSK_ENDORSE,
  DOMAIN_LIST_HASH,
  DOMAIN_LIST_SIG,
  DOMAIN_USK_CERT,
  dskCertMessage,
  dskEndorseMessage,
  listHash,
  listSigMessage,
  uskCertMessage,
} from "@/lib/identity/hash";
import { deviceListToJson, type DeviceListJson } from "@/lib/identity/json";
import {
  ed25519PublicFromSeed,
  p256PublicFromPrivate,
  signEd25519,
  signP256Software,
} from "@/lib/identity/signatures";
import {
  DEFAULT_POLICY,
  MAX_BODY_BYTES,
  MAX_DEVICES,
  MAX_ENC_NAME,
  MAX_REMOVED,
  type DeviceEntry,
  type DeviceList,
  type DeviceListErrorCode,
  type DevicePolicy,
  type HwLevel,
  type ListSigner,
  type RemovedEntry,
} from "@/lib/identity/types";

const seed = (label: string) => sha256(utf8(`gdot-test-vector/${label}`));

function p256Private(label: string): Uint8Array {
  let k = seed(label);
  while (!p256.utils.isValidPrivateKey(k)) k = sha256(k);
  return k;
}

export const VECTOR_ACCOUNT_ID = "5f0c2a8e-3b1d-4c6e-9a7f-2d4b6c8e0a13";
/** Ids picked so that insertion order != canonical byte order. */
const DEVICE_IDS = {
  A: "c1a7e0d2-5b3f-4e8a-9c1d-7f2e4a6b8c0d",
  B: "2b6f9d14-8a3c-4f7e-b2d5-1c9e3a7f5b08",
  C: "8e3d5a7c-1f9b-4d2e-a6c8-3b5d7f9e1a24",
  D: "04c9e2b7-6d1a-4b3f-8e5c-9a2d4f6b8e31",
  E: "f7a3c5e9-2d4b-4f6a-8c1e-3a5b7d9f0e42",
} as const;
type Label = keyof typeof DEVICE_IDS;

/** Round 9: the policy used by the strict-account vectors (longer wait, cosign adds, no removal by devices). */
export const STRICT_POLICY: DevicePolicy = { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" };

const T0 = 1_780_000_000_000;
const H48 = 48 * 3600 * 1000;

const mikSeed = seed("mik");
const mikPublic = ed25519PublicFromSeed(mikSeed);
const uskSeed = seed("usk");
const uskPublic = ed25519PublicFromSeed(uskSeed);
const attackerMikSeed = seed("attacker-mik");
const dskPriv = Object.fromEntries(
  (Object.keys(DEVICE_IDS) as Label[]).map((l) => [l, p256Private(`dsk-${l}`)]),
) as Record<Label, Uint8Array>;
const dskPub = (l: Label) => p256PublicFromPrivate(dskPriv[l]);
const identityKey = (l: Label) => concatBytes(Uint8Array.of(0x05), seed(`identity-${l}`));
const hwLevels: Record<Label, HwLevel> = { A: "SE", B: "STRONGBOX", C: "TEE", D: "SOFTWARE", E: "TEE" };
const encName = (l: Label) => seed(`name-${l}`).slice(0, l === "D" ? 0 : 24);
const uskCertSig = signEd25519(mikSeed, uskCertMessage(VECTOR_ACCOUNT_ID, uskPublic));

function certFields(l: Label) {
  return {
    accountId: VECTOR_ACCOUNT_ID,
    deviceId: DEVICE_IDS[l],
    dskPublic: dskPub(l),
    identityKey: identityKey(l),
    hwLevel: hwLevels[l],
  };
}

function device(
  l: Label,
  o: { state: DeviceEntry["state"]; addedInVersion: number; activatesAt?: number | null; endorser?: Label },
): DeviceEntry {
  const f = certFields(l);
  const dskCert: DeviceEntry["dskCert"] = o.endorser
    ? {
        kind: "ENDORSED",
        endorserDeviceId: DEVICE_IDS[o.endorser],
        sig: signP256Software(dskPriv[o.endorser], dskEndorseMessage({ ...f, endorserDeviceId: DEVICE_IDS[o.endorser] })),
      }
    : { kind: "MIK", sig: signEd25519(mikSeed, dskCertMessage(f)) };
  return {
    deviceId: f.deviceId,
    identityKey: f.identityKey,
    dskPublic: f.dskPublic,
    dskCert,
    hwLevel: f.hwLevel,
    state: o.state,
    addedInVersion: o.addedInVersion,
    activatesAt: o.activatesAt ?? null,
    encName: encName(l),
  };
}

function list(version: number, prevBody: Uint8Array | null, issuedAt: number, devices: DeviceEntry[], removed: RemovedEntry[] = [], policy: DevicePolicy = DEFAULT_POLICY): DeviceList {
  return {
    accountId: VECTOR_ACCOUNT_ID,
    version,
    prevHash: prevBody ? listHash(prevBody) : new Uint8Array(32),
    issuedAt,
    mikPublic,
    uskPublic,
    uskCertSig,
    policy: { ...policy },
    devices,
    removed,
  };
}

function signBody(body: Uint8Array, signer: ListSigner): Uint8Array[] {
  const msg = listSigMessage(body);
  const id = (x: string) => (Object.keys(DEVICE_IDS) as Label[]).find((l) => DEVICE_IDS[l] === x)!;
  if (signer.kind === "MIK") return [signEd25519(mikSeed, msg)];
  if (signer.kind === "DSK") return [signP256Software(dskPriv[id(signer.deviceId)], msg)];
  return [signP256Software(dskPriv[id(signer.deviceIdA)], msg), signP256Software(dskPriv[id(signer.deviceIdB)], msg)];
}

export type ChainVector = {
  name: string;
  signer: ListSigner;
  list: DeviceListJson;
  bodyHex: string;
  listHash: string;
  signedHex: string;
};

function chain(): { steps: ChainVector[]; bodies: Uint8Array[] } {
  const steps: ChainVector[] = [];
  const bodies: Uint8Array[] = [];
  const push = (name: string, l: DeviceList, signer: ListSigner) => {
    const body = encodeDeviceList(l);
    const signed = encodeSignedDeviceList(body, signer, signBody(body, signer));
    bodies.push(body);
    steps.push({
      name,
      signer,
      list: deviceListToJson(decodeDeviceList(body)),
      bodyHex: bytesToHex(body),
      listHash: bytesToHex(listHash(body)),
      signedHex: bytesToHex(signed),
    });
  };
  const A = DEVICE_IDS.A, B = DEVICE_IDS.B;
  const aActive = device("A", { state: "ACTIVE", addedInVersion: 1 });
  // v1: registration, MIK-signed, first device ACTIVE.
  push("v1-register-mik", list(1, null, T0, [aActive]), { kind: "MIK" });
  // v2: A adds B as PENDING (48 h), endorsed by A's DSK.
  const t2 = T0 + 60_000;
  const bPending = device("B", { state: "PENDING", addedInVersion: 2, activatesAt: t2 + H48, endorser: "A" });
  push("v2-add-pending-dsk", list(2, bodies[0], t2, [bPending, aActive]), { kind: "DSK", deviceId: A });
  // v3: after the window B is active; A+B co-sign (DSK2) an instant add of C, endorsed by A.
  const t3 = t2 + H48 + 1;
  const bActive = { ...bPending, state: "ACTIVE" as const };
  const cActive = device("C", { state: "ACTIVE", addedInVersion: 3, endorser: "A" });
  push("v3-instant-add-dsk2", list(3, bodies[1], t3, [aActive, bActive, cActive]), {
    kind: "DSK2",
    deviceIdA: B < A ? B : A,
    deviceIdB: B < A ? A : B,
  });
  // v4: C (endorsed by A) adds D as PENDING, endorsed by C — a two-level chain to the MIK.
  const t4 = t3 + 3_600_000;
  const dPending = device("D", { state: "PENDING", addedInVersion: 4, activatesAt: t4 + H48, endorser: "C" });
  push("v4-add-pending-chain", list(4, bodies[2], t4, [aActive, bActive, cActive, dPending]), {
    kind: "DSK",
    deviceId: DEVICE_IDS.C,
  });
  // v5: A vetoes the pending D.
  const t5 = t4 + 600_000;
  push("v5-veto-pending", list(5, bodies[3], t5, [aActive, bActive, cActive], [{ deviceId: DEVICE_IDS.D, reason: "VETO" }]), {
    kind: "DSK",
    deviceId: A,
  });
  // v6: MIK revokes B (only the MIK may revoke an ACTIVE device).
  const t6 = t5 + 600_000;
  push("v6-revoke-mik", list(6, bodies[4], t6, [aActive, cActive], [{ deviceId: B, reason: "REVOKE" }]), { kind: "MIK" });
  // v7 (round 9): A makes the account stricter on its own — longer wait, adds need two devices.
  const t7 = t6 + 600_000;
  push("v7-policy-strengthen-dsk", list(7, bodies[5], t7, [aActive, cActive], [], STRICT_POLICY), { kind: "DSK", deviceId: A });
  return { steps, bodies };
}

type BadSignature = {
  name: string;
  signedHex: string;
  pinnedMik: string;
  dsk: Record<string, string>;
};

function flip(b: Uint8Array, i: number): Uint8Array {
  const c = new Uint8Array(b);
  c[i] ^= 0x01;
  return c;
}

function badSignatures(bodies: Uint8Array[]): BadSignature[] {
  const A = DEVICE_IDS.A, B = DEVICE_IDS.B;
  const keysV1 = { [A]: bytesToHex(dskPub("A")) };
  const keysV2 = { [A]: bytesToHex(dskPub("A")), [B]: bytesToHex(dskPub("B")) };
  const pinned = bytesToHex(mikPublic);
  const out: BadSignature[] = [];
  const msg2 = listSigMessage(bodies[1]);
  const goodSig2 = signP256Software(dskPriv.A, msg2);
  out.push({
    name: "dsk-signature-bit-flipped",
    signedHex: bytesToHex(encodeSignedDeviceList(bodies[1], { kind: "DSK", deviceId: A }, [flip(goodSig2, 10)])),
    pinnedMik: pinned,
    dsk: keysV1,
  });
  out.push({
    name: "dsk-signed-by-unlisted-key-claiming-A",
    signedHex: bytesToHex(
      encodeSignedDeviceList(bodies[1], { kind: "DSK", deviceId: A }, [signP256Software(dskPriv.E, msg2)]),
    ),
    pinnedMik: pinned,
    dsk: keysV1,
  });
  out.push({
    name: "dsk-signer-not-in-previous-list",
    signedHex: bytesToHex(
      encodeSignedDeviceList(bodies[1], { kind: "DSK", deviceId: DEVICE_IDS.E }, [signP256Software(dskPriv.E, msg2)]),
    ),
    pinnedMik: pinned,
    dsk: keysV1,
  });
  // A valid v2 signature replayed over a different body (v3's).
  out.push({
    name: "signature-replayed-on-other-body",
    signedHex: bytesToHex(encodeSignedDeviceList(bodies[2], { kind: "DSK", deviceId: A }, [goodSig2])),
    pinnedMik: pinned,
    dsk: keysV2,
  });
  const msg3 = listSigMessage(bodies[2]);
  const [lo, hi] = B < A ? (["B", "A"] as const) : (["A", "B"] as const);
  const sigLo = signP256Software(dskPriv[lo], msg3);
  out.push({
    name: "dsk2-same-device-signed-twice",
    signedHex: bytesToHex(
      encodeSignedDeviceList(bodies[2], { kind: "DSK2", deviceIdA: DEVICE_IDS[lo], deviceIdB: DEVICE_IDS[hi] }, [sigLo, sigLo]),
    ),
    pinnedMik: pinned,
    dsk: keysV2,
  });
  const msg6 = listSigMessage(bodies[5]);
  out.push({
    name: "mik-change-signed-by-attacker-mik",
    signedHex: bytesToHex(encodeSignedDeviceList(bodies[5], { kind: "MIK" }, [signEd25519(attackerMikSeed, msg6)])),
    pinnedMik: pinned,
    dsk: {},
  });
  out.push({
    name: "mik-signature-bit-flipped",
    signedHex: bytesToHex(encodeSignedDeviceList(bodies[5], { kind: "MIK" }, [flip(signEd25519(mikSeed, msg6), 40)])),
    pinnedMik: pinned,
    dsk: {},
  });
  return out;
}

type CertCase = { name: string; bodyHex: string; uskCertValid: boolean; devices: Record<string, boolean> };

function certCases(): CertCase[] {
  const out: CertCase[] = [];
  const add = (name: string, l: DeviceList, uskOk: boolean, expect: Partial<Record<Label, boolean>>) => {
    const body = encodeDeviceList(l);
    out.push({
      name,
      bodyHex: bytesToHex(body),
      uskCertValid: uskOk,
      devices: Object.fromEntries(Object.entries(expect).map(([k, v]) => [DEVICE_IDS[k as Label], v])),
    });
  };
  const a = device("A", { state: "ACTIVE", addedInVersion: 1 });
  add("all-valid", list(2, seed("prev"), T0, [a, device("B", { state: "ACTIVE", addedInVersion: 2, endorser: "A" })]), true, {
    A: true,
    B: true,
  });
  add("usk-cert-wrong", { ...list(1, null, T0, [a]), uskCertSig: flip(uskCertSig, 3) }, false, { A: true });
  add(
    "mik-cert-bit-flipped",
    list(1, null, T0, [{ ...a, dskCert: { kind: "MIK", sig: flip((a.dskCert as { sig: Uint8Array }).sig, 7) } }]),
    true,
    { A: false },
  );
  // Cert valid for another hw level → the level was tampered with.
  add("hw-level-tampered", list(1, null, T0, [{ ...a, hwLevel: "SOFTWARE" }]), true, { A: false });
  // Identity key swapped under a valid cert.
  add("identity-key-swapped", list(1, null, T0, [{ ...a, identityKey: identityKey("E") }]), true, { A: false });
  // Endorsed by a device that is not in the list.
  add(
    "endorser-missing",
    list(2, seed("prev"), T0, [a, device("C", { state: "ACTIVE", addedInVersion: 2, endorser: "E" })]),
    true,
    { A: true, C: false },
  );
  // Endorsed by a device that is still PENDING at issuedAt.
  const bPending = device("B", { state: "PENDING", addedInVersion: 2, activatesAt: T0 + H48, endorser: "A" });
  add(
    "endorser-still-pending",
    list(3, seed("prev"), T0 + 1000, [a, bPending, device("C", { state: "PENDING", addedInVersion: 3, activatesAt: T0 + 2 * H48, endorser: "B" })]),
    true,
    { A: true, B: true, C: false },
  );
  // Same endorser after its window: it now counts as active → chain valid.
  add(
    "endorser-matured-pending",
    list(3, seed("prev"), T0 + H48, [a, bPending, device("C", { state: "PENDING", addedInVersion: 3, activatesAt: T0 + 3 * H48, endorser: "B" })]),
    true,
    { A: true, B: true, C: true },
  );
  // Endorsement signed by the right device but over another device id.
  const cGood = device("C", { state: "ACTIVE", addedInVersion: 2, endorser: "A" });
  const eMoved = { ...device("E", { state: "ACTIVE", addedInVersion: 2, endorser: "A" }), dskCert: cGood.dskCert };
  add("endorsement-for-other-device", list(2, seed("prev"), T0, [a, eMoved]), true, { A: true, E: false });
  // Endorsement cycle B <-> C (neither reaches the MIK).
  const bE = device("B", { state: "ACTIVE", addedInVersion: 2, endorser: "C" });
  const cE = device("C", { state: "ACTIVE", addedInVersion: 2, endorser: "B" });
  add("endorsement-cycle", list(2, seed("prev"), T0, [a, bE, cE]), true, { A: true, B: false, C: false });
  // DSK that is not a point on P-256 (valid prefix) → rejected even with a "valid" cert.
  const offCurve = concatBytes(Uint8Array.of(0x04), new Uint8Array(64).fill(0x11));
  const fOff = { ...certFields("E"), dskPublic: offCurve };
  const eOff: DeviceEntry = {
    ...device("E", { state: "ACTIVE", addedInVersion: 2 }),
    dskPublic: offCurve,
    dskCert: { kind: "MIK", sig: signEd25519(mikSeed, dskCertMessage(fOff)) },
  };
  add("dsk-not-on-curve", list(2, seed("prev"), T0, [a, eOff]), true, { A: true, E: false });
  return out;
}

type Malformed = { name: string; kind: "body" | "signed"; hex: string; error: DeviceListErrorCode };

function patch(b: Uint8Array, at: number, bytes: number[]): Uint8Array {
  const c = new Uint8Array(b);
  c.set(bytes, at);
  return c;
}

const be64 = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, false);
  return [...b];
};

function malformed(bodies: Uint8Array[]): Malformed[] {
  const out: Malformed[] = [];
  const body = (name: string, bytes: Uint8Array, error: DeviceListErrorCode) =>
    out.push({ name, kind: "body", hex: bytesToHex(bytes), error });
  const signed = (name: string, bytes: Uint8Array, error: DeviceListErrorCode) =>
    out.push({ name, kind: "signed", hex: bytesToHex(bytes), error });

  const b1 = bodies[0]; // v1: one MIK-certified device A, no activatesAt, 24-byte name
  const D0 = 199; // first device offset (193-byte header + 4-byte policy + u16 count)
  body("empty", new Uint8Array(0), "TRUNCATED");
  body("truncated-header", b1.slice(0, 100), "TRUNCATED");
  body("truncated-last-byte", b1.slice(0, b1.length - 1), "TRUNCATED");
  body("trailing-byte", concatBytes(b1, Uint8Array.of(0)), "TRAILING_BYTES");
  body("unknown-format-version", patch(b1, 0, [3]), "UNKNOWN_FORMAT_VERSION");
  body("format-1-no-longer-accepted", patch(b1, 0, [1]), "UNKNOWN_FORMAT_VERSION");
  body("window-below-24h", patch(b1, 193, [0, 23]), "BAD_VALUE");
  body("window-above-168h", patch(b1, 193, [0, 169]), "BAD_VALUE");
  body("window-zero", patch(b1, 193, [0, 0]), "BAD_VALUE");
  body("bad-add-mode-zero", patch(b1, 195, [0]), "BAD_ENUM");
  body("bad-add-mode", patch(b1, 195, [3]), "BAD_ENUM");
  body("bad-remove-by-devices-zero", patch(b1, 196, [0]), "BAD_ENUM");
  body("bad-remove-by-devices", patch(b1, 196, [3]), "BAD_ENUM");
  body("version-zero", patch(b1, 17, be64(0n)), "BAD_VALUE");
  body("version-above-2^53", patch(b1, 17, be64(1n << 53n)), "BAD_VALUE");
  body("v1-nonzero-prevhash", patch(b1, 25, [1]), "BAD_VALUE");
  body("v2-zero-prevhash", patch(bodies[1], 25, new Array(32).fill(0)), "BAD_VALUE");
  body("issuedAt-negative", patch(b1, 57, new Array(8).fill(0xff)), "BAD_VALUE");
  body("zero-devices", patch(b1, 197, [0, 0]), "BAD_VALUE");
  body("too-many-devices", patch(b1, 197, [0, MAX_DEVICES + 1]), "TOO_MANY");
  body("bad-identity-key-prefix", patch(b1, D0 + 16, [0x06]), "BAD_KEY_PREFIX");
  body("bad-dsk-prefix", patch(b1, D0 + 49, [0x03]), "BAD_KEY_PREFIX");
  body("bad-cert-kind", patch(b1, D0 + 114, [3]), "BAD_ENUM");
  body("bad-hw-level", patch(b1, D0 + 179, [0]), "BAD_ENUM");
  body("bad-state", patch(b1, D0 + 180, [7]), "BAD_ENUM");
  body("addedInVersion-zero", patch(b1, D0 + 181, be64(0n)), "BAD_VALUE");
  body("bad-activatesAt-flag", patch(b1, D0 + 189, [2]), "BAD_FLAG");
  body("encName-too-long", patch(b1, D0 + 190, [(MAX_ENC_NAME + 1) >> 8, (MAX_ENC_NAME + 1) & 0xff]), "BAD_LENGTH");
  body("too-many-removed", patch(b1, b1.length - 2, [0, MAX_REMOVED + 1]), "TOO_MANY");
  const b5 = bodies[4];
  body("bad-removed-reason", patch(b5, b5.length - 1, [9]), "BAD_ENUM");

  // Semantic violations that need a re-encode (written without canonicalisation).
  const base = decodeDeviceList(bodies[2]); // v3: A, B, C (sorted)
  const [d0, d1] = base.devices;
  body("devices-not-ascending", encodeDeviceListUnchecked({ ...base, devices: [d1, d0, ...base.devices.slice(2)] }), "NOT_CANONICAL_ORDER");
  body("duplicate-device", encodeDeviceListUnchecked({ ...base, devices: [d0, d0] }), "DUPLICATE_ID");
  const v5 = decodeDeviceList(bodies[4]);
  const ids = [DEVICE_IDS.D, DEVICE_IDS.E].sort((x, y) => (uuidToBytes(x)[0] < uuidToBytes(y)[0] ? -1 : 1));
  body(
    "removed-not-ascending",
    encodeDeviceListUnchecked({
      ...v5,
      removed: [
        { deviceId: ids[1], reason: "VETO" },
        { deviceId: ids[0], reason: "VETO" },
      ],
    }),
    "NOT_CANONICAL_ORDER",
  );
  body(
    "removed-device-still-listed",
    encodeDeviceListUnchecked({ ...v5, removed: [{ deviceId: v5.devices[0].deviceId, reason: "REVOKE" }] }),
    "DUPLICATE_ID",
  );
  body(
    "pending-without-activatesAt",
    encodeDeviceListUnchecked({ ...base, devices: [{ ...d0, state: "PENDING", activatesAt: null }, ...base.devices.slice(1)] }),
    "BAD_VALUE",
  );
  body(
    "addedInVersion-above-version",
    encodeDeviceListUnchecked({ ...base, devices: [{ ...d0, addedInVersion: base.version + 1 }, ...base.devices.slice(1)] }),
    "BAD_VALUE",
  );
  body(
    "self-endorsement",
    encodeDeviceListUnchecked({
      ...base,
      devices: [{ ...d0, dskCert: { kind: "ENDORSED", endorserDeviceId: d0.deviceId, sig: new Uint8Array(64) } }, ...base.devices.slice(1)],
    }),
    "BAD_VALUE",
  );

  // Signed envelope.
  const sig = new Uint8Array(64).fill(0xab);
  const raw = (kind: number, ids: string[], len: number, b: Uint8Array, sigs: Uint8Array[]) => {
    const w = new ByteWriter().u8(1).u8(kind);
    for (const id of ids) w.bytes(uuidToBytes(id));
    w.u32(len).bytes(b);
    for (const s of sigs) w.bytes(s);
    return w.finish();
  };
  const [lo, hi] = [DEVICE_IDS.A, DEVICE_IDS.B].sort((x, y) => (uuidToBytes(x)[0] < uuidToBytes(y)[0] ? -1 : 1));
  const okMik = raw(1, [], b1.length, b1, [sig]);
  signed("signed-empty", new Uint8Array(0), "TRUNCATED");
  signed("signed-unknown-format-version", patch(okMik, 0, [2]), "UNKNOWN_FORMAT_VERSION");
  signed("signed-bad-signer-kind", patch(okMik, 1, [4]), "BAD_ENUM");
  signed("signed-dsk2-same-signer-twice", raw(3, [lo, lo], b1.length, b1, [sig, sig]), "DUPLICATE_ID");
  signed("signed-dsk2-signers-not-ascending", raw(3, [hi, lo], b1.length, b1, [sig, sig]), "NOT_CANONICAL_ORDER");
  signed("signed-body-len-zero", raw(1, [], 0, new Uint8Array(0), [sig]), "BAD_LENGTH");
  signed("signed-body-len-too-big", raw(1, [], MAX_BODY_BYTES + 1, b1, [sig]), "BAD_LENGTH");
  signed("signed-body-shorter-than-len", raw(1, [], b1.length + 64 + 1, b1, [sig]), "TRUNCATED");
  signed("signed-truncated-signature", okMik.slice(0, okMik.length - 1), "TRUNCATED");
  signed("signed-dsk2-missing-second-signature", raw(3, [lo, hi], b1.length, b1, [sig]), "TRUNCATED");
  signed("signed-trailing-byte", concatBytes(okMik, Uint8Array.of(0)), "TRAILING_BYTES");
  const badBody = patch(b1, D0 + 180, [7]);
  signed("signed-malformed-body", raw(1, [], badBody.length, badBody, [sig]), "BAD_ENUM");
  return out;
}

export function generateDeviceListVectors() {
  const { steps, bodies } = chain();
  const devices = Object.fromEntries(
    (Object.keys(DEVICE_IDS) as Label[]).map((l) => [
      l,
      {
        deviceId: DEVICE_IDS[l] as string,
        dskPrivate: bytesToHex(dskPriv[l]),
        dskPublic: bytesToHex(dskPub(l)),
        identityKey: bytesToHex(identityKey(l)),
        hwLevel: hwLevels[l],
      },
    ]),
  );
  return {
    description:
      "gdot device list v2 — canonical encoding, hashes and signatures. Generated by lib/test/identity-vectors.ts; consumed by vitest (lib/identity) and xUnit (server/GdotChat.Tests/Identity). Do not edit by hand.",
    formatVersion: 2,
    domains: {
      listHash: DOMAIN_LIST_HASH,
      listSig: DOMAIN_LIST_SIG,
      uskCert: DOMAIN_USK_CERT,
      dskCert: DOMAIN_DSK_CERT,
      dskEndorse: DOMAIN_DSK_ENDORSE,
    },
    limits: { maxDevices: MAX_DEVICES, maxRemoved: MAX_REMOVED, maxEncName: MAX_ENC_NAME, maxBodyBytes: MAX_BODY_BYTES },
    accountId: VECTOR_ACCOUNT_ID,
    keys: {
      mik: { seed: bytesToHex(mikSeed), public: bytesToHex(mikPublic) },
      usk: { seed: bytesToHex(uskSeed), public: bytesToHex(uskPublic) },
      attackerMik: { seed: bytesToHex(attackerMikSeed), public: bytesToHex(ed25519PublicFromSeed(attackerMikSeed)) },
      devices,
    },
    chain: steps,
    badSignatures: badSignatures(bodies),
    certCases: certCases(),
    malformed: malformed(bodies),
  };
}

export type DeviceListVectors = ReturnType<typeof generateDeviceListVectors>;

export function serializeVectors(v: DeviceListVectors): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

/** Building blocks shared with lib/test/identity-transition-vectors.ts (same deterministic keys). */
export const vectorKit = {
  DEVICE_IDS,
  T0,
  H48,
  seed,
  mikSeed,
  uskSeed,
  attackerMikSeed,
  dskPriv,
  dskPub,
  identityKey,
  certFields,
  device,
  list,
  signBody,
  chain,
};
