/**
 * SEC-04 end to end against the real API: destructive logout on a phone, then a different
 * account signs in on the same phone. Real REST, real libsignal, real KEK manager and the real
 * app sign-in functions (registerUser / loginUser); only persistence is in-memory (MemoryPhone).
 */
import { beforeEach, describe, expect, inject, it } from "vitest";

import * as SecureStore from "expo-secure-store";
import {
  __resetBiometricStub,
  __setBiometricStub,
  SecurityLevel,
} from "expo-local-authentication";

import { ApiClient, ApiError } from "@/lib/api/api-client";
import type { AuthResult } from "@/lib/api/api-types";
import { AuthApi } from "@/lib/api/auth-api";
import { DevicesApi } from "@/lib/api/devices-api";
import { ensureConversation } from "@/lib/auth/start-conversation";
import { loginUser, registerUser } from "@/lib/auth/registration";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { KekManager } from "@/lib/db/kek-manager";
import { createNativeVaultFileAccess } from "@/lib/media/chunk-file.web";
import { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { destructiveSignOut } from "@/lib/session/destructive-sign-out";
import { MemoryAuthStore } from "@/lib/session/memory-auth-store";
import { flushPendingRevokes, MemoryPendingRevokeStore } from "@/lib/session/pending-revoke-store";
import { createMemoryPhone, type MemoryPhone } from "@/lib/test/memory-phone";
import {
  createClientStack,
  E2E_PASSWORD,
  uniqueUsername,
  type ClientStack,
} from "@/lib/test/server-e2e/client-stack";

const stub = SecureStore as typeof SecureStore & {
  __resetSecureStoreStub(): void;
  __setCanUseBiometricAuthentication(v: boolean): void;
};

async function sessionOf(store: MemoryAuthStore): Promise<AuthResult> {
  return {
    accessToken: (await store.getAccessToken())!,
    refreshToken: (await store.getRefreshToken())!,
    accessTokenExpiresAt: (await store.getAccessTokenExpiresAt())!,
    userId: (await store.getUserId())!,
    deviceId: (await store.getDeviceId())!,
  };
}

/** Does the server still accept this refresh token? (Only call on tokens expected to be dead.) */
async function refreshIsRejected(refreshToken: string): Promise<boolean> {
  const api = new AuthApi(new ApiClient(new MemoryAuthStore()));
  try {
    await api.refresh(refreshToken);
    return false;
  } catch (e) {
    return e instanceof ApiError && e.status === 401;
  }
}

async function accessIsRejected(auth: AuthResult): Promise<boolean> {
  const store = new MemoryAuthStore();
  await store.setTokens({ ...auth, refreshToken: "offline.none" });
  try {
    await new DevicesApi(new ApiClient(store)).listMyDevices();
    return false;
  } catch (e) {
    return e instanceof ApiError && e.status === 401;
  }
}

async function send(from: ClientStack, to: ClientStack, text: string) {
  const conv = await ensureConversation({
    conversationStore: from.conversationStore,
    peerUserId: to.userId,
    peerUsername: to.username,
    peerDeviceId: to.deviceId,
  });
  await from.syncService.sendOutgoing(conv.id, text);
}

function texts(stack: ClientStack): string[] {
  return [...stack.messageStore.messages.values()].map((m) => m.plaintext);
}

/** The app's phone-side pieces for one install. */
function phoneParts(phone: MemoryPhone) {
  const authStore = new MemoryAuthStore();
  const files = createNativeVaultFileAccess();
  return {
    phone,
    authStore,
    authApi: new AuthApi(new ApiClient(authStore)),
    engine: new LibSignalAdapter(
      phone.stores.identityStore,
      phone.stores.cryptoKeyStore,
      phone.stores.sessionStore,
    ),
    kek: new KekManager(),
    files,
    vault: new MediaPlaybackVault({ files, native: null }),
  };
}

describe("SEC-04 destructive logout (server e2e)", () => {
  beforeEach(async () => {
    await ensureSignalInitialized();
    stub.__resetSecureStoreStub();
    __resetBiometricStub();
    __setBiometricStub({ enrolled: false, level: SecurityLevel.NONE });
    stub.__setCanUseBiometricAuthentication(false);
  });

  it("logout kills the session server-side; the next account on the phone sees none of the old data", async () => {
    expect(inject("apiUrl")).toMatch(/^http/);
    const peer = await createClientStack("peer");
    const bobHome = await createClientStack("bob");

    // Alice registers on the phone with the real app flow.
    const p = phoneParts(createMemoryPhone());
    const aliceName = uniqueUsername("alice");
    const alicePin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    await registerUser({
      username: aliceName,
      password: E2E_PASSWORD,
      deviceName: "phone",
      authApi: p.authApi,
      crypto: p.engine,
      authStore: p.authStore,
      kekManager: p.kek,
      db: p.phone.db,
      identityStore: p.phone.stores.identityStore,
      cryptoKeyStore: p.phone.stores.cryptoKeyStore,
      appPin: alicePin,
    });
    const aliceAuth = await sessionOf(p.authStore);
    const alice = await createClientStack("alice", {
      existing: { stores: p.phone.stores, authStore: p.authStore, auth: aliceAuth, username: aliceName },
    });

    // Alice has the peer as a contact (otherwise the message lands in message requests).
    await ensureConversation({
      conversationStore: alice.conversationStore,
      peerUserId: peer.userId,
      peerUsername: peer.username,
      peerDeviceId: peer.deviceId,
    });
    await send(peer, alice, "secret-for-alice");
    await alice.syncService.pullPending();
    expect(texts(alice)).toContain("secret-for-alice");
    await p.files.writeFileBytes(p.files.durableUri("alice-photo"), new Uint8Array([1, 2, 3]));

    const result = await destructiveSignOut({
      authApi: alice.authApi,
      authStore: p.authStore,
      pendingRevokes: new MemoryPendingRevokeStore(),
      stopSync: () => alice.syncService.stop(),
      db: p.phone.db,
      kekManager: p.kek,
      wipeMedia: () => p.vault.wipeAll(),
      resetStores: async () => undefined,
      resetMemory: () => alice.groupSenderKeyService.resetLocalState(),
    });
    expect(result).toEqual({ server: "revoked", failures: [] });

    // Server: refresh family revoked, access token dead, device gone for contacts.
    expect(await refreshIsRejected(aliceAuth.refreshToken)).toBe(true);
    expect(await accessIsRejected(aliceAuth)).toBe(true);
    expect((await peer.usersApi.listDevices(alice.userId)).map((d) => d.deviceId)).not.toContain(alice.deviceId);

    // Phone: nothing left.
    expect(p.phone.db.isEmpty()).toBe(true);
    expect(p.phone.db.fileExists).toBe(false);
    expect(await p.kek.hasKek()).toBe(false);
    expect(await p.authStore.getRefreshToken()).toBeNull();
    expect(await p.files.listDurableFiles()).toEqual([]);

    // Bob signs in on the same phone (same stores, same AuthStore, same KEK manager).
    const bobPin = `pin-${crypto.randomUUID().slice(0, 8)}!!`;
    await loginUser({
      username: bobHome.username,
      password: E2E_PASSWORD,
      deviceName: "phone",
      authApi: p.authApi,
      crypto: p.engine,
      authStore: p.authStore,
      kekManager: p.kek,
      db: p.phone.db,
      identityStore: p.phone.stores.identityStore,
      cryptoKeyStore: p.phone.stores.cryptoKeyStore,
      appPin: bobPin,
    });
    const bobAuth = await sessionOf(p.authStore);
    expect(bobAuth.userId).toBe(bobHome.userId);
    expect(bobAuth.deviceId).not.toBe(alice.deviceId);
    expect(bobAuth.deviceId).not.toBe(bobHome.deviceId);
    const bobPhone = await createClientStack("bobphone", {
      existing: { stores: p.phone.stores, authStore: p.authStore, auth: bobAuth, username: bobHome.username },
    });

    // No old data is visible to Bob.
    expect((await p.phone.stores.identityStore.getLocalIdentity())?.username).toBe(bobHome.username);
    expect(texts(bobPhone)).toEqual([]);
    expect(await bobPhone.conversationStore.getByPeer(peer.userId)).toBeNull();

    // And the phone works for Bob: a new message arrives and only that one.
    await ensureConversation({
      conversationStore: bobPhone.conversationStore,
      peerUserId: peer.userId,
      peerUsername: peer.username,
      peerDeviceId: peer.deviceId,
    });
    await send(peer, bobPhone, "hello-bob");
    await bobPhone.syncService.pullPending();
    expect(texts(bobPhone)).toEqual(["hello-bob"]);
    expect(texts(bobPhone)).not.toContain("secret-for-alice");
  });

  it("offline logout queues the revoke; the next flush revokes the old device", async () => {
    const victim = await createClientStack("offline");
    const before = await sessionOf(victim.authStore);
    const pending = new MemoryPendingRevokeStore();
    const wiped: string[] = [];

    const result = await destructiveSignOut({
      // Same session, but the API is unreachable (closed port).
      authApi: new AuthApi(new ApiClient(victim.authStore, "http://127.0.0.1:9/v1")),
      authStore: victim.authStore,
      pendingRevokes: pending,
      stopSync: () => victim.syncService.stop(),
      db: { deleteDatabase: async () => void wiped.push("db") },
      kekManager: { wipeKek: async () => void wiped.push("kek") },
      wipeMedia: async () => void wiped.push("media"),
      resetStores: async () => void wiped.push("stores"),
      logoutTimeoutMs: 5_000,
    });
    expect(result.server).toBe("queued");
    expect(wiped).toEqual(["db", "kek", "media", "stores"]);
    expect(await pending.list()).toEqual([before.refreshToken]);
    expect(await victim.authStore.getAccessToken()).toBeNull();

    // Back online: app start / next login flushes the queue against the real API.
    const flushed = await flushPendingRevokes(pending, { baseUrl: inject("apiUrl") });
    expect(flushed).toEqual({ revoked: 1, dropped: 0, kept: 0 });
    expect(await pending.list()).toEqual([]);
    expect(await refreshIsRejected(before.refreshToken)).toBe(true);
    expect(await accessIsRejected(before)).toBe(true);
    const other = await createClientStack("observer");
    expect((await other.usersApi.listDevices(victim.userId)).map((d) => d.deviceId)).not.toContain(victim.deviceId);

    // A second flush finds nothing to do.
    expect(await flushPendingRevokes(pending, { baseUrl: inject("apiUrl") })).toEqual({ revoked: 0, dropped: 0, kept: 0 });
  });

  it("a queued token that is already dead is dropped, not retried forever", async () => {
    const s = await createClientStack("dead");
    const auth = await sessionOf(s.authStore);
    await s.authApi.logout();
    const pending = new MemoryPendingRevokeStore();
    await pending.add(auth.refreshToken);
    expect(await flushPendingRevokes(pending, { baseUrl: inject("apiUrl") })).toEqual({ revoked: 0, dropped: 1, kept: 0 });
    expect(await pending.list()).toEqual([]);
  });
});
