/**
 * SEC-95: Explicit per-conversation user consent for a single identified first message
 * (message request) to a contacts-only peer when no delivery key (dk) is known yet.
 *
 * Invariants:
 *  - Never granted automatically; only by explicit user confirmation in the composer.
 *  - Remembered strictly for that conversation's first-contact bootstrap.
 *  - Revoked automatically as soon as any dk arrives for that peer (reply obj.dk,
 *    Contact QR / invite link, or shared-group peer_delivery_key exchange).
 *  - Never consulted by SEC-93 control sends (contact-trust, own-device, group SKDM).
 */
import type { IDatabase } from "@/lib/db/database-types";

export const FIRST_CONTACT_CONSENT_NOTICE =
  "For this first message, the server will see it's from you. After they reply, the server can't see who sends messages between you.";

export interface IFirstContactConsentStore {
  isConsented(conversationId: string): Promise<boolean>;
  /** SEC-102: Synchronous in-flight lease so concurrent sends cannot both use one-shot consent. */
  tryClaim(conversationId: string): boolean;
  releaseClaim(conversationId: string): void;
  grant(conversationId: string, peerUserId: string, nowMs?: number): Promise<void>;
  revokeByConversation(conversationId: string): Promise<void>;
  revokeByPeer(peerUserId: string): Promise<void>;
}

export class SqlFirstContactConsentStore implements IFirstContactConsentStore {
  private readonly claimed = new Set<string>();
  constructor(private readonly db: IDatabase) {}

  tryClaim(conversationId: string): boolean {
    if (this.claimed.has(conversationId)) return false;
    this.claimed.add(conversationId);
    return true;
  }

  releaseClaim(conversationId: string): void {
    this.claimed.delete(conversationId);
  }

  async isConsented(conversationId: string): Promise<boolean> {
    const row = await this.db.getFirst<{ conversation_id: string }>(
      "SELECT conversation_id FROM first_contact_consents WHERE conversation_id = ?",
      [conversationId],
    );
    return row !== null;
  }

  async grant(conversationId: string, peerUserId: string, nowMs = Date.now()): Promise<void> {
    await this.db.run(
      "INSERT OR REPLACE INTO first_contact_consents (conversation_id, peer_user_id, consented_at) VALUES (?,?,?)",
      [conversationId, peerUserId, nowMs],
    );
  }

  async revokeByConversation(conversationId: string): Promise<void> {
    await this.db.run(
      "DELETE FROM first_contact_consents WHERE conversation_id = ?",
      [conversationId],
    );
  }

  async revokeByPeer(peerUserId: string): Promise<void> {
    await this.db.run(
      "DELETE FROM first_contact_consents WHERE peer_user_id = ?",
      [peerUserId],
    );
  }
}

export class MemoryFirstContactConsentStore implements IFirstContactConsentStore {
  readonly byConversation = new Map<string, { peerUserId: string; consentedAt: number }>();
  private readonly claimed = new Set<string>();

  tryClaim(conversationId: string): boolean {
    if (this.claimed.has(conversationId)) return false;
    this.claimed.add(conversationId);
    return true;
  }

  releaseClaim(conversationId: string): void {
    this.claimed.delete(conversationId);
  }

  async isConsented(conversationId: string): Promise<boolean> {
    return this.byConversation.has(conversationId);
  }

  async grant(conversationId: string, peerUserId: string, nowMs = Date.now()): Promise<void> {
    this.byConversation.set(conversationId, { peerUserId, consentedAt: nowMs });
  }

  async revokeByConversation(conversationId: string): Promise<void> {
    this.byConversation.delete(conversationId);
  }

  async revokeByPeer(peerUserId: string): Promise<void> {
    for (const [cid, entry] of this.byConversation) {
      if (entry.peerUserId === peerUserId) this.byConversation.delete(cid);
    }
  }
}
