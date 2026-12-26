import { signTestBytes } from "@/lib/test/sign-test-helper";
/**
 * Group membership codec and chain. Each test builds its own ids.
 */
import { describe, expect, it } from "vitest";

import { bytesEqual, bytesToHex } from "@/lib/identity/bytes";
import {
  applyMembershipOp,
  decodeMembershipBody,
  decodeSignedMembership,
  emptyChain,
  encodeMembershipBody,
  encodeSignedMembership,
  GroupMembershipError,
  membershipHash,
  replayMembership,
  type MembershipBody,
} from "@/lib/identity/group-membership";
import { signP256Software } from "@/lib/identity/signatures";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const G = "11111111-1111-4111-8111-111111111111";
const DA = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const mik = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (n + i) & 0xff);

function genesis(): { body: Uint8Array; op: MembershipBody } {
  const op: MembershipBody = {
    groupId: G,
    epoch: 1,
    prevHash: new Uint8Array(32),
    op: "genesis",
    signerUserId: A,
    signerDeviceId: DA,
    signerListVersion: 3,
    members: [
      { userId: B, role: "member", mik: mik(2) },
      { userId: A, role: "admin", mik: mik(1) },
    ],
  };
  const body = encodeMembershipBody(op);
  return { body, op: decodeMembershipBody(body) };
}

describe("group membership codec", () => {
  it("canonicalises member order and round-trips", () => {
    const { body, op } = genesis();
    expect(op.members!.map((m) => m.userId)).toEqual([A, B]);
    expect(bytesEqual(encodeMembershipBody(op), body)).toBe(true);
    expect(bytesToHex(body).length).toBeGreaterThan(20);
  });

  it("rejects a trailing byte and a bad signature length", () => {
    const { body } = genesis();
    const junk = new Uint8Array(body.length + 1);
    junk.set(body);
    expect(() => decodeMembershipBody(junk)).toThrow(/TRAILING_BYTES/);
    expect(() => encodeSignedMembership(body, new Uint8Array(8))).toThrow(GroupMembershipError);
  });

  it("signed envelope round-trips and a flipped signature byte does not match", () => {
    const { body } = genesis();
    const sig = signTestBytes("gm-codec-roundtrip", body);
    const env = encodeSignedMembership(body, sig);
    const decoded = decodeSignedMembership(env);
    expect(bytesEqual(decoded.body, body)).toBe(true);
    const flipped = new Uint8Array(env);
    flipped[flipped.length - 1] ^= 0xff;
    const again = decodeSignedMembership(flipped);
    expect(bytesEqual(again.signature, sig)).toBe(false);
  });
});

describe("group membership chain", () => {
  it("accepts add, remove, leave-with-successor and rejoin, and rejects a non-admin and a replay", () => {
    const { body, op } = genesis();
    let state = applyMembershipOp(emptyChain(), op, body);
    expect(state.members.filter((m) => m.active).map((m) => m.userId).sort()).toEqual([A, B]);

    const addBody = encodeMembershipBody({
      groupId: G,
      epoch: 2,
      prevHash: state.lastHash,
      op: "add",
      signerUserId: A,
      signerDeviceId: DA,
      signerListVersion: 3,
      subjectUserId: C,
      subjectMik: mik(3),
    });
    state = applyMembershipOp(state, decodeMembershipBody(addBody), addBody);
    expect(state.members.find((m) => m.userId === C)?.active).toBe(true);

    const memberAdd = encodeMembershipBody({
      groupId: G,
      epoch: 3,
      prevHash: state.lastHash,
      op: "add",
      signerUserId: B,
      signerDeviceId: DA,
      signerListVersion: 3,
      subjectUserId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      subjectMik: mik(4),
    });
    expect(() => applyMembershipOp(state, decodeMembershipBody(memberAdd), memberAdd)).toThrow(GroupMembershipError);

    const replay = encodeMembershipBody({
      groupId: G,
      epoch: 2,
      prevHash: membershipHash(body),
      op: "add",
      signerUserId: A,
      signerDeviceId: DA,
      signerListVersion: 3,
      subjectUserId: C,
      subjectMik: mik(3),
    });
    expect(() => applyMembershipOp(state, decodeMembershipBody(replay), replay)).toThrow(/epoch|BAD_EPOCH/);

    const removeBody = encodeMembershipBody({
      groupId: G,
      epoch: 3,
      prevHash: state.lastHash,
      op: "remove",
      signerUserId: A,
      signerDeviceId: DA,
      signerListVersion: 3,
      subjectUserId: C,
    });
    state = applyMembershipOp(state, decodeMembershipBody(removeBody), removeBody);
    expect(state.members.find((m) => m.userId === C)?.active).toBe(false);

    const rejoinBody = encodeMembershipBody({
      groupId: G,
      epoch: 4,
      prevHash: state.lastHash,
      op: "rejoin",
      signerUserId: A,
      signerDeviceId: DA,
      signerListVersion: 3,
      subjectUserId: C,
      subjectMik: mik(9),
    });
    state = applyMembershipOp(state, decodeMembershipBody(rejoinBody), rejoinBody);
    expect(state.members.find((m) => m.userId === C)?.active).toBe(true);

    const leaveBody = encodeMembershipBody({
      groupId: G,
      epoch: 5,
      prevHash: state.lastHash,
      op: "leave",
      signerUserId: A,
      signerDeviceId: DA,
      signerListVersion: 3,
      subjectUserId: A,
      successorUserId: B,
    });
    state = applyMembershipOp(state, decodeMembershipBody(leaveBody), leaveBody);
    expect(state.members.find((m) => m.userId === A)?.active).toBe(false);
    expect(state.members.find((m) => m.userId === B)?.role).toBe("admin");

    const replayed = replayMembership([body, addBody, removeBody, rejoinBody, leaveBody]);
    expect(replayed.epoch).toBe(5);
    expect(replayed.members.find((m) => m.userId === B)?.role).toBe("admin");
  });

  it("a fixed body matches the published vector", () => {
    const { body } = genesis();
    expect(bytesToHex(body)).toBe(VECTOR_GENESIS_HEX);
    const priv = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const sig = signP256Software(priv, body);
    expect(sig.length).toBe(64);
  });
});

const VECTOR_GENESIS_HEX =
  "011111111111114111811111111111111100000001000000000000000000000000000000000000000000000000000000000000000001aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaadddddddddddd4ddd8ddddddddddddddd000000030002aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa010102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb0202030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f2021";
