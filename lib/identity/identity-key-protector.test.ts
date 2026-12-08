/** Hardware wrapping of the Signal identity private key (Phase 1 step 2), isolated fixtures. */
import { describe, expect, it } from "vitest";

import { HardwareKeys, IDENTITY_WRAP_ALIAS } from "@/lib/identity/hardware-keys";
import {
  HardwareWrappedCryptoKeyStore,
  IdentityKeyProtector,
  IdentityKeyUnavailableError,
} from "@/lib/identity/identity-key-protector";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { MemoryCryptoKeyStore } from "@/lib/test/memory-stores";

const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

function setup(native: MemoryNativeKeyBackend | null = new MemoryNativeKeyBackend("SE")) {
  const software = new SoftwareKeyBackend(new MemorySecretStorage());
  const hk = new HardwareKeys({ native, software });
  const inner = new MemoryCryptoKeyStore();
  const store = new HardwareWrappedCryptoKeyStore(inner, new IdentityKeyProtector(hk));
  return { hk, inner, store, native, software };
}

describe("HardwareWrappedCryptoKeyStore", () => {
  it("never stores the identity private key in plaintext", async () => {
    const { inner, store } = setup();
    const priv = rand(32);
    await store.saveIdentityPrivateKey(priv);
    const stored = (await inner.getIdentityPrivateKey())!;
    expect(stored.length).toBeGreaterThan(32);
    expect(Buffer.from(stored).includes(Buffer.from(priv))).toBe(false);
    expect(await store.getIdentityPrivateKey()).toEqual(priv);
  });

  it("decrypts from storage after the in-memory copy is dropped (app lock)", async () => {
    const { store, native } = setup();
    const priv = rand(32);
    await store.saveIdentityPrivateKey(priv);
    store.forgetCachedIdentityKey();
    const before = native!.calls.filter((c) => c === "unwrap").length;
    expect(await store.getIdentityPrivateKey()).toEqual(priv);
    expect(native!.calls.filter((c) => c === "unwrap").length).toBe(before + 1);
    // Cached afterwards: no further hardware round trips.
    await store.getIdentityPrivateKey();
    expect(native!.calls.filter((c) => c === "unwrap").length).toBe(before + 1);
  });

  it("returns copies: callers mutating the key cannot corrupt the cache", async () => {
    const { store } = setup();
    const priv = rand(32);
    await store.saveIdentityPrivateKey(priv);
    const got = (await store.getIdentityPrivateKey())!;
    got.fill(0);
    expect(await store.getIdentityPrivateKey()).toEqual(priv);
  });

  it("wraps a legacy plaintext key on first read (pre-Phase-1 installs)", async () => {
    const { inner, store } = setup();
    const priv = rand(32);
    await inner.saveIdentityPrivateKey(priv); // as the old CryptoKeyStore wrote it
    expect(await store.getIdentityPrivateKey()).toEqual(priv);
    const stored = (await inner.getIdentityPrivateKey())!;
    expect(stored).not.toEqual(priv);
    store.forgetCachedIdentityKey();
    expect(await store.getIdentityPrivateKey()).toEqual(priv);
  });

  it("a copied database is useless on a phone without the wrap key (lost/wiped hardware key)", async () => {
    const a = setup();
    const priv = rand(32);
    await a.store.saveIdentityPrivateKey(priv);
    const stolen = (await a.inner.getIdentityPrivateKey())!;

    // Attacker: same DB bytes, different phone (own hardware keys).
    const b = setup();
    await b.inner.saveIdentityPrivateKey(stolen);
    await expect(b.store.getIdentityPrivateKey()).rejects.toBeInstanceOf(IdentityKeyUnavailableError);

    // Owner's phone after its hardware key was deleted (sign-out / wipe).
    a.store.forgetCachedIdentityKey();
    await a.hk.deleteKey(IDENTITY_WRAP_ALIAS);
    await expect(a.store.getIdentityPrivateKey()).rejects.toBeInstanceOf(IdentityKeyUnavailableError);
  });

  it("never silently re-wraps a software-wrapped key onto hardware; the audit flags the phone instead", async () => {
    const storage = new MemorySecretStorage();
    const inner = new MemoryCryptoKeyStore();
    const old = new HardwareWrappedCryptoKeyStore(
      inner,
      new IdentityKeyProtector(new HardwareKeys({ native: null, software: new SoftwareKeyBackend(storage) })),
    );
    const priv = rand(32);
    await old.saveIdentityPrivateKey(priv);
    const softBlob = (await inner.getIdentityPrivateKey())!;

    const native = new MemoryNativeKeyBackend("STRONGBOX");
    const hk = new HardwareKeys({ native, software: new SoftwareKeyBackend(storage) });
    const upgraded = new HardwareWrappedCryptoKeyStore(inner, new IdentityKeyProtector(hk));
    expect(await upgraded.getIdentityPrivateKey()).toEqual(priv); // still readable, so the user can be warned
    const stillSoft = (await inner.getIdentityPrivateKey())!;
    expect(stillSoft).toEqual(softBlob);
    expect(HardwareKeys.blobBackend(stillSoft.slice(4))).toBe("software");
    expect(native.aliases).toEqual([]); // no hardware key was created behind the user's back
    const seen: string[] = [];
    hk.onHardwareFailure((f) => seen.push(f.code));
    expect(await hk.auditSoftwareFallback()).toContain(IDENTITY_WRAP_ALIAS);
    expect(seen).toEqual(["SOFTWARE_FALLBACK"]);
  });

  it("returns null when there is no identity yet and delegates prekeys unchanged", async () => {
    const { inner, store } = setup();
    expect(await store.getIdentityPrivateKey()).toBeNull();
    const spk = { keyId: 7, publicKey: rand(33), privateKey: rand(32), signature: rand(64) };
    await store.saveSignedPreKey(spk);
    expect(await inner.getSignedPreKey(7)).toEqual(spk);
    await store.saveOneTimePreKeys([{ keyId: 3, publicKey: rand(33), privateKey: rand(32) }]);
    expect(await store.getOneTimePreKey(3)).not.toBeNull();
    await store.removeOneTimePreKey(3);
    expect(await store.getOneTimePreKey(3)).toBeNull();
    await store.setNextOtkKeyId(42);
    expect(await store.getNextOtkKeyId()).toBe(42);
    expect(await store.getNextSignedPreKeyId()).toBe(await inner.getNextSignedPreKeyId());
  });

  it("protector rejects blobs that are not protected", async () => {
    const { hk } = setup();
    const p = new IdentityKeyProtector(hk);
    expect(p.isProtected(rand(32))).toBe(false);
    await expect(p.reveal(rand(32))).rejects.toBeInstanceOf(IdentityKeyUnavailableError);
  });
});
