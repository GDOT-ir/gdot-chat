/**
 * Facade + backend contract (Phase 1 step 2). The same contract runs against the simulated
 * native backend and the software backend; facade tests cover backend choice at setup, the
 * hard-error policy for native failures (decision 2026-12-06 (3): no silent software fallback),
 * self-test, minimum level, blob routing and deletion. Every test builds its own backends (no shared state).
 */
import { describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  DSK_ALIAS,
  HardwareKeyError,
  HardwareKeys,
  IDENTITY_WRAP_ALIAS,
  type HardwareFailure,
  type KeyBackend,
} from "@/lib/identity/hardware-keys";
import { NativeKeyBackend } from "@/lib/identity/native-key-backend";
import { isValidP256Public, verifyP256 } from "@/lib/identity/signatures";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import type { GdotHardwareKeysNative } from "gdot-hardware-keys";

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const alias = () => `t.${crypto.randomUUID()}`;

const backends: [string, () => KeyBackend][] = [
  ["simulated native", () => new MemoryNativeKeyBackend("SE")],
  ["software", () => new SoftwareKeyBackend(new MemorySecretStorage())],
];

describe.each(backends)("KeyBackend contract — %s", (_name, make) => {
  it("generates a P-256 key whose signatures verify with noble and are bound to the data", async () => {
    const b = make();
    const a = alias();
    const { publicKey, level } = await b.generateSigningKey(a);
    expect(isValidP256Public(publicKey)).toBe(true);
    expect(await b.getSigningPublicKey(a)).toEqual(publicKey);
    expect(await b.securityLevel(a)).toBe(level);
    for (let i = 0; i < 10; i++) {
      const msg = rand(1 + i * 50);
      const sig = await b.sign(a, msg);
      expect(sig).toHaveLength(64);
      expect(verifyP256(publicKey, msg, sig)).toBe(true);
      msg[0] ^= 1;
      expect(verifyP256(publicKey, msg, sig)).toBe(false);
    }
  });

  it("refuses a second key under the same alias and keys are independent per alias", async () => {
    const b = make();
    const a1 = alias();
    const a2 = alias();
    const k1 = await b.generateSigningKey(a1);
    await expect(b.generateSigningKey(a1)).rejects.toThrow(/KEY_EXISTS/);
    const k2 = await b.generateSigningKey(a2);
    expect(k2.publicKey).not.toEqual(k1.publicKey);
    expect(verifyP256(k1.publicKey, rand(1), await b.sign(a2, rand(1)))).toBe(false);
  });

  it("deleteKey really deletes: no public key, no signing, no unwrap", async () => {
    const b = make();
    const s = alias();
    const w = alias();
    await b.generateSigningKey(s);
    await b.generateWrapKey(w);
    const blob = await b.wrap(w, rand(32), rand(4));
    await b.deleteKey(s);
    await b.deleteKey(w);
    expect(await b.hasKey(s)).toBe(false);
    expect(await b.hasKey(w)).toBe(false);
    expect(await b.getSigningPublicKey(s)).toBeNull();
    expect(await b.securityLevel(s)).toBeNull();
    await expect(b.sign(s, rand(8))).rejects.toThrow();
    await expect(b.unwrap(w, blob, rand(4))).rejects.toThrow();
    await b.deleteKey(alias()); // deleting a missing alias is not an error
  });

  it("wrap/unwrap round-trips, binds the aad and detects tampering", async () => {
    const b = make();
    const w = alias();
    await b.generateWrapKey(w);
    const secret = rand(32);
    const aad = rand(12);
    const blob = await b.wrap(w, secret, aad);
    expect(blob).not.toEqual(secret);
    expect(await b.unwrap(w, blob, aad)).toEqual(secret);
    // Fresh nonce every time.
    expect(await b.wrap(w, secret, aad)).not.toEqual(blob);
    await expect(b.unwrap(w, blob, rand(12))).rejects.toThrow();
    const t = new Uint8Array(blob);
    t[t.length - 1] ^= 1;
    await expect(b.unwrap(w, t, aad)).rejects.toThrow();
  });

  it("a signing key cannot wrap and a wrap key cannot sign", async () => {
    const b = make();
    const s = alias();
    const w = alias();
    await b.generateSigningKey(s);
    await b.generateWrapKey(w);
    await expect(b.wrap(s, rand(8), rand(1))).rejects.toThrow();
    await expect(b.sign(w, rand(8))).rejects.toThrow();
  });
});

