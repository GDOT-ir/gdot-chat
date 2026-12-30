import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_LOAD_CONCURRENCY,
  loadAttachmentsFor,
} from "@/lib/chat/load-attachments";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";

function fixtures(count: number) {
  const conversationId = randomUUID();
  const attachments = Array.from(
    { length: count },
    () =>
      ({
        attachmentId: randomUUID(),
        messageId: randomUUID(),
        kind: "file",
        mimeType: "text/plain",
        fileName: randomUUID(),
        transferState: "available",
        localUri: "file:///fixture/" + randomUUID(),
        createdAt: 1,
        updatedAt: 1,
      }) as LocalAttachment,
  );
  const messages = attachments.map(
    (a) =>
      ({
        id: a.messageId,
        clientId: randomUUID(),
        conversationId,
        direction: "incoming",
        kind: "file",
        plaintext: "",
        status: "delivered",
        senderDeviceId: randomUUID(),
        createdAt: 2,
        attachmentId: a.attachmentId,
      }) as LocalMessage,
  );
  return {
    attachments,
    messages,
    byId: new Map(attachments.map((a) => [a.attachmentId, a])),
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("parallel attachment metadata loading", () => {
  it("starts several unique reads together and never exceeds the concurrency limit", async () => {
    const f = fixtures(13 + Math.floor(Math.random() * 5));
    const calls: string[] = [];
    const pending = new Map<string, () => void>();
    let active = 0;
    let peak = 0;
    const reader = {
      async get(id: string) {
        calls.push(id);
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => pending.set(id, r));
        active--;
        return f.byId.get(id) ?? null;
      },
    };
    const loading = loadAttachmentsFor([...f.messages, f.messages[0]!], reader);
    await tick();
    expect(ATTACHMENT_LOAD_CONCURRENCY).toBeGreaterThanOrEqual(4);
    expect(ATTACHMENT_LOAD_CONCURRENCY).toBeLessThanOrEqual(6);
    expect(calls.length).toBe(ATTACHMENT_LOAD_CONCURRENCY);

    let done = false;
    void loading.then(() => {
      done = true;
    });
    for (let round = 0; !done && round < 100; round++) {
      // Complete later reads first to prove result ordering does not depend on timing.
      const entries = [...pending.entries()].reverse();
      for (const [id, resolve] of entries) {
        pending.delete(id);
        resolve();
        await tick();
      }
    }
    const result = await loading;
    expect(peak).toBe(ATTACHMENT_LOAD_CONCURRENCY);
    expect(calls.slice().sort()).toEqual([...f.byId.keys()].sort());
    expect(Object.keys(result)).toEqual(f.attachments.map((a) => a.attachmentId));
    for (const a of f.attachments) expect(result[a.attachmentId]).toEqual(a);

    const again = await loadAttachmentsFor(f.messages, {
      get: async (id) => ({ ...f.byId.get(id)! }),
    }, result);
    expect(again).toBe(result);
    expect(f.attachments.length).toBe(Object.keys(again).length);
  });

  it("includes playback registration in the concurrency limit", async () => {
    const f = fixtures(11);
    const base: Record<string, LocalAttachment> = {};
    for (const a of f.attachments) {
      base[a.attachmentId] = {
        ...a,
        atRestEncrypted: true,
        nativePlaybackReady: true,
        localUri: "file:///fixture/" + a.attachmentId + ".genc",
      };
    }
    let active = 0;
    let peak = 0;
    const failed = f.attachments[1]!.attachmentId;
    const result = await loadAttachmentsFor(
      f.messages,
      {
        get: async () => {
          throw new Error("settled attachments must not be re-read");
        },
      },
      base,
      {
        async registerForPlayback(row) {
          active++;
          peak = Math.max(peak, active);
          await tick();
          active--;
          return row.attachmentId !== failed;
        },
      },
    );
    expect(peak).toBe(ATTACHMENT_LOAD_CONCURRENCY);
    expect(result[failed]!.nativePlaybackReady).toBe(false);
    expect(base[failed]!.nativePlaybackReady).toBe(true);
    expect(result[f.attachments[0]!.attachmentId]).toBe(base[f.attachments[0]!.attachmentId]);
  });

  it("stops scheduling reads after an error and waits for active reads to finish", async () => {
    const f = fixtures(20);
    const error = new Error(randomUUID());
    let started = 0;
    let active = 0;
    await expect(
      loadAttachmentsFor(f.messages, {
        async get(id) {
          started++;
          active++;
          try {
            if (id === f.attachments[0]!.attachmentId) throw error;
            await tick();
            return f.byId.get(id) ?? null;
          } finally {
            active--;
          }
        },
      }),
    ).rejects.toBe(error);
    expect(active).toBe(0);
    expect(started).toBeLessThanOrEqual(ATTACHMENT_LOAD_CONCURRENCY);
  });

  it("returns the original record when there are no attachments", async () => {
    const base = {};
    const f = fixtures(1);
    const m = { ...f.messages[0]!, attachmentId: undefined };
    await expect(
      loadAttachmentsFor([m], { get: async () => null }, base),
    ).resolves.toBe(base);
  });
});
