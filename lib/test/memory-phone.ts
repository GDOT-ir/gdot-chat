/**
 * A fake "phone persistence layer" for logout / account-switch tests: every local store of the
 * app as in-memory stores behind one MemoryDatabase. deleteDatabase() behaves like deleting the
 * SQLCipher file — every store is emptied in place (so stale references see nothing) — and the
 * database refuses to open with a different passphrase while its old contents still exist
 * (like SQLCipher with a new KEK).
 */
import type { IDatabase, RunResult } from "@/lib/db/database-types";
import { bytesToHex } from "@/lib/db/sql-utils";
import { MemoryEnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { MemoryGroupReceiptStore } from "@/lib/db/group-receipt-store";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemoryOutboxStore } from "@/lib/db/outbox-store";
import { InMemoryLibSignalSenderKeyStore } from "@/lib/db/libsignal-sender-key-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import { MemoryDeviceListStore } from "@/lib/identity/device-list-store";
import { MemoryOwnIdentityStore } from "@/lib/identity/own-identity-store";
import { MemoryContactTrustStore } from "@/lib/identity/contact-trust-store";
import { MemoryIdentityAlertPersistence } from "@/lib/identity/identity-alerts";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryCryptoKeyStore,
  MemoryIdentityStore,
  MemoryMessageStore,
  MemoryReactionStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

export function createPhoneStores() {
  return {
    identityStore: new MemoryIdentityStore(),
    cryptoKeyStore: new MemoryCryptoKeyStore(),
    sessionStore: new MemorySessionStore(),
    messageStore: new MemoryMessageStore(),
    conversationStore: new MemoryConversationStore(),
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
    groupStore: new MemoryGroupStore(),
    senderKeyStore: new MemorySenderKeyStore(),
    libSignalSenderKeyStore: new InMemoryLibSignalSenderKeyStore(),
    groupReceiptStore: new MemoryGroupReceiptStore(),
    quarantineStore: new MemoryEnvelopeQuarantineStore(),
    attemptStore: new MemoryEnvelopeAttemptStore(),
    outboxStore: new MemoryOutboxStore(),
    ownIdentityStore: new MemoryOwnIdentityStore(),
    deviceListStore: new MemoryDeviceListStore(),
    contactTrustStore: new MemoryContactTrustStore(),
    identityAlertRows: new MemoryIdentityAlertPersistence(),
  };
}

export type PhoneStores = ReturnType<typeof createPhoneStores>;

/** Empty an object in place: clear its collections, then reset every field to a fresh instance's. */
function wipeInPlace(obj: object): void {
  for (const value of Object.values(obj)) {
    if (value instanceof Map || value instanceof Set) value.clear();
    else if (Array.isArray(value)) value.length = 0;
  }
  const Ctor = (obj as { constructor: new () => object }).constructor;
  Object.assign(obj, new Ctor());
}

/** Rough "does this store still hold anything" check used by assertions. */
export function storeIsEmpty(obj: object): boolean {
  const fresh = new (obj as { constructor: new () => object }).constructor();
  for (const [key, value] of Object.entries(obj)) {
    if (value instanceof Map || value instanceof Set) {
      if (value.size > 0) return false;
    } else if (Array.isArray(value)) {
      if (value.length > 0) return false;
    } else if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
      continue; // helpers / clocks
    } else if (typeof value !== "function" && value !== (fresh as Record<string, unknown>)[key]) {
      return false;
    }
  }
  return true;
}

export class MemoryPhoneDatabase implements IDatabase {
  private openPassphrase: string | null = null;
  /** Passphrase the current contents were written with (null = no DB file). */
  private filePassphrase: string | null = null;
  deleteCount = 0;

  constructor(readonly stores: PhoneStores) {}

  async open(passphrase: string | Uint8Array): Promise<void> {
    const key = typeof passphrase === "string" ? passphrase : bytesToHex(passphrase);
    if (this.filePassphrase !== null && this.filePassphrase !== key) {
      throw new Error("file is not a database (wrong key)");
    }
    this.filePassphrase = key;
    this.openPassphrase = key;
  }
  async close(): Promise<void> {
    this.openPassphrase = null;
  }
  isOpen(): boolean {
    return this.openPassphrase !== null;
  }
  get fileExists(): boolean {
    return this.filePassphrase !== null;
  }
  async deleteDatabase(): Promise<void> {
    await this.close();
    for (const store of Object.values(this.stores)) wipeInPlace(store);
    this.filePassphrase = null;
    this.deleteCount++;
  }
  isEmpty(): boolean {
    return Object.values(this.stores).every(storeIsEmpty);
  }
  async run(): Promise<RunResult> {
    return { changes: 0, lastInsertRowId: 0 };
  }
  async getFirst<T>(): Promise<T | null> {
    return null;
  }
  async getAll<T>(): Promise<T[]> {
    return [];
  }
  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

export function createMemoryPhone() {
  const stores = createPhoneStores();
  return { stores, db: new MemoryPhoneDatabase(stores) };
}

export type MemoryPhone = ReturnType<typeof createMemoryPhone>;
