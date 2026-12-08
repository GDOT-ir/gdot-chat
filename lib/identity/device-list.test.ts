/**
 * Signed device list builders + derived state (step 7). Every test builds its own account
 * (fresh recovery entropy → MIK, fresh USK, per-device simulated hardware) and injects the clock,
 * so pending → active is checked without waiting 48 h.
 */
import { randomUUID } from "node:crypto";

import { randomBytes } from "@noble/hashes/utils";
import { describe, expect, it } from "vitest";

import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import {
  accountKeysOf,
  buildDeviceList,
  deriveDeviceListState,
  endorsedPendingEntry,
  genesisDeviceList,
  mikAddDevice,
  mikRevokeDevice,
  openDeviceName,
  parseSignedDeviceList,
  sealDeviceName,
  signListWithDsk,
  signListWithMik,
  type DeviceKeys,
} from "@/lib/identity/device-list";
import { deriveMik, type Mik } from "@/lib/identity/mik";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { PENDING_WINDOW_MS } from "@/lib/identity/transition";
import type { SignedDeviceList } from "@/lib/identity/types";
import { certifyUsk, generateUsk } from "@/lib/identity/usk";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

type Phone = { keys: DeviceKeys; hw: HardwareKeys };

async function phone(): Promise<Phone> {
  const hw = new HardwareKeys({ native: new MemoryNativeKeyBackend("SE"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const { publicKey, level } = await hw.createSigningKey(DSK_ALIAS);
  const identityKey = new Uint8Array([0x05, ...randomBytes(32)]);
  return { hw, keys: { deviceId: randomUUID(), identityKey, dskPublic: publicKey, hwLevel: level } };
}

async function account(t0 = 1_700_000_000_000 + Math.floor(Math.random() * 1e9)) {
  const mik: Mik = await deriveMik(generateRecoveryEntropy());
  const usk = generateUsk();
  const accountId = randomUUID();
  const acct = { accountId, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskCertSig: certifyUsk(mik, accountId, usk.publicKey) };
  const a = await phone();
  const v1 = genesisDeviceList({ mik, account: acct, device: a.keys, encName: sealDeviceName(usk.seed, a.keys.deviceId, "Phone A"), issuedAt: t0 });
  return { mik, usk, acct, a, v1: v1.signed, wire: v1.wire, t0 };
}

/** A (active) endorses B: DSK-signed version adding B PENDING for exactly 48 h. */
async function endorse(prev: SignedDeviceList, by: Phone, b: Phone, uskSeed: Uint8Array, issuedAt: number) {
  const entry = await endorsedPendingEntry({
    hardwareKeys: by.hw,
    endorserDeviceId: by.keys.deviceId,
    accountId: prev.list.accountId,
    device: b.keys,
    addedInVersion: prev.list.version + 1,
    issuedAt,
    encName: sealDeviceName(uskSeed, b.keys.deviceId, "Phone B"),
  });
  const built = buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt });
  return (await signListWithDsk(by.hw, by.keys.deviceId, built)).signed;
}

async function veto(prev: SignedDeviceList, by: Phone, deviceId: string, issuedAt: number) {
  const built = buildDeviceList({
    prev,
    account: accountKeysOf(prev.list),
    devices: prev.list.devices.filter((d) => d.deviceId !== deviceId),
    removed: [{ deviceId, reason: "VETO" }],
    issuedAt,
  });
  return (await signListWithDsk(by.hw, by.keys.deviceId, built)).signed;
}

describe("genesis (registration)", () => {
  it("one active, MIK-certified device; nothing pending or removed; the wire round-trips", async () => {
    const { v1, wire, a, mik } = await account();
    const st = deriveDeviceListState([parseSignedDeviceList(wire)], { now: () => v1.list.issuedAt, pinnedMik: mik.publicKey });
    expect(st.ok).toBe(true);
    if (!st.ok) return;
    expect(st.version).toBe(1);
    expect(st.active.map((d) => d.deviceId)).toEqual([a.keys.deviceId]);
    expect(st.active[0]!.dskCert.kind).toBe("MIK");
    expect(st.pending).toEqual([]);
    expect(st.removed).toEqual([]);
    expect(st.nextActivationAt).toBeNull();
  });

  it("an empty chain and a different pinned MIK are refused", async () => {
    const { v1 } = await account();
    const other = await deriveMik(generateRecoveryEntropy());
    expect(deriveDeviceListState([], { now: () => 0 })).toMatchObject({ ok: false, code: "EMPTY_CHAIN", at: -1 });
    expect(deriveDeviceListState([v1], { now: () => 0, pinnedMik: other.publicKey })).toMatchObject({ ok: false, code: "PINNED_MIK_MISMATCH" });
  });

  it("a list re-signed by a different MIK fails verification", async () => {
    const { v1 } = await account();
    const forger = await deriveMik(generateRecoveryEntropy());
    const forged = signListWithMik(forger, { list: v1.list, body: v1.body }).signed;
    expect(deriveDeviceListState([forged], { now: () => 0 })).toMatchObject({ ok: false, at: 0, code: "BAD_SIGNATURE" });
  });
});

describe("device names", () => {
  it("only the account's USK opens a name, and only for that device", async () => {
    const { usk } = await account();
    const id = randomUUID();
    const name = `Pixel ${randomUUID().slice(0, 6)} — ❤`;
    const sealed = sealDeviceName(usk.seed, id, `  ${name}  `);
    expect(openDeviceName(usk.seed, id, sealed)).toBe(name);
    expect(openDeviceName(generateUsk().seed, id, sealed)).toBeNull();
    expect(openDeviceName(usk.seed, randomUUID(), sealed)).toBeNull();
    expect(openDeviceName(usk.seed, id, sealed.slice(0, 20))).toBeNull();
    expect(sealDeviceName(usk.seed, id, name)).not.toEqual(sealed); // fresh nonce each time
  });

  it("long names are capped at 200 bytes", async () => {
    const { usk } = await account();
    const id = randomUUID();
    expect(openDeviceName(usk.seed, id, sealDeviceName(usk.seed, id, "x".repeat(500)))).toBe("x".repeat(200));
  });
});

describe("pending → active (injected clock)", () => {
  it("an endorsed device is pending for exactly 48 h, then active without a new version", async () => {
    const { v1, a, usk, mik } = await account();
    const b = await phone();
    const t = v1.list.issuedAt + 60_000;
    const v2 = await endorse(v1, a, b, usk.seed, t);
    let now = t + 1;
    const at = (ms: number) => {
      now = ms;
      const st = deriveDeviceListState([v1, v2], { now: () => now, pinnedMik: mik.publicKey });
      if (!st.ok) throw new Error(st.code);
      return st;
    };
    const early = at(t + 1);
    expect(early.pending.map((d) => d.deviceId)).toEqual([b.keys.deviceId]);
    expect(early.active.map((d) => d.deviceId)).toEqual([a.keys.deviceId]);
    expect(early.nextActivationAt).toBe(t + PENDING_WINDOW_MS);
    expect(at(t + PENDING_WINDOW_MS - 1).pending).toHaveLength(1);
    const later = at(t + PENDING_WINDOW_MS);
    expect(later.active.map((d) => d.deviceId).sort()).toEqual([a.keys.deviceId, b.keys.deviceId].sort());
    expect(later.pending).toEqual([]);
    expect(later.nextActivationAt).toBeNull();
    expect(openDeviceName(usk.seed, b.keys.deviceId, later.devices[1]!.encName)).toBe("Phone B");
  });

  it("a pending device can be vetoed by an active device; a vetoed device is listed as removed", async () => {
    const { v1, a, usk } = await account();
    const b = await phone();
    const v2 = await endorse(v1, a, b, usk.seed, v1.list.issuedAt + 1000);
    const v3 = await veto(v2, a, b.keys.deviceId, v2.list.issuedAt + 1000);
    const st = deriveDeviceListState([v1, v2, v3], { now: () => v3.list.issuedAt });
    expect(st).toMatchObject({ ok: true, version: 3, pending: [], removed: [{ deviceId: b.keys.deviceId, reason: "VETO" }] });
  });

  it("after the window a veto is refused (the MIK must revoke)", async () => {
    const { v1, a, usk, mik } = await account();
    const b = await phone();
    const v2 = await endorse(v1, a, b, usk.seed, v1.list.issuedAt + 1000);
    const lateVeto = await veto(v2, a, b.keys.deviceId, v2.list.issuedAt + PENDING_WINDOW_MS);
    expect(deriveDeviceListState([v1, v2, lateVeto], { now: () => lateVeto.list.issuedAt })).toMatchObject({
      ok: false,
      at: 2,
      code: "VETO_NOT_PENDING",
    });
    const revoke = mikRevokeDevice({ mik, prev: v2, deviceId: b.keys.deviceId, issuedAt: v2.list.issuedAt + PENDING_WINDOW_MS }).signed;
    expect(deriveDeviceListState([v1, v2, revoke], { now: () => revoke.list.issuedAt })).toMatchObject({
      ok: true,
      removed: [{ deviceId: b.keys.deviceId, reason: "REVOKE" }],
    });
  });
});

describe("MIK changes (recovery, revoke)", () => {
  it("MIK add is instantly active; only this account's MIK may add", async () => {
    const { v1, mik, usk } = await account();
    const b = await phone();
    const v2 = mikAddDevice({ mik, prev: v1, device: b.keys, encName: sealDeviceName(usk.seed, b.keys.deviceId, "B"), issuedAt: v1.list.issuedAt + 5 });
    const st = deriveDeviceListState([v1, v2.signed], { now: () => v1.list.issuedAt + 5 });
    expect(st).toMatchObject({ ok: true, pending: [] });
    if (st.ok) expect(st.active).toHaveLength(2);
    const stranger = await deriveMik(generateRecoveryEntropy());
    expect(() => mikAddDevice({ mik: stranger, prev: v1, device: b.keys, encName: new Uint8Array(40), issuedAt: v1.list.issuedAt + 5 })).toThrow(
      /does not belong/,
    );
  });

  it("a device cannot revoke another device with its DSK", async () => {
    const { v1, mik, usk, a } = await account();
    const b = await phone();
    const v2 = mikAddDevice({ mik, prev: v1, device: b.keys, encName: sealDeviceName(usk.seed, b.keys.deviceId, "B"), issuedAt: v1.list.issuedAt + 5 }).signed;
    const built = buildDeviceList({
      prev: v2,
      account: accountKeysOf(v2.list),
      devices: v2.list.devices.filter((d) => d.deviceId !== b.keys.deviceId),
      removed: [{ deviceId: b.keys.deviceId, reason: "REVOKE" }],
      issuedAt: v2.list.issuedAt + 5,
    });
    const v3 = (await signListWithDsk(a.hw, a.keys.deviceId, built)).signed;
    expect(deriveDeviceListState([v1, v2, v3], { now: () => v3.list.issuedAt })).toMatchObject({ ok: false, at: 2, code: "DSK_CANNOT_REVOKE" });
  });

  it("a revoked then re-added device is no longer reported as removed", async () => {
    const { v1, mik, usk } = await account();
    const b = await phone();
    const name = () => sealDeviceName(usk.seed, b.keys.deviceId, "B");
    const v2 = mikAddDevice({ mik, prev: v1, device: b.keys, encName: name(), issuedAt: v1.list.issuedAt + 1 }).signed;
    const v3 = mikRevokeDevice({ mik, prev: v2, deviceId: b.keys.deviceId, issuedAt: v2.list.issuedAt + 1 }).signed;
    const v4 = mikAddDevice({ mik, prev: v3, device: b.keys, encName: name(), issuedAt: v3.list.issuedAt + 1 }).signed;
    expect(deriveDeviceListState([v1, v2, v3], { now: () => 0 })).toMatchObject({ ok: true, removed: [{ deviceId: b.keys.deviceId }] });
    expect(deriveDeviceListState([v1, v2, v3, v4], { now: () => 0 })).toMatchObject({ ok: true, removed: [], version: 4 });
  });

  it("issuedAt never goes backwards even if the phone clock does; a reordered chain is refused", async () => {
    const { v1, mik, usk } = await account();
    const b = await phone();
    const v2 = mikAddDevice({ mik, prev: v1, device: b.keys, encName: sealDeviceName(usk.seed, b.keys.deviceId, "B"), issuedAt: v1.list.issuedAt - 10_000 }).signed;
    expect(v2.list.issuedAt).toBe(v1.list.issuedAt + 1);
    expect(deriveDeviceListState([v1, v2], { now: () => 0 }).ok).toBe(true);
    expect(deriveDeviceListState([v2, v1], { now: () => 0 })).toMatchObject({ ok: false, at: 0 });
    expect(deriveDeviceListState([v1, v1], { now: () => 0 })).toMatchObject({ ok: false, at: 1, code: "VERSION_NOT_NEXT" });
  });
});
