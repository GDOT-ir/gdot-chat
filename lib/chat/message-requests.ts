import { normalizeBlockedSenderKey } from "@/lib/db/blocked-sender-store";
import type {
  QuarantinedEnvelope,
  QuarantinedEnvelopeMetadata,
} from "@/lib/db/envelope-quarantine-store";

export type GroupedMessageRequest = {
  senderKey: string;
  senderUserId?: string;
  senderDeviceId: string;
  senderUsername?: string;
  displayName: string;
  count: number;
  latestAt: number;
  oldestAt: number;
  /** Quarantine row IDs sorted chronologically (oldest -> newest) for deterministic acceptance. */
  quarantineIds: string[];
  envelopes: QuarantinedEnvelopeMetadata[];
};

export function getMessageRequestSenderKey(
  req: Pick<QuarantinedEnvelope, "senderUserId" | "senderDeviceId">,
): string {
  return normalizeBlockedSenderKey({
    senderUserId: req.senderUserId,
    senderDeviceId: req.senderDeviceId,
  });
}

export function groupMessageRequestsBySender(
  requests: readonly QuarantinedEnvelopeMetadata[],
): GroupedMessageRequest[] {
  const byKey = new Map<string, QuarantinedEnvelopeMetadata[]>();
  for (const req of requests) {
    const key = getMessageRequestSenderKey(req);
    const list = byKey.get(key);
    if (list) list.push(req);
    else byKey.set(key, [req]);
  }

  const groups: GroupedMessageRequest[] = [];
  for (const [senderKey, list] of byKey.entries()) {
    const sorted = [...list].sort((a, b) => a.createdAt - b.createdAt);
    const first = sorted[0]!;
    const latest = sorted[sorted.length - 1]!;
    let senderUsername: string | undefined;
    let senderUserId: string | undefined;
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (!senderUsername && sorted[i]!.senderUsername) {
        senderUsername = sorted[i]!.senderUsername;
      }
      if (!senderUserId && sorted[i]!.senderUserId) {
        senderUserId = sorted[i]!.senderUserId;
      }
    }
    const senderDeviceId = latest.senderDeviceId;
    const displayName = senderUsername ?? senderUserId ?? senderDeviceId;

    groups.push({
      senderKey,
      senderUserId,
      senderDeviceId,
      senderUsername,
      displayName,
      count: sorted.length,
      latestAt: latest.createdAt,
      oldestAt: first.createdAt,
      quarantineIds: sorted.map((e) => e.id),
      envelopes: sorted,
    });
  }

  return groups.sort((a, b) => b.latestAt - a.latestAt);
}

export function formatMessageRequestPreview(count: number): string {
  return count > 1 ? `Message request · ${count} messages` : "Message request";
}
