/**
 * Phase 3 round 1b — the chat-history stream inside the encrypted segments.
 *
 * Records are framed as  type (u8) | length (u32, big-endian) | payload.  Types 1–4 carry JSON
 * (binary fields as base64); type 5 carries one media chunk exactly as it is stored at rest
 * (already encrypted with that attachment's own media key). The stream is cut into fixed-size
 * plaintext chunks (each sealed with AES-GCM by the transfer); a chunk is only padded (a 0 byte
 * where the next record would start, then zeros) when a segment is closed, so every segment ends
 * on a record boundary and segment sizes leak nothing about single messages.
 */
import type { TimerState } from "@/lib/session/disappearing/timer-policy";
import type { MemberUsernameSource } from "@/lib/session/group-state-payload";

export const REC_CONV = 1;
export const REC_GROUP = 2;
export const REC_MSG = 3;
export const REC_ATT = 4;
export const REC_ATTDATA = 5;
/**
 * Phase 3 round 3 (encrypted backup file): extension records 16–31 carry JSON for data only a
 * backup contains (contact trust, device lists, membership chains, alerts, settings). A reader
 * accepts them only when created with { allowExtensions: true }; the 1b transfer never does.
 */
export const REC_EXT_MIN = 16;
export const REC_EXT_MAX = 31;
/** Largest record a reader accepts (one media chunk is ≤ 4 MiB + tag). */
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;

export type ConvRec = { id: string; peer: string; name: string; pdev: string; timer?: TimerState };
export type GroupMemberRec = {
  userId: string;
  username: string;
  role: string;
  joinedAt: number;
  leftAt: number | null;
  /** Round 3 backup only: signed-membership state of the row (quarantine is never lost). */
  auth?: "legacy" | "member" | "quarantine";
  rv?: "legacy" | "pending" | "reviewed";
  je?: number | null;
  le?: number | null;
  /** Pinned / accepted master identity key (base64) and the identity-mismatch flag. */
  pin?: string | null;
  acc?: string | null;
  mm?: boolean;
  /** E2EE member_profile provenance + timestamp (SEC-71 / member names). */
  unSrc?: MemberUsernameSource;
  unAt?: number | null;
  sd?: string | null;
};
export type GroupRec = { id: string; meta: string | null; title?: string | null; titleAt?: number | null; titleBy?: string | null; by: string; at: number; role: string; members: GroupMemberRec[]; timer?: TimerState };
export type MsgRec = {
  /** Source conversation id (1:1) or group id. */
  conv: string;
  g: boolean;
  cid: string;
  dir: "incoming" | "outgoing";
  kind: string;
  text: string;
  st: string;
  sdev: string;
  suser?: string;
  at: number;
  env?: string;
  mt?: number;
  aid?: string;
  read?: boolean;
  exp?: { ttl: number; at: number; shown?: number };
  rx?: { e: string; u: string[] }[];
  gr?: { u: string; d: string; k: "delivered" | "read"; at: number }[];
};
export type AttRec = {
  aid: string;
  kind: string;
  mime: string;
  name?: string;
  thumb?: string;
  unchecked?: boolean;
  size: number;
  dur?: number;
  w?: number;
  h?: number;
  cs: number;
  cc: number;
  key: string;
  np: string;
  gid?: string;
  /** False: only the descriptor (and preview) is copied; the media itself stays on the old phone. */
  data: boolean;
  /** True: the media is gone for good (the old phone never had it and the server copy expired or was deleted). */
  gone?: boolean;
  at: number;
};

export type ArchiveRecord =
  | { k: "conv"; v: ConvRec }
  | { k: "group"; v: GroupRec }
  | { k: "msg"; v: MsgRec }
  | { k: "att"; v: AttRec }
  | { k: "attdata"; index: number; bytes: Uint8Array }
  | { k: "ext"; t: number; v: Record<string, unknown> };

export class ArchiveFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveFormatError";
  }
}

const TYPE_OF: Record<Exclude<ArchiveRecord["k"], "attdata" | "ext">, number> = { conv: REC_CONV, group: REC_GROUP, msg: REC_MSG, att: REC_ATT };

