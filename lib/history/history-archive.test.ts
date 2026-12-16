/**
 * Phase 3 round 1b — the record stream inside history segments: records survive any chunk size,
 * span chunks, padding ends a segment on a record boundary, and damaged streams are refused.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ArchiveFormatError, ArchiveReader, ArchiveWriter, type ArchiveRecord } from "@/lib/history/history-archive";

function sample(n: number): ArchiveRecord[] {
  const out: ArchiveRecord[] = [{ k: "conv", v: { id: randomUUID(), peer: randomUUID(), name: "peer", pdev: randomUUID() } }];
  for (let i = 0; i < n; i++) {
    out.push({ k: "msg", v: { conv: "c", g: false, cid: randomUUID(), dir: i % 2 ? "incoming" : "outgoing", kind: "text", text: "x".repeat(i * 37), st: "sent", sdev: randomUUID(), at: i } });
    if (i % 3 === 0) out.push({ k: "attdata", index: i, bytes: new Uint8Array(500 + i).fill(i & 255) });
  }
  return out;
}

function roundTrip(records: ArchiveRecord[], chunkBytes: number, segmentEvery: number): ArchiveRecord[] {
  const w = new ArchiveWriter(chunkBytes);
  const segments: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  for (const r of records) {
    cur.push(...w.push(r));
    if (cur.length >= segmentEvery) {
      cur.push(...w.flush());
      segments.push(cur);
      cur = [];
    }
  }
  cur.push(...w.flush());
  if (cur.length) segments.push(cur);
  const got: ArchiveRecord[] = [];
  const r = new ArchiveReader();
  for (const seg of segments) {
    for (const c of seg) {
      expect(c.length).toBe(chunkBytes);
      got.push(...r.feed(c));
    }
    r.endSegment();
  }
  return got;
}

const norm = (rs: ArchiveRecord[]) => rs.map((r) => (r.k === "attdata" ? { ...r, bytes: Array.from(r.bytes) } : r));

describe("history archive stream", () => {
  it.each([64, 100, 1000, 4096])("round-trips every record with %i-byte chunks", (size) => {
    const recs = sample(25);
    expect(norm(roundTrip(recs, size, 3))).toEqual(norm(recs));
  });

  it("records larger than a whole segment still arrive intact", () => {
    const recs: ArchiveRecord[] = [{ k: "attdata", index: 0, bytes: new Uint8Array(20_000).fill(7) }, ...sample(2)];
    expect(norm(roundTrip(recs, 256, 2))).toEqual(norm(recs));
  });

  it("all chunks have the same size (padding), so sizes do not reveal single messages", () => {
    const w = new ArchiveWriter(512);
    const chunks = [...w.push({ k: "msg", v: { conv: "c", g: false, cid: "a", dir: "incoming", kind: "text", text: "hi", st: "sent", sdev: "d", at: 1 } }), ...w.flush()];
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.length).toBe(512);
    expect(w.flush()).toEqual([]);
  });

  it("refuses a segment that ends inside a record, unknown types and garbage JSON", () => {
    const w = new ArchiveWriter(64);
    const chunks = w.push({ k: "attdata", index: 0, bytes: new Uint8Array(200) });
    const r = new ArchiveReader();
    for (const c of chunks) r.feed(c);
    expect(() => r.endSegment()).toThrow(ArchiveFormatError);
    const bad = new Uint8Array(64);
    bad[0] = 9;
    expect(() => new ArchiveReader().feed(bad)).toThrow(ArchiveFormatError);
    const junk = new Uint8Array(64);
    junk[0] = 3;
    new DataView(junk.buffer).setUint32(1, 3);
    junk.set([1, 2, 3], 5);
    expect(() => new ArchiveReader().feed(junk)).toThrow(ArchiveFormatError);
    const huge = new Uint8Array(64);
    huge[0] = 5;
    new DataView(huge.buffer).setUint32(1, 0xffffffff);
    expect(() => new ArchiveReader().feed(huge)).toThrow(ArchiveFormatError);
  });
});
