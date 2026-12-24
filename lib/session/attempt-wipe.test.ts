/**
 * Phase 2 round 3 — API tests of the attempt-limit wipe helpers: the removal descriptor kept while
 * unlocked, the fallback when the DB is locked, and wipeAfterFailedPins (self-removal first when
 * online, every local step offline, a hanging network bounded by the short timeout).
 */
import { beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";

import { DESTRUCTIVE_SIGN_OUT_STEPS, type DestructiveSignOutDeps } from "@/lib/session/destructive-sign-out";
import { MemoryPendingRevokeStore } from "@/lib/session/pending-revoke-store";

import {
  ATTEMPT_WIPE_NETWORK_TIMEOUT_MS,
  forgetRemovalIdentity,
  loadRemovalIdentity,
  rememberRemovalIdentity,
  resolveRemovalIdentity,
  SECURE_STORE_REMOVAL_IDENTITY_KEY,
  wipeAfterFailedPins,
  type RemovalIdentity,
} from "./attempt-wipe";

const id = () => crypto.randomUUID();
const identity = (): RemovalIdentity => ({ userId: id(), deviceId: id(), mikPublic: crypto.getRandomValues(new Uint8Array(32)), dskAlias: `dsk.${id()}` });

function deps(over: Partial<DestructiveSignOutDeps> = {}) {
  const calls: string[] = [];
  const d: DestructiveSignOutDeps = {
    authApi: { logout: async () => void calls.push("logout") },
    authStore: { getRefreshToken: async () => `r.${id()}`, clear: async () => void calls.push("clear-secure-store") },
    pendingRevokes: new MemoryPendingRevokeStore(),
    stopSync: async () => void calls.push("stop-sync"),
    db: { deleteDatabase: async () => void calls.push("delete-database") },
    kekManager: { wipeKek: async () => void calls.push("wipe-kek") },
    hardwareKeys: { deleteAll: async () => void calls.push("delete-hardware-keys") },
    wipeMedia: async () => void calls.push("wipe-media"),
    clearCrashReports: async () => void calls.push("clear-crash-reports"),
    clearAccountExports: async () => void calls.push("clear-account-exports"),
    resetStores: async () => void calls.push("reset-stores"),
    resetMemory: () => void calls.push("reset-memory"),
    lockApp: () => void calls.push("lock"),
    ...over,
  };
  return { d, calls };
}

beforeEach(() => (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.());

describe("attempt-wipe removal descriptor", () => {
  it("round-trips the non-secret removal fields and is forgotten on demand", async () => {
    const own = identity();
    await rememberRemovalIdentity({ ...own, extra: "not stored" } as RemovalIdentity);
    const raw = JSON.parse((await SecureStore.getItemAsync(SECURE_STORE_REMOVAL_IDENTITY_KEY)) ?? "{}");
    expect(Object.keys(raw).sort()).toEqual(["deviceId", "dskAlias", "mikPublicB64", "userId"]);
    expect(await loadRemovalIdentity()).toEqual(own);
    await forgetRemovalIdentity();
    expect(await loadRemovalIdentity()).toBeNull();
    await rememberRemovalIdentity(null);
    expect(await loadRemovalIdentity()).toBeNull();
  });

  it("a malformed descriptor reads as none", async () => {
    await SecureStore.setItemAsync(SECURE_STORE_REMOVAL_IDENTITY_KEY, "{oops");
    expect(await loadRemovalIdentity()).toBeNull();
    await SecureStore.setItemAsync(SECURE_STORE_REMOVAL_IDENTITY_KEY, JSON.stringify({ userId: 1 }));
    expect(await loadRemovalIdentity()).toBeNull();
  });

  it("resolve: the open DB wins; a locked DB (or a failing read) falls back to the remembered copy", async () => {
    const inDb = identity();
    const remembered = identity();
    await rememberRemovalIdentity(remembered);
    expect(await resolveRemovalIdentity({ isDbOpen: () => true, ownIdentityStore: { get: async () => inDb } })).toEqual(inDb);
    let touched = false;
    expect(await resolveRemovalIdentity({ isDbOpen: () => false, ownIdentityStore: { get: async () => ((touched = true), inDb) } })).toEqual(remembered);
    expect(touched).toBe(false);
    expect(await resolveRemovalIdentity({ isDbOpen: () => true, ownIdentityStore: { get: () => Promise.reject(new Error("db closed")) } })).toEqual(remembered);
    const throwing = () => {
      throw new Error("no isOpen");
    };
    expect(await resolveRemovalIdentity({ isDbOpen: throwing, ownIdentityStore: { get: async () => inDb } })).toEqual(inDb);
  });
});

describe("wipeAfterFailedPins", () => {
  it("online: signed self-removal first, then every wipe step (no separate logout needed)", async () => {
    const { d, calls } = deps({ signSelfRemoval: async () => (calls.push("self-removal"), "signed") });
    const r = await wipeAfterFailedPins(d);
    expect(r).toMatchObject({ server: "revoked", selfRemoval: "signed", failures: [] });
    expect(calls).toEqual(["self-removal", ...DESTRUCTIVE_SIGN_OUT_STEPS]);
  });

  it("offline: removal and logout fail fast, the token is queued, every local step still runs", async () => {
    const offline = () => Promise.reject(new TypeError("Network request failed"));
    const { d, calls } = deps({ signSelfRemoval: offline, authApi: { logout: offline } });
    const r = await wipeAfterFailedPins(d);
    expect(r).toMatchObject({ server: "queued", selfRemoval: "error" });
    expect(await d.pendingRevokes.list()).toHaveLength(1);
    expect(calls).toEqual([...DESTRUCTIVE_SIGN_OUT_STEPS]);
  });

  it("a hanging network is bounded by the short attempt-wipe timeout", async () => {
    const hang = () => new Promise<never>(() => undefined);
    const { d, calls } = deps({ signSelfRemoval: hang, authApi: { logout: hang }, logoutTimeoutMs: 50 });
    const started = Date.now();
    const r = await wipeAfterFailedPins(d);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.server).toBe("queued");
    expect(calls).toEqual([...DESTRUCTIVE_SIGN_OUT_STEPS]);
    expect(ATTEMPT_WIPE_NETWORK_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
  });

  it("a failing local step is reported and the rest still run", async () => {
    const { d, calls } = deps({ wipeMedia: () => Promise.reject(new Error("disk")) });
    const r = await wipeAfterFailedPins(d);
    expect(r.failures).toEqual([{ step: "wipe-media", error: "disk" }]);
    expect(calls).toEqual(["logout", ...DESTRUCTIVE_SIGN_OUT_STEPS.filter((s) => s !== "wipe-media")]);
  });
});
