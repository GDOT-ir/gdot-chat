import { describe, expect, test } from "vitest";

import type { LocalMessage } from "@/lib/db/types";

import {
  appendOlderMessages,
  mergeMessagesById,
  sameMessage,
  sortMessagesOldestFirst,
} from "./merge-messages";

function msg(
  id: string,
  createdAt: number,
  status: LocalMessage["status"] = "sent",
): LocalMessage {
  return {
    id,
    clientId: `c_${id}`,
    conversationId: "conv",
    direction: "outgoing",
    kind: "text",
    plaintext: id,
    status,
    senderDeviceId: "d1",
    createdAt,
  };
}

describe("sortMessagesOldestFirst", () => {
  test("orders by createdAt asc", () => {
    const out = sortMessagesOldestFirst([
      msg("a", 1),
      msg("c", 3),
      msg("b", 2),
    ]);
    expect(out.map((m) => m.id)).toEqual(["a", "b", "c"]);
  });
});

describe("mergeMessagesById", () => {
  test("dedupes and prefers incoming status", () => {
    const existing = [msg("a", 1, "pending"), msg("b", 2, "sent")];
    const incoming = [msg("b", 2, "delivered"), msg("c", 3, "sent")];
    const out = mergeMessagesById(incoming, existing);
    expect(out.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(out.find((m) => m.id === "b")?.status).toBe("delivered");
  });
});

describe("mergeMessagesById — referential stability", () => {
  test("identical fresh rows → returns the existing array itself", () => {
    const existing = [msg("a", 1), msg("b", 2)];
    const fresh = existing.map((m) => ({ ...m }));
    expect(mergeMessagesById(fresh, existing)).toBe(existing);
  });

  test("one changed row: only that object is replaced, the rest keep identity", () => {
    const existing = [msg("a", 1), msg("b", 2, "sent"), msg("c", 3)];
    const fresh = [msg("a", 1), msg("b", 2, "delivered"), msg("c", 3)];
    const out = mergeMessagesById(fresh, existing);
    expect(out).not.toBe(existing);
    expect(out[0]).toBe(existing[0]);
    expect(out[1]).toBe(fresh[1]);
    expect(out[2]).toBe(existing[2]);
  });

  test("byte fields compare by content", () => {
    const a = { ...msg("a", 1), thumbnail: new Uint8Array([1, 2]) } as LocalMessage;
    const same = { ...a, thumbnail: new Uint8Array([1, 2]) } as LocalMessage;
    const diff = { ...a, thumbnail: new Uint8Array([1, 3]) } as LocalMessage;
    expect(sameMessage(a, same)).toBe(true);
    expect(sameMessage(a, diff)).toBe(false);
    expect(mergeMessagesById([same], [a])).toEqual([a]);
  });

  test("pruneNewerThan drops rows deleted from the newest page, keeps older pages", () => {
    const existing = [msg("old", 1), msg("x", 5), msg("gone", 6), msg("y", 7)];
    const page = [msg("x", 5), msg("y", 7)];
    const out = mergeMessagesById(page, existing, { pruneNewerThan: 5 });
    expect(out.map((m) => m.id)).toEqual(["old", "x", "y"]);
    expect(out[0]).toBe(existing[0]);
  });

  test("pruneNewerThan = -Infinity: the page is the whole chat (empty chat stays empty, same array)", () => {
    const existing = [msg("a", 1)];
    expect(mergeMessagesById([], existing, { pruneNewerThan: -Infinity })).toEqual([]);
    const empty: LocalMessage[] = [];
    expect(mergeMessagesById([], empty, { pruneNewerThan: -Infinity })).toBe(empty);
  });
});

describe("appendOlderMessages", () => {
  test("prepends older without duplicates", () => {
    const existing = [msg("b", 20), msg("c", 30)];
    const older = [msg("b", 20), msg("a", 10)];
    const out = appendOlderMessages(existing, older);
    expect(out.map((m) => m.id)).toEqual(["a", "b", "c"]);
  });

  test("no-op when older empty or all dupes", () => {
    const existing = [msg("a", 1)];
    expect(appendOlderMessages(existing, [])).toBe(existing);
    expect(appendOlderMessages(existing, [msg("a", 1)])).toBe(existing);
  });
});
