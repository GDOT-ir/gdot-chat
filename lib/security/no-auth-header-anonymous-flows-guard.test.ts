/**
 * Audit v8 Guard #1 (prevents SEC-96 and future anonymous-flow de-anonymization leaks):
 *  1. Static check: anonymous upload/resume helpers never call authenticated
 *     attachmentsApi.getStatus outside an explicit // sealed-fallback-allow: marker,
 *     SealedSenderApi uses *Anonymous* methods for every anonymous route, and
 *     ApiClient's *Anonymous* helpers never touch getAccessToken() or Authorization.
 *  2. Runtime interceptor: executing anonymous attachment create, status check,
 *     chunk PUT, complete, delete, and sealed message sends through a real ApiClient
 *     holding a live Bearer token emits ZERO requests carrying an Authorization header.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiClient } from "@/lib/api/api-client";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import * as httpFetchMod from "@/lib/api/http-fetch";
import { SealedSenderApi, UPLOAD_TOKEN_HEADER } from "@/lib/api/sealed-sender-api";
import type { AuthStore } from "@/lib/session/auth-store";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepo(rel: string): string {
  return readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function extractMethodBody(src: string, signaturePrefix: string): string {
  const idx = src.indexOf(signaturePrefix);
  expect(idx, `Expected method signature ${signaturePrefix}`).toBeGreaterThanOrEqual(0);
  const parenStart = src.indexOf("(", idx);
  let parenDepth = 0;
  let i = parenStart;
  for (; i < src.length; i++) {
    if (src[i] === "(") parenDepth++;
    else if (src[i] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        i++;
        break;
      }
    }
  }
  let angleDepth = 0;
  let open = -1;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "<") angleDepth++;
    else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === "{" && angleDepth === 0) {
      open = i;
      break;
    }
  }
  expect(open, `Expected body brace for ${signaturePrefix}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") {
      depth--;
      if (depth === 0) return src.slice(open, j + 1);
    }
  }
  throw new Error(`Unclosed method body for ${signaturePrefix}`);
}

describe("Guard #1: No Authorization header on anonymous flows (SEC-96)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("statically blocks authenticated attachmentsApi.getStatus in anonymous upload/resume/wiring/sync helpers", () => {
    const collectDir = (relDir: string, out: string[] = []): string[] => {
      const fullDir = path.join(REPO_ROOT, relDir);
      for (const entry of readdirSync(fullDir)) {
        if (entry === "node_modules" || entry === "__tests__") continue;
        const full = path.join(fullDir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          collectDir(path.relative(REPO_ROOT, full), out);
          continue;
        }
        if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) continue;
        if (/\.(ts|tsx)$/.test(entry)) out.push(path.relative(REPO_ROOT, full).replace(/\\/g, "/"));
      }
      return out;
    };
    const targets = [
      "lib/media/transfer/chunks-and-crypto.ts",
      "lib/media/transfer/outgoing.ts",
      "lib/media/transfer/federation.ts",
      ...collectDir("lib/services/wiring"),
      ...collectDir("lib/session/sync"),
    ];
    for (const rel of targets) {
      const lines = readRepo(rel).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.includes("attachmentsApi.getStatus(")) {
          const prev = lines[i - 1] ?? "";
          expect(
            /\/\/\s*sealed-fallback-allow:/.test(prev),
            `${rel}:${i + 1} calls authenticated attachmentsApi.getStatus without // sealed-fallback-allow: guard`,
          ).toBe(true);
        }
      }
    }
  });

  it("statically enforces *Anonymous* ApiClient calls on all anonymous SealedSenderApi routes", () => {
    const src = readRepo("lib/api/sealed-sender-api.ts");
    const anonMethods: [string, string][] = [
      ["sendSealedMessage(", "postAnonymous"],
      ["sendSealedGroupMessage(", "postAnonymous"],
      ["createAnonymousAttachment(", "postAnonymous"],
      ["getAnonymousAttachmentStatus(", "getAnonymous"],
      ["putAnonymousAttachmentChunk(", "putAnonymousOctetStream"],
      ["completeAnonymousAttachment(", "postAnonymous"],
      ["deleteAnonymousAttachment(", "deleteAnonymous"],
    ];
    for (const [sig, expectedClientCall] of anonMethods) {
      const body = extractMethodBody(src, sig);
      expect(body, `${sig} must use ${expectedClientCall}`).toContain(`this.client.${expectedClientCall}`);
      expect(body).not.toMatch(/this\.client\.(get|getPriority|post|postPriority|put|delete|putOctetStream|getOctetStream)\s*[<(]/);
    }
  });

  it("statically ensures ApiClient anonymous transport helpers never read access tokens or set Authorization", () => {
    const src = readRepo("lib/api/api-client.ts");
    for (const sig of [
      "async getAnonymous<T>(",
      "async postAnonymous<T>(",
      "async deleteAnonymous(",
      "async putAnonymousOctetStream(",
    ]) {
      const body = extractMethodBody(src, sig);
      expect(body).not.toContain("getAccessToken");
      expect(body).not.toMatch(/Authorization/i);
    }
  });

  it("runtime interceptor verifies ZERO Authorization headers across anonymous attachment & sealed flows", async () => {
    const captured: { url: string; method: string; headers: Record<string, string> }[] = [];
    vi.spyOn(httpFetchMod, "httpFetch").mockImplementation(async (url, init) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = v;
      }
      captured.push({ url, method: init.method, headers });

      const jsonRes = (status: number, body: unknown): httpFetchMod.HttpFetchResponse => {
        const text = JSON.stringify(body);
        return {
          status,
          statusText: "OK",
          text: async () => text,
          bytes: async () => new TextEncoder().encode(text),
        };
      };

      if (url.endsWith("/sealed/attachments") && init.method === "POST") {
        return jsonRes(201, {
          attachmentId: "11111111-1111-4111-8111-111111111111",
          chunkSizeBytes: 65536,
          chunkCount: 1,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        });
      }
      if (url.includes("/sealed/attachments/") && init.method === "GET") {
        return jsonRes(200, {
          attachmentId: "11111111-1111-4111-8111-111111111111",
          sizeBytes: 128,
          chunkSizeBytes: 65536,
          chunkCount: 1,
          uploadedChunks: [],
          status: "uploading",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        });
      }
      if (url.endsWith("/sealed/messages")) {
        return jsonRes(201, { envelopeId: "env-anon-1" });
      }
      return {
        status: 204,
        statusText: "No Content",
        text: async () => "",
        bytes: async () => new Uint8Array(0),
      };
    });

    const authStore = {
      getAccessToken: vi.fn(async () => "secret-live-bearer-jwt"),
      getAccessTokenExpiresAt: vi.fn(async () => new Date(Date.now() + 3_600_000).toISOString()),
    } as unknown as AuthStore;

    const apiClient = new ApiClient(authStore, "https://example.test/v1");
    const sealedApi = new SealedSenderApi(apiClient);
    const token = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

    await sealedApi.createAnonymousAttachment(token, {
      recipientUserId: "22222222-2222-4222-8222-222222222222",
      sizeBytes: 128,
    });
    await sealedApi.getAnonymousAttachmentStatus(token, "11111111-1111-4111-8111-111111111111");
    await sealedApi.putAnonymousAttachmentChunk(
      token,
      "11111111-1111-4111-8111-111111111111",
      0,
      new Uint8Array(144).fill(3),
    );
    await sealedApi.completeAnonymousAttachment(token, "11111111-1111-4111-8111-111111111111");
    await sealedApi.deleteAnonymousAttachment(token, "11111111-1111-4111-8111-111111111111");
    await sealedApi.sendSealedMessage({
      recipientUserId: "22222222-2222-4222-8222-222222222222",
      recipientDeviceId: "33333333-3333-4333-8333-333333333333",
      sealedBase64: "AAAA",
    });

    expect(captured).toHaveLength(6);
    for (const req of captured) {
      expect(
        req.headers.authorization,
        `Authorization header leaked on ${req.method} ${req.url}`,
      ).toBeUndefined();
    }
    expect(captured[1]!.headers[UPLOAD_TOKEN_HEADER.toLowerCase()]).toBe(token);
    expect(authStore.getAccessToken).not.toHaveBeenCalled();

    const _unused: AttachmentsApi | null = null;
    expect(_unused).toBeNull();
  });

  it("SEC-104: emits ZERO Authorization headers on attachmentExists and 1:1/group outbox resends under sealed sender", async () => {
    const { attachmentExists } = await import("@/lib/media/transfer/federation");
    const { flushGroupOutboxImpl, handleSessionResetRequestedImpl } = await import("@/lib/session/sync/outbox-resender");
    const { MemoryOutboxStore } = await import("@/lib/db/outbox-store");
    const { serializeMediaPayload } = await import("@/lib/protocol/payload");
    const { bytesToBase64Url } = await import("@/lib/crypto/encoding");

    const captured: { url: string; headers: Record<string, string> }[] = [];
    vi.spyOn(httpFetchMod, "httpFetch").mockImplementation(async (url, init) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(init.headers)) {
        headers[k.toLowerCase()] = v;
      }
      captured.push({ url, headers });
      const text = JSON.stringify({ status: "uploading", uploadedChunks: [] });
      return { status: 200, statusText: "OK", text: async () => text, bytes: async () => new TextEncoder().encode(text) };
    });

    const authStore = {
      getAccessToken: vi.fn(async () => "secret-live-bearer-jwt"),
      getAccessTokenExpiresAt: vi.fn(async () => new Date(Date.now() + 3_600_000).toISOString()),
    } as unknown as AuthStore;
    const apiClient = new ApiClient(authStore, "https://example.test/v1");
    const { AttachmentsApi: RealAttachmentsApi } = await import("@/lib/api/attachments-api");
    const realAttachmentsApi = new RealAttachmentsApi(apiClient);
    const sealedApi = new SealedSenderApi(apiClient);

    const existsNoTok = await attachmentExists(
      {
        attachmentsApi: realAttachmentsApi,
        getSealedSenderApi: () => sealedApi,
        isSealedSenderEnabled: () => true,
        anonymousUploadTokens: new Map(),
      },
      "att-completed-anon",
    );
    expect(existsNoTok).toBe(false);
    expect(captured).toHaveLength(0);

    const existsWithTok = await attachmentExists(
      {
        attachmentsApi: realAttachmentsApi,
        getSealedSenderApi: () => sealedApi,
        isSealedSenderEnabled: () => true,
        anonymousUploadTokens: new Map([["att-uploading-anon", "anon-tok-1"]]),
      },
      "att-uploading-anon",
    );
    expect(existsWithTok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.headers.authorization).toBeUndefined();
    expect(captured[0]!.headers[UPLOAD_TOKEN_HEADER.toLowerCase()]).toBe("anon-tok-1");

    const attachmentExistsSpy = vi.fn(async () => {
      await realAttachmentsApi.getStatus("should-never-run");
      return true;
    });
    const outbox = new MemoryOutboxStore();
    const mediaPt = serializeMediaPayload({
      v: 1,
      t: "media",
      kind: "file",
      attachmentId: "att-anon-1",
      algorithm: "A256GCM-CHUNKED-V1",
      size: 16,
      chunkSize: 65536,
      chunkCount: 1,
      mimeType: "application/octet-stream",
      key: bytesToBase64Url(new Uint8Array(32).fill(1)),
      noncePrefix: bytesToBase64Url(new Uint8Array(8).fill(2)),
      clientMessageId: "cid-1to1",
    });
    await outbox.upsertPending({
      clientMessageId: "cid-1to1",
      localMessageId: "local-1to1",
      conversationId: "conv-1",
      peerUserId: "peer-1",
      peerDeviceId: "dev-1",
      plaintext: mediaPt,
      payloadKind: "media",
      mediaAttachmentId: "att-anon-1",
      createdAt: 100,
      expiresAt: 99_999,
    });
    await outbox.upsertPending({
      clientMessageId: "cid-grp-sent",
      localMessageId: "local-grp-sent",
      conversationId: "group:grp-1",
      peerUserId: "grp-1",
      peerDeviceId: "group",
      groupId: "grp-1",
      plaintext: mediaPt,
      payloadKind: "media",
      mediaAttachmentId: "att-anon-grp",
      createdAt: 100,
      expiresAt: 99_999,
    });
    const sentGroupPts: string[] = [];
    const sent1to1Pts: string[] = [];
    const host = {
      clock: () => 200,
      conversationStore: {
        listAll: async () => [{ id: "conv-1", peerUserId: "peer-1", peerUsername: "p1", peerDeviceId: "dev-1", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 }],
      } as never,
      sessionStore: { delete: async () => undefined } as never,
      outboxStore: outbox,
      messageStore: {
        getByClientId: async (cid: string) => ({ id: "m-" + cid, status: cid === "cid-grp-sent" ? "sent" : "failed" }),
        updateStatus: async () => undefined,
      } as never,
      mediaBlobCache: null,
      reuploadMediaBlob: null,
      attachmentExists: attachmentExistsSpy,
      getSealedSender: () => ({ isConfigured: () => true }),
      getGroupSenderKeyService: () => ({ encryptAndSendGroupPlaintext: async (_g: string, pt: string) => { sentGroupPts.push(pt); } }) as never,
      textPlaintext: (t: string) => t,
      groupTextPlaintext: (t: string) => t,
      stampForMessage: async (_id: string, pt: string) => pt,
      encryptAndPost: async (_c: unknown, pt: string) => { sent1to1Pts.push(pt); return { envelopeId: "e1" }; },
    };

    await handleSessionResetRequestedImpl(host, "dev-1");
    await flushGroupOutboxImpl(host);

    expect(attachmentExistsSpy).not.toHaveBeenCalled();
    expect(sent1to1Pts).toHaveLength(1);
    expect(sentGroupPts).toHaveLength(0);
    expect(authStore.getAccessToken).not.toHaveBeenCalled();
  });
});
