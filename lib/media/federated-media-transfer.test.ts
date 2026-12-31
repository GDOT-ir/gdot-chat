/**
 * PERF-10 follow-up: federated media wired end-to-end through MediaTransferService.
 *  - Sender: server returns federationDownloadToken + serverDomain -> stored on the attachment row
 *    -> embedded in the E2EE media descriptor (1:1 and group alike).
 *  - Receiver: descriptor fields parsed, persisted, and downloadAttachment fetches each chunk
 *    through federationClient.downloadFederatedAttachment (?chunk=i, per-chunk retry), then runs the
 *    same AES-GCM authentication and encrypted at-rest storage as local attachments.
 *  - Local attachments (no serverDomain, or our own serverDomain) keep using /v1/attachments.
 *  - Old descriptors without the new fields keep working.
 * Fresh ids, stores and random fixtures per test.
 */
import { execFileSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { base64UrlToBytes } from "@/lib/crypto/encoding";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore, type IConversationStore } from "@/lib/db/conversation-store";
import { MessageStore, type IMessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import type { LocalAttachment } from "@/lib/db/types";
import {
  FederationClient,
  FederatedAttachmentDownloadError,
  type FederationClientTransport,
} from "@/lib/federation/federation-client";
import { MemoryFederatedServerTrustStore } from "@/lib/federation/federated-trust-store";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { MediaPlaybackVault, MemoryVaultFileAccess } from "@/lib/media/media-playback-vault";
import { MediaTransferService, type SendMediaInput } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { parseMediaPayload, parseSignalPlaintext, type MediaPayload } from "@/lib/protocol/payload";
import { cleanRecording } from "@/lib/test/media-fixtures";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
} from "@/lib/test/memory-stores";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const CHUNK = 512;
const DOMAIN_A = "server-a.example";
const DOMAIN_B = "server-b.example";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function randomToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Buffer.from(b).toString("base64url");
}

/** Sender's relay (server A). Optionally returns federation fields like a federation-enabled server. */
function senderRelay(fed: { token: string; domain: string } | null) {
  const relay = new Map<string, Map<number, Uint8Array>>();
  const meta = new Map<string, { size: number; chunkCount: number }>();
  const creates: Record<string, unknown>[] = [];
  const api = {
    create: async (b: { sizeBytes: number }) => {
      creates.push({ ...b });
      const attachmentId = crypto.randomUUID();
      const chunkCount = Math.ceil(b.sizeBytes / CHUNK);
      meta.set(attachmentId, { size: b.sizeBytes, chunkCount });
      relay.set(attachmentId, new Map());
      return {
        attachmentId,
        chunkSizeBytes: CHUNK,
        chunkCount,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        ...(fed ? { federationDownloadToken: fed.token, serverDomain: fed.domain } : {}),
      };
    },
    putChunk: async (id: string, i: number, c: Uint8Array) => void relay.get(id)!.set(i, new Uint8Array(c)),
    complete: async () => undefined,
    getStatus: async (id: string) => {
      const m = meta.get(id);
      if (!m) throw new ApiError("not found", 404);
      return {
        attachmentId: id,
        sizeBytes: m.size,
        chunkSizeBytes: CHUNK,
        chunkCount: m.chunkCount,
        uploadedChunks: [...relay.get(id)!.keys()],
        status: "ready",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      };
    },
    getAnonymousChunk: async (id: string, i: number) => {
      const c = relay.get(id)?.get(i);
      if (!c) throw new ApiError("not found", 404);
      return c;
    },
    downloadComplete: async () => undefined,
    delete: async () => undefined,
  } as unknown as AttachmentsApi;
  return { api, relay, creates };
}

