/**
 * E2E (Phase 1 step 3, client only): the whole key hierarchy from a fresh recovery code —
 * words / Shamir backup → MIK → USK + hardware DSK certs → a v1 device list that a third
 * party verifies — then "new phone" recovery from 2 of 3 shares (and from typed words) that
 * re-derives the same MIK and certifies a second device, and an endorsement by the first
 * device. Wrong passphrase / insufficient shares must not produce a verifiable list.
 * Every run uses fresh random keys, account and device ids.
 */
import { describe, expect, it } from "vitest";

import { decodeSignedDeviceList, encodeDeviceList, encodeSignedDeviceList } from "./codec";
import { certifyDsk, checkDskEndorsement, checkDskMikCert, createDsk, endorseDsk } from "./dsk";
import { listHash, listSigMessage } from "./hash";
import { DSK_ALIAS, HardwareKeys } from "./hardware-keys";
import { deriveMik, withMik } from "./mik";
import {
  combineRecoveryShares,
  entropyToWords,
  formatShare,
  generateRecoveryEntropy,
  parseRecoveryPhrase,
  parseShare,
  RecoveryCodeError,
  splitRecoveryEntropy,
} from "./recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "./software-keys";
import { verifyAllCerts, verifyDskCertChain, verifyListSignatures, verifyUskCert } from "./signatures";
import { DEFAULT_POLICY, type DeviceEntry, type DeviceList, type HwLevel } from "./types";
import { certifyUsk, checkUskCert, generateUsk } from "./usk";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

