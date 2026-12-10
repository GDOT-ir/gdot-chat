/**
 * Deterministic generator for test-vectors/identity/device-list-transitions-v2.json: pairs of
 * (accepted previous version, candidate next version) with the verdict of the transition
 * rules — "OK" or the exact error code. Consumed by lib/identity/transition.test.ts and
 * server/GdotChat.Tests/Identity/DeviceListValidatorTests.cs, so the client and the server
 * accept and reject exactly the same lists.
 * Regenerate: GDOT_WRITE_VECTORS=1 npx vitest run lib/identity/transition.test.ts
 */
import { bytesToHex, concatBytes } from "@/lib/identity/bytes";
import { decodeSignedDeviceList, encodeDeviceList, encodeDeviceListUnchecked, encodeSignedDeviceList } from "@/lib/identity/codec";
import { dskCertMessage, dskEndorseMessage, listHash, listSigMessage, uskCertMessage } from "@/lib/identity/hash";
import { ed25519PublicFromSeed, signEd25519, signP256Software } from "@/lib/identity/signatures";
import { PENDING_WINDOW_MS, type TransitionErrorCode } from "@/lib/identity/transition";
import { DEFAULT_POLICY, type DeviceEntry, type DeviceList, type DevicePolicy, type ListSigner, type SignedDeviceList } from "@/lib/identity/types";
import { STRICT_POLICY, vectorKit } from "@/lib/test/identity-vectors";

const K = vectorKit;
const ID = K.DEVICE_IDS;
type Label = keyof typeof ID;

export type TransitionCase = {
  name: string;
  prevSignedHex: string | null;
  nextSignedHex: string;
  expect: "OK" | TransitionErrorCode;
};

function dsk2(a: Label, b: Label): ListSigner {
  const [x, y] = ID[a] < ID[b] ? [ID[a], ID[b]] : [ID[b], ID[a]];
  return { kind: "DSK2", deviceIdA: x, deviceIdB: y };
}

function sign(l: DeviceList, signer: ListSigner, opts: { mikSeed?: Uint8Array; unchecked?: boolean; dskOverride?: Uint8Array } = {}): Uint8Array {
  const body = opts.unchecked ? encodeDeviceListUnchecked(l) : encodeDeviceList(l);
  const msg = listSigMessage(body);
  let sigs: Uint8Array[];
  if (signer.kind === "MIK") sigs = [signEd25519(opts.mikSeed ?? K.mikSeed, msg)];
  else if (opts.dskOverride) sigs = (signer.kind === "DSK" ? [0] : [0, 1]).map(() => signP256Software(opts.dskOverride!, msg));
  else sigs = K.signBody(body, signer);
  return encodeSignedDeviceList(body, signer, sigs);
}

function mikCert(l: Label, over: Partial<ReturnType<typeof K.certFields>> = {}): DeviceEntry["dskCert"] {
  return { kind: "MIK", sig: signEd25519(K.mikSeed, dskCertMessage({ ...K.certFields(l), ...over })) };
}