/** Receiver's own relay (server B): knows nothing about blobs stored on server A. */
function receiverLocalRelay() {
  const calls: string[] = [];
  const api = {
    create: async () => {
      throw new Error("receiver does not upload");
    },
    getStatus: async (id: string) => {
      calls.push("getStatus:" + id);
      throw new ApiError("ATTACHMENT_NOT_FOUND", 404);
    },
    getChunk: async (id: string) => {
      calls.push("getChunk:" + id);
      throw new ApiError("ATTACHMENT_NOT_FOUND", 404);
    },
    downloadComplete: async (id: string) => {
      calls.push("downloadComplete:" + id);
    },
  } as unknown as AttachmentsApi;
  return { api, calls };
}

/** Bob's home server federation proxy: serves server A's chunks per ?chunk=i. */
function federationProxy(relay: Map<string, Map<number, Uint8Array>>, token: string, chunkCount: number) {
  const requests: { path: string; chunk: number | null }[] = [];
  const failures = new Map<number, { status: number; times: number }>();
  const transport: FederationClientTransport = {
    getJson: (async () => {
      throw new Error("unused");
    }) as never,
    postJson: (async () => {
      throw new Error("unused");
    }) as never,
    getBinary: async (path, headers) => {
      const m = /\/federation\/attachments\/([^/]+)\/([^?]+)(?:\?chunk=(\d+))?$/.exec(path);
      if (!m) throw new Error("bad path " + path);
      const chunk = m[3] !== undefined ? Number.parseInt(m[3], 10) : null;
      requests.push({ path, chunk });
      if (headers["X-Gdot-Download-Token"] !== token) {
        throw new FederatedAttachmentDownloadError("Federated attachment download failed (HTTP 403)", 403);
      }
      if (chunk === null) throw new Error("full-file federated request not expected");
      const f = failures.get(chunk);
      if (f && f.times > 0) {
        f.times--;
        throw new FederatedAttachmentDownloadError("Federated attachment download failed (HTTP " + f.status + ")", f.status);
      }
      const bytes = relay.get(decodeURIComponent(m[2]!))?.get(chunk);
      if (!bytes) throw new FederatedAttachmentDownloadError("Federated attachment download failed (HTTP 404)", 404);
      return {
        bytes: new Uint8Array(bytes),
        headers: { "x-gdot-chunk-count": String(chunkCount), "x-gdot-chunk-size": String(CHUNK) },
      };
    },
  };
  const client = new FederationClient(transport, new MemoryFederatedServerTrustStore());
  return { client, requests, failures };
}

type AttachmentStoreLike = MemoryAttachmentStore | AttachmentStore;

async function sender(opts: { group: boolean; fed: { token: string; domain: string } | null; remotePeer: boolean }) {
  const { api, relay, creates } = senderRelay(opts.fed);
  const groupId = crypto.randomUUID();
  const me = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID() };
  const peer = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID() };
  const identity = new MemoryIdentityStore();
  identity.local = { ...me, username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32) };
  const convs = new MemoryConversationStore();
  const convId = crypto.randomUUID();
  await convs.upsert({
    id: convId,
    peerUserId: peer.userId,
    peerUsername: opts.remotePeer ? "bob@" + DOMAIN_B : "bob",
    peerDeviceId: peer.deviceId,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
    ...(opts.remotePeer ? { peerServerDomain: DOMAIN_B } : {}),
  });
  const messages = new MemoryMessageStore();
  const attachments = new MemoryAttachmentStore();
  const files = new MemoryVaultFileAccess();
  const vault = new MediaPlaybackVault({ files });
  const sources = new Map<string, Uint8Array>();
  const signals: string[] = [];
  const svc = new MediaTransferService(
    api,
    messages,
    attachments,
    convs,
    identity,
    async (_c, p) => {
      signals.push(p);
      return { envelopeId: crypto.randomUUID() };
    },
    {
      openExistingFile: async (uri) => {
        const b = sources.get(uri) ?? files.durable.get(uri) ?? files.tmp.get(uri);
        if (!b) throw new Error("missing " + uri);
        return new MemoryRandomAccessFile(new Uint8Array(b));
      },
      createOutputFile: async () => {
        throw new Error("sender only");
      },
    },
    {
      clock: () => 10_000,
      mediaVault: vault,
      sendGroupPlaintext: async (_g, p) => {
        signals.push(p);
        return { envelopeIds: [crypto.randomUUID()] };
      },
      federation: {
        client: { downloadFederatedAttachment: async () => { throw new Error("sender does not download"); } },
        getLocalServerDomain: async () => DOMAIN_A,
      },
    },
  );
  const origDelete = files.deleteFile.bind(files);
  files.deleteFile = async (uri: string) => {
    sources.delete(uri);
    await origDelete(uri);
  };
  const send = async (bytes: Uint8Array) => {
    const uri = "mem://picked/" + crypto.randomUUID();
    sources.set(uri, bytes);
    signals.length = 0;
    const input: SendMediaInput = {
      conversationId: opts.group ? groupId : convId,
      uri,
      kind: "voice",
      mimeType: "audio/mp4",
      durationMs: 900,
      ...(opts.group ? { groupId } : {}),
    };
    await svc.sendOutgoingMedia(input);
    return { signal: signals[0]!, raw: JSON.parse(signals[0]!) as Record<string, unknown> };
  };
  return { send, relay, creates, attachments };
}

