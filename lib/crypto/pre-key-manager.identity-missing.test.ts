/**
 * GC-17: without a local identity / identity private key the pre-key replenish fails with a typed
 * error, and SignalService does not retry (or warn about) it — the unlock self-check handles the
 * phone instead. Fresh mocks per test.
 */
import { describe, expect, it, vi } from "vitest";

import { LocalIdentityUnusableError, PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { SignalService } from "@/lib/crypto/signal-service";

function manager(local: unknown, key: Uint8Array | null) {
  const uploadPreKeys = vi.fn(async () => undefined);
  const m = new PreKeyManager(
    { generatePreKeys: vi.fn(), generateSignedPreKey: vi.fn() } as never,
    { getIdentityPrivateKey: vi.fn(async () => key), getNextOtkKeyId: vi.fn(async () => 1) } as never,
    { getLocalIdentity: vi.fn(async () => local) } as never,
    { uploadPreKeys } as never,
  );
  return { m, uploadPreKeys };
}

const identity = () => ({ userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), identityKeyPublic: new Uint8Array(33) });

describe("PreKeyManager without a usable identity", () => {
  it("no local identity → LocalIdentityUnusableError, nothing uploaded", async () => {
    const { m, uploadPreKeys } = manager(null, null);
    await expect(m.replenishOneTimePreKeys()).rejects.toBeInstanceOf(LocalIdentityUnusableError);
    expect(uploadPreKeys).not.toHaveBeenCalled();
  });

  it("identity row but no private key → LocalIdentityUnusableError, nothing uploaded", async () => {
    const { m, uploadPreKeys } = manager(identity(), null);
    await expect(m.replenishOneTimePreKeys()).rejects.toMatchObject({
      name: "LocalIdentityUnusableError",
      message: "Identity private key missing",
    });
    expect(uploadPreKeys).not.toHaveBeenCalled();
  });
});

describe("SignalService.replenishLocalPreKeysIfNeeded", () => {
  const service = (replenish: () => Promise<void>) =>
    new SignalService({} as never, {} as never, {} as never, { replenishOneTimePreKeys: replenish } as never, {} as never);

  it("does not retry or warn on a missing identity key (no log spam)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const replenish = vi.fn(async () => {
        throw new LocalIdentityUnusableError("Identity private key missing");
      });
      await expect(service(replenish).replenishLocalPreKeysIfNeeded()).rejects.toBeInstanceOf(LocalIdentityUnusableError);
      expect(replenish).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("still retries once on other errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const replenish = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("network"))
        .mockResolvedValueOnce(undefined);
      await expect(service(replenish).replenishLocalPreKeysIfNeeded()).resolves.toBeUndefined();
      expect(replenish).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
