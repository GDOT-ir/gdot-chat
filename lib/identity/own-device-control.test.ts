/**
 * Own-device USK transfer (step 8): a device linked PENDING gets the account's USK from another
 * own device over the (here: simulated) Signal channel only once it is ACTIVE in the verified
 * list. Fresh accounts per test; the clock is shifted with `now`, never with real waiting.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { revealUskSeed } from "@/lib/identity/account-setup";
import { approveLinkPending, inspectLink } from "@/lib/identity/device-linking";
import { OwnDeviceControl, USK_REQUEST_TYPE, USK_SHARE_TYPE } from "@/lib/identity/own-device-control";
import { ed25519PublicFromSeed } from "@/lib/identity/signatures";
import type { ControlPlaintextContext } from "@/lib/session/group-sender-key-service";
import { FakeIdentityServer } from "@/lib/test/fake-identity-server";
import { finish, newLink, registered } from "@/lib/test/link-fixtures";

const H48 = 48 * 3600_000;

beforeAll(async () => {
  await ensureSignalInitialized();
});

type Sent = { recipientUserId: string; recipientDeviceId: string; plaintext: string };

/** A (registered, has USK) + B (linked PENDING, no USK), each with an OwnDeviceControl. */
async function setup(opts: { shift: number }) {
  const server = new FakeIdentityServer();
  const a = await registered(server);
  const b = await newLink(server);
  await approveLinkPending(a.approver, await inspectLink(server.linkSessionsApi, b.started.qr));
  const { done } = await finish(server, b);
  const now = () => Date.now() + opts.shift;
  const sentByA: Sent[] = [];
  const sentByB: Sent[] = [];
  const onUskReceived = vi.fn();
  const ctlA = new OwnDeviceControl({
    ownIdentityStore: a.stores.ownIdentityStore,
    hardwareKeys: a.hardwareKeys,
    accountsApi: server.accountsApi,
    distribute: async (m) => void sentByA.push(m),
    now,
  });
  const ctlB = new OwnDeviceControl({
    ownIdentityStore: b.stores.ownIdentityStore,
    hardwareKeys: b.hardwareKeys,
    accountsApi: server.accountsApi,
    distribute: async (m) => void sentByB.push(m),
    now,
    onUskReceived,
  });
  const fromB: ControlPlaintextContext = { senderUserId: done.own.userId, senderDeviceId: done.own.deviceId, channel: "direct" };
  const fromA: ControlPlaintextContext = { senderUserId: a.id.own.userId, senderDeviceId: a.id.own.deviceId, channel: "direct" };
  return { server, a, b, done, ctlA, ctlB, sentByA, sentByB, fromA, fromB, onUskReceived };
}

describe("OwnDeviceControl", () => {
  it("after 48 h: B asks, A answers, B stores the USK (matches the account's USK public key)", async () => {
    const s = await setup({ shift: H48 + 60_000 });
    expect(await s.ctlB.requestUskIfMissing()).toBe(1);
    expect(s.sentByB).toEqual([{ recipientUserId: s.a.id.own.userId, recipientDeviceId: s.a.id.own.deviceId, plaintext: JSON.stringify({ t: USK_REQUEST_TYPE }) }]);

    expect(await s.ctlA.handle(s.sentByB[0]!.plaintext, s.fromB)).toBe(true);
    expect(s.sentByA).toHaveLength(1);
    expect(s.sentByA[0]!.recipientDeviceId).toBe(s.done.own.deviceId);

    expect(await s.ctlB.handle(s.sentByA[0]!.plaintext, s.fromA)).toBe(true);
    const own = (await s.b.stores.ownIdentityStore.get())!;
    expect(own.uskPrivateWrapped.length).toBeGreaterThan(0);
    const seed = await revealUskSeed(s.b.hardwareKeys, own);
    expect(ed25519PublicFromSeed(seed)).toEqual(s.a.id.own.uskPublic);
    expect(s.onUskReceived).toHaveBeenCalledTimes(1);
    // Nothing more to ask.
    expect(await s.ctlB.requestUskIfMissing()).toBe(0);
  });

  it("while B is still pending: B does not ask and A refuses to answer", async () => {
    const s = await setup({ shift: 0 });
    expect(await s.ctlB.requestUskIfMissing()).toBe(0);
    expect(s.sentByB).toHaveLength(0);
    expect(await s.ctlA.handle(JSON.stringify({ t: USK_REQUEST_TYPE }), s.fromB)).toBe(true);
    expect(s.sentByA).toHaveLength(0);
  });

  it("drops requests from other accounts, group channels and itself (but consumes them)", async () => {
    const s = await setup({ shift: H48 + 60_000 });
    const req = JSON.stringify({ t: USK_REQUEST_TYPE });
    expect(await s.ctlA.handle(req, { ...s.fromB, senderUserId: crypto.randomUUID() })).toBe(true);
    expect(await s.ctlA.handle(req, { ...s.fromB, channel: "group" as ControlPlaintextContext["channel"] })).toBe(true);
    expect(await s.ctlA.handle(req, s.fromA)).toBe(true);
    expect(s.sentByA).toHaveLength(0);
  });

  it("B ignores a share with a foreign key or from a device that is not active", async () => {
    const s = await setup({ shift: H48 + 60_000 });
    const fake = JSON.stringify({ t: USK_SHARE_TYPE, uskSeedBase64: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))) });
    await s.ctlB.handle(fake, s.fromA);
    const seed = await revealUskSeed(s.a.hardwareKeys, s.a.id.own);
    const real = JSON.stringify({ t: USK_SHARE_TYPE, uskSeedBase64: bytesToBase64(seed) });
    await s.ctlB.handle(real, { ...s.fromA, senderDeviceId: crypto.randomUUID() });
    expect((await s.b.stores.ownIdentityStore.get())!.uskPrivateWrapped.length).toBe(0);
    expect(s.onUskReceived).not.toHaveBeenCalled();
  });

  it("ordinary chat text is not consumed", async () => {
    const s = await setup({ shift: 0 });
    expect(await s.ctlA.handle("hello {gdot.own.} there", s.fromB)).toBe(false);
    expect(await s.ctlA.handle(JSON.stringify({ t: "gdot.own.other" }), s.fromB)).toBe(false);
    expect(await s.ctlA.handle("{not json gdot.own.", s.fromB)).toBe(false);
  });
});
