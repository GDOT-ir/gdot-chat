/**
 * Round 7 (step 10) list builders: MIK removal with re-certification of orphaned endorsements,
 * VETO vs REVOKE by effective state, MIK identity re-key and a device's own signed removal.
 * Each test builds its own account and simulated hardware; the clock is injected.
 */
import { randomUUID } from "node:crypto";

import { randomBytes } from "@noble/hashes/utils";
import { describe, expect, it } from "vitest";

import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import {
  accountKeysOf,
  buildDeviceList,
  dskRemoveSelf,
  endorsedPendingEntry,
  genesisDeviceList,
  mikAddDevice,
  mikRekeyDevice,
  mikRemoveDevices,
  mikRevokeDevice,
  sealDeviceName,
  signListWithDsk,
  type DeviceKeys,
} from "@/lib/identity/device-list";
import { deriveMik } from "@/lib/identity/mik";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { PENDING_WINDOW_MS, validateTransition } from "@/lib/identity/transition";
import type { SignedDeviceList } from "@/lib/identity/types";
import { certifyUsk, generateUsk } from "@/lib/identity/usk";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

type Phone = { keys: DeviceKeys; hw: HardwareKeys };

async function phone(): Promise<Phone> {
  const hw = new HardwareKeys({ native: new MemoryNativeKeyBackend("SE"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const { publicKey, level } = await hw.createSigningKey(DSK_ALIAS);
  return { hw, keys: { deviceId: randomUUID(), identityKey: new Uint8Array([0x05, ...randomBytes(32)]), dskPublic: publicKey, hwLevel: level } };
}

async function setup() {
  const t0 = 1_700_000_000_000 + Math.floor(Math.random() * 1e9);
  const mik = await deriveMik(generateRecoveryEntropy());
  const usk = generateUsk();
  const accountId = randomUUID();
  const acct = { accountId, mikPublic: mik.publicKey, uskPublic: usk.publicKey, uskCertSig: certifyUsk(mik, accountId, usk.publicKey) };
  const a = await phone();
  const v1 = genesisDeviceList({ mik, account: acct, device: a.keys, encName: sealDeviceName(usk.seed, a.keys.deviceId, "A"), issuedAt: t0 }).signed;
  return { mik, usk, a, v1, t0 };
}

async function endorse(prev: SignedDeviceList, by: Phone, b: Phone, issuedAt: number) {
  const entry = await endorsedPendingEntry({
    hardwareKeys: by.hw,
    endorserDeviceId: by.keys.deviceId,
    accountId: prev.list.accountId,
    device: b.keys,
    addedInVersion: prev.list.version + 1,
    issuedAt,
    encName: new Uint8Array(0),
  });
  const built = buildDeviceList({ prev, account: accountKeysOf(prev.list), devices: [...prev.list.devices, entry], issuedAt });
  return (await signListWithDsk(by.hw, by.keys.deviceId, built)).signed;
}

describe("MIK removal (step 10)", () => {
  it("vetoes a pending device and revokes an active one", async () => {
    const { mik, a, v1, t0 } = await setup();
    const b = await phone();
    const v2 = await endorse(v1, a, b, t0 + 1);
    const v3 = mikRevokeDevice({ mik, prev: v2, deviceId: b.keys.deviceId, issuedAt: t0 + 2 }).signed;
    expect(v3.list.removed).toEqual([{ deviceId: b.keys.deviceId, reason: "VETO" }]);
    expect(validateTransition(v2, v3)).toEqual({ ok: true });

    const v3b = mikRevokeDevice({ mik, prev: v2, deviceId: b.keys.deviceId, issuedAt: t0 + 1 + PENDING_WINDOW_MS + 5 }).signed;
    expect(v3b.list.removed).toEqual([{ deviceId: b.keys.deviceId, reason: "REVOKE" }]);
    expect(validateTransition(v2, v3b)).toEqual({ ok: true });
  });

  it("re-certifies with the MIK every device the removed one endorsed", async () => {
    const { mik, usk, a, v1, t0 } = await setup();
    const b = await phone();
    const v2 = mikAddDevice({ mik, prev: v1, device: b.keys, encName: sealDeviceName(usk.seed, b.keys.deviceId, "B"), issuedAt: t0 + 1 }).signed;
    const c = await phone();
    const v3 = await endorse(v2, b, c, t0 + 2);
    const v4 = mikRevokeDevice({ mik, prev: v3, deviceId: b.keys.deviceId, issuedAt: t0 + 3 }).signed;
    const cEntry = v4.list.devices.find((d) => d.deviceId === c.keys.deviceId)!;
    expect(cEntry.dskCert.kind).toBe("MIK");
    expect(cEntry.state).toBe("PENDING");
    expect(validateTransition(v3, v4)).toEqual({ ok: true });
    // An untouched device keeps its certificate.
    expect(v4.list.devices.find((d) => d.deviceId === a.keys.deviceId)!.dskCert).toEqual(v3.list.devices.find((d) => d.deviceId === a.keys.deviceId)!.dskCert);
  });

  it("removes several devices and adds a new one in one version (recovery shape)", async () => {
    const { mik, usk, a, v1, t0 } = await setup();
    const b = await phone();
    const v2 = await endorse(v1, a, b, t0 + 1);
    const fresh = await phone();
    const usk2 = generateUsk();
    const acct = { accountId: v2.list.accountId, mikPublic: mik.publicKey, uskPublic: usk2.publicKey, uskCertSig: certifyUsk(mik, v2.list.accountId, usk2.publicKey) };
    const { mikCertifiedEntry } = await import("@/lib/identity/device-list");
    const v3 = mikRemoveDevices({
      mik,
      prev: v2,
      deviceIds: [a.keys.deviceId, b.keys.deviceId],
      issuedAt: t0 + 2,
      add: [mikCertifiedEntry(mik, v2.list.accountId, fresh.keys, 3, sealDeviceName(usk2.seed, fresh.keys.deviceId, "new"))],
      account: acct,
    }).signed;
    expect(v3.list.devices.map((d) => d.deviceId)).toEqual([fresh.keys.deviceId]);
    expect(new Set(v3.list.removed.map((r) => `${r.deviceId}:${r.reason}`))).toEqual(new Set([`${a.keys.deviceId}:REVOKE`, `${b.keys.deviceId}:VETO`]));
    expect(validateTransition(v2, v3)).toEqual({ ok: true });
    expect(usk.publicKey).not.toEqual(v3.list.uskPublic);
  });

  it("refuses a recovery code of another account and unknown devices", async () => {
    const { v1, a, t0 } = await setup();
    const other = await deriveMik(generateRecoveryEntropy());
    expect(() => mikRevokeDevice({ mik: other, prev: v1, deviceId: a.keys.deviceId, issuedAt: t0 + 1 })).toThrow(/does not belong/);
    const { mik } = await setup();
    expect(() => mikRemoveDevices({ mik, prev: v1, deviceIds: [randomUUID()], issuedAt: t0 + 1 })).toThrow();
  });
});

describe("identity re-key and signed self-removal", () => {
  it("MIK re-key passes the transition rules with a fresh certificate", async () => {
    const { mik, a, v1, t0 } = await setup();
    const newKey = new Uint8Array([0x05, ...randomBytes(32)]);
    const v2 = mikRekeyDevice({ mik, prev: v1, deviceId: a.keys.deviceId, identityKey: newKey, issuedAt: t0 + 1 }).signed;
    expect(v2.list.devices[0]!.identityKey).toEqual(newKey);
    expect(validateTransition(v1, v2)).toEqual({ ok: true });
  });

  it("a device signs its own removal; it cannot if it still endorses a device", async () => {
    const { mik, usk, v1, t0 } = await setup();
    const b = await phone();
    const v2 = mikAddDevice({ mik, prev: v1, device: b.keys, encName: sealDeviceName(usk.seed, b.keys.deviceId, "B"), issuedAt: t0 + 1 }).signed;
    const v3 = (await dskRemoveSelf({ hardwareKeys: b.hw, prev: v2, deviceId: b.keys.deviceId, issuedAt: t0 + 2 })).signed;
    expect(validateTransition(v2, v3)).toEqual({ ok: true });

    const c = await phone();
    const v3e = await endorse(v2, b, c, t0 + 2);
    const v4 = (await dskRemoveSelf({ hardwareKeys: b.hw, prev: v3e, deviceId: b.keys.deviceId, issuedAt: t0 + 3 })).signed;
    expect(validateTransition(v3e, v4)).toMatchObject({ ok: false, code: "ENDORSER_REMOVED_NOT_RECERTIFIED" });
  });
});