function facade(native: KeyBackend | null = new MemoryNativeKeyBackend("STRONGBOX"), minLevel?: "TEE" | "SOFTWARE") {
  const software = new SoftwareKeyBackend(new MemorySecretStorage());
  return { hk: new HardwareKeys({ native, software, minLevel }), native, software };
}

describe("HardwareKeys facade", () => {
  it("prefers native hardware and reports where the key lives", async () => {
    const { hk } = facade();
    const k = await hk.createSigningKey(DSK_ALIAS);
    expect(k).toMatchObject({ level: "STRONGBOX", backend: "native" });
    expect(await hk.securityLevel(DSK_ALIAS)).toEqual({ level: "STRONGBOX", backend: "native" });
    const msg = rand(40);
    expect(verifyP256(k.publicKey, msg, await hk.sign(DSK_ALIAS, msg))).toBe(true);
    expect(await hk.signingPublicKey(DSK_ALIAS)).toEqual(k.publicKey);
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "KEY_EXISTS" });
  });

  it("uses software (flagged SOFTWARE) only when there is no native module", async () => {
    const { hk } = facade(null);
    expect(hk.preferredBackend).toBe("software");
    expect(await hk.createSigningKey(DSK_ALIAS)).toMatchObject({ level: "SOFTWARE", backend: "software" });
    expect(await hk.ensureWrapKey(IDENTITY_WRAP_ALIAS)).toEqual({ level: "SOFTWARE", backend: "software" });
  });

  it("uses software when the native module itself reports no hardware (best level SOFTWARE)", async () => {
    const native = new MemoryNativeKeyBackend("SOFTWARE");
    const { hk, software } = facade(native);
    expect(await hk.createSigningKey(DSK_ALIAS)).toMatchObject({ level: "SOFTWARE", backend: "software" });
    expect(hk.preferredBackend).toBe("software");
    expect(native.aliases).toEqual([]);
    expect(await software.hasKey(DSK_ALIAS)).toBe(true);
  });

  function watch(hk: HardwareKeys) {
    const seen: HardwareFailure[] = [];
    hk.onHardwareFailure((f) => seen.push(f));
    return seen;
  }

  it("a native key-generation failure is a hard error (no software fallback) and warns listeners", async () => {
    const native = new MemoryNativeKeyBackend("TEE");
    native.failAlways("generateSigningKey");
    const { hk, software } = facade(native);
    const seen = watch(hk);
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    expect(await software.hasKey(DSK_ALIAS)).toBe(false);
    expect(await hk.ownerOf(DSK_ALIAS)).toBeNull();
    expect(hk.preferredBackend).toBe("native"); // still native: retrying never silently downgrades
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ code: "HARDWARE_FAILED", operation: "generate", alias: DSK_ALIAS, backend: "native" });
    expect(hk.recentFailures()).toHaveLength(1);
    // Hardware recovers → the retry lands on hardware.
    native.failures.clear();
    expect(await hk.createSigningKey(DSK_ALIAS)).toMatchObject({ backend: "native", level: "TEE" });
  });

  it("hardware whose signatures do not verify fails the self-test hard and the broken key is removed", async () => {
    const native = new MemoryNativeKeyBackend("SE");
    native.corruptSignatures = true;
    const { hk, software } = facade(native);
    const seen = watch(hk);
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    expect(native.aliases).toEqual([]);
    expect(await software.hasKey(DSK_ALIAS)).toBe(false);
    expect(seen[0]).toMatchObject({ operation: "self-test" });
  });

  it("a native wrap-key failure is a hard error too: the identity key is never wrapped with software", async () => {
    const native = new MemoryNativeKeyBackend("STRONGBOX");
    native.failAlways("generateWrapKey");
    const { hk, software } = facade(native);
    const seen = watch(hk);
    await expect(hk.wrap(IDENTITY_WRAP_ALIAS, rand(32), rand(4))).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    expect(await software.hasKey(IDENTITY_WRAP_ALIAS)).toBe(false);
    expect(seen[0]).toMatchObject({ operation: "generate", alias: IDENTITY_WRAP_ALIAS });
  });

  it("a native module that cannot report its level fails setup hard (not treated as 'no hardware')", async () => {
    const native = new MemoryNativeKeyBackend("SE");
    native.failNext("bestAvailableLevel");
    const { hk, software } = facade(native);
    const seen = watch(hk);
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    expect(await software.hasKey(DSK_ALIAS)).toBe(false);
    expect(seen[0]).toMatchObject({ operation: "setup", alias: null });
    // Not cached as a decision: the next attempt asks the module again.
    expect(await hk.createSigningKey(DSK_ALIAS)).toMatchObject({ backend: "native" });
  });

  it("runtime sign / wrap / unwrap failures of hardware keys warn listeners and throw typed errors", async () => {
    const native = new MemoryNativeKeyBackend("SE");
    const { hk } = facade(native);
    const seen = watch(hk);
    await hk.createSigningKey(DSK_ALIAS);
    const aad = rand(4);
    const blob = await hk.wrap(IDENTITY_WRAP_ALIAS, rand(32), aad);
    native.failNext("sign");
    await expect(hk.sign(DSK_ALIAS, rand(8))).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    native.failNext("wrap");
    await expect(hk.wrap(IDENTITY_WRAP_ALIAS, rand(32), aad)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    native.failNext("unwrap");
    await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, blob, aad)).rejects.toMatchObject({ code: "UNWRAP_FAILED" });
    expect(seen.map((f) => f.operation)).toEqual(["sign", "wrap", "unwrap"]);
    // A throwing listener does not change the error, and unsubscribe works.
    const off = hk.onHardwareFailure(() => {
      throw new Error("listener bug");
    });
    native.failNext("sign");
    await expect(hk.sign(DSK_ALIAS, rand(8))).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    off();
    expect(seen).toHaveLength(4);
  });

  it("software-backend failures are typed BACKEND_FAILED (software devices are not 'hardware failed')", async () => {
    const software = new SoftwareKeyBackend(new MemorySecretStorage());
    software.generateSigningKey = async () => {
      throw new Error("secure storage unavailable");
    };
    const hk = new HardwareKeys({ native: null, software });
    const seen = watch(hk);
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "BACKEND_FAILED" });
    expect(seen[0]).toMatchObject({ code: "BACKEND_FAILED", backend: "software" });
  });

  it("enforces the minimum level: TEE policy refuses a software-only device", async () => {
    const { hk } = facade(null, "TEE");
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "LEVEL_TOO_LOW" });
    await expect(hk.ensureWrapKey(IDENTITY_WRAP_ALIAS)).rejects.toMatchObject({ code: "LEVEL_TOO_LOW" });
    expect(await hk.ownerOf(DSK_ALIAS)).toBeNull();
    // …while a TEE device passes.
    const ok = facade(new MemoryNativeKeyBackend("TEE"), "TEE");
    expect(await ok.hk.createSigningKey(DSK_ALIAS)).toMatchObject({ level: "TEE" });
  });

  it("wrap blobs record their backend and keep unwrapping when the preferred backend changes", async () => {
    const software = new SoftwareKeyBackend(new MemorySecretStorage());
    const before = new HardwareKeys({ native: null, software }); // old dev client without the module
    const secret = rand(32);
    const aad = rand(5);
    const blob = await before.wrap(IDENTITY_WRAP_ALIAS, secret, aad);
    expect(HardwareKeys.blobBackend(blob)).toBe("software");

    const native = new MemoryNativeKeyBackend("SE");
    const after = new HardwareKeys({ native, software }); // rebuilt dev client
    expect(after.needsRewrap(blob)).toBe(true);
    expect(await after.unwrap(IDENTITY_WRAP_ALIAS, blob, aad)).toEqual(secret);
    const blob2 = await after.wrap(IDENTITY_WRAP_ALIAS, secret, aad);
    expect(HardwareKeys.blobBackend(blob2)).toBe("native");
    expect(after.needsRewrap(blob2)).toBe(false);
    expect(await after.unwrap(IDENTITY_WRAP_ALIAS, blob2, aad)).toEqual(secret);
  });

  it("unwrap errors are typed: bad blob, missing key, wrong aad", async () => {
    const { hk } = facade();
    const aad = rand(3);
    const blob = await hk.wrap(IDENTITY_WRAP_ALIAS, rand(32), aad);
    await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, rand(40), aad)).rejects.toMatchObject({ code: "BAD_BLOB" });
    await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, blob, rand(3))).rejects.toMatchObject({ code: "UNWRAP_FAILED" });
    await hk.deleteKey(IDENTITY_WRAP_ALIAS);
    await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, blob, aad)).rejects.toBeInstanceOf(HardwareKeyError);
    await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, blob, aad)).rejects.toMatchObject({ code: "KEY_NOT_FOUND" });
  });

  it("deleteAll removes every app key from every backend", async () => {
    const native = new MemoryNativeKeyBackend("SE");
    const storage = new MemorySecretStorage();
    const software = new SoftwareKeyBackend(storage);
    const hk = new HardwareKeys({ native, software });
    await hk.createSigningKey(DSK_ALIAS);
    await software.generateWrapKey(IDENTITY_WRAP_ALIAS); // a leftover software key too
    await hk.deleteAll();
    expect(native.aliases).toEqual([]);
    expect([...storage.map.keys()]).toEqual([]);
    expect(await hk.ownerOf(DSK_ALIAS)).toBeNull();
  });

  it("deleteAll keeps going when one backend fails and reports it", async () => {
    const native = new MemoryNativeKeyBackend("SE");
    const storage = new MemorySecretStorage();
    const hk = new HardwareKeys({ native, software: new SoftwareKeyBackend(storage) });
    await hk.ensureWrapKey(IDENTITY_WRAP_ALIAS);
    await new SoftwareKeyBackend(storage).generateSigningKey(DSK_ALIAS);
    native.failAlways("deleteKey");
    await expect(hk.deleteAll()).rejects.toMatchObject({ code: "BACKEND_FAILED" });
    expect([...storage.map.keys()]).toEqual([]); // software side still wiped
  });
});

