/**
 * GC-15 end to end over the real relay (real API + Postgres, real Signal sessions / Sender Keys),
 * 1:1 and group with the same steps: photos and files.
 *  - A photo (with camera metadata) and a PDF / Word file (with author, company, dates, XMP,
 *    comments) arrive on every receiving device without any of it, under their original names,
 *    the photo with its encrypted preview.
 *  - The server is only told the recipient (or group) and the size — no name, no type.
 *  - A file whose metadata cannot be removed is refused unless the user confirmed; when confirmed
 *    it is delivered unchanged and marked as "sent unchecked" on the sender.
 * Fresh accounts and groups per test. Run with: npm run test:server-e2e
 */
import { strFromU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { UncleanableFileError } from "@/lib/media/sanitize";
import { auditImage } from "@/lib/media/sanitize/image";
import { auditOffice } from "@/lib/media/sanitize/office";
import { auditPdf } from "@/lib/media/sanitize/pdf";
import type { OutgoingMediaInput } from "@/lib/session/sync-service";
import {
  buildJpeg,
  buildPdf,
  containsDocumentMarkers,
  containsPrivateMarkers,
  officeParts,
  patternBytes,
} from "@/lib/test/media-fixtures";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 240_000;
const unique = (who: string) => `${who}-${crypto.randomUUID()}`;
const seed = () => 1 + Math.floor(Math.random() * 10_000);

type Setup = {
  sender: ClientStack;
  receivers: ClientStack[];
  all: ClientStack[];
  idOf: (s: ClientStack) => string;
  send: (input: OutgoingMediaInput) => Promise<void>;
  expectedCreateKeys: string[];
};

async function setupDirect(): Promise<Setup> {
  const alice = await createClientStack(unique("ad-a"), { media: true });
  const bob = await createClientStack(unique("ad-b"), { media: true });
  const bobTablet = await createClientStack(unique("ad-bt"), { linkFrom: bob, media: true });
  const ids = new Map<ClientStack, string>();
  ids.set(alice, (await ensureConversation({ conversationStore: alice.conversationStore, peerUserId: bob.userId, peerUsername: bob.username, peerDeviceId: bob.deviceId })).id);
  for (const r of [bob, bobTablet]) {
    ids.set(r, (await ensureConversation({ conversationStore: r.conversationStore, peerUserId: alice.userId, peerUsername: alice.username, peerDeviceId: alice.deviceId })).id);
  }
  return {
    sender: alice,
    receivers: [bob, bobTablet],
    all: [alice, bob, bobTablet],
    idOf: (s) => ids.get(s)!,
    send: (input) => alice.syncService.sendOutgoingMedia(ids.get(alice)!, input),
    expectedCreateKeys: ["recipientUserId", "sizeBytes"],
  };
}

async function setupGroup(): Promise<Setup> {
  const alice = await createClientStack(unique("ag-a"), { media: true });
  const bob = await createClientStack(unique("ag-b"), { media: true });
  const carol = await createClientStack(unique("ag-c"), { media: true });
  const g = await alice.groupsApi.create({ memberUserIds: [bob.userId, carol.userId] });
  await alice.groupSyncService.syncGroup(g.id, g);
  for (const m of [bob, carol]) await m.syncService.syncGroups();
  await pumpAll([alice, bob, carol]);
  return {
    sender: alice,
    receivers: [bob, carol],
    all: [alice, bob, carol],
    idOf: () => g.id,
    send: (input) => alice.syncService.sendGroupOutgoingMedia(g.id, input),
    expectedCreateKeys: ["groupId", "sizeBytes"],
  };
}

function spyCreates(s: ClientStack): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  // create(body, downloadTokenHash): the hash travels as the X-Gdot-Download-Token-Hash header,
  // so the spy must pass it on unchanged (the server rejects a create without a valid hash).
  type CreateFn = (b: Record<string, unknown>, downloadTokenHash: string) => Promise<unknown>;
  const api = s.attachmentsApi as unknown as { create: CreateFn };
  const orig: CreateFn = api.create.bind(api);
  api.create = async (b, downloadTokenHash) => {
    bodies.push({ ...b });
    return orig(b, downloadTokenHash);
  };
  return bodies;
}

const attachmentRows = (s: ClientStack, conversationId: string) =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId && (m.kind === "image" || m.kind === "file"));