export function generateTransitionVectors() {
  const { steps } = K.chain();
  const signed = steps.map((s) => decodeSignedDeviceList(Buffer.from(s.signedHex, "hex")));
  const hex = (b: Uint8Array) => bytesToHex(b);
  const cases: TransitionCase[] = [];
  const add = (name: string, prev: SignedDeviceList | null, next: Uint8Array, expect: TransitionCase["expect"]) =>
    cases.push({ name, prevSignedHex: prev ? hex(encodeSignedDeviceList(prev.body, prev.signer, prev.sigs)) : null, nextSignedHex: hex(next), expect });

  // ── The honest chain: every step is accepted. ──
  steps.forEach((s, i) => add(`chain-${s.name}`, i === 0 ? null : signed[i - 1]!, Buffer.from(s.signedHex, "hex"), "OK"));

  const [v1, v2, v3] = [signed[0]!, signed[1]!, signed[2]!];
  const L1 = v1.list, L2 = v2.list, L3 = v3.list;
  const next = (prev: SignedDeviceList, over: Partial<DeviceList>): DeviceList => ({
    ...prev.list,
    version: prev.list.version + 1,
    prevHash: listHash(prev.body),
    issuedAt: prev.list.issuedAt + 60_000,
    removed: [],
    ...over,
  });
  const dev = (l: DeviceList, label: Label) => l.devices.find((d) => d.deviceId === ID[label])!;
  const A = dev(L1, "A");

  // ── Genesis ──
  add("genesis-signed-by-dsk", null, sign(L1, { kind: "DSK", deviceId: ID.A }), "GENESIS_INVALID");
  add(
    "genesis-with-pending-device",
    null,
    sign({ ...L1, devices: [{ ...A, state: "PENDING", activatesAt: L1.issuedAt + PENDING_WINDOW_MS }] }, { kind: "MIK" }),
    "GENESIS_INVALID",
  );
  add("genesis-version-2", null, sign({ ...L1, version: 2, prevHash: K.seed("x") }, { kind: "MIK" }), "GENESIS_INVALID");
  add("genesis-signed-by-other-mik", null, sign(L1, { kind: "MIK" }, { mikSeed: K.attackerMikSeed }), "BAD_SIGNATURE");
  const badUsk = new Uint8Array(L1.uskCertSig);
  badUsk[0] ^= 1;
  add("genesis-bad-usk-cert", null, sign({ ...L1, uskCertSig: badUsk }, { kind: "MIK" }), "BAD_CERT");

  // ── Envelope / chain linkage ──
  add("account-mismatch", v1, sign(next(v1, { accountId: "00000000-0000-4000-8000-000000000001" }), { kind: "MIK" }), "ACCOUNT_MISMATCH");
  add("replay-same-version", v2, Buffer.from(steps[1]!.signedHex, "hex"), "VERSION_NOT_NEXT");
  add("version-gap", v1, Buffer.from(steps[2]!.signedHex, "hex"), "VERSION_NOT_NEXT");
  add("prev-hash-of-older-version", v2, sign({ ...L3, prevHash: listHash(v1.body) }, dsk2("A", "B")), "PREV_HASH_MISMATCH");
  add("issued-at-not-increasing", v2, sign({ ...L3, issuedAt: L2.issuedAt }, dsk2("A", "B")), "ISSUED_AT_NOT_INCREASING");
  const attackerPub = ed25519PublicFromSeed(K.attackerMikSeed);
  add("mik-replaced", v1, sign(next(v1, { mikPublic: attackerPub }), { kind: "MIK" }, { mikSeed: K.attackerMikSeed }), "MIK_CHANGED");

  // ── Signers ──
  const renamed = (l: DeviceList, label: Label) => l.devices.map((d) => (d.deviceId === ID[label] ? { ...d, encName: K.seed(`renamed-${label}`).slice(0, 8) } : d));
  add("pending-device-signs", v2, sign(next(v2, { devices: renamed(L2, "A") }), { kind: "DSK", deviceId: ID.B }), "SIGNER_NOT_ACTIVE");
  add("unknown-device-signs", v1, sign(next(v1, { devices: renamed(L1, "A") }), { kind: "DSK", deviceId: ID.E }), "SIGNER_NOT_ACTIVE");
  add(
    "dsk-signature-by-wrong-key",
    v1,
    sign(next(v1, { devices: renamed(L1, "A") }), { kind: "DSK", deviceId: ID.A }, { dskOverride: K.dskPriv.E }),
    "BAD_SIGNATURE",
  );
  add("mik-signature-by-wrong-key", v1, sign(next(v1, { devices: renamed(L1, "A") }), { kind: "MIK" }, { mikSeed: K.attackerMikSeed }), "BAD_SIGNATURE");
  add("rename-by-dsk", v1, sign(next(v1, { devices: renamed(L1, "A") }), { kind: "DSK", deviceId: ID.A }), "OK");

  // ── USK ──
  const usk2 = ed25519PublicFromSeed(K.seed("usk-2"));
  const usk2Cert = signEd25519(K.mikSeed, uskCertMessage(L1.accountId, usk2));
  add("usk-rotation-by-dsk", v1, sign(next(v1, { uskPublic: usk2, uskCertSig: usk2Cert }), { kind: "DSK", deviceId: ID.A }), "USK_CHANGE_NEEDS_MIK");
  // Phase 2 round 8: a USK rotation must re-seal (or clear) every carried-over device name.
  const resealedAll = (l: DeviceList, tag: string) =>
    l.devices.map((d) => (d.encName.length > 0 ? { ...d, encName: K.seed(`resealed-${tag}-${d.deviceId}`).slice(0, d.encName.length) } : d));
  add("usk-rotation-by-mik", v1, sign(next(v1, { uskPublic: usk2, uskCertSig: usk2Cert, devices: resealedAll(L1, "v1") }), { kind: "MIK" }), "OK");
  add("usk-rotation-by-mik-names-not-resealed", v1, sign(next(v1, { uskPublic: usk2, uskCertSig: usk2Cert }), { kind: "MIK" }), "USK_ROTATION_NAMES_NOT_RESEALED");
  add(
    "usk-rotation-by-mik-names-cleared",
    v1,
    sign(next(v1, { uskPublic: usk2, uskCertSig: usk2Cert, devices: L1.devices.map((d) => ({ ...d, encName: new Uint8Array(0) })) }), { kind: "MIK" }),
    "OK",
  );
  const badUsk2Cert = new Uint8Array(usk2Cert);
  badUsk2Cert[5] ^= 1;
  add("usk-rotation-bad-cert", v1, sign(next(v1, { uskPublic: usk2, uskCertSig: badUsk2Cert, devices: resealedAll(L1, "bad") }), { kind: "MIK" }), "BAD_CERT");
  const usk2ByAttacker = signEd25519(K.attackerMikSeed, uskCertMessage(L1.accountId, usk2));
  add(
    "usk-rotation-cert-by-other-mik",
    v1,
    sign(next(v1, { uskPublic: usk2, uskCertSig: usk2ByAttacker, devices: resealedAll(L1, "att") }), { kind: "MIK" }),
    "BAD_CERT",
  );

  // ── Removal (v3 = A, B, C all ACTIVE; C endorsed by A) ──
  const without = (l: DeviceList, ...labels: Label[]) => l.devices.filter((d) => !labels.some((x) => ID[x] === d.deviceId));
  add("device-vanishes-without-removed-entry", v3, sign(next(v3, { devices: without(L3, "B") }), { kind: "MIK" }), "REMOVED_SET_MISMATCH");
  add(
    "removed-entry-for-unknown-device",
    v3,
    sign(next(v3, { removed: [{ deviceId: ID.E, reason: "REVOKE" }] }), { kind: "MIK" }),
    "REMOVED_SET_MISMATCH",
  );
  add(
    "veto-of-active-device",
    v3,
    sign(next(v3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "VETO" }] }), { kind: "DSK", deviceId: ID.A }),
    "VETO_NOT_PENDING",
  );
  add(
    "dsk-revokes-active-device",
    v3,
    sign(next(v3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "DSK", deviceId: ID.A }),
    "DSK_CANNOT_REVOKE",
  );
  add(
    "dsk2-revokes-active-device",
    v3,
    sign(next(v3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), dsk2("A", "C")),
    "DSK_CANNOT_REVOKE",
  );
  // Step 11: signed logout — a device removes itself with its own DSK.
  add(
    "dsk-removes-itself",
    v3,
    sign(next(v3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "DSK", deviceId: ID.B }),
    "OK",
  );
  add(
    "dsk-removes-itself-and-another",
    v3,
    sign(
      next(v3, { devices: without(L3, "B", "C"), removed: [{ deviceId: ID.B, reason: "REVOKE" }, { deviceId: ID.C, reason: "REVOKE" }] }),
      { kind: "DSK", deviceId: ID.B },
    ),
    "DSK_CANNOT_REVOKE",
  );
  add(
    "endorser-removes-itself-leaving-endorsed-devices",
    v3,
    sign(next(v3, { devices: without(L3, "A"), removed: [{ deviceId: ID.A, reason: "REVOKE" }] }), { kind: "DSK", deviceId: ID.A }),
    "ENDORSER_REMOVED_NOT_RECERTIFIED",
  );
  add(
    "mik-revokes-active-device",
    v3,
    sign(next(v3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "MIK" }),
    "OK",
  );
  // Phase 2 round 8: revoke with the recovery code + new USK + re-sealed names in ONE version.
  const usk3 = ed25519PublicFromSeed(K.seed("usk-3"));
  const usk3Cert = signEd25519(K.mikSeed, uskCertMessage(L3.accountId, usk3));
  const keptAfterB = { ...L3, devices: without(L3, "B") };
  add(
    "mik-revokes-with-usk-rotation-and-resealed-names",
    v3,
    sign(next(v3, { uskPublic: usk3, uskCertSig: usk3Cert, devices: resealedAll(keptAfterB, "v4"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "MIK" }),
    "OK",
  );
  add(
    "mik-revokes-with-usk-rotation-keeping-old-names",
    v3,
    sign(next(v3, { uskPublic: usk3, uskCertSig: usk3Cert, devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "MIK" }),
    "USK_ROTATION_NAMES_NOT_RESEALED",
  );
  add(
    "mik-revokes-with-usk-rotation-one-name-not-resealed",
    v3,
    sign(
      next(v3, {
        uskPublic: usk3,
        uskCertSig: usk3Cert,
        devices: resealedAll(keptAfterB, "half").map((d) => (d.deviceId === ID.C ? dev(L3, "C") : d)),
        removed: [{ deviceId: ID.B, reason: "REVOKE" }],
      }),
      { kind: "MIK" },
    ),
    "USK_ROTATION_NAMES_NOT_RESEALED",
  );
  add(
    "dsk-revokes-with-usk-rotation",
    v3,
    sign(next(v3, { uskPublic: usk3, uskCertSig: usk3Cert, devices: resealedAll(keptAfterB, "dsk"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "DSK", deviceId: ID.A }),
    "USK_CHANGE_NEEDS_MIK",
  );
  // Decision (1): revoking the endorser A requires re-certifying C with the MIK in the same version.
  add(
    "revoke-endorser-without-recertification",
    v3,
    sign(next(v3, { devices: without(L3, "A"), removed: [{ deviceId: ID.A, reason: "REVOKE" }] }), { kind: "MIK" }),
    "ENDORSER_REMOVED_NOT_RECERTIFIED",
  );
  // A endorsed both B (v2) and C (v3): both must be re-certified.
  const cRecert = { ...dev(L3, "C"), dskCert: mikCert("C") };
  const bRecert = { ...dev(L3, "B"), dskCert: mikCert("B") };
  add(
    "revoke-endorser-with-mik-recertification",
    v3,
    sign(
      next(v3, { devices: [bRecert, cRecert], removed: [{ deviceId: ID.A, reason: "REVOKE" }] }),
      { kind: "MIK" },
    ),
    "OK",
  );
  add(
    "revoke-endorser-recertifying-only-one-of-two",
    v3,
    sign(
      next(v3, { devices: [dev(L3, "B"), cRecert], removed: [{ deviceId: ID.A, reason: "REVOKE" }] }),
      { kind: "MIK" },
    ),
    "ENDORSER_REMOVED_NOT_RECERTIFIED",
  );
  // Re-endorsing C by B instead of the MIK is also a certificate change: MIK only.
  const cByB: DeviceEntry = {
    ...dev(L3, "C"),
    dskCert: {
      kind: "ENDORSED",
      endorserDeviceId: ID.B,
      sig: signP256Software(K.dskPriv.B, dskEndorseMessage({ ...K.certFields("C"), endorserDeviceId: ID.B })),
    },
  };
  add("cert-change-by-dsk", v3, sign(next(v3, { devices: without(L3, "C").concat(cByB) }), { kind: "DSK", deviceId: ID.A }), "CERT_CHANGE_NEEDS_MIK");
  add("cert-change-by-mik", v3, sign(next(v3, { devices: without(L3, "C").concat(cByB) }), { kind: "MIK" }), "OK");

  // ── Carried devices ──
  const aSoftware = { ...A, hwLevel: "SOFTWARE" as const, dskCert: mikCert("A", { hwLevel: "SOFTWARE" }) };
  add("hw-level-downgraded", v1, sign(next(v1, { devices: [aSoftware] }), { kind: "MIK" }), "DEVICE_IMMUTABLE_CHANGED");
  const aIdk = concatBytes(Uint8Array.of(5), K.seed("identity-A-2"));
  // Step 10: identity-key rotation is a MIK operation with a fresh MIK certificate over the new key.
  add(
    "identity-key-rotated-by-mik",
    v1,
    sign(next(v1, { devices: [{ ...A, identityKey: aIdk, dskCert: mikCert("A", { identityKey: aIdk }) }] }), { kind: "MIK" }),
    "OK",
  );
  add(
    "identity-key-rotated-by-dsk",
    v1,
    sign(next(v1, { devices: [{ ...A, identityKey: aIdk, dskCert: mikCert("A", { identityKey: aIdk }) }] }), { kind: "DSK", deviceId: ID.A }),
    "DEVICE_IMMUTABLE_CHANGED",
  );
  add(
    "identity-key-swapped-keeping-old-cert",
    v1,
    sign(next(v1, { devices: [{ ...A, identityKey: aIdk }] }), { kind: "MIK" }),
    "DEVICE_IMMUTABLE_CHANGED",
  );
  const back = L3.devices.map((d) => (d.deviceId === ID.C ? { ...d, state: "PENDING" as const, activatesAt: L3.issuedAt + 60_000 + PENDING_WINDOW_MS } : d));
  add("active-back-to-pending", v3, sign(next(v3, { devices: back }), { kind: "MIK" }), "ILLEGAL_STATE_CHANGE");
  const bEarly = (l: DeviceList) => l.devices.map((d) => (d.deviceId === ID.B ? { ...d, state: "ACTIVE" as const } : d));
  add("early-activation-by-dsk", v2, sign(next(v2, { devices: bEarly(L2) }), { kind: "DSK", deviceId: ID.A }), "EARLY_ACTIVATION_NEEDS_MIK_OR_TWO_DEVICES");
  add("early-activation-by-mik", v2, sign(next(v2, { devices: bEarly(L2) }), { kind: "MIK" }), "OK");
  const bWindow = L2.devices.map((d) => (d.deviceId === ID.B ? { ...d, activatesAt: d.activatesAt! - 1 } : d));
  add("pending-window-shortened", v2, sign(next(v2, { devices: bWindow }), { kind: "DSK", deviceId: ID.A }), "ILLEGAL_STATE_CHANGE");

  // ── Adding (prev v1 = only A) ──
  const t = L1.issuedAt + 60_000;
  const bNew = (o: Parameters<typeof K.device>[1]) => K.device("B", o);
  add(
    "add-pending-wrong-added-in-version",
    v1,
    sign(next(v1, { devices: [A, bNew({ state: "PENDING", addedInVersion: 1, activatesAt: t + PENDING_WINDOW_MS, endorser: "A" })] }), { kind: "DSK", deviceId: ID.A }),
    "BAD_ADDED_IN_VERSION",
  );
  add(
    "instant-add-by-single-dsk",
    v1,
    sign(next(v1, { devices: [A, bNew({ state: "ACTIVE", addedInVersion: 2, endorser: "A" })] }), { kind: "DSK", deviceId: ID.A }),
    "INSTANT_ADD_NEEDS_MIK_OR_TWO_DEVICES",
  );
  add(
    "instant-add-by-mik",
    v1,
    sign(next(v1, { devices: [A, bNew({ state: "ACTIVE", addedInVersion: 2 })] }), { kind: "MIK" }),
    "OK",
  );
  add(
    "pending-window-24h",
    v1,
    sign(next(v1, { devices: [A, bNew({ state: "PENDING", addedInVersion: 2, activatesAt: t + PENDING_WINDOW_MS / 2, endorser: "A" })] }), { kind: "DSK", deviceId: ID.A }),
    "BAD_PENDING_WINDOW",
  );
  add(
    "instant-add-with-window",
    v1,
    sign(next(v1, { devices: [A, bNew({ state: "ACTIVE", addedInVersion: 2, activatesAt: t + PENDING_WINDOW_MS })] }), { kind: "MIK" }),
    "BAD_PENDING_WINDOW",
  );
  const forged = bNew({ state: "PENDING", addedInVersion: 2, activatesAt: t + PENDING_WINDOW_MS, endorser: "A" });
  const forgedCert: DeviceEntry = {
    ...forged,
    dskCert: { kind: "ENDORSED", endorserDeviceId: ID.A, sig: signP256Software(K.dskPriv.E, dskEndorseMessage({ ...K.certFields("B"), endorserDeviceId: ID.A })) },
  };
  add("add-with-forged-endorsement", v1, sign(next(v1, { devices: [A, forgedCert] }), { kind: "DSK", deviceId: ID.A }), "BAD_CERT");
  // A still-pending device cannot endorse a new one.
  const t2 = L2.issuedAt + 60_000;
  const eByPendingB = K.device("E", { state: "PENDING", addedInVersion: 3, activatesAt: t2 + PENDING_WINDOW_MS, endorser: "B" });
  add("add-endorsed-by-pending-device", v2, sign(next(v2, { devices: [...L2.devices, eByPendingB] }), { kind: "DSK", deviceId: ID.A }), "BAD_CERT");

  // ── Round 9: approval policies ──
  // A prev version carrying `policy` (the validator trusts prev; only the rules for next are tested).
  const withPolicy = (v: SignedDeviceList, policy: DevicePolicy): SignedDeviceList =>
    decodeSignedDeviceList(sign({ ...v.list, policy }, { kind: "MIK" }));
  const P = (over: Partial<DevicePolicy>): DevicePolicy => ({ ...DEFAULT_POLICY, ...over });
  const strict = STRICT_POLICY; // 72 h, cosign adds, no removal by devices
  const strictV3 = withPolicy(v3, strict);
  const strictV1 = withPolicy(v1, strict);

  // Genesis must carry the default policy.
  add("genesis-with-custom-policy", null, sign({ ...L1, policy: P({ pendingWindowHours: 24 }) }, { kind: "MIK" }), "GENESIS_INVALID");

  // Making it stricter: any one active device (or two, or the MIK).
  add("policy-strengthen-by-dsk", v3, sign(next(v3, { policy: strict }), { kind: "DSK", deviceId: ID.A }), "OK");
  add("policy-strengthen-by-dsk2", v3, sign(next(v3, { policy: strict }), dsk2("B", "C")), "OK");
  add("policy-strengthen-by-mik", v3, sign(next(v3, { policy: strict }), { kind: "MIK" }), "OK");
  add("policy-strengthen-window-only-by-dsk", v3, sign(next(v3, { policy: P({ pendingWindowHours: 168 }) }), { kind: "DSK", deviceId: ID.B }), "OK");
  add("policy-strengthen-by-pending-device", v2, sign(next(v2, { policy: strict }), { kind: "DSK", deviceId: ID.B }), "SIGNER_NOT_ACTIVE");
  const strictOffRemoval = P({ pendingWindowHours: 72, addMode: "cosign", removeByDevices: "cosign" });
  const cosignRemoval = withPolicy(v3, P({ removeByDevices: "cosign" }));
  add("policy-strengthen-removal-off-by-dsk", cosignRemoval, sign(next(cosignRemoval, { policy: P({ removeByDevices: "off" }) }), { kind: "DSK", deviceId: ID.A }), "OK");

  // Making it weaker: the recovery code only.
  add("policy-weaken-window-by-dsk", strictV3, sign(next(strictV3, { policy: P({ pendingWindowHours: 48, addMode: "cosign" }) }), { kind: "DSK", deviceId: ID.A }), "POLICY_WEAKEN_NEEDS_MIK");
  add("policy-weaken-window-by-dsk2", strictV3, sign(next(strictV3, { policy: P({ pendingWindowHours: 24, addMode: "cosign" }) }), dsk2("A", "B")), "POLICY_WEAKEN_NEEDS_MIK");
  add("policy-weaken-add-mode-by-dsk", strictV3, sign(next(strictV3, { policy: P({ pendingWindowHours: 72, addMode: "pending" }) }), { kind: "DSK", deviceId: ID.A }), "POLICY_WEAKEN_NEEDS_MIK");
  add("policy-weaken-removal-by-devices-by-dsk", strictV3, sign(next(strictV3, { policy: strictOffRemoval }), { kind: "DSK", deviceId: ID.A }), "POLICY_WEAKEN_NEEDS_MIK");
  add("policy-weaken-and-strengthen-in-one-by-dsk", strictV3, sign(next(strictV3, { policy: P({ pendingWindowHours: 168, addMode: "pending" }) }), { kind: "DSK", deviceId: ID.A }), "POLICY_WEAKEN_NEEDS_MIK");
  add("policy-weaken-by-mik", strictV3, sign(next(strictV3, { policy: DEFAULT_POLICY }), { kind: "MIK" }), "OK");
  add("policy-unchanged-by-dsk", strictV3, sign(next(strictV3, { devices: renamed(strictV3.list, "A") }), { kind: "DSK", deviceId: ID.A }), "OK");

  // Pending window comes from the previous list's policy.
  const bPend = (hoursMs: number, at: number) => bNew({ state: "PENDING", addedInVersion: 2, activatesAt: at + hoursMs, endorser: "A" });
  const p72Pending = withPolicy(v1, P({ pendingWindowHours: 72 }));
  const t72 = p72Pending.list.issuedAt + 60_000;
  add("pending-add-72h-policy-window", p72Pending, sign(next(p72Pending, { devices: [A, bPend(72 * 3_600_000, t72)] }), { kind: "DSK", deviceId: ID.A }), "OK");
  add("pending-add-default-window-under-72h-policy", p72Pending, sign(next(p72Pending, { devices: [A, bPend(PENDING_WINDOW_MS, t72)] }), { kind: "DSK", deviceId: ID.A }), "BAD_PENDING_WINDOW");
  const p24Pending = withPolicy(v1, P({ pendingWindowHours: 24 }));
  const t24 = p24Pending.list.issuedAt + 60_000;
  add("pending-add-24h-policy-window", p24Pending, sign(next(p24Pending, { devices: [A, bPend(24 * 3_600_000, t24)] }), { kind: "DSK", deviceId: ID.A }), "OK");
  // The window of the NEW policy does not apply to the version that introduces it.
  add(
    "pending-add-uses-previous-window-when-policy-changes-too",
    v1,
    sign(next(v1, { policy: P({ pendingWindowHours: 168 }), devices: [A, bPend(PENDING_WINDOW_MS, t)] }), { kind: "DSK", deviceId: ID.A }),
    "OK",
  );

  // addMode = cosign: no pending path; instant adds need two devices or the recovery code.
  add("cosign-mode-pending-add-by-dsk", strictV1, sign(next(strictV1, { devices: [A, bPend(72 * 3_600_000, t)] }), { kind: "DSK", deviceId: ID.A }), "PENDING_ADD_FORBIDDEN_BY_POLICY");
  add("cosign-mode-pending-add-by-mik", strictV1, sign(next(strictV1, { devices: [A, bPend(72 * 3_600_000, t)] }), { kind: "MIK" }), "PENDING_ADD_FORBIDDEN_BY_POLICY");
  add("cosign-mode-instant-add-by-single-dsk", strictV1, sign(next(strictV1, { devices: [A, bNew({ state: "ACTIVE", addedInVersion: 2, endorser: "A" })] }), { kind: "DSK", deviceId: ID.A }), "INSTANT_ADD_NEEDS_MIK_OR_TWO_DEVICES");
  add("cosign-mode-instant-add-by-mik", strictV1, sign(next(strictV1, { devices: [A, bNew({ state: "ACTIVE", addedInVersion: 2 })] }), { kind: "MIK" }), "OK");
  const dActive = K.device("D", { state: "ACTIVE", addedInVersion: 4, endorser: "A" });
  add("cosign-mode-instant-add-by-two-devices", strictV3, sign(next(strictV3, { devices: [...L3.devices, { ...dActive, addedInVersion: 4 }] }), dsk2("A", "B")), "OK");

  // removeByDevices = cosign: two OTHER active devices may remove a third (never a signer).
  const rm3 = withPolicy(v3, P({ removeByDevices: "cosign" }));
  const dropC = { devices: without(L3, "C"), removed: [{ deviceId: ID.C, reason: "REVOKE" as const }] };
  add("removal-by-two-devices-allowed", rm3, sign(next(rm3, dropC), dsk2("A", "B")), "OK");
  add("removal-by-two-devices-with-policy-off", v3, sign(next(v3, dropC), dsk2("A", "B")), "DSK_CANNOT_REVOKE");
  add("removal-by-one-device-with-policy-on", rm3, sign(next(rm3, dropC), { kind: "DSK", deviceId: ID.A }), "DSK_CANNOT_REVOKE");
  add("removal-by-two-devices-removes-a-signer", rm3, sign(next(rm3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), dsk2("A", "B")), "REMOVAL_REMOVES_SIGNER");
  add("removal-by-two-devices-removes-both-signers", rm3, sign(next(rm3, { devices: without(L3, "A", "B"), removed: [{ deviceId: ID.A, reason: "REVOKE" }, { deviceId: ID.B, reason: "REVOKE" }] }), dsk2("A", "B")), "REMOVAL_REMOVES_SIGNER");
  add("removal-by-two-devices-endorser-left-hanging", rm3, sign(next(rm3, { devices: without(L3, "A"), removed: [{ deviceId: ID.A, reason: "REVOKE" }] }), dsk2("B", "C")), "ENDORSER_REMOVED_NOT_RECERTIFIED");
  add("removal-by-two-devices-with-usk-rotation", rm3, sign(next(rm3, { ...dropC, uskPublic: usk3, uskCertSig: usk3Cert, devices: resealedAll({ ...L3, devices: dropC.devices }, "r9") }), dsk2("A", "B")), "USK_CHANGE_NEEDS_MIK");
  add("removal-by-two-devices-with-pending-signer", withPolicy(v2, P({ removeByDevices: "cosign" })), sign(next(withPolicy(v2, P({ removeByDevices: "cosign" })), { devices: without(L2, "A"), removed: [{ deviceId: ID.A, reason: "REVOKE" }] }), dsk2("A", "B")), "SIGNER_NOT_ACTIVE");
  // Turning removal-by-devices on and using it in the same version: judged under the OLD policy.
  add("removal-by-two-devices-policy-enabled-in-same-version", v3, sign(next(v3, { ...dropC, policy: P({ removeByDevices: "cosign" }) }), dsk2("A", "B")), "POLICY_WEAKEN_NEEDS_MIK");
  // The recovery code still removes anything, whatever the policy says.
  add("mik-revokes-under-strict-policy", strictV3, sign(next(strictV3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "MIK" }), "OK");
  // A device may still remove itself (signed logout) under every policy.
  add("dsk-removes-itself-under-strict-policy", strictV3, sign(next(strictV3, { devices: without(L3, "B"), removed: [{ deviceId: ID.B, reason: "REVOKE" }] }), { kind: "DSK", deviceId: ID.B }), "OK");

  return {
    description:
      "gdot device list v2 — transition rules (prev accepted version → candidate next version). Generated by lib/test/identity-transition-vectors.ts; consumed by vitest (lib/identity/transition.test.ts) and xUnit (server/GdotChat.Tests/Identity/DeviceListValidatorTests.cs). Do not edit by hand.",
    pendingWindowMs: PENDING_WINDOW_MS,
    cases,
  };
}

export type TransitionVectors = ReturnType<typeof generateTransitionVectors>;