function phone(level: HwLevel | null) {
  return new HardwareKeys({
    native: level ? new MemoryNativeKeyBackend(level) : null,
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
}

function fakeIdentityKey(): Uint8Array {
  const k = crypto.getRandomValues(new Uint8Array(33));
  k[0] = 0x05;
  return k;
}

function device(id: string, dskPublic: Uint8Array, identityKey: Uint8Array, hwLevel: HwLevel, dskCert: DeviceEntry["dskCert"]): DeviceEntry {
  return { deviceId: id, identityKey, dskPublic, dskCert, hwLevel, state: "ACTIVE", addedInVersion: 1, activatesAt: null, encName: new Uint8Array(0) };
}

describe("identity root E2E (recovery code → MIK → certs → device list)", () => {
  it("registers with a fresh code, then a new phone recovers from 2 of 3 shares and is certified", async () => {
    const accountId = crypto.randomUUID();
    const passphrase = `opt ${crypto.randomUUID()}`;
    const entropy = generateRecoveryEntropy();
    const shareTexts = (await splitRecoveryEntropy(entropy)).map(formatShare);

    // ── Phone A registers ──
    const phoneA = phone("SE");
    const idA = crypto.randomUUID();
    const idKeyA = fakeIdentityKey();
    const dskA = await createDsk(phoneA);
    expect(dskA.level).toBe("SE");
    const usk = generateUsk();
    const list1 = await withMik(entropy, passphrase, (mik) => {
      const fieldsA = { accountId, deviceId: idA, dskPublic: dskA.publicKey, identityKey: idKeyA, hwLevel: dskA.level };
      return {
        accountId,
        version: 1,
        prevHash: new Uint8Array(32),
        issuedAt: Date.now(),
        mikPublic: mik.publicKey,
        uskPublic: usk.publicKey,
        uskCertSig: certifyUsk(mik, accountId, usk.publicKey),
        policy: DEFAULT_POLICY,
        devices: [device(idA, dskA.publicKey, idKeyA, dskA.level, { kind: "MIK", sig: certifyDsk(mik, fieldsA) })],
        removed: [],
      } satisfies DeviceList;
    });
    const body1 = encodeDeviceList(list1);
    const signed1 = await withMik(entropy, passphrase, (mik) =>
      encodeSignedDeviceList(body1, { kind: "MIK" }, [mik.sign(listSigMessage(body1))]),
    );

    // A contact verifies the published list, pinning the MIK on first use.
    const seen1 = decodeSignedDeviceList(signed1);
    const pinnedMik = seen1.list.mikPublic;
    expect(verifyListSignatures(seen1, { mikPublic: pinnedMik })).toBe(true);
    expect(verifyAllCerts(seen1.list)).toBe(true);
    expect(checkUskCert(pinnedMik, accountId, usk.publicKey, seen1.list.uskCertSig)).toBe(true);

    // ── Phone A is lost. Phone B (TEE only) restores from shares 3 and 1 (typed messily) ──
    const typed = [shareTexts[2]!, shareTexts[0]!].map((t) => t.replace(/ /g, "\n").toUpperCase());
    const restored = await combineRecoveryShares(typed.map(parseShare));
    expect(restored).toEqual(entropy);
    const phoneB = phone("TEE");
    const idB = crypto.randomUUID();
    const idKeyB = fakeIdentityKey();
    const dskB = await createDsk(phoneB);
    expect(dskB.level).toBe("TEE");
    const mikB = await deriveMik(restored, passphrase);
    expect(mikB.publicKey).toEqual(pinnedMik); // same identity → contacts see no MIK change
    const fieldsB = { accountId, deviceId: idB, dskPublic: dskB.publicKey, identityKey: idKeyB, hwLevel: dskB.level };
    const certB = certifyDsk(mikB, fieldsB);
    mikB.destroy();
    expect(checkDskMikCert(pinnedMik, fieldsB, certB)).toBe(true);

    // ── Phone A (found again) endorses a third phone C with its hardware DSK ──
    const phoneC = phone(null); // no secure hardware → software DSK
    const idC = crypto.randomUUID();
    const idKeyC = fakeIdentityKey();
    const dskC = await createDsk(phoneC);
    expect(dskC.level).toBe("SOFTWARE");
    const fieldsC = { accountId, deviceId: idC, dskPublic: dskC.publicKey, identityKey: idKeyC, hwLevel: dskC.level, endorserDeviceId: idA };
    const endorsement = await endorseDsk(phoneA, fieldsC);
    expect(checkDskEndorsement(dskA.publicKey, fieldsC, endorsement)).toBe(true);
    await expect(endorseDsk(phoneA, { ...fieldsC, endorserDeviceId: idC })).rejects.toThrow(/itself/);

    const list2: DeviceList = {
      ...list1,
      version: 2,
      prevHash: listHash(seen1.body),
      issuedAt: list1.issuedAt + 1,
      devices: [
        ...list1.devices,
        { ...device(idB, dskB.publicKey, idKeyB, dskB.level, { kind: "MIK", sig: certB }), addedInVersion: 2 },
        { ...device(idC, dskC.publicKey, idKeyC, dskC.level, { kind: "ENDORSED", endorserDeviceId: idA, sig: endorsement }), addedInVersion: 2 },
      ],
    };
    const body2 = encodeDeviceList(list2);
    const decoded2 = decodeSignedDeviceList(
      encodeSignedDeviceList(body2, { kind: "DSK", deviceId: idA }, [await phoneA.sign(DSK_ALIAS, listSigMessage(body2))]),
    );
    expect(verifyListSignatures(decoded2, { dskPublicFor: (id) => (id === idA ? dskA.publicKey : null) })).toBe(true);
    expect(verifyAllCerts(decoded2.list)).toBe(true);
    for (const id of [idA, idB, idC]) expect(verifyDskCertChain(decoded2.list, id)).toBe(true);
    // A tampered hardware level (claiming SE for the software phone) breaks C's endorsement.
    const lying = { ...decoded2.list, devices: decoded2.list.devices.map((d) => (d.deviceId === idC ? { ...d, hwLevel: "SE" as const } : d)) };
    expect(verifyDskCertChain(lying, idC)).toBe(false);
  });

  it("the same code typed as words restores; a wrong passphrase or one share does not", async () => {
    const accountId = crypto.randomUUID();
    const entropy = generateRecoveryEntropy();
    const passphrase = `p-${crypto.randomUUID()}`;
    const real = await deriveMik(entropy, passphrase);
    const usk = generateUsk();
    const uskCertSig = certifyUsk(real, accountId, usk.publicKey);

    const typed = entropyToWords(entropy).map((w, i) => `${i + 1}. ${w.slice(0, 4)}`).join("\n");
    const fromWords = await deriveMik(parseRecoveryPhrase(typed), passphrase);
    expect(fromWords.publicKey).toEqual(real.publicKey);

    const wrongPass = await deriveMik(entropy, `${passphrase}x`);
    const noPass = await deriveMik(entropy);
    for (const m of [wrongPass, noPass]) {
      expect(m.publicKey).not.toEqual(real.publicKey);
      const forgedList = { mikPublic: real.publicKey, accountId, uskPublic: usk.publicKey, uskCertSig: certifyUsk(m, accountId, usk.publicKey) } as DeviceList;
      expect(verifyUskCert(forgedList)).toBe(false);
    }
    expect(verifyUskCert({ mikPublic: real.publicKey, accountId, uskPublic: usk.publicKey, uskCertSig } as DeviceList)).toBe(true);

    const shares = await splitRecoveryEntropy(entropy);
    await expect(combineRecoveryShares([shares[1]!])).rejects.toBeInstanceOf(RecoveryCodeError);
    for (const m of [real, fromWords, wrongPass, noPass]) m.destroy();
  });
});
