/** Phase 2 round 6: the timer rides inside every payload type; timer control messages parse strictly. */
import { describe, expect, it } from "vitest";

import {
  expiryOf,
  MAX_EXPIRY_TTL_SEC,
  parseSignalPlaintext,
  serializeMediaPayload,
  serializeReactionPayload,
  serializeTextPayload,
  serializeTimerPayload,
  withExpiry,
  type MediaPayload,
} from "./payload";

const id = () => crypto.randomUUID();
function media(): MediaPayload {
  return {
    v: 1,
    t: "media",
    kind: "voice",
    attachmentId: id(),
    algorithm: "A256GCM-CHUNKED-V1",
    size: 10,
    chunkSize: 10,
    chunkCount: 1,
    mimeType: "audio/m4a",
    key: "A".repeat(43),
    noncePrefix: "AAAAAAAAAAA",
    clientMessageId: id(),
  };
}

describe("exp stamped on every payload type", () => {
  const ttl = 3600;
  it.each([
    ["v1 text", () => serializeTextPayload(`hi ${id()}`, id()), "text"],
    ["raw group text", () => `raw ${id()}`, "text"],
    ["media", () => serializeMediaPayload(media()), "media"],
    ["reaction", () => serializeReactionPayload({ op: "add", targetServerEnvelopeId: id(), emoji: "👍" }), "reaction"],
  ] as const)("%s keeps its content and carries exp", (_n, make, kind) => {
    const before = make();
    const stamped = withExpiry(before, ttl);
    const p = parseSignalPlaintext(stamped);
    expect(p.kind).toBe(kind);
    expect(expiryOf(p)).toBe(ttl);
    const orig = parseSignalPlaintext(before);
    if (p.kind === "text") expect(p.payload.text).toBe(orig.kind === "text" ? orig.payload.text : (orig as { text: string }).text);
    if (p.kind === "media" && orig.kind === "media") expect(p.payload.attachmentId).toBe(orig.payload.attachmentId);
    if (p.kind === "reaction" && orig.kind === "reaction") expect(p.payload.targetServerEnvelopeId).toBe(orig.payload.targetServerEnvelopeId);
  });

  it("ttl 0 leaves the bytes unchanged; receipts / timers are never stamped", () => {
    const raw = `raw ${id()}`;
    expect(withExpiry(raw, 0)).toBe(raw);
    const timer = serializeTimerPayload({ ttlSec: 60, rev: 1, dev: id() });
    expect(withExpiry(timer, 300)).toBe(timer);
  });

  it("caps at 4 weeks; a malformed exp is ignored (message kept, no timer)", () => {
    expect(expiryOf(parseSignalPlaintext(withExpiry("x", MAX_EXPIRY_TTL_SEC * 10)))).toBe(MAX_EXPIRY_TTL_SEC);
    for (const bad of [{ ttlSec: -1 }, { ttlSec: 1.5 }, { ttlSec: "60" }, { ttlSec: MAX_EXPIRY_TTL_SEC + 1 }, "x", null]) {
      const p = parseSignalPlaintext(JSON.stringify({ v: 1, t: "text", text: "hello", exp: bad }));
      expect(p.kind).toBe("text");
      expect(expiryOf(p)).toBe(0);
    }
  });
});

describe("timer control payload", () => {
  it("round-trips 1:1 (peerUserId) and group (groupId)", () => {
    const d = id();
    const a = parseSignalPlaintext(serializeTimerPayload({ ttlSec: 86400, rev: 3, dev: d, peerUserId: "u-1" }));
    expect(a).toEqual({ kind: "timer", payload: { v: 1, t: "timer", ttlSec: 86400, rev: 3, dev: d, peerUserId: "u-1" } });
    const g = parseSignalPlaintext(serializeTimerPayload({ ttlSec: 0, rev: 1, dev: d, groupId: "g-1" }));
    expect(g.kind === "timer" && g.payload.groupId).toBe("g-1");
  });

  it("rejects malformed timers (shown as nothing, never as text)", () => {
    for (const bad of [
      { ttlSec: -5, rev: 1, dev: "d" },
      { ttlSec: 60, rev: 0, dev: "d" },
      { ttlSec: 60, rev: 1.5, dev: "d" },
      { ttlSec: 60, rev: 1, dev: "" },
      { ttlSec: MAX_EXPIRY_TTL_SEC + 1, rev: 1, dev: "d" },
      { ttlSec: 60, rev: 1, dev: "d", peerUserId: "u", groupId: "g" },
    ]) {
      const p = parseSignalPlaintext(JSON.stringify({ v: 1, t: "timer", ...bad }));
      expect(p.kind).toBe("legacy-text");
    }
  });
});
