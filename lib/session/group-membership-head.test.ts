/**
 * Round 2b: group messages carry the sender's verified membership head ("gm": epoch + statement
 * hash) inside the encrypted, signed payload. Fresh harness, users and group per test.
 */
import { describe, expect, it, vi } from "vitest";

import { membershipHash } from "@/lib/identity/group-membership";
import { serializeTextPayload } from "@/lib/protocol/payload";
import { readMembershipHead, withMembershipHead } from "@/lib/session/group-sender-key-service";
import { FakeGroupServer } from "@/lib/test/group-harness";
import { chainBuilder, user } from "@/lib/test/membership-fixtures";

const hash = () => crypto.getRandomValues(new Uint8Array(32));

describe("membership head field", () => {
  it("round-trips inside a JSON payload and keeps the payload's own fields", () => {
    const h = hash();
    const out = withMembershipHead('{"v":1,"t":"text","text":"hi"}', { epoch: 7, hash: h });
    expect(JSON.parse(out)).toMatchObject({ v: 1, t: "text", text: "hi" });
    const back = readMembershipHead(out);
    expect(back?.epoch).toBe(7);
    expect(Array.from(back!.hash)).toEqual(Array.from(h));
  });

  it("leaves raw text, empty objects, payloads with a gm key and a missing head untouched", () => {
    const h = { epoch: 1, hash: hash() };
    expect(withMembershipHead("plain text", h)).toBe("plain text");
    expect(withMembershipHead("{}", h)).toBe("{}");
    const own = '{"gm":1,"t":"x"}';
    expect(withMembershipHead(own, h)).toBe(own);
    expect(withMembershipHead('{"t":"x"}', null)).toBe('{"t":"x"}');
  });

  it("rejects malformed heads", () => {
    expect(readMembershipHead('{"t":"x"}')).toBeNull();
    expect(readMembershipHead('{"gm":{"e":0,"h":"AAAA"},"t":"x"}')).toBeNull();
    expect(readMembershipHead('{"gm":{"e":2,"h":"AAAA"},"t":"x"}')).toBeNull(); // not 32 bytes
    expect(readMembershipHead("not json")).toBeNull();
  });
});

describe("membership head over the group channel", () => {
  async function setup(confirmed: boolean) {
    const server = new FakeGroupServer();
    const onPeerMembershipHead = vi.fn(async () => undefined);
    const checkMemberIdentity = vi.fn(async () => undefined);
    const alice = server.addDevice("alice");
    const bob = server.addDevice("bob", undefined, { keyDeps: { onPeerMembershipHead, checkMemberIdentity } });
    const groupId = server.createGroup(alice, [bob.userId]);
    for (const d of [alice, bob]) await d.sync.syncAll();
    await server.flushDirect();
    const ch = chainBuilder(groupId);
    const [a, b, c] = [user(), user(), user()];
    ch.genesis(a, [b]);
    ch.add(a, c);
    if (confirmed) {
      await alice.groupStore.appendMembershipOps!(groupId, ch.stored(2));
      const g = (await alice.groupStore.getGroup(groupId))!;
      await alice.groupStore.upsertGroup({ ...g, membershipEpoch: 2, membershipConfirmed: true });
    }
    return { server, alice, bob, groupId, ch, onPeerMembershipHead, checkMemberIdentity };
  }

  it("the receiver gets the sender's head and checks the sender's identity; the text is unchanged", async () => {
    const t = await setup(true);
    const text = "hi-" + crypto.randomUUID();
    await t.alice.keys.encryptAndSendGroupPlaintext(t.groupId, serializeTextPayload(text));
    const got = await t.server.readLatestFrom(t.bob, t.alice);
    expect(JSON.parse((got as { text: string }).text)).toMatchObject({ text });
    await vi.waitFor(() => expect(t.onPeerMembershipHead).toHaveBeenCalledTimes(1));
    const [g, from, head] = t.onPeerMembershipHead.mock.calls[0] as unknown as [string, string, { epoch: number; hash: Uint8Array }];
    expect([g, from, head.epoch]).toEqual([t.groupId, t.alice.userId, 2]);
    expect(Array.from(head.hash)).toEqual(Array.from(membershipHash(t.ch.ops[1]!.body)));
    await vi.waitFor(() => expect(t.checkMemberIdentity).toHaveBeenCalledWith(t.groupId, t.alice.userId));
  });

  it("a phone without a verified chain sends no head (older peers stay compatible)", async () => {
    const t = await setup(false);
    const text = "hi-" + crypto.randomUUID();
    await t.alice.keys.encryptAndSendGroupPlaintext(t.groupId, serializeTextPayload(text));
    const got = await t.server.readLatestFrom(t.bob, t.alice);
    expect(JSON.parse((got as { text: string }).text)).toMatchObject({ text });
    expect(readMembershipHead((got as { text: string }).text)).toBeNull();
    await vi.waitFor(() => expect(t.checkMemberIdentity).toHaveBeenCalled());
    expect(t.onPeerMembershipHead).not.toHaveBeenCalled();
  });
});
