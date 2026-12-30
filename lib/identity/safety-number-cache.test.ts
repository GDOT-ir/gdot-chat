import { sha512 } from "@noble/hashes/sha2.js";
import { randomBytes, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ContactTrustService } from "@/lib/identity/contact-trust-service";
import {
  clearSafetyNumberCache,
  mikSafetyNumber,
} from "@/lib/identity/contact-verification";
import { appLockStore } from "@/lib/session/app-lock-store";

vi.mock("@noble/hashes/sha2.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@noble/hashes/sha2.js")>();
  // Cheap deterministic stand-in: these tests count derivations, not hash strength.
  const fake = vi.fn((data: Uint8Array) => {
    const out = new Uint8Array(64);
    for (let i = 0; i < data.length; i++) {
      out[i % 64] = (out[i % 64]! * 31 + data[i]! + i) & 255;
    }
    return out;
  });
  return { ...actual, sha512: fake };
});

function party() {
  return {
    userId: randomUUID(),
    mikPublic: new Uint8Array(randomBytes(32)),
  };
}

const counter = sha512 as unknown as {
  mock: { calls: unknown[] };
};
function calls() {
  return counter.mock.calls.length;
}
function resetCalls() {
  counter.mock.calls.length = 0;
}

let initiallyUnlocked = false;
beforeEach(() => {
  initiallyUnlocked = appLockStore.isUnlocked;
  appLockStore.unlock();
  clearSafetyNumberCache();
  resetCalls();
});
afterEach(() => {
  appLockStore.lock();
  if (initiallyUnlocked) appLockStore.unlock();
});

describe("safety number cache", () => {
  it("reuses computed digits across repeated calls and reverses the same pair", () => {
    const a = party();
    const b = party();
    const first = mikSafetyNumber(a, b);
    expect(first).toMatch(/^\d{60}$/);
    expect(calls()).toBe(10400);

    resetCalls();
    expect(mikSafetyNumber(a, b)).toBe(first);
    expect(mikSafetyNumber(b, a)).toBe(first);
    expect(calls()).toBe(0);

    const c = party();
    mikSafetyNumber(a, c);
    expect(calls()).toBe(5200);
  });

  it("recomputes when either public identity key or user id changes", () => {
    const a = party();
    const b = party();
    mikSafetyNumber(a, b);

    const changedPeer = { ...b, mikPublic: new Uint8Array(randomBytes(32)) };
    resetCalls();
    mikSafetyNumber(a, changedPeer);
    expect(calls()).toBe(5200);

    const changedLocal = { ...a, mikPublic: new Uint8Array(randomBytes(32)) };
    resetCalls();
    mikSafetyNumber(changedLocal, b);
    expect(calls()).toBe(5200);

    resetCalls();
    mikSafetyNumber(a, { ...b, userId: randomUUID() });
    expect(calls()).toBe(5200);
  });

  it("clears synchronously on lock and does not retain values computed while locked", () => {
    const a = party();
    const b = party();
    const first = mikSafetyNumber(a, b);
    appLockStore.lock();

    resetCalls();
    expect(mikSafetyNumber(a, b)).toBe(first);
    expect(calls()).toBe(10400);
    resetCalls();
    expect(mikSafetyNumber(a, b)).toBe(first);
    expect(calls()).toBe(10400);

    appLockStore.unlock();
    resetCalls();
    expect(mikSafetyNumber(a, b)).toBe(first);
    expect(calls()).toBe(10400);
    resetCalls();
    expect(mikSafetyNumber(a, b)).toBe(first);
    expect(calls()).toBe(0);
  });

  it("clears on background lock", () => {
    const a = party();
    const b = party();
    mikSafetyNumber(a, b);
    appLockStore.onBackground();
    appLockStore.unlock();
    resetCalls();
    mikSafetyNumber(a, b);
    expect(calls()).toBe(10400);

  });

  it("caches the safety number returned by contact trust without caching trust status", async () => {
    const a = party();
    const b = party();
    let blocked: string | null = null;
    const service = new ContactTrustService({
      directory: {
        verifiedDevices: async () => ({
          blocked,
          devices: [],
          withheld: [],
        }),
      },
      ownIdentityStore: { get: async () => ({ ...a }) },
      trustStore: {
        get: async () => ({
          userId: b.userId,
          mikPublic: b.mikPublic,
          mikChangedTo: null,
          strict: false,
        }),
      },
      alerts: { unseenFor: () => [] },
    } as unknown as ConstructorParameters<typeof ContactTrustService>[0]);

    const first = await service.status(b.userId);
    expect(calls()).toBe(10400);
    blocked = "identity_changed";
    resetCalls();
    const second = await service.status(b.userId);
    expect(second.safetyNumber).toBe(first.safetyNumber);
    expect(second.sendBlocked).toBe("identity_changed");
    expect(calls()).toBe(0);

    clearSafetyNumberCache();
    await service.status(b.userId);
    // The service recomputes after an explicit clear.
    expect(calls()).toBe(10400);
  });
});