async function receivedBytes(s: ClientStack, attachmentId: string): Promise<Uint8Array> {
  for (let i = 0; i < 50; i++) {
    const row = await s.stores.attachmentStore.get(attachmentId);
    if (row?.transferState === "available" && s.mediaDownloads.has(attachmentId)) break;
    if (row && row.transferState !== "downloading") {
      await s.mediaTransfer!.downloadAttachment(attachmentId).catch(() => undefined);
    } else {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const row = (await s.stores.attachmentStore.get(attachmentId))!;
  expect(row.transferState).toBe("available");
  return decryptFixedSlotCipherToPlaintext({
    key: row.mediaKey,
    noncePrefix: row.noncePrefix,
    attachmentId,
    plainSize: row.plainSizeBytes,
    chunkSize: row.chunkSize,
    chunkCount: row.chunkCount,
    fileBytes: s.mediaDownloads.get(attachmentId)!.bytes(),
  });
}

const officeText = (b: Uint8Array) => new TextEncoder().encode(Object.values(unzipSync(b)).map((x) => strFromU8(x)).join("\n"));

describe.each([
  { name: "1:1 (contact has two devices)", setup: setupDirect },
  { name: "group (sender + two members)", setup: setupGroup },
])("server-e2e: photos and files — $name", ({ setup }) => {
  it(
    "a photo, a PDF and a Word file arrive metadata-free on every device, with their names and the photo preview",
    async () => {
      const x = await setup();
      const creates = spyCreates(x.sender);
      const thumb = patternBytes(1_500, seed());
      const photo = buildJpeg({ dirty: true, seed: seed() });
      const pdf = buildPdf({ dirty: true, incremental: true });
      const docx = zipSync(Object.fromEntries(Object.entries(officeParts("docx", true)).map(([k, v]) => [k, [v, { mtime: new Date(2024, 4, 6) }]])));
      const uris = { photo: `mem://pick-${crypto.randomUUID()}`, pdf: `mem://pick-${crypto.randomUUID()}`, docx: `mem://pick-${crypto.randomUUID()}` };
      x.sender.mediaFiles.set(uris.photo, photo);
      x.sender.mediaFiles.set(uris.pdf, pdf);
      x.sender.mediaFiles.set(uris.docx, docx);
      await x.send({ uri: uris.photo, kind: "image", mimeType: "image/jpeg", fileName: "IMG_0042.jpg", width: 640, height: 480, thumbnail: thumb });
      await x.send({ uri: uris.pdf, kind: "file", mimeType: "application/pdf", fileName: "Quarterly report.pdf" });
      await x.send({ uri: uris.docx, kind: "file", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fileName: "Notes.docx" });
      await pumpAll(x.all);

      for (const r of x.receivers) {
        const msgs = attachmentRows(r, x.idOf(r));
        expect(msgs.map((m) => m.kind).sort()).toEqual(["file", "file", "image"]);
        for (const m of msgs) {
          const row = (await r.stores.attachmentStore.get(m.attachmentId!))!;
          const bytes = await receivedBytes(r, m.attachmentId!);
          if (m.kind === "image") {
            expect(row.fileName).toBe("IMG_0042.jpg");
            expect(row.thumbnail).toEqual(thumb);
            expect(containsPrivateMarkers(bytes)).toEqual([]);
            expect(auditImage(bytes)).toEqual([]);
          } else if (row.fileName === "Quarterly report.pdf") {
            expect(auditPdf(bytes)).toEqual([]);
            expect(containsDocumentMarkers(bytes)).toEqual([]);
          } else {
            expect(row.fileName).toBe("Notes.docx");
            expect(auditOffice(bytes)).toEqual([]);
            expect(containsDocumentMarkers(officeText(bytes))).toEqual([]);
          }
        }
      }
      expect(creates).toHaveLength(3);
      for (const b of creates) expect(Object.keys(b).sort()).toEqual(x.expectedCreateKeys.sort());
    },
    T,
  );

  it(
    "a file that cannot be cleaned: refused without confirmation; delivered unchanged after it",
    async () => {
      const x = await setup();
      const creates = spyCreates(x.sender);
      const bytes = patternBytes(5_000, seed());
      const uri = `mem://pick-${crypto.randomUUID()}`;
      x.sender.mediaFiles.set(uri, bytes);
      const err = await x.send({ uri, kind: "file", mimeType: "application/x-thing", fileName: "data.bin" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UncleanableFileError);
      expect(creates).toHaveLength(0);

      const uri2 = `mem://pick-${crypto.randomUUID()}`;
      x.sender.mediaFiles.set(uri2, bytes);
      await x.send({ uri: uri2, kind: "file", mimeType: "application/x-thing", fileName: "data.bin", allowUnchecked: true });
      await pumpAll(x.all);
      const mine = attachmentRows(x.sender, x.idOf(x.sender));
      expect(mine).toHaveLength(1);
      expect((await x.sender.stores.attachmentStore.get(mine[0]!.attachmentId!))?.metadataUnchecked).toBe(true);
      for (const r of x.receivers) {
        const got = attachmentRows(r, x.idOf(r));
        expect(got).toHaveLength(1);
        expect([...(await receivedBytes(r, got[0]!.attachmentId!))]).toEqual([...bytes]);
      }
    },
    T,
  );
});