async function receiver(opts: {
  store?: AttachmentStoreLike;
  convs?: IConversationStore;
  messages?: IMessageStore;
  localDomain: string | null;
  fed: ReturnType<typeof federationProxy> | null;
  localApi?: AttachmentsApi;
}) {
  const local = opts.localApi ? { api: opts.localApi, calls: [] as string[] } : receiverLocalRelay();
  const identity = new MemoryIdentityStore();
  identity.local = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), username: "bob", registrationId: 2, identityKeyPublic: new Uint8Array(32) };
  const convs = opts.convs ?? new MemoryConversationStore();
  const convId = crypto.randomUUID();
  await convs.upsert({ id: convId, peerUserId: crypto.randomUUID(), peerUsername: "alice", peerDeviceId: crypto.randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  const messages = opts.messages ?? new MemoryMessageStore();
  const attachments: AttachmentStoreLike = opts.store ?? new MemoryAttachmentStore();
  const files = new MemoryVaultFileAccess();
  const vault = new MediaPlaybackVault({ files });
  const svc = new MediaTransferService(
    local.api,
    messages,
    attachments,
    convs,
    identity,
    async () => ({ envelopeId: crypto.randomUUID() }),
    {
      openExistingFile: async () => {
        throw new Error("receiver only");
      },
      createOutputFile: async (id, _e, size) => {
        const file = new MemoryRandomAccessFile(new Uint8Array(size));
        const uri = files.durableUri(id);
        const write = file.write.bind(file);
        file.write = async (o: number, b: Uint8Array) => {
          await write(o, b);
          files.durable.set(uri, file.bytes());
        };
        return { file, uri };
      },
    },
    {
      mediaVault: vault,
      federation: {
        client: opts.fed
          ? { downloadFederatedAttachment: (p) => opts.fed!.client.downloadFederatedAttachment({ ...p, retry: { ...p.retry, sleep: async () => undefined } }) }
          : { downloadFederatedAttachment: async () => { throw new Error("federation must not be used"); } },
        getLocalServerDomain: async () => opts.localDomain,
      },
    },
  );
  const ingest = async (payload: MediaPayload, group: boolean) => {
    await svc.ingestIncomingMedia({
      conversation: (await convs.getById(convId))!,
      payload,
      senderDeviceId: crypto.randomUUID(),
      senderUserId: crypto.randomUUID(),
      serverEnvelopeId: crypto.randomUUID(),
      createdAt: 20_000,
      messageType: group ? 4 : 3,
    });
  };
  const plainOf = (payload: MediaPayload) =>
    decryptFixedSlotCipherToPlaintext({
      key: base64UrlToBytes(payload.key),
      noncePrefix: base64UrlToBytes(payload.noncePrefix),
      attachmentId: payload.attachmentId,
      plainSize: payload.size,
      chunkSize: payload.chunkSize,
      chunkCount: payload.chunkCount,
      fileBytes: files.durable.get(files.durableUri(payload.attachmentId))!,
    });
  return { svc, ingest, attachments, messages, plainOf, localCalls: local.calls, convId };
}

function parseDescriptor(signal: string): MediaPayload {
  const parsed = parseSignalPlaintext(signal);
  if (parsed.kind !== "media") throw new Error("expected media descriptor");
  return parsed.payload;
}

describe.each([
  { name: "1:1", group: false },
  { name: "group", group: true },
])("PERF-10 federated media end-to-end — $name", ({ group }) => {
  it("sender embeds serverDomain + downloadToken; receiver persists, downloads per chunk via federation (with a transient mid-chunk retry), authenticates and stores", async () => {
    const token = randomToken();
    const alice = await sender({ group, fed: { token, domain: DOMAIN_A }, remotePeer: !group });
    const plain = cleanRecording({ seed: 1 + Math.floor(Math.random() * 1000) });
    // Make sure the fixture spans several chunks.
    const sent = await alice.send(plain);

    if (!group) expect(alice.creates[0]).toMatchObject({ federated: true });
    expect(sent.raw.serverDomain).toBe(DOMAIN_A);
    expect(sent.raw.downloadToken).toBe(token);
    const payload = parseDescriptor(sent.signal);
    expect(payload.serverDomain).toBe(DOMAIN_A);
    expect(payload.downloadToken).toBe(token);
    expect(payload.chunkCount).toBeGreaterThanOrEqual(2);

    const proxy = federationProxy(alice.relay, token, payload.chunkCount);
    // Transient 503 on a middle chunk: only that chunk is retried.
    const k = 1;
    proxy.failures.set(k, { status: 503, times: 1 });

    let store: AttachmentStoreLike = new MemoryAttachmentStore();
    let convs: ConversationStore | undefined;
    let messages: MessageStore | undefined;
    let db: SqliteCliDatabase | null = null;
    if (hasSqlite) {
      db = new SqliteCliDatabase();
      await new MigrationRunner().runMigrations(db);
      store = new AttachmentStore(db);
      convs = new ConversationStore(db);
      messages = new MessageStore(db);
    }
    const bob = await receiver({ store, convs, messages, localDomain: DOMAIN_B, fed: proxy });
    await bob.ingest(payload, group);

    const ingested = (await bob.attachments.get(payload.attachmentId))!;
    expect(ingested.serverDomain).toBe(DOMAIN_A);
    expect(ingested.downloadToken).toBe(token);
    expect(ingested.transferState).toBe("pending");

    await bob.svc.downloadAttachment(payload.attachmentId);

    const expectedChunks = Array.from({ length: payload.chunkCount }, (_, i) => i);
    const requested = proxy.requests.map((r) => r.chunk);
    expect(requested).toEqual([...expectedChunks.slice(0, k + 1), ...expectedChunks.slice(k)]);
    expect(proxy.requests.every((r) => r.path.includes("/federation/attachments/" + DOMAIN_A + "/"))).toBe(true);
    expect(bob.localCalls.filter((c) => c.startsWith("getAnonymousChunk"))).toEqual([]);

    const row = (await bob.attachments.get(payload.attachmentId))!;
    expect(row.transferState).toBe("available");
    expect(row.atRestEncrypted).toBe(true);
    expect(row.serverDomain).toBe(DOMAIN_A);
    expect(row.downloadToken).toBe(token);
    const source = plain;
    // AES-GCM authentication of every chunk happens inside this decrypt; tampering would throw.
    expect(bob.plainOf(payload).subarray(0, source.length)).toEqual(source);
    if (db) await db.deleteDatabase();
  });

  it("wrong capability token fails fast (403) and marks the download failed", async () => {
    const token = randomToken();
    const alice = await sender({ group, fed: { token, domain: DOMAIN_A }, remotePeer: !group });
    const sent = await alice.send(cleanRecording({ seed: 7 }));
    const payload = parseDescriptor(sent.signal);
    const proxy = federationProxy(alice.relay, randomToken(), payload.chunkCount);
    const bob = await receiver({ localDomain: DOMAIN_B, fed: proxy });
    await bob.ingest(payload, group);
    await expect(bob.svc.downloadAttachment(payload.attachmentId)).rejects.toThrow(/403/);
    expect(proxy.requests).toHaveLength(1);
    expect((await bob.attachments.get(payload.attachmentId))!.transferState).toBe("failed");
  });

  it("descriptor naming our own server keeps using the local /v1/attachments path", async () => {
    const token = randomToken();
    const alice = await sender({ group, fed: { token, domain: DOMAIN_A }, remotePeer: false });
    const plain = cleanRecording({ seed: 11 });
    const sent = await alice.send(plain);
    const payload = parseDescriptor(sent.signal);
    expect(payload.serverDomain).toBe(DOMAIN_A);

    // Receiver on the same server A: its local relay IS Alice's relay.
    const localCalls: string[] = [];
    const { api } = senderRelay(null);
    void api;
    const localApi = {
      getStatus: async (id: string) => {
        localCalls.push("getStatus");
        const chunks = alice.relay.get(id)!;
        return { attachmentId: id, sizeBytes: payload.size, chunkSizeBytes: payload.chunkSize, chunkCount: payload.chunkCount, uploadedChunks: [...chunks.keys()], status: "ready", expiresAt: "" };
      },
      getAnonymousChunk: async (id: string, i: number) => {
        localCalls.push("getAnonymousChunk:" + i);
        return alice.relay.get(id)!.get(i)!;
      },
      downloadComplete: async () => {
        localCalls.push("downloadComplete");
      },
    } as unknown as AttachmentsApi;
    const bob = await receiver({ localDomain: DOMAIN_A, fed: null, localApi });
    await bob.ingest(payload, group);
    await bob.svc.downloadAttachment(payload.attachmentId);
    expect(localCalls.filter((c) => c.startsWith("getAnonymousChunk")).length).toBe(payload.chunkCount);
    expect((await bob.attachments.get(payload.attachmentId))!.transferState).toBe("available");
    expect(bob.plainOf(payload).subarray(0, plain.length)).toEqual(plain);
  });

  it("backward compatible: old descriptors without serverDomain/downloadToken use the local path", async () => {
    const alice = await sender({ group, fed: null, remotePeer: false });
    const plain = cleanRecording({ seed: 13 });
    const sent = await alice.send(plain);
    expect(sent.raw.serverDomain).toBeUndefined();
    expect(typeof sent.raw.downloadToken).toBe("string");
    const payload = parseDescriptor(sent.signal);

    const localCalls: string[] = [];
    const localApi = {
      getStatus: async (id: string) => {
        localCalls.push("getStatus");
        return { attachmentId: id, sizeBytes: payload.size, chunkSizeBytes: payload.chunkSize, chunkCount: payload.chunkCount, uploadedChunks: [], status: "ready", expiresAt: "" };
      },
      getAnonymousChunk: async (id: string, i: number) => {
        localCalls.push("getAnonymousChunk:" + i);
        return alice.relay.get(id)!.get(i)!;
      },
      downloadComplete: async () => undefined,
    } as unknown as AttachmentsApi;
    const bob = await receiver({ localDomain: DOMAIN_B, fed: null, localApi });
    await bob.ingest(payload, group);
    const row = (await bob.attachments.get(payload.attachmentId))!;
    expect(row.serverDomain).toBeUndefined();
    expect(typeof row.downloadToken).toBe("string");
    await bob.svc.downloadAttachment(payload.attachmentId);
    expect(localCalls.filter((c) => c.startsWith("getAnonymousChunk")).length).toBe(payload.chunkCount);
    expect(bob.plainOf(payload).subarray(0, plain.length)).toEqual(plain);
  });
});

describe("PERF-10 federated media descriptor parsing", () => {
  const base = () => ({
    v: 1,
    t: "media",
    kind: "voice",
    attachmentId: crypto.randomUUID(),
    algorithm: "AES-256-GCM",
    size: 100,
    chunkSize: 512,
    chunkCount: 1,
    mimeType: "audio/mp4",
    key: Buffer.alloc(32, 7).toString("base64url"),
    noncePrefix: Buffer.alloc(8, 3).toString("base64url"),
  });

  it("accepts and normalizes valid federation fields", async () => {
    const { MEDIA_ALGORITHM } = await import("@/lib/protocol/payload");
    const token = randomToken();
    const p = parseMediaPayload({ ...base(), algorithm: MEDIA_ALGORITHM, serverDomain: "Server-A.Example", downloadToken: token });
    expect(p?.serverDomain).toBe(DOMAIN_A);
    expect(p?.downloadToken).toBe(token);
  });

  it("ignores invalid or partial federation fields without rejecting the media message", async () => {
    const { MEDIA_ALGORITHM } = await import("@/lib/protocol/payload");
    const onlyDomain = parseMediaPayload({ ...base(), algorithm: MEDIA_ALGORITHM, serverDomain: DOMAIN_A });
    expect(onlyDomain).not.toBeNull();
    expect(onlyDomain?.serverDomain).toBeUndefined();
    const badToken = parseMediaPayload({ ...base(), algorithm: MEDIA_ALGORITHM, serverDomain: DOMAIN_A, downloadToken: "bad token!" });
    expect(badToken).not.toBeNull();
    expect(badToken?.downloadToken).toBeUndefined();
    const badDomain = parseMediaPayload({ ...base(), algorithm: MEDIA_ALGORITHM, serverDomain: "http://x/y", downloadToken: randomToken() });
    expect(badDomain).not.toBeNull();
    expect(badDomain?.serverDomain).toBeUndefined();
  });
});

describe.skipIf(!hasSqlite)("PERF-10 migration 033 + AttachmentStore federation columns (real SQLite)", () => {
  it("adds nullable server_domain/download_token and round-trips them", async () => {
    const db = new SqliteCliDatabase();
    await new MigrationRunner().runMigrations(db);
    const cols = await db.getAll<{ name: string }>("PRAGMA table_info(local_attachments)");
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(["server_domain", "download_token"]));
    try {
      const convs = new ConversationStore(db);
      const messages = new MessageStore(db);
      const convId = crypto.randomUUID();
      const msgId = crypto.randomUUID();
      await convs.upsert({
        id: convId,
        peerUserId: crypto.randomUUID(),
        peerUsername: "alice",
        peerDeviceId: crypto.randomUUID(),
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      });
      await messages.insert({
        id: msgId,
        clientId: crypto.randomUUID(),
        conversationId: convId,
        direction: "incoming",
        kind: "voice",
        plaintext: "",
        status: "delivered",
        senderDeviceId: crypto.randomUUID(),
        createdAt: 1,
      });
      const store = new AttachmentStore(db);
      const token = randomToken();
      const row: LocalAttachment = {
        attachmentId: crypto.randomUUID(),
        messageId: msgId,
      kind: "voice",
      mimeType: "audio/mp4",
      plainSizeBytes: 10,
      chunkSize: 512,
      chunkCount: 1,
      mediaKey: new Uint8Array(32),
      noncePrefix: new Uint8Array(8),
      transferState: "pending",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt: 1,
      updatedAt: 1,
      serverDomain: DOMAIN_A,
      downloadToken: token,
    };
    await store.upsert(row);
    const loaded = (await store.get(row.attachmentId))!;
    expect(loaded.serverDomain).toBe(DOMAIN_A);
    expect(loaded.downloadToken).toBe(token);
    await store.updateTransfer(row.attachmentId, { transferState: "available" });
    expect((await store.get(row.attachmentId))!.downloadToken).toBe(token);

    const legacyId = crypto.randomUUID();
    await store.upsert({ ...row, attachmentId: legacyId, serverDomain: undefined, downloadToken: undefined });
    const legacy = (await store.get(legacyId))!;
    expect(legacy.serverDomain).toBeUndefined();
    expect(legacy.downloadToken).toBeUndefined();
    } finally {
      await db.deleteDatabase();
    }
  });
});
