/**
 * Attachment rows shown by the chat screens (1:1 and group share this loader through
 * useConversationMessages). An outgoing recording changes after the screen first sees it:
 * uploading + plaintext cache file → available + encrypted .genc. The loader must follow it.
 * Every test builds its own ids and rows; nothing depends on existing data.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { loadAttachmentsFor, isSettledAttachment } from "@/lib/chat/load-attachments";
import { localMessageToUi } from "@/lib/chat/local-message-ui";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { MemoryAttachmentStore } from "@/lib/test/memory-stores";

function attachment(over: Partial<LocalAttachment> = {}): LocalAttachment {
  const id = over.attachmentId ?? randomUUID();
  return {
    attachmentId: id,
    messageId: randomUUID(),
    kind: "video",
    mimeType: "video/mp4",
    plainSizeBytes: 1234,
    chunkSize: 1024,
    chunkCount: 2,
    mediaKey: new Uint8Array(32).fill(7),
    noncePrefix: new Uint8Array(8).fill(3),
    transferState: "uploading",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  };
}

function message(att: LocalAttachment, over: Partial<LocalMessage> = {}): LocalMessage {
  return {
    id: att.messageId,
    clientId: randomUUID(),
    conversationId: randomUUID(),
    direction: "outgoing",
    kind: att.kind,
    plaintext: "",
    status: "sent",
    senderDeviceId: randomUUID(),
    createdAt: 2_000,
    attachmentId: att.attachmentId,
    ...over,
  };
}

/** Same contract as MediaPlaybackVault: registering twice is a no-op; lock clears everything. */
function fakeVault(opts: { failFor?: Set<string> } = {}) {
  const registered = new Set<string>();
  const calls: string[] = [];
  return {
    registered,
    calls,
    clearOnLock: () => registered.clear(),
    registerForPlayback: async (row: LocalAttachment) => {
      calls.push(row.attachmentId);
      if (opts.failFor?.has(row.attachmentId)) return false;
      registered.add(row.attachmentId);
      return true;
    },
  };
}

