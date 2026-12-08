/** KT gossip field (Phase 1 step 5): optional, strict, never breaks a message. */
import { describe, expect, it } from "vitest";

import { parseKtGossip, parseSignalPlaintext, serializeTextPayload, type KtGossipHead } from "@/lib/protocol/payload";

const head: KtGossipHead = { s: 12, r: "cm9vdA", t: 1_780_000_000_000, g: "c2ln" };

describe("text payload kt gossip", () => {
  it("is absent unless given: wire bytes unchanged for existing senders", () => {
    expect(serializeTextPayload("hi", "c1")).toBe('{"v":1,"t":"text","text":"hi","clientMessageId":"c1"}');
    expect(serializeTextPayload("hi", undefined)).toBe('{"v":1,"t":"text","text":"hi"}');
  });

  it("round-trips with and without clientMessageId (group gossip has none)", () => {
    for (const id of ["cid-1", undefined]) {
      const p = parseSignalPlaintext(serializeTextPayload("hello", id, head));
      expect(p.kind).toBe("text");
      if (p.kind !== "text") return;
      expect(p.payload.text).toBe("hello");
      expect(p.payload.clientMessageId).toBe(id);
      expect(p.payload.kt).toEqual(head);
    }
  });

  it("drops a malformed kt field but keeps the message", () => {
    for (const bad of [null, 1, "x", [], { s: -1, r: "a", t: 1, g: "b" }, { s: 1.5, r: "a", t: 1, g: "b" }, { s: 1, r: "", t: 1, g: "b" },
      { s: 1, r: "a".repeat(200), t: 1, g: "b" }, { s: 1, r: "a", t: "1", g: "b" }]) {
      const p = parseSignalPlaintext(JSON.stringify({ v: 1, t: "text", text: "still here", kt: bad }));
      expect(p.kind).toBe("text");
      if (p.kind === "text") {
        expect(p.payload.text).toBe("still here");
        expect(p.payload.kt).toBeUndefined();
      }
    }
    expect(parseKtGossip(head)).toEqual(head);
    expect(parseKtGossip({ ...head, extra: 1 })).toEqual(head);
  });
});
