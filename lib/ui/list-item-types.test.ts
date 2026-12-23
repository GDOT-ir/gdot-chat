import { describe, expect, it } from "vitest";

import type { Message } from "@/lib/chat/types";
import {
  getChatRowItemType,
  getMessageItemType,
  type ChatRowItemType,
  type MessageListItemType,
} from "@/lib/ui/list-item-types";

let seq = 0;
function msg(over: Partial<Message>): Message {
  seq += 1;
  return {
    id: `m-${seq}-${Math.random().toString(36).slice(2)}`,
    chatId: `chat-${seq}`,
    sender: "peer",
    time: "10:00",
    kind: "text",
    ...over,
  };
}

describe("getMessageItemType (PERF-15)", () => {
  it("classifies plain text bubbles as text", () => {
    expect(getMessageItemType(msg({ kind: "text", text: "hello" }))).toBe("text");
    expect(getMessageItemType(msg({ kind: "text", sender: "me", isMine: true }))).toBe("text");
  });

  it("classifies each media kind into its own recycling pool", () => {
    const cases: [Message["kind"], MessageListItemType][] = [
      ["voice", "voice"],
      ["video", "video"],
      ["image", "image"],
      ["file", "file"],
      ["story", "story"],
    ];
    for (const [kind, expected] of cases) {
      expect(getMessageItemType(msg({ kind, attachmentId: `att-${kind}` }))).toBe(expected);
    }
  });

  it("classifies centred system lines (item.system) as system regardless of kind", () => {
    expect(getMessageItemType(msg({ system: true, kind: "text" }))).toBe("system");
    expect(getMessageItemType(msg({ system: true, kind: "image" }))).toBe("system");
  });

  it("classifies GroupRoom system senders (sender === \"System\") as system", () => {
    expect(getMessageItemType(msg({ sender: "System" }))).toBe("system");
    expect(getMessageItemType(msg({ sender: "System", system: true }))).toBe("system");
  });

  it("does not treat system: false or look-alike sender names as system", () => {
    expect(getMessageItemType(msg({ system: false }))).toBe("text");
    expect(getMessageItemType(msg({ sender: "system" }))).toBe("text");
    expect(getMessageItemType(msg({ sender: "System Admin" }))).toBe("text");
  });

  it("keeps voice/video in the same pool before and after download (transfer states)", () => {
    for (const kind of ["voice", "video"] as const) {
      const pending = msg({ kind, attachmentId: "a1", transferState: "pending" });
      const downloading = msg({ kind, attachmentId: "a1", transferState: "downloading" });
      const ready = msg({ kind, attachmentId: "a1", mediaUri: "file:///v.m4a" });
      const encrypted = msg({ kind, attachmentId: "a1", encryptedPlayback: true });
      const types = [pending, downloading, ready, encrypted].map(getMessageItemType);
      expect(new Set(types)).toEqual(new Set([kind]));
    }
  });

  it("falls back to text for missing kind and to media for unknown kinds", () => {
    expect(getMessageItemType({ sender: "peer" })).toBe("text");
    expect(getMessageItemType({ kind: null })).toBe("text");
    expect(getMessageItemType({ kind: "" })).toBe("text");
    expect(getMessageItemType({ kind: "future-kind" })).toBe("media");
    expect(getMessageItemType(null)).toBe("text");
    expect(getMessageItemType(undefined)).toBe("text");
  });

  it("is pure and stable: same input gives same output and input is not mutated", () => {
    const item = msg({ kind: "image" });
    const snapshot = JSON.stringify(item);
    const first = getMessageItemType(item);
    for (let i = 0; i < 5; i += 1) expect(getMessageItemType(item)).toBe(first);
    expect(JSON.stringify(item)).toBe(snapshot);
  });

  it("separates a mixed conversation into distinct types per layout", () => {
    const rows = [
      msg({ kind: "text" }),
      msg({ system: true }),
      msg({ sender: "System" }),
      msg({ kind: "voice" }),
      msg({ kind: "image" }),
      msg({ kind: "video" }),
      msg({ kind: "file" }),
    ];
    expect(rows.map(getMessageItemType)).toEqual([
      "text",
      "system",
      "system",
      "voice",
      "image",
      "video",
      "file",
    ]);
  });

  it("matches the FlashList getItemType callback signature (item, index, extraData)", () => {
    const cb: (item: Message, index: number, extraData?: unknown) => MessageListItemType =
      getMessageItemType;
    expect(cb(msg({ kind: "video" }), 3, undefined)).toBe("video");
  });
});

describe("getChatRowItemType (PERF-15)", () => {
  it("returns the row kind for group, dm and request rows", () => {
    const rows: { kind: ChatRowItemType }[] = [{ kind: "group" }, { kind: "dm" }, { kind: "request" }];
    expect(rows.map(getChatRowItemType)).toEqual(["group", "dm", "request"]);
  });

  it("distinguishes the three Chats tab row layouts", () => {
    const types = new Set(
      [{ kind: "group" }, { kind: "dm" }, { kind: "request" }].map(getChatRowItemType),
    );
    expect(types.size).toBe(3);
  });

  it("falls back to dm for missing or unknown kinds", () => {
    expect(getChatRowItemType({})).toBe("dm");
    expect(getChatRowItemType({ kind: null })).toBe("dm");
    expect(getChatRowItemType({ kind: "other" })).toBe("dm");
    expect(getChatRowItemType(null)).toBe("dm");
    expect(getChatRowItemType(undefined)).toBe("dm");
  });
});
