import type { IAttachmentStore } from "@/lib/db/attachment-store";
import type { IMessageStore } from "@/lib/db/message-store";
import type { LocalMessage } from "@/lib/db/types";

/**
 * Which chats changed. `null` = "some chat, not sure which" (a row updated by id whose chat this
 * process has not seen yet); listeners treat it as "maybe mine".
 */
export type MessageChangeListener = (conversationIds: readonly string[] | null) => void;

/**
 * Tiny in-process pub/sub for "messages of a chat changed" (insert, status / receipt update,
 * server id, attachment, delete). The open chat screen reloads its page on it instead of
 * polling the database every few seconds. Emitting is synchronous and never throws.
 */
export class MessageChangeBus {
  private readonly listeners = new Set<MessageChangeListener>();

  subscribe(listener: MessageChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(conversationId: string | null): void {
    const ids = conversationId === null ? null : [conversationId];
    for (const listener of [...this.listeners]) {
      try {
        listener(ids);
      } catch {
        // One broken screen must never break the writer (sync / send path).
      }
    }
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

const NOTIFY_BUS = Symbol.for("gdot.messageChangeBus");
type Tagged = { [NOTIFY_BUS]?: MessageChangeBus };

/** True when `store` already emits on `bus` (wrapping twice would emit twice). */
export function isNotifyingStore(store: object, bus: MessageChangeBus): boolean {
  return (store as Tagged)[NOTIFY_BUS] === bus;
}

/** Bounded id → conversation map so updates by message id can still be scoped to one chat. */
class ConversationIndex {
  private readonly map = new Map<string, string>();
  constructor(private readonly max = 4000) {}

  remember(m: Pick<LocalMessage, "id" | "conversationId"> | null | undefined): void {
    if (!m) return;
    if (this.map.has(m.id)) this.map.delete(m.id);
    this.map.set(m.id, m.conversationId);
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  lookup(id: string): string | null {
    return this.map.get(id) ?? null;
  }

  forget(id: string): void {
    this.map.delete(id);
  }
}

/**
 * Message store that emits on `bus` after every successful write. Reads pass straight through
 * (and teach the id → chat index). Already-wrapped stores for the same bus are returned as is.
 */
export function withMessageChangeNotifications<T extends IMessageStore>(
  store: T,
  bus: MessageChangeBus,
): T {
  if (isNotifyingStore(store, bus)) return store;
  const index = new ConversationIndex();
  const emitFor = (id: string) => bus.emit(index.lookup(id));
  const wrapped: IMessageStore & Tagged = {
    [NOTIFY_BUS]: bus,
    async insert(message) {
      await store.insert(message);
      index.remember(message);
      bus.emit(message.conversationId);
    },
    async listByConversation(conversationId, limit, before) {
      const rows = await store.listByConversation(conversationId, limit, before);
      for (const r of rows) index.remember(r);
      return rows;
    },
    async updateStatus(id, status) {
      await store.updateStatus(id, status);
      emitFor(id);
    },
    async updateServerEnvelopeId(id, serverEnvelopeId) {
      await store.updateServerEnvelopeId(id, serverEnvelopeId);
      emitFor(id);
    },
    async updateAttachmentId(id, attachmentId) {
      await store.updateAttachmentId(id, attachmentId);
      emitFor(id);
    },
    async getById(id) {
      const m = await store.getById(id);
      index.remember(m);
      return m;
    },
    async getByClientId(clientId) {
      const m = await store.getByClientId(clientId);
      index.remember(m);
      return m;
    },
    async getByServerEnvelopeId(serverEnvelopeId) {
      const m = await store.getByServerEnvelopeId(serverEnvelopeId);
      index.remember(m);
      return m;
    },
    async delete(id) {
      const conversationId = index.lookup(id);
      await store.delete(id);
      index.forget(id);
      bus.emit(conversationId);
    },
    async searchMessages(options) {
      const rows = await store.searchMessages(options);
      for (const r of rows) index.remember(r);
      return rows;
    },
  };
  // Keep any extra members of the concrete store (e.g. test helpers) reachable.
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop in wrapped) return (wrapped as unknown as Record<PropertyKey, unknown>)[prop];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as T;
}

/**
 * Attachment store that emits when what a bubble shows can change (row added / removed, transfer
 * state or file changed). Pure chunk-progress updates are skipped: the bubble polls its own row
 * for progress, and a list reload per chunk would be wasted work.
 */
export function withAttachmentChangeNotifications<T extends IAttachmentStore>(
  store: T,
  bus: MessageChangeBus,
): T {
  if (isNotifyingStore(store, bus)) return store;
  const wrapped: Partial<IAttachmentStore> & Tagged = {
    [NOTIFY_BUS]: bus,
    async upsert(row) {
      await store.upsert(row);
      bus.emit(row.groupId ?? null);
    },
    async updateTransfer(attachmentId, patch) {
      await store.updateTransfer(attachmentId, patch);
      if (patch.transferState !== undefined || patch.localUri !== undefined) bus.emit(null);
    },
    async delete(attachmentId) {
      await store.delete(attachmentId);
      bus.emit(null);
    },
  };
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop in wrapped) return (wrapped as unknown as Record<PropertyKey, unknown>)[prop];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as T;
}
