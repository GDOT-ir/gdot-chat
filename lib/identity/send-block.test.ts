/**
 * Step 11 send block: only a real software fallback (software keys on a phone that has secure
 * hardware) stops sending; a software-only phone (Expo Go / emulator) keeps sending. Fresh key
 * storage per test.
 */
import { describe, expect, it } from "vitest";

import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { isSendBlocked, SendBlockedError, softwareFallbackGuard } from "@/lib/identity/send-block";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";

describe("send block (step 11)", () => {
  it("a software-only phone (no secure hardware) is never blocked", async () => {
    const hw = new HardwareKeys({ native: null, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    const k = await hw.createSigningKey(DSK_ALIAS);
    expect(k.level).toBe("SOFTWARE");
    expect(await hw.auditSoftwareFallback()).toEqual([]);
    expect(() => softwareFallbackGuard(hw)()).not.toThrow();
    expect(isSendBlocked(hw)).toBe(false);
  });

  it("software keys on a phone that has secure hardware block every send", async () => {
    const storage = new MemorySecretStorage();
    const old = new HardwareKeys({ native: null, software: new SoftwareKeyBackend(storage) });
    await old.createSigningKey(DSK_ALIAS);
    const updated = new HardwareKeys({ native: new MemoryNativeKeyBackend("SE"), software: new SoftwareKeyBackend(storage) });
    const guard = softwareFallbackGuard(updated);
    expect(() => guard()).not.toThrow(); // nothing known before the audit
    expect(await updated.auditSoftwareFallback()).toContain(DSK_ALIAS);
    expect(() => guard()).toThrow(SendBlockedError);
    try {
      guard();
    } catch (e) {
      expect(e).toMatchObject({ code: "SOFTWARE_FALLBACK", name: "SendBlockedError" });
      expect((e as Error).message).toMatch(/Set this phone up again/);
    }
    expect(isSendBlocked(updated)).toBe(true);
  });

  it("a phone with hardware keys only is not blocked", async () => {
    const hw = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    await hw.createSigningKey(DSK_ALIAS);
    expect(await hw.auditSoftwareFallback()).toEqual([]);
    expect(isSendBlocked(hw)).toBe(false);
  });
});