export function encodeRecord(r: ArchiveRecord): Uint8Array {
  let type: number;
  let payload: Uint8Array;
  if (r.k === "attdata") {
    type = REC_ATTDATA;
    payload = new Uint8Array(4 + r.bytes.length);
    new DataView(payload.buffer).setUint32(0, r.index);
    payload.set(r.bytes, 4);
  } else if (r.k === "ext") {
    if (!Number.isInteger(r.t) || r.t < REC_EXT_MIN || r.t > REC_EXT_MAX) throw new ArchiveFormatError("bad extension record type");
    type = r.t;
    payload = new TextEncoder().encode(JSON.stringify(r.v));
  } else {
    type = TYPE_OF[r.k];
    payload = new TextEncoder().encode(JSON.stringify(r.v));
  }
  if (payload.length > MAX_RECORD_BYTES) throw new ArchiveFormatError("record too large");
  const out = new Uint8Array(5 + payload.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}

function decodeRecord(type: number, body: Uint8Array): ArchiveRecord {
  if (type === REC_ATTDATA) {
    if (body.length < 4) throw new ArchiveFormatError("short media record");
    const index = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
    return { k: "attdata", index, bytes: body.subarray(4) };
  }
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new ArchiveFormatError("bad record");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ArchiveFormatError("bad record");
  const o = v as Record<string, unknown>;
  const str = (x: unknown) => typeof x === "string";
  const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
  if (type >= REC_EXT_MIN && type <= REC_EXT_MAX) return { k: "ext", t: type, v: o };
  switch (type) {
    case REC_CONV:
      if (!str(o.id) || !str(o.peer) || !str(o.name) || !str(o.pdev)) throw new ArchiveFormatError("bad conversation");
      return { k: "conv", v: o as ConvRec };
    case REC_GROUP:
      if (!str(o.id) || !str(o.by) || !num(o.at) || !str(o.role) || !Array.isArray(o.members)) throw new ArchiveFormatError("bad group");
      return { k: "group", v: o as GroupRec };
    case REC_MSG:
      if (!str(o.conv) || typeof o.g !== "boolean" || !str(o.cid) || (o.dir !== "incoming" && o.dir !== "outgoing") || !str(o.kind) || !str(o.text) || !str(o.st) || !str(o.sdev) || !num(o.at)) {
        throw new ArchiveFormatError("bad message");
      }
      return { k: "msg", v: o as MsgRec };
    case REC_ATT:
      if (!str(o.aid) || !str(o.kind) || !str(o.mime) || !num(o.size) || !num(o.cs) || !num(o.cc) || !str(o.key) || !str(o.np) || typeof o.data !== "boolean" || (o.gone !== undefined && typeof o.gone !== "boolean")) {
        throw new ArchiveFormatError("bad attachment");
      }
      return { k: "att", v: o as AttRec };
    default:
      throw new ArchiveFormatError("unknown record type");
  }
}

/** Turns records into fixed-size plaintext chunks. */
export class ArchiveWriter {
  private cur: Uint8Array;
  private off = 0;

  constructor(readonly chunkBytes: number) {
    if (chunkBytes < 64) throw new ArchiveFormatError("chunk too small");
    this.cur = new Uint8Array(chunkBytes);
  }

  /** Bytes waiting in the current (not yet full) chunk. */
  get pendingBytes(): number {
    return this.off;
  }

  /** Append one record; returns the chunks it completed. */
  push(r: ArchiveRecord): Uint8Array[] {
    const bytes = encodeRecord(r);
    const done: Uint8Array[] = [];
    let p = 0;
    while (p < bytes.length) {
      const take = Math.min(this.chunkBytes - this.off, bytes.length - p);
      this.cur.set(bytes.subarray(p, p + take), this.off);
      this.off += take;
      p += take;
      if (this.off === this.chunkBytes) {
        done.push(this.cur);
        this.cur = new Uint8Array(this.chunkBytes);
        this.off = 0;
      }
    }
    return done;
  }

  /** Close the current chunk (zero padding; a 0 byte marks "rest of chunk is padding"). */
  flush(): Uint8Array[] {
    if (this.off === 0) return [];
    const c = this.cur; // already zero-filled after off
    this.cur = new Uint8Array(this.chunkBytes);
    this.off = 0;
    return [c];
  }
}

/** Reads records back from chunks, in order. A record may span chunks but never segments. */
export class ArchiveReader {
  constructor(private readonly opts: { allowExtensions?: boolean } = {}) {}

  private hdr = new Uint8Array(5);
  private hdrFill = 0;
  private body: Uint8Array | null = null;
  private bodyFill = 0;
  private type = 0;

  feed(chunk: Uint8Array): ArchiveRecord[] {
    const out: ArchiveRecord[] = [];
    let pos = 0;
    while (pos < chunk.length) {
      if (this.body === null) {
        if (this.hdrFill === 0 && chunk[pos] === 0) break; // padding until the end of this chunk
        const take = Math.min(5 - this.hdrFill, chunk.length - pos);
        this.hdr.set(chunk.subarray(pos, pos + take), this.hdrFill);
        this.hdrFill += take;
        pos += take;
        if (this.hdrFill < 5) continue;
        this.type = this.hdr[0]!;
        const len = new DataView(this.hdr.buffer).getUint32(1);
        const ext = this.opts.allowExtensions === true && this.type >= REC_EXT_MIN && this.type <= REC_EXT_MAX;
        if (!ext && (this.type < REC_CONV || this.type > REC_ATTDATA)) throw new ArchiveFormatError("unknown record type");
        if (len > MAX_RECORD_BYTES) throw new ArchiveFormatError("record too large");
        this.body = new Uint8Array(len);
        this.bodyFill = 0;
        this.hdrFill = 0;
      } else {
        const take = Math.min(this.body.length - this.bodyFill, chunk.length - pos);
        this.body.set(chunk.subarray(pos, pos + take), this.bodyFill);
        this.bodyFill += take;
        pos += take;
      }
      if (this.body !== null && this.bodyFill === this.body.length) {
        out.push(decodeRecord(this.type, this.body));
        this.body = null;
      }
    }
    if (this.body !== null && this.bodyFill === this.body.length) {
      out.push(decodeRecord(this.type, this.body));
      this.body = null;
    }
    return out;
  }

  /** A segment must end on a record boundary. */
  endSegment(): void {
    if (this.body !== null || this.hdrFill !== 0) {
      this.body = null;
      this.hdrFill = 0;
      throw new ArchiveFormatError("segment ended inside a record");
    }
  }
}
