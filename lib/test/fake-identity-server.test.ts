import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * The in-memory FakeIdentityServer must keep the server's step 10/11 rules, or the unit/e2e tests
 * built on it would pass against behaviour the real API refuses: username whitelist, recovery
 * lookup by MIK (404 unknown, 400 malformed), and one bundle per added or re-keyed device.
 * Fresh accounts per test.
 */
import { describe, expect, it } from "vitest";

import type { DeviceBundlePayload } from "@/lib/api/accounts-api";
import { ApiError } from "@/lib/api/api-client";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { encodeSignedDeviceList } from "@/lib/identity/codec";
import { deriveMik } from "@/lib/identity/mik";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import type { SignedDeviceList } from "@/lib/identity/types";
import { fakeAccount } from "@/lib/test/chain-fixtures";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";

const wire = (s: SignedDeviceList) => bytesToBase64(encodeSignedDeviceList(s.body, s.signer, s.sigs));
const bundle = (deviceId: string): DeviceBundlePayload => ({
  deviceId,
  registrationId: 1,
  signedPreKey: { keyId: 1, publicKeyBase64: bytesToBase64(new Uint8Array(33)), signatureBase64: bytesToBase64(signTestBytes("fake-id-spk", new Uint8Array(33))) },
  oneTimePreKeys: [],
});
const status = (p: Promise<unknown>) => p.then(() => 200, (e) => (e instanceof ApiError ? e.status : Promise.reject(e)));
let n = 0;
const name = () => `fake${Date.now().toString(36)}${++n}`;

async function seeded(devices = 1) {
  const server = new FakeIdentityServer();
  const acct = await fakeAccount(devices);
  const username = name();
  await server.accountsApi.createAccount({ username, signedDeviceListBase64: wire(acct.chain[0]!), device: bundle(acct.devices[0]!.deviceId) });
  for (const s of acct.chain.slice(1))
    await server.accountsApi.submitDeviceList(acct.userId, { signedDeviceListBase64: wire(s), addedDevices: [bundle(s.list.devices.at(-1)!.deviceId)] });
  return { server, acct, username };
}

describe("FakeIdentityServer mirrors the API's step 10/11 rules", () => {
  it("username whitelist on createAccount and username-available", async () => {
    const server = new FakeIdentityServer();
    const acct = await fakeAccount(1);
    expect(await status(server.accountsApi.createAccount({ username: "a-b", signedDeviceListBase64: wire(acct.chain[0]!), device: bundle(acct.devices[0]!.deviceId) }))).toBe(400);
    expect((await server.accountsApi.usernameAvailable("ab")).reason).toBe("invalid");
    const u = name();
    expect(await server.accountsApi.usernameAvailable(`  ${u.toUpperCase()} `)).toEqual({ username: u, available: true, reason: null });
    await server.accountsApi.createAccount({ username: u.toUpperCase(), signedDeviceListBase64: wire(acct.chain[0]!), device: bundle(acct.devices[0]!.deviceId) });
    expect((await server.accountsApi.usernameAvailable(u)).reason).toBe("taken");
  });

  it("recovery lookup finds the account by MIK and serves the current list", async () => {
    const { server, acct, username } = await seeded(2);
    acct.revoke(acct.devices[1]!.deviceId);
    await server.accountsApi.submitDeviceList(acct.userId, { signedDeviceListBase64: wire(acct.latest()) });
    const r = await server.accountsApi.recoveryLookup(bytesToBase64(acct.mik.publicKey));
    expect(r).toEqual({ userId: acct.userId, username, version: acct.latest().list.version, signedDeviceListBase64: wire(acct.latest()) });
    const other = await deriveMik(generateRecoveryEntropy());
    expect(await status(server.accountsApi.recoveryLookup(bytesToBase64(other.publicKey)))).toBe(404);
    expect(await status(server.accountsApi.recoveryLookup(bytesToBase64(new Uint8Array(5))))).toBe(400);
    // Same over the HTTP router the ApiClient mocks use.
    const res = await server.handle(`https://x/v1/accounts/recovery?mik=${encodeURIComponent(bytesToBase64(acct.mik.publicKey))}`, { method: "GET", headers: {} });
    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text()).userId).toBe(acct.userId);
  });

  it("a MIK re-key needs exactly one fresh bundle for the re-keyed device", async () => {
    const { server, acct } = await seeded(2);
    const target = acct.devices[1]!.deviceId;
    acct.rekey(target);
    const next = wire(acct.latest());
    expect(await status(server.accountsApi.submitDeviceList(acct.userId, { signedDeviceListBase64: next }))).toBe(400);
    expect(await status(server.accountsApi.submitDeviceList(acct.userId, { signedDeviceListBase64: next, addedDevices: [bundle(acct.devices[0]!.deviceId)] }))).toBe(400);
    expect(await status(server.accountsApi.submitDeviceList(acct.userId, { signedDeviceListBase64: next, addedDevices: [bundle(target), bundle(target)] }))).toBe(400);
    expect(await status(server.accountsApi.submitDeviceList(acct.userId, { signedDeviceListBase64: next, addedDevices: [bundle(target)] }))).toBe(200);
    expect(server.chain(acct.userId).at(-1)!.list.version).toBe(acct.latest().list.version);
  });
});
