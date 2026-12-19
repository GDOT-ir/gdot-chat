/**
 * Signed group membership (Phase 3 round 2).
 *
 * A membership change counts only when an existing member's device signing key (DSK) signs it.
 * The hash chain is the same idea as the device list: epoch N names the hash of epoch N-1.
 * There is no promote or demote operation. The product has no role-change screen; the only role
 * change is the successor named inside a last-admin `leave` (required unless nobody else is left).
 *
 * Wire body (big-endian), mirrored by GroupMembershipCodec.cs:
 *   u8   version = 1
 *   16   groupId
 *   u32  epoch            1..2^31-1
 *   32   prevHash         32 zero bytes iff epoch == 1
 *   u8   op               1 genesis, 2 add, 3 remove, 4 leave, 5 rejoin
 *   16   signerUserId
 *   16   signerDeviceId
 *   u32  signerListVersion
 *   genesis: u16 count 1..256, then count × (16 userId, u8 role 1 admin / 2 member, 32 mik)
 *            sorted ascending by userId bytes, unique
 *   add, rejoin: 16 subjectUserId, 32 subjectMik
 *   remove: 16 subjectUserId
 *   leave: 16 subjectUserId, u8 hasSuccessor 0|1, 16 successorUserId if hasSuccessor
 * Signed envelope (not hashed): u32 bodyLen, body, 64-byte P-256 signature.
 * prevHash and the signature are over SHA-256("gdot/gm/v1" || body) and
 * "gdot/gm-sig/v1" || that hash. See membershipHash / membershipSigMessage.
 */
import { sha256 } from "@noble/hashes/sha2.js";

import { ByteReader, ByteWriter, bytesEqual, compareBytes, concatBytes, utf8, uuidToBytes, bytesToUuid } from "./bytes";

export const GM_VERSION = 1;
export const GM_VERSION_2 = 2;
export const GM_MAX_MEMBERS = 256;
export const GM_MAX_SERVER_DOMAIN_BYTES = 253;
export const DOMAIN_GM_HASH = "gdot/gm/v1";
export const DOMAIN_GM_SIG = "gdot/gm-sig/v1";

export type GroupRole = "admin" | "member";
export type MembershipOpName = "genesis" | "add" | "remove" | "leave" | "rejoin";

const OP_CODE: Record<MembershipOpName, number> = { genesis: 1, add: 2, remove: 3, leave: 4, rejoin: 5 };
const ROLE_CODE: Record<GroupRole, number> = { admin: 1, member: 2 };
const OP_BY_CODE = new Map<number, MembershipOpName>(Object.entries(OP_CODE).map(([k, v]) => [v, k as MembershipOpName]));
const ROLE_BY_CODE = new Map<number, GroupRole>(Object.entries(ROLE_CODE).map(([k, v]) => [v, k as GroupRole]));

export class GroupMembershipError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "GroupMembershipError";
  }
}

export type MemberPin = { userId: string; role: GroupRole; mik: Uint8Array; serverDomain?: string | null };

export type MembershipBody = {
  groupId: string;
  epoch: number;
  prevHash: Uint8Array;
  op: MembershipOpName;
  signerUserId: string;
  signerDeviceId: string;
  signerListVersion: number;
  members?: MemberPin[];
  subjectUserId?: string;
  subjectMik?: Uint8Array;
  successorUserId?: string | null;
  subjectServerDomain?: string | null;
};

export const UNAUTHORIZED_MEMBER_TEXT =
  "Unauthorized member. This message was blocked because the server listed the sender without a signature from an existing member.";

export function membershipHash(body: Uint8Array): Uint8Array {
  return sha256(concatBytes(utf8(DOMAIN_GM_HASH), body));
}

export function membershipSigMessage(body: Uint8Array): Uint8Array {
  return concatBytes(utf8(DOMAIN_GM_SIG), membershipHash(body));
}

function zeros(n: number): Uint8Array {
  return new Uint8Array(n);
}

function isZero(b: Uint8Array): boolean {
  return b.every((x) => x === 0);
}

function uuid(b: Uint8Array): string {
  return bytesToUuid(b);
}