describe("NativeKeyBackend (bridge adapter)", () => {
  /** A fake bridge that speaks base64 over a simulated hardware backend. */
  function bridge(level: "SE" | "TEE" = "SE"): GdotHardwareKeysNative & { calls: string[] } {
    const hw = new MemoryNativeKeyBackend(level);
    const b = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));
    const calls: string[] = [];
    return {
      calls,
      bestAvailableLevel: async () => level,
      generateSigningKey: async (a) => {
        calls.push("generateSigningKey");
        const r = await hw.generateSigningKey(a);
        return { publicKey: bytesToBase64(r.publicKey), level: r.level as "SE" };
      },
      getSigningPublicKey: async (a) => {
        const r = await hw.getSigningPublicKey(a);
        return r ? bytesToBase64(r) : null;
      },
      sign: async (a, d) => bytesToBase64(await hw.sign(a, b(d))),
      generateWrapKey: async (a) => (await hw.generateWrapKey(a)) as "SE",
      wrap: async (a, p, aad) => bytesToBase64(await hw.wrap(a, b(p), b(aad))),
      unwrap: async (a, blob, aad) => bytesToBase64(await hw.unwrap(a, b(blob), b(aad))),
      hasKey: (a) => hw.hasKey(a),
      securityLevel: async (a) => (await hw.securityLevel(a)) as "SE" | null,
      deleteKey: (a) => hw.deleteKey(a),
      setScreenCaptureBlocked: async () => undefined,
    };
  }

  it("round-trips bytes through base64 for every call", async () => {
    const hk = new HardwareKeys({ native: new NativeKeyBackend(bridge()), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    const k = await hk.createSigningKey(DSK_ALIAS);
    expect(k).toMatchObject({ backend: "native", level: "SE" });
    const msg = rand(100);
    expect(verifyP256(k.publicKey, msg, await hk.sign(DSK_ALIAS, msg))).toBe(true);
    const aad = rand(4);
    const s = rand(32);
    expect(await hk.unwrap(IDENTITY_WRAP_ALIAS, await hk.wrap(IDENTITY_WRAP_ALIAS, s, aad), aad)).toEqual(s);
  });

  it("an unknown level from native is a hard hardware error (no fallback)", async () => {
    const br = bridge();
    br.generateSigningKey = async () => ({ publicKey: "", level: "QUANTUM" as never });
    const software = new SoftwareKeyBackend(new MemorySecretStorage());
    const hk = new HardwareKeys({ native: new NativeKeyBackend(br), software });
    await expect(hk.createSigningKey(DSK_ALIAS)).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    expect(await software.hasKey(DSK_ALIAS)).toBe(false);
  });
});

