/**
 * Step 8: the approving phone sends its contact list inside the sealed approval; the new phone
 * imports it so messages from existing contacts land in chats (not in message requests).
 * Only who-is-a-contact is imported; "verified safety number" flags are not (the new device
 * starts unverified and re-checks keys itself).
 */
import { ensureConversation } from "@/lib/auth/start-conversation";
import type { IConversationStore } from "@/lib/db/conversation-store";
import type { ContactTrustEntry } from "./device-linking-types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_IMPORTED_CONTACTS = 5000;

/** Contacts snapshot of this phone (what an approver puts into the sealed approval). */
export async function contactSnapshot(conversationStore: Pick<IConversationStore, "listAll">): Promise<ContactTrustEntry[]> {
  const convs = await conversationStore.listAll();
  return convs
    .filter((c) => UUID_RE.test(c.peerUserId ?? "") && UUID_RE.test(c.peerDeviceId ?? ""))
    .slice(0, MAX_IMPORTED_CONTACTS)
    .map((c) => ({ userId: c.peerUserId.toLowerCase(), username: c.peerUsername, deviceId: c.peerDeviceId.toLowerCase() }));
}

/** New phone: create a (empty) chat per valid contact; returns how many were imported. */
export async function importLinkedContacts(
  conversationStore: IConversationStore,
  contacts: readonly ContactTrustEntry[],
  selfUserId: string,
): Promise<number> {
  let n = 0;
  const seen = new Set<string>();
  for (const c of contacts.slice(0, MAX_IMPORTED_CONTACTS)) {
    if (!c || typeof c.userId !== "string" || typeof c.username !== "string" || typeof c.deviceId !== "string") continue;
    const userId = c.userId.toLowerCase();
    if (!UUID_RE.test(userId) || !UUID_RE.test(c.deviceId) || userId === selfUserId.toLowerCase() || seen.has(userId)) continue;
    const username = c.username.trim().slice(0, 64);
    if (!username) continue;
    seen.add(userId);
    await ensureConversation({ conversationStore, peerUserId: userId, peerUsername: username, peerDeviceId: c.deviceId.toLowerCase() });
    n++;
  }
  return n;
}
