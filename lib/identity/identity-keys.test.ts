import { describe, expect, it } from "vitest";

import { certifyDsk, checkDskEndorsement, checkDskMikCert, createDsk, endorseDsk } from "./dsk";
import { HardwareKeyError, HardwareKeys } from "./hardware-keys";
import { deriveMik } from "./mik";
import {
  clearPendingRecoverySetup,
  peekPendingRecoverySetup,
  setPendingRecoverySetup,
  setRestoredRecoveryCode,
  takeRestoredRecoveryCode,
} from "./pending-recovery-code";
import { generateRecoveryEntropy } from "./recovery-code";
import { MemorySecretStorage, SoftwareKeyBackend } from "./software-keys";
import { certifyUsk, checkUskCert, generateUsk } from "./usk";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

const hw = () =>
  new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
const idKey = () => Uint8Array.of(5, ...crypto.getRandomValues(new Uint8Array(32)));

describe("USK / DSK certificates", () => {
  it("USK cert binds the account id and the USK", async () => {
    const mik = await deriveMik(generateRecoveryEntropy());
    const usk = generateUsk();
    const acct = crypto.randomUUID();
    const sig = certifyUsk(mik, acct, usk.publicKey);
    expect(checkUskCert(mik.publicKey, acct, usk.publicKey, sig)).toBe(true);
    expect(checkUskCert(mik.publicKey, crypto.randomUUID(), usk.publicKey, sig)).toBe(false);
    expect(checkUskCert(mik.publicKey, acct, generateUsk().publicKey, sig)).toBe(false);
    expect(generateUsk().seed).not.toEqual(usk.seed);
    mik.destroy();
    expect(() => certifyUsk(mik, acct, usk.publicKey)).toThrow(/destroyed/);
  });

  it("DSK MIK cert and endorsement bind every field", async () => {
    const mik = await deriveMik(generateRecoveryEntropy());
    const a = hw();
    const b = hw();
    const dskA = await createDsk(a);
    const dskB = await createDsk(b);
    await expect(createDsk(a)).rejects.toBeInstanceOf(HardwareKeyError); // one DSK per alias
    const f = { accountId: crypto.randomUUID(), deviceId: crypto.randomUUID(), dskPublic: dskB.publicKey, identityKey: idKey(), hwLevel: dskB.level };
    const cert = certifyDsk(mik, f);
    expect(checkDskMikCert(mik.publicKey, f, cert)).toBe(true);
    for (const changed of [
      { ...f, deviceId: crypto.randomUUID() },
      { ...f, identityKey: idKey() },
      { ...f, hwLevel: "SOFTWARE" as const },
      { ...f, dskPublic: dskA.publicKey },
    ]) {
      expect(checkDskMikCert(mik.publicKey, changed, cert)).toBe(false);
    }
    const ef = { ...f, endorserDeviceId: crypto.randomUUID() };
    const endo = await endorseDsk(a, ef);
    expect(checkDskEndorsement(dskA.publicKey, ef, endo)).toBe(true);
    expect(checkDskEndorsement(dskB.publicKey, ef, endo)).toBe(false);
    expect(checkDskEndorsement(dskA.publicKey, { ...ef, endorserDeviceId: crypto.randomUUID() }, endo)).toBe(false);
    await expect(endorseDsk(hw(), ef)).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  });
});

describe("pending recovery hand-off", () => {
  it("zeroises replaced and cleared setups; restored code is taken once", () => {
    const e1 = generateRecoveryEntropy();
    const e2 = generateRecoveryEntropy();
    setPendingRecoverySetup({ entropy: e1, next: "/a" });
    setPendingRecoverySetup({ entropy: e2, next: "/b" });
    expect(e1.every((x) => x === 0)).toBe(true);
    expect(peekPendingRecoverySetup()?.next).toBe("/b");
    clearPendingRecoverySetup();
    expect(e2.every((x) => x === 0)).toBe(true);
    expect(peekPendingRecoverySetup()).toBeNull();

    const r = { entropy: generateRecoveryEntropy(), passphrase: "x" };
    setRestoredRecoveryCode(r);
    expect(takeRestoredRecoveryCode()).toBe(r);
    expect(takeRestoredRecoveryCode()).toBeNull();
  });
});