export function encodeMembershipBody(op: MembershipBody): Uint8Array {
  if (op.epoch < 1 || op.epoch > 0x7fffffff) throw new GroupMembershipError("BAD_VALUE", "epoch");
  if (op.prevHash.length !== 32) throw new GroupMembershipError("BAD_LENGTH", "prevHash");
  if (op.epoch === 1 && !isZero(op.prevHash)) throw new GroupMembershipError("BAD_VALUE", "epoch 1 prevHash must be zero");
  if (op.epoch !== 1 && isZero(op.prevHash)) throw new GroupMembershipError("BAD_VALUE", "prevHash");
  if (op.signerListVersion < 1 || op.signerListVersion > 0xffffffff) throw new GroupMembershipError("BAD_VALUE", "list version");
  const writeDomain = (writer: ByteWriter, d?: string | null) => {
    if (!d || !d.trim()) {
      writer.u16(0);
      return;
    }
    const bytes = utf8(d.trim().toLowerCase());
    if (bytes.length > GM_MAX_SERVER_DOMAIN_BYTES) {
      throw new GroupMembershipError("BAD_LENGTH", "serverDomain");
    }
    writer.u16(bytes.length).bytes(bytes);
  };
  const useV2 =
    Boolean(op.subjectServerDomain && op.subjectServerDomain.trim()) ||
    Boolean(op.members?.some((m) => m.serverDomain && m.serverDomain.trim()));
  const w = new ByteWriter()
    .u8(useV2 ? GM_VERSION_2 : GM_VERSION)
    .bytes(uuidToBytes(op.groupId))
    .u32(op.epoch)
    .bytes(op.prevHash)
    .u8(OP_CODE[op.op])
    .bytes(uuidToBytes(op.signerUserId))
    .bytes(uuidToBytes(op.signerDeviceId))
    .u32(op.signerListVersion);
  if (op.op === "genesis") {
    const members = [...(op.members ?? [])].sort((a, b) => compareBytes(uuidToBytes(a.userId), uuidToBytes(b.userId)));
    if (members.length < 1 || members.length > GM_MAX_MEMBERS) throw new GroupMembershipError("BAD_VALUE", "member count");
    w.u16(members.length);
    let prev: Uint8Array | null = null;
    for (const m of members) {
      const id = uuidToBytes(m.userId);
      if (prev && compareBytes(prev, id) === 0) throw new GroupMembershipError("BAD_VALUE", "duplicate member");
      if (m.mik.length !== 32) throw new GroupMembershipError("BAD_LENGTH", "mik");
      prev = id;
      w.bytes(id).u8(ROLE_CODE[m.role]).bytes(m.mik);
      if (useV2) writeDomain(w, m.serverDomain);
    }
  } else if (op.op === "add" || op.op === "rejoin") {
    if (!op.subjectUserId || !op.subjectMik || op.subjectMik.length !== 32) throw new GroupMembershipError("BAD_VALUE", "subject");
    w.bytes(uuidToBytes(op.subjectUserId)).bytes(op.subjectMik);
    if (useV2) writeDomain(w, op.subjectServerDomain);
  } else if (op.op === "remove") {
    if (!op.subjectUserId) throw new GroupMembershipError("BAD_VALUE", "subject");
    w.bytes(uuidToBytes(op.subjectUserId));
  } else if (op.op === "leave") {
    if (!op.subjectUserId) throw new GroupMembershipError("BAD_VALUE", "subject");
    w.bytes(uuidToBytes(op.subjectUserId));
    if (op.successorUserId) w.u8(1).bytes(uuidToBytes(op.successorUserId));
    else w.u8(0);
  } else {
    throw new GroupMembershipError("BAD_VALUE", "op");
  }
  return w.finish();
}

