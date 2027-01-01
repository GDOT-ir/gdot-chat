import { webcrypto } from "node:crypto";
import http from "node:http";

import { detectGencFormat } from "@/lib/media/genc-range-map";
import { decryptFixedSlotCipherToPlaintext, decryptPackedCipherToPlaintext } from "@/lib/media/media-at-rest";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { auditMp4 } from "@/lib/media/sanitize/audit-mp4";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { appLockStore } from "@/lib/session/app-lock-store";
import { createClientStack, type ClientStack } from "@/lib/test/server-e2e/client-stack";

if (!globalThis.crypto?.getRandomValues) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

appLockStore.unlock();

const peers = new Map<string, ClientStack>();

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

async function lookupUser(stack: ClientStack, username: string) {
  const results = await stack.usersApi.search(username);
  const exact = results.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!exact) throw new Error(`Peer user not found: ${username}`);
  return exact;
}

async function ensureDirectConv(stack: ClientStack, toUsername: string) {
  const target = await lookupUser(stack, toUsername);
  const deviceIds = await stack.verifiedDeviceIds(target.id);
  const peerDeviceId = deviceIds[0];
  if (!peerDeviceId) throw new Error(`No device for user ${toUsername}`);
  return ensureConversation({
    conversationStore: stack.conversationStore,
    peerUserId: target.id,
    peerUsername: target.username,
    peerDeviceId,
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, peers: peers.size });
    }
    if (req.method === "POST" && url.pathname === "/peers") {
      const body = await readJson(req);
      const label = typeof body.label === "string" && body.label ? body.label : "peer";
      const stack = await createClientStack(label, { media: body.media === true });
      peers.set(stack.username, stack);
      return sendJson(res, 200, {
        id: stack.username,
        username: stack.username,
        userId: stack.userId,
        deviceId: stack.deviceId,
      });
    }
    const m = url.pathname.match(/^\/peers\/([^/]+)\/(add-contact|send-direct|send-direct-burst|sync|create-group|send-group|received-media|media-groups)$/);
    if (m && req.method === "POST") {
      const peerId = decodeURIComponent(m[1]!);
      const action = m[2]!;
      const stack = peers.get(peerId);
      if (!stack) return sendJson(res, 404, { error: `Unknown peer: ${peerId}` });
      const body = await readJson(req);

      if (action === "add-contact") {
        const targetUsername = String(body.username || body.toUsername || "");
        const conv = await ensureDirectConv(stack, targetUsername);
        return sendJson(res, 200, { ok: true, conversationId: conv.id });
      }
      if (action === "send-direct") {
        const toUsername = String(body.toUsername || "");
        const text = String(body.text || "");
        const conv = await ensureDirectConv(stack, toUsername);
        const q = await stack.syncService.enqueueOutgoing(conv.id, text);
        await q.delivered;
        return sendJson(res, 200, { ok: true, conversationId: conv.id });
      }
      if (action === "send-direct-burst") {
        const toUsername = String(body.toUsername || "");
        const texts = Array.isArray(body.texts) ? body.texts.map(String) : [];
        const conv = await ensureDirectConv(stack, toUsername);
        const queued = [];
        for (const t of texts) {
          queued.push(await stack.syncService.enqueueOutgoing(conv.id, t));
        }
        await Promise.all(queued.map((q) => q.delivered));
        return sendJson(res, 200, { ok: true, count: texts.length, conversationId: conv.id });
      }
      if (action === "sync") {
        for (let i = 0; i < 3; i++) {
          await stack.syncService.pullPending();
          await stack.syncService.syncGroups();
        }
        const messages = [...stack.messageStore.messages.values()]
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((msg) => ({
            id: msg.id,
            conversationId: msg.conversationId,
            direction: msg.direction,
            plaintext: msg.plaintext,
            status: msg.status,
            createdAt: msg.createdAt,
          }));
        return sendJson(res, 200, { ok: true, messages });
      }
      if (action === "create-group") {
        const name = String(body.name || "E2E Group");
        const memberUsernames = Array.isArray(body.memberUsernames) ? body.memberUsernames.map(String) : [];
        const memberUserIds: string[] = [];
        for (const u of memberUsernames) {
          const target = await lookupUser(stack, u);
          memberUserIds.push(target.id);
        }
        const group = await stack.groupsApi.create({ memberUserIds });
        await stack.groupSyncService.syncGroup(group.id, group);
        return sendJson(res, 200, { ok: true, groupId: group.id, name });
      }
      if (action === "media-groups") {
        await stack.syncService.pullPending();
        await stack.syncService.syncGroups();
        const groups = await stack.groupStore.listGroups();
        for (const g of groups) {
          if (g.inviteState === "pending") await stack.groupStore.setGroupInviteState?.(g.id, "accepted");
        }
        return sendJson(res, 200, { ok: true, groups: groups.map((g) => ({ id: g.id, title: g.title ?? null })) });
      }
      if (action === "received-media") {
        if (!stack.mediaTransfer) return sendJson(res, 400, { error: "Peer was not created with media enabled" });
        await stack.syncService.pullPending();
        await stack.syncService.syncGroups();
        await stack.syncService.pullPending();
        const messages = [...stack.messageStore.messages.values()].filter(
          (msg) => msg.direction === "incoming" && (msg.kind === "video" || msg.kind === "image" || msg.kind === "voice" || msg.kind === "file"),
        );
        const media = [];
        for (const msg of messages) {
          const attachmentId = msg.attachmentId;
          if (!attachmentId) throw new Error("Received media message has no attachment");
          let row = await stack.stores.attachmentStore.get(attachmentId);
          if (!row || row.transferState !== "available" || !stack.mediaDownloads.has(attachmentId)) {
            if (row?.transferState !== "downloading") {
              await stack.mediaTransfer.downloadAttachment(attachmentId);
            } else {
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            row = await stack.stores.attachmentStore.get(attachmentId);
          }
          const downloaded = stack.mediaDownloads.get(attachmentId);
          if (!row || row.transferState !== "available" || !downloaded) {
            throw new Error("Received media is not available yet");
          }
          const encrypted = downloaded.bytes();
          const common = {
            key: row.mediaKey,
            noncePrefix: row.noncePrefix,
            attachmentId,
            plainSize: row.plainSizeBytes,
            chunkCount: row.chunkCount,
          };
          const format = detectGencFormat(encrypted, row.chunkCount, row.plainSizeBytes, row.chunkSize);
          const plain = format === "packed"
            ? decryptPackedCipherToPlaintext({ ...common, packed: encrypted })
            : decryptFixedSlotCipherToPlaintext({ ...common, chunkSize: row.chunkSize, fileBytes: encrypted });
          media.push({
            attachmentId,
            conversationId: msg.conversationId,
            kind: msg.kind,
            mimeType: row.mimeType,
            base64: Buffer.from(plain).toString("base64"),
            audit: msg.kind === "video" ? await auditMp4(new MemoryRandomAccessFile(plain)) : [],
          });
        }
        return sendJson(res, 200, { ok: true, media });
      }
      if (action === "send-group") {
        const groupId = String(body.groupId || "");
        const text = String(body.text || "");
        await stack.syncService.syncGroups();
        // Group messages must go through the group sender-key path; the 1:1 path looks the group
        // id up as a direct conversation and fails with "Conversation not found".
        const q = await stack.syncService.enqueueGroupOutgoing(groupId, text);
        await q.delivered;
        return sendJson(res, 200, { ok: true, groupId });
      }
    }
    return sendJson(res, 404, { error: `Not found: ${req.method} ${url.pathname}` });
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    return sendJson(res, 500, { error: msg });
  }
});

const port = Number(process.env.GDOT_E2E_BRIDGE_PORT || 5099);
server.listen(port, "127.0.0.1", () => {
  console.log(`[peer-bridge] listening on http://127.0.0.1:${port}`);
});