describe("loadAttachmentsFor", () => {
  it("outgoing video: plaintext upload row is replaced by the encrypted .genc row on the next load", async () => {
    const store = new MemoryAttachmentStore();
    const vault = fakeVault();
    const plain = `file:///data/user/0/app/cache/Camera/${randomUUID()}.mp4`;
    const att = attachment({ localUri: plain, sourceUri: plain, atRestEncrypted: false });
    const msg = message(att);
    await store.upsert(att);

    const first = await loadAttachmentsFor([msg], store, {}, vault);
    expect(first[att.attachmentId]?.localUri).toBe(plain);
    // While uploading the bubble may still use the plaintext file …
    expect(localMessageToUi(msg, "peer", [], first[att.attachmentId]).mediaUri).toBe(plain);

    // … upload finishes: ciphertext persisted, plaintext deleted, row available.
    const genc = `file:///data/user/0/app/files/gdot-media/${att.attachmentId}.genc`;
    await store.upsert({
      ...att,
      localUri: genc,
      sourceUri: undefined,
      atRestEncrypted: true,
      transferState: "available",
      updatedAt: 5_000,
    });

    const second = await loadAttachmentsFor([msg], store, first, vault);
    const row = second[att.attachmentId]!;
    expect(row.localUri).toBe(genc);
    expect(row.sourceUri).toBeUndefined();
    expect(row.nativePlaybackReady).toBe(true);
    const ui = localMessageToUi(msg, "peer", [], row);
    expect(ui.encryptedPlayback).toBe(true);
    expect(ui.mediaUri).toBeUndefined();
    expect(vault.registered.has(att.attachmentId)).toBe(true);
  });

  it("refreshes every stored change, not only the finished upload (state, file, at-rest flag)", async () => {
    const store = new MemoryAttachmentStore();
    const att = attachment({ transferState: "pending" });
    const msg = message(att, { direction: "incoming" });
    await store.upsert(att);
    let loaded = await loadAttachmentsFor([msg], store, {});
    expect(loaded[att.attachmentId]?.transferState).toBe("pending");

    await store.upsert({ ...att, transferState: "downloading", updatedAt: 2_000 });
    loaded = await loadAttachmentsFor([msg], store, loaded);
    expect(loaded[att.attachmentId]?.transferState).toBe("downloading");

    await store.upsert({ ...att, transferState: "failed", updatedAt: 3_000 });
    loaded = await loadAttachmentsFor([msg], store, loaded);
    expect(loaded[att.attachmentId]?.transferState).toBe("failed");

    const genc = `file:///x/${att.attachmentId}.genc`;
    await store.upsert({ ...att, transferState: "available", localUri: genc, atRestEncrypted: true, updatedAt: 4_000 });
    loaded = await loadAttachmentsFor([msg], store, loaded, fakeVault());
    expect(loaded[att.attachmentId]).toMatchObject({ transferState: "available", localUri: genc, nativePlaybackReady: true });
  });

  it("keeps object identity when nothing changed (no pointless re-render) and does not re-read settled rows", async () => {
    const reads: string[] = [];
    const store = new MemoryAttachmentStore();
    const originalGet = store.get.bind(store);
    store.get = async (id: string) => {
      reads.push(id);
      return originalGet(id);
    };
    const vault = fakeVault();
    const settled = attachment({
      transferState: "available",
      atRestEncrypted: true,
      localUri: `file:///x/${randomUUID()}.genc`,
    });
    const pending = attachment({ transferState: "uploading", localUri: "file:///cache/Camera/a.mp4" });
    await store.upsert(settled);
    await store.upsert(pending);
    const msgs = [message(settled), message(pending)];

    const a = await loadAttachmentsFor(msgs, store, {}, vault);
    expect(isSettledAttachment(a[settled.attachmentId]!)).toBe(true);
    reads.length = 0;
    const b = await loadAttachmentsFor(msgs, store, a, vault);

    expect(b[settled.attachmentId]).toBe(a[settled.attachmentId]);
    expect(b[pending.attachmentId]).toBe(a[pending.attachmentId]);
    expect(reads).toEqual([pending.attachmentId]); // settled row not read again
  });

  it("re-registers settled attachments after the native sessions were cleared (leaving the chat)", async () => {
    const store = new MemoryAttachmentStore();
    const vault = fakeVault();
    const att = attachment({
      transferState: "available",
      atRestEncrypted: true,
      localUri: `file:///x/${randomUUID()}.genc`,
    });
    await store.upsert(att);
    const msgs = [message(att)];
    const loaded = await loadAttachmentsFor(msgs, store, {}, vault);
    expect(vault.registered.has(att.attachmentId)).toBe(true);

    vault.clearOnLock();
    expect(vault.registered.size).toBe(0);
    const again = await loadAttachmentsFor(msgs, store, loaded, vault);
    expect(vault.registered.has(att.attachmentId)).toBe(true);
    expect(again[att.attachmentId]?.nativePlaybackReady).toBe(true);
  });

  it("a settled row whose session can no longer be registered is marked not ready and retried next time", async () => {
    const store = new MemoryAttachmentStore();
    const att = attachment({
      transferState: "available",
      atRestEncrypted: true,
      localUri: `file:///x/${randomUUID()}.genc`,
    });
    await store.upsert(att);
    const msgs = [message(att)];
    const ok = await loadAttachmentsFor(msgs, store, {}, fakeVault());
    const failing = fakeVault({ failFor: new Set([att.attachmentId]) });
    const broken = await loadAttachmentsFor(msgs, store, ok, failing);
    expect(broken[att.attachmentId]?.nativePlaybackReady).toBe(false);

    const healed = await loadAttachmentsFor(msgs, store, broken, fakeVault());
    expect(healed[att.attachmentId]?.nativePlaybackReady).toBe(true);
  });

  it("drops a cached attachment whose row was deleted and ignores messages without an attachment", async () => {
    const store = new MemoryAttachmentStore();
    const att = attachment({ transferState: "uploading" });
    await store.upsert(att);
    const textMsg: LocalMessage = { ...message(att), id: randomUUID(), kind: "text", plaintext: "hi", attachmentId: undefined };
    const loaded = await loadAttachmentsFor([message(att), textMsg], store, {});
    expect(Object.keys(loaded)).toEqual([att.attachmentId]);

    await store.delete(att.attachmentId);
    const after = await loadAttachmentsFor([message(att), textMsg], store, loaded);
    expect(after[att.attachmentId]).toBeUndefined();
  });

  it("is identical for 1:1 and group attachments", async () => {
    const store = new MemoryAttachmentStore();
    const direct = attachment({ transferState: "uploading" });
    const grouped = attachment({ transferState: "uploading", groupId: randomUUID() });
    await store.upsert(direct);
    await store.upsert(grouped);
    const msgs = [message(direct), message(grouped)];
    let loaded = await loadAttachmentsFor(msgs, store, {}, fakeVault());
    for (const a of [direct, grouped]) {
      await store.upsert({
        ...a,
        transferState: "available",
        atRestEncrypted: true,
        localUri: `file:///x/${a.attachmentId}.genc`,
        updatedAt: 9_000,
      });
    }
    loaded = await loadAttachmentsFor(msgs, store, loaded, fakeVault());
    for (const a of [direct, grouped]) {
      const ui = localMessageToUi(msgs.find((m) => m.attachmentId === a.attachmentId)!, "p", [], loaded[a.attachmentId]);
      expect(ui.encryptedPlayback).toBe(true);
      expect(ui.mediaUri).toBeUndefined();
    }
  });

  it("returns the same map object when nothing changed (no re-render on an idle refresh)", async () => {
    const store = new MemoryAttachmentStore();
    const uploading = attachment({ transferState: "uploading" });
    const settled = attachment({
      transferState: "available",
      atRestEncrypted: true,
      localUri: `file:///x/${randomUUID()}.genc`,
    });
    await store.upsert(uploading);
    await store.upsert(settled);
    const msgs = [message(uploading), message(settled)];
    const vault = fakeVault();
    const first = await loadAttachmentsFor(msgs, store, {}, vault);
    const second = await loadAttachmentsFor(msgs, store, first, vault);
    expect(second).toBe(first);
    expect(second[uploading.attachmentId]).toBe(first[uploading.attachmentId]);

    // One row changes: a new map, the changed row replaced, the other row kept as is.
    await store.updateTransfer(uploading.attachmentId, { transferState: "failed", updatedAt: 5_000 });
    const third = await loadAttachmentsFor(msgs, store, second, vault);
    expect(third).not.toBe(second);
    expect(third[uploading.attachmentId]?.transferState).toBe("failed");
    expect(third[settled.attachmentId]).toBe(second[settled.attachmentId]);
  });
});