export function decodeMembershipBody(raw: Uint8Array): MembershipBody {
  const r = new ByteReader(raw);
  const version = r.u8("version");
  if (version !== GM_VERSION && version !== GM_VERSION_2) throw new GroupMembershipError("BAD_VALUE", "version");
  const isV2 = version === GM_VERSION_2;
  const readDomain = (): string | undefined => {
    const len = r.u16("serverDomainLen");
    if (len === 0) return undefined;
    if (len > GM_MAX_SERVER_DOMAIN_BYTES) throw new GroupMembershipError("BAD_LENGTH", "serverDomain");
    return new TextDecoder().decode(r.bytes(len, "serverDomain")).trim().toLowerCase();
  };
  const op: MembershipBody = {
    groupId: uuid(r.bytes(16, "groupId")),
    epoch: r.u32("epoch"),
    prevHash: r.bytes(32, "prevHash"),
    op: OP_BY_CODE.get(r.u8("op")) ?? (() => { throw new GroupMembershipError("BAD_VALUE", "op"); })(),
    signerUserId: uuid(r.bytes(16, "signerUser")),
    signerDeviceId: uuid(r.bytes(16, "signerDevice")),
    signerListVersion: r.u32("listVersion"),
  };
  if (op.epoch < 1) throw new GroupMembershipError("BAD_VALUE", "epoch");
  if (op.op === "genesis") {
    const n = r.u16("count");
    if (n < 1 || n > GM_MAX_MEMBERS) throw new GroupMembershipError("BAD_VALUE", "member count");
    const members: MemberPin[] = [];
    let prev: Uint8Array | null = null;
    for (let i = 0; i < n; i++) {
      const id = r.bytes(16, "userId");
      if (prev && compareBytes(prev, id) >= 0) throw new GroupMembershipError("BAD_VALUE", "member order");
      prev = id;
      const role = ROLE_BY_CODE.get(r.u8("role"));
      if (!role) throw new GroupMembershipError("BAD_VALUE", "role");
      const mik = r.bytes(32, "mik");
      const serverDomain = isV2 ? readDomain() : undefined;
      members.push(serverDomain ? { userId: uuid(id), role, mik, serverDomain } : { userId: uuid(id), role, mik });
    }
    op.members = members;
  } else if (op.op === "add" || op.op === "rejoin") {
    op.subjectUserId = uuid(r.bytes(16, "subject"));
    op.subjectMik = r.bytes(32, "mik");
    if (isV2) {
      const sd = readDomain();
      if (sd) op.subjectServerDomain = sd;
    }
  } else if (op.op === "remove") {
    op.subjectUserId = uuid(r.bytes(16, "subject"));
  } else {
    op.subjectUserId = uuid(r.bytes(16, "subject"));
    const has = r.u8("successor");
    if (has === 1) op.successorUserId = uuid(r.bytes(16, "successor"));
    else if (has === 0) op.successorUserId = null;
    else throw new GroupMembershipError("BAD_VALUE", "successor");
  }
  r.end();
  return op;
}

export function encodeSignedMembership(body: Uint8Array, sig: Uint8Array): Uint8Array {
  if (sig.length !== 64) throw new GroupMembershipError("BAD_LENGTH", "sig");
  if (body.length < 1 || body.length > 65536) throw new GroupMembershipError("BAD_LENGTH", "body");
  return new ByteWriter().u32(body.length).bytes(body).bytes(sig).finish();
}

export function decodeSignedMembership(raw: Uint8Array): { body: Uint8Array; signature: Uint8Array; op: MembershipBody } {
  const r = new ByteReader(raw);
  const n = r.u32("bodyLen");
  if (n < 1 || n > 65536) throw new GroupMembershipError("BAD_LENGTH", "body");
  const body = r.bytes(n, "body");
  const signature = r.bytes(64, "sig");
  r.end();
  const op = decodeMembershipBody(body);
  const again = encodeMembershipBody(op);
  if (!bytesEqual(again, body)) throw new GroupMembershipError("BAD_VALUE", "not canonical");
  return { body, signature, op };
}

export type ChainMember = {
  userId: string;
  role: GroupRole;
  /** Master identity key pinned by the statement that last admitted this user. */
  mik: Uint8Array;
  active: boolean;
  /** Epoch of the statement that last admitted this user (not part of the wire format). */
  joinedEpoch: number;
  /** Epoch of the statement that removed them, or null while active. */
  leftEpoch: number | null;
  serverDomain?: string | null;
};
export type ChainState = { epoch: number; lastHash: Uint8Array; members: ChainMember[] };

export function emptyChain(): ChainState {
  return { epoch: 0, lastHash: zeros(32), members: [] };
}

function active(state: ChainState, userId: string): ChainMember | undefined {
  return state.members.find((m) => m.userId === userId && m.active);
}

function requireAdmin(state: ChainState, userId: string): ChainMember {
  const m = active(state, userId);
  if (!m || m.role !== "admin") throw new GroupMembershipError("FORBIDDEN", "signer is not an active admin");
  return m;
}

