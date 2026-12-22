/**
 * Step 8 link fixtures for unit tests against the in-process FakeIdentityServer: phones with
 * memory stores + simulated hardware, a registered approver, a second ACTIVE device, a new phone
 * that started a link, and the new phone's completion. Everything is fresh per call.
 */
import { vi } from "vitest";

import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { completeLink, pollLink, startLink, type ApproverDeps } from "@/lib/identity/device-linking";
import { HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import type { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { TEST_LOGIN_ORIGIN, linkTestIdentity, registerTestIdentity, type PhoneIdentityDeps } from "@/lib/test/identity-fixtures";
import { createPhoneStores } from "@/lib/test/memory-phone";

export const uname = (l: string) => `${l}_${crypto.randomUUID().slice(0, 8)}`;

export function newPhone(server: FakeIdentityServer) {
  const stores = createPhoneStores();
  const hardwareKeys = new HardwareKeys({ native: new MemoryNativeKeyBackend("STRONGBOX"), software: new SoftwareKeyBackend(new MemorySecretStorage()) });
  const engine = new LibSignalAdapter(stores.identityStore, stores.cryptoKeyStore, stores.sessionStore);
  const deps: PhoneIdentityDeps = {
    engine,
    hardwareKeys,
    identityStore: stores.identityStore,
    cryptoKeyStore: stores.cryptoKeyStore,
    ownIdentityStore: stores.ownIdentityStore,
    deviceListStore: stores.deviceListStore,
    authApi: server.authApi,
    accountsApi: server.accountsApi,
    otkCount: 5,
  };
  return { stores, hardwareKeys, engine, deps };
}

export async function registered(server: FakeIdentityServer, label = "a") {
  const p = newPhone(server);
  const id = await registerTestIdentity(p.deps, { username: uname(label) });
  const approver: ApproverDeps = {
    linkApi: server.linkSessionsApi,
    accountsApi: server.accountsApi,
    hardwareKeys: p.hardwareKeys,
    own: id.own,
    username: id.username,
    deviceListStore: p.stores.deviceListStore,
    contacts: [{ userId: crypto.randomUUID(), username: uname("friend") }],
  };
  return { ...p, id, approver };
}

/** A second ACTIVE device on `a`'s account (MIK instant add, test fixture). */
export async function secondActive(server: FakeIdentityServer, a: Awaited<ReturnType<typeof registered>>) {
  const p = newPhone(server);
  const id = await linkTestIdentity(p.deps, { ...a.id, hardwareKeys: a.hardwareKeys, accountsApi: server.accountsApi });
  const approver: ApproverDeps = { ...a.approver, hardwareKeys: p.hardwareKeys, own: id.own, deviceListStore: p.stores.deviceListStore };
  return { ...p, id, approver };
}

export async function newLink(server: FakeIdentityServer, name = "Pixel 9") {
  const p = newPhone(server);
  const started = await startLink({ linkApi: server.linkSessionsApi, engine: p.engine, hardwareKeys: p.hardwareKeys, deviceName: name, otkCount: 5 });
  return { ...p, started };
}

export async function finish(server: FakeIdentityServer, b: Awaited<ReturnType<typeof newLink>>, now?: () => number) {
  const outcome = await pollLink(server.linkSessionsApi, b.started);
  if (outcome.status !== "approved") throw new Error(`not approved: ${outcome.status}`);
  const setTokens = vi.fn(async () => undefined);
  const done = await completeLink({
    started: b.started,
    outcome,
    authApi: server.authApi,
    accountsApi: server.accountsApi,
    setTokens,
    hardwareKeys: b.hardwareKeys,
    identityStore: b.stores.identityStore,
    cryptoKeyStore: b.stores.cryptoKeyStore,
    ownIdentityStore: b.stores.ownIdentityStore,
    deviceListStore: b.stores.deviceListStore,
    loginOrigin: TEST_LOGIN_ORIGIN,
    now,
  });
  return { done, setTokens };
}
