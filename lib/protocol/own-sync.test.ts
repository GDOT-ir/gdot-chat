/**
 * Phase 3 round 1 — own-device sync payloads: strict parsing, padding, which payloads get a
 * transcript, and the time clamps. Pure functions; random ids per test.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  MAX_READ_SYNC_ITEMS,
  OWN_SYNC_SKEW_MS,
  READ_SYNC_PAD_BUCKETS,
  clampReadAt,
  clampSentAt,
  isOwnSyncPlaintext,
  ownCopyKind,
  padToBucket,
  parseOwnSync,
  serializeReadSync,
  serializeSentTranscript,
  type ReadSyncItem,
} from "@/lib/protocol/own-sync";
import {
  serializeReactionPayload,
  serializeReceiptPayload,
  serializeTextPayload,
} from "@/lib/protocol/payload";

const item = (over: Partial<ReadSyncItem> = {}): ReadSyncItem => ({
  c: randomUUID(),
  m: randomUUID(),
  a: 1_700_000_000_000 + Math.floor(Math.random() * 1000),
  ...over,
});

describe("own-sync payloads", () => {
  it("round-trips a sent transcript of a text", () => {
    const to = randomUUID();
    const inner = serializeTextPayload("hi " + randomUUID(), randomUUID());
    const wire = serializeSentTranscript({ to, ts: 123_456, inner });
    expect(isOwnSyncPlaintext(wire)).toBe(true);
    const p = parseOwnSync(wire);
    expect(p?.kind).toBe("sent");
    if (p?.kind === "sent") {
      expect(p.payload.to).toBe(to);
      expect(p.payload.ts).toBe(123_456);
      expect(p.payload.inner).toBe(inner);
    }
  });

  it("transcripts carry reactions and raw legacy text, never receipts or nested sync", () => {
    const to = randomUUID();
    const reaction = serializeReactionPayload({ op: "add", emoji: "👍", targetServerEnvelopeId: randomUUID() } as never);
    expect(parseOwnSync(serializeSentTranscript({ to, ts: 1, inner: reaction }))?.kind).toBe("sent");
    expect(parseOwnSync(serializeSentTranscript({ to, ts: 1, inner: "plain old text" }))?.kind).toBe("sent");
    const receipt = serializeReceiptPayload([randomUUID()], { kind: "delivered" });
    expect(parseOwnSync(serializeSentTranscript({ to, ts: 1, inner: receipt }))).toBeNull();
    const nested = serializeSentTranscript({ to, ts: 1, inner: serializeTextPayload("x", randomUUID()) });
    expect(parseOwnSync(serializeSentTranscript({ to, ts: 1, inner: nested }))).toBeNull();
  });

  it("rejects malformed transcripts", () => {
    const inner = serializeTextPayload("x", randomUUID());
    const bad = [
      JSON.stringify({ v: 2, t: "sync_sent", to: randomUUID(), ts: 1, inner }),
      JSON.stringify({ v: 1, t: "sync_sent", to: "not-a-uuid", ts: 1, inner }),
      JSON.stringify({ v: 1, t: "sync_sent", to: randomUUID(), ts: -5, inner }),
      JSON.stringify({ v: 1, t: "sync_sent", to: randomUUID(), ts: 1, inner: "" }),
      JSON.stringify({ v: 1, t: "sync_sent", to: randomUUID(), ts: 1, inner: "x".repeat(60_000) }),
      "{not json",
    ];
    for (const b of bad) expect(parseOwnSync(b)).toBeNull();
  });

  it("ownCopyKind: content gets a transcript, receipts and control get nothing", () => {
    expect(ownCopyKind(serializeTextPayload("a", randomUUID()))).toBe("transcript");
    expect(ownCopyKind("raw text")).toBe("transcript");
    expect(ownCopyKind(serializeReceiptPayload([randomUUID()], { kind: "delivered" }))).toBe("none");
    expect(ownCopyKind(JSON.stringify({ t: "gdot.own.something", v: 1 }))).toBe("none");
  });

  it("read notices are padded to a bucket so the item count does not show", () => {
    const one = serializeReadSync([item()]);
    const two = serializeReadSync([item({ g: true }), item()]);
    expect(READ_SYNC_PAD_BUCKETS).toContain(one.length as never);
    expect(two.length).toBe(one.length);
    const many = serializeReadSync(Array.from({ length: 5 }, () => item({ g: true, s: randomUUID() })));
    expect(READ_SYNC_PAD_BUCKETS).toContain(many.length as never);
    const p = parseOwnSync(many);
    expect(p?.kind).toBe("read");
    if (p?.kind === "read") {
      expect(p.payload.items).toHaveLength(5);
      expect(p.payload.items.every((i) => i.g === true && typeof i.s === "string")).toBe(true);
    }
    const full = serializeReadSync(Array.from({ length: MAX_READ_SYNC_ITEMS }, () => item({ s: randomUUID() })));
    expect(READ_SYNC_PAD_BUCKETS).toContain(full.length as never);
    expect(parseOwnSync(full)?.kind).toBe("read");
  });

  it("padToBucket leaves oversize JSON alone and never breaks it", () => {
    const big = JSON.stringify({ x: "y".repeat(20_000) });
    expect(padToBucket(big)).toBe(big);
    const small = padToBucket(JSON.stringify({ a: 1 }));
    expect(JSON.parse(small).a).toBe(1);
  });

  it("rejects bad read notices", () => {
    expect(() => serializeReadSync([])).toThrow();
    expect(() => serializeReadSync(Array.from({ length: MAX_READ_SYNC_ITEMS + 1 }, () => item()))).toThrow();
    const ok = JSON.parse(serializeReadSync([item()]));
    expect(parseOwnSync(JSON.stringify({ ...ok, p: "abc" }))).toBeNull();
    expect(parseOwnSync(JSON.stringify({ ...ok, items: [{ c: "x", m: randomUUID(), a: 1 }] }))).toBeNull();
    expect(parseOwnSync(JSON.stringify({ ...ok, items: [{ ...item(), g: "yes" }] }))).toBeNull();
    expect(parseOwnSync(JSON.stringify({ ...ok, items: [] }))).toBeNull();
  });

  it("clamps sent and read times", () => {
    const env = 10_000_000;
    expect(clampSentAt(env - 1000, env, env + 5000)).toBe(env - 1000);
    expect(clampSentAt(0, env, env + 5000)).toBe(env - OWN_SYNC_SKEW_MS);
    expect(clampSentAt(env + 10 * OWN_SYNC_SKEW_MS, env, env + 1000)).toBe(env + 1000);
    expect(clampReadAt(5, 100, 1000)).toBe(100);
    expect(clampReadAt(5000, 100, 1000)).toBe(1000);
    expect(clampReadAt(500, 100, 1000)).toBe(500);
  });
});