/** Apply one already-decoded op. `body` is the exact canonical encoding (its hash becomes lastHash). */
export function applyMembershipOp(state: ChainState, op: MembershipBody, body: Uint8Array): ChainState {
  if (op.epoch !== state.epoch + 1) throw new GroupMembershipError("BAD_EPOCH", "epoch");
  if (!bytesEqual(op.prevHash, state.lastHash)) throw new GroupMembershipError("BAD_EPOCH", "prevHash");
  const members = state.members.map((m) => ({ ...m, mik: m.mik.slice() }));
  if (op.op === "genesis") {
    if (state.epoch !== 0) throw new GroupMembershipError("BAD_EPOCH", "genesis");
    const pins = op.members ?? [];
    if (!pins.some((m) => m.role === "admin" && m.userId === op.signerUserId)) {
      throw new GroupMembershipError("FORBIDDEN", "genesis signer must be an admin in the set");
    }
    const next: ChainState = {
      epoch: 1,
      lastHash: membershipHash(body),
      members: pins.map((m) => ({ userId: m.userId, role: m.role, mik: m.mik.slice(), active: true, joinedEpoch: 1, leftEpoch: null, ...(m.serverDomain ? { serverDomain: m.serverDomain } : {}) })),
    };
    return next;
  }
  if (state.epoch < 1) throw new GroupMembershipError("BAD_EPOCH", "no genesis");
    if (op.op === "add" || op.op === "rejoin") {
    requireAdmin(state, op.signerUserId);
    const subject = op.subjectUserId!;
    const existing = members.find((m) => m.userId === subject);
    if (existing?.active) throw new GroupMembershipError("BAD_VALUE", "already a member");
    if (!existing && op.op === "rejoin") throw new GroupMembershipError("BAD_VALUE", "rejoin needs a former member");
    if (existing) {
      existing.active = true;
      existing.role = "member";
      existing.mik = op.subjectMik!.slice();
      existing.joinedEpoch = op.epoch;
      existing.leftEpoch = null;
    } else {
      members.push({ userId: subject, role: "member", mik: op.subjectMik!.slice(), active: true, joinedEpoch: op.epoch, leftEpoch: null, ...(op.subjectServerDomain ? { serverDomain: op.subjectServerDomain } : {}) });
    }
  } else if (op.op === "remove") {
    requireAdmin(state, op.signerUserId);
    const subject = op.subjectUserId!;
    if (subject === op.signerUserId) throw new GroupMembershipError("BAD_VALUE", "use leave");
    const row = active(state, subject);
    if (!row) throw new GroupMembershipError("BAD_VALUE", "not a member");
    const gone = members.find((m) => m.userId === subject)!;
    gone.active = false;
    gone.leftEpoch = op.epoch;
  } else if (op.op === "leave") {
    if (op.subjectUserId !== op.signerUserId) throw new GroupMembershipError("FORBIDDEN", "leave is self-signed");
    const me = active(state, op.signerUserId);
    if (!me) throw new GroupMembershipError("FORBIDDEN", "not a member");
    const admins = state.members.filter((m) => m.active && m.role === "admin");
    const others = state.members.filter((m) => m.active && m.userId !== me.userId);
    if (me.role === "admin" && admins.length === 1 && others.length > 0) {
      const sid = op.successorUserId;
      if (!sid || sid === me.userId) throw new GroupMembershipError("BAD_VALUE", "last admin must name a successor");
      const next = active(state, sid);
      if (!next) throw new GroupMembershipError("BAD_VALUE", "successor is not a member");
      members.find((m) => m.userId === sid)!.role = "admin";
    } else if (op.successorUserId) {
      throw new GroupMembershipError("BAD_VALUE", "successor only when the last admin leaves");
    }
    const left = members.find((m) => m.userId === me.userId)!;
    left.active = false;
    left.leftEpoch = op.epoch;
  }
  return { epoch: op.epoch, lastHash: membershipHash(body), members };
}

/**
 * Successor for a last-admin leave, the same rule on every phone: among the other active members,
 * prefer the ones `preferred` accepts (verified safety number), then the oldest admission epoch,
 * then the lowest user id. Null when the leaver is not the last admin or nobody else is left.
 */
export function pickSuccessor(
  state: ChainState,
  leaverUserId: string,
  preferred: (userId: string) => boolean = () => false,
): string | null {
  const me = active(state, leaverUserId);
  if (!me || me.role !== "admin") return null;
  if (state.members.some((m) => m.active && m.role === "admin" && m.userId !== leaverUserId)) return null;
  const others = state.members.filter((m) => m.active && m.userId !== leaverUserId);
  if (others.length === 0) return null;
  others.sort(
    (a, b) =>
      Number(preferred(b.userId)) - Number(preferred(a.userId)) ||
      a.joinedEpoch - b.joinedEpoch ||
      compareBytes(uuidToBytes(a.userId), uuidToBytes(b.userId)),
  );
  return others[0]!.userId;
}

/** A statement as stored locally after it verified (migration 022 `group_membership_ops`). */
export type StoredMembershipOp = {
  epoch: number;
  body: Uint8Array;
  signature: Uint8Array;
  signerUserId: string;
  signerDeviceId: string;
};

export function replayMembership(bodies: Uint8Array[]): ChainState {
  let state = emptyChain();
  for (const body of bodies) {
    const op = decodeMembershipBody(body);
    state = applyMembershipOp(state, op, body);
  }
  return state;
}