describe("round 3: invalidated hardware keys (6) and the software-fallback audit (3)", () => {
  function setup(level: "SE" | "STRONGBOX" | "TEE" = "STRONGBOX") {
    const native = new MemoryNativeKeyBackend(level);
    const software = new SoftwareKeyBackend(new MemorySecretStorage());
    const hk = new HardwareKeys({ native, software });
    const seen: HardwareFailure[] = [];
    hk.onHardwareFailure((f) => seen.push(f));
    return { native, software, hk, seen };
  }

  it("a key the OS invalidated (screen lock changed) fails sign/wrap/unwrap with KEY_INVALIDATED, not a generic failure", async () => {
    const { native, hk, seen } = setup();
    await hk.createSigningKey(DSK_ALIAS);
    const aad = rand(4);
    const blob = await hk.wrap(IDENTITY_WRAP_ALIAS, rand(32), aad);
    native.invalidate(DSK_ALIAS);
    native.invalidate(IDENTITY_WRAP_ALIAS);
    await expect(hk.sign(DSK_ALIAS, rand(8))).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
    await expect(hk.unwrap(IDENTITY_WRAP_ALIAS, blob, aad)).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
    await expect(hk.wrap(IDENTITY_WRAP_ALIAS, rand(8), aad)).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
    expect(seen.map((f) => [f.code, f.operation, f.alias])).toEqual([
      ["KEY_INVALIDATED", "sign", DSK_ALIAS],
      ["KEY_INVALIDATED", "unwrap", IDENTITY_WRAP_ALIAS],
      ["KEY_INVALIDATED", "wrap", IDENTITY_WRAP_ALIAS],
    ]);
    expect(seen.every((f) => f.backend === "native")).toBe(true);
  });

  it("other native failures stay HARDWARE_FAILED (the two warnings are distinct)", async () => {
    const { native, hk, seen } = setup();
    await hk.createSigningKey(DSK_ALIAS);
    native.failNext("sign");
    await expect(hk.sign(DSK_ALIAS, rand(8))).rejects.toMatchObject({ code: "HARDWARE_FAILED" });
    expect(seen.at(-1)!.code).toBe("HARDWARE_FAILED");
  });

  it("the native bridge maps both platform shapes of 'KeyInvalidated' and leaves other errors alone", async () => {
    const mk = (err: Error) =>
      new NativeKeyBackend({
        sign: async () => {
          throw err;
        },
        unwrap: async () => {
          throw err;
        },
        wrap: async () => {
          throw err;
        },
        getSigningPublicKey: async () => {
          throw err;
        },
      } as unknown as GdotHardwareKeysNative);
    const android = Object.assign(new Error("key permanently invalidated"), { code: "KeyInvalidated" });
    const ios = new Error("KeyInvalidated: secure enclave key can no longer be restored");
    for (const e of [android, ios]) {
      const b = mk(e);
      await expect(b.sign("a", rand(2))).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
      await expect(b.unwrap("a", rand(40), rand(2))).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
      await expect(b.wrap("a", rand(4), rand(2))).rejects.toMatchObject({ code: "KEY_INVALIDATED" });
      await expect(b.getSigningPublicKey("a")).rejects.toBeInstanceOf(HardwareKeyError);
    }
    const other = Object.assign(new Error("authentication failed"), { code: "UnwrapFailed" });
    await expect(mk(other).unwrap("a", rand(40), rand(2))).rejects.toBe(other);
  });

  it("audit: keys in software storage on a device WITH hardware are flagged SOFTWARE_FALLBACK (no silent migration)", async () => {
    const storage = new MemorySecretStorage();
    // Made by an old build / while the hardware module was unavailable:
    const old = new HardwareKeys({ native: null, software: new SoftwareKeyBackend(storage) });
    await old.createSigningKey(DSK_ALIAS);
    await old.wrap(IDENTITY_WRAP_ALIAS, rand(32), rand(2));
    const software = new SoftwareKeyBackend(storage);
    const hk = new HardwareKeys({ native: new MemoryNativeKeyBackend("SE"), software });
    const seen: HardwareFailure[] = [];
    hk.onHardwareFailure((f) => seen.push(f));
    expect(await hk.auditSoftwareFallback()).toEqual([DSK_ALIAS, IDENTITY_WRAP_ALIAS]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ code: "SOFTWARE_FALLBACK", operation: "audit", backend: "software" });
    expect(hk.recentFailures().at(-1)!.code).toBe("SOFTWARE_FALLBACK");
    // Nothing was moved: the keys are still (only) in software storage.
    expect(await software.hasKey(DSK_ALIAS)).toBe(true);
    expect((await hk.securityLevel(DSK_ALIAS))!.backend).toBe("software");
  });

  it("audit is quiet on a healthy hardware phone and on a phone that genuinely has no hardware", async () => {
    const healthy = setup();
    await healthy.hk.createSigningKey(DSK_ALIAS);
    await healthy.hk.wrap(IDENTITY_WRAP_ALIAS, rand(32), rand(2));
    expect(await healthy.hk.auditSoftwareFallback()).toEqual([]);
    expect(healthy.seen).toEqual([]);

    const noHw = new HardwareKeys({ native: null, software: new SoftwareKeyBackend(new MemorySecretStorage()) });
    await noHw.createSigningKey(DSK_ALIAS);
    const seen: HardwareFailure[] = [];
    noHw.onHardwareFailure((f) => seen.push(f));
    expect(await noHw.auditSoftwareFallback()).toEqual([]);
    expect(seen).toEqual([]);
  });
});
