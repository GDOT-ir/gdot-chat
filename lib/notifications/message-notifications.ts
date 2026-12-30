/**
 * FEAT-26 follow-up: Post-decryption coalesced local notifications for 1:1 and group messages.
 *
 * Privacy contract:
 *  - Title & body remain strictly generic ("GDOT-chat" / "New encrypted message"). No message
 *    preview setting exists in stores/settings-store.ts, so sender names/text are never shown.
 *  - Per-conversation coalescing tags are random 128-bit base64url aliases stored in memory only
 *    (never real conversationId/groupId/userId values or hashes of them).
 *  - Route tokens live exclusively inside SQLCipher via postRoutedLocalNotification.
 *  - If the DB is locked/closed or token creation fails, falls back to an untokenized generic alert.
 */
import { bytesToBase64Url } from "@/lib/crypto/encoding";
import type { INotificationRouteStore } from "@/lib/db/notification-route-store";
import {
  postRoutedLocalNotification,
  type LocalNotificationNative,
} from "@/lib/notifications/local-notification";

import { t } from "@/lib/i18n";
export const GENERIC_MESSAGE_NOTIFICATION_TITLE = t("notifications.title");
export const GENERIC_MESSAGE_NOTIFICATION_BODY = t("notifications.body");
export const NOTIFICATIONS_TOGGLE_ID = "notifications";
const NOTIFICATION_ALIAS_BYTES = 16;

export type MessageNotificationTarget = {
  kind: "conversation" | "group";
  id: string;
};

export type NotifyIncomingResult = {
  shown: boolean;
  tokenized: boolean;
  suppressedReason?: "disabled" | "permission_denied" | "active_conversation" | "no_native";
};

export type MessageNotificationCoordinatorDeps = {
  isDbOpen: () => boolean;
  isUnlocked: () => boolean;
  isNotificationsEnabled: () => boolean;
  routeStore: Pick<INotificationRouteStore, "create">;
  native: LocalNotificationNative;
  /** Optional OS permission check. Returns false only when notifications are explicitly denied. */
  hasPermission?: () => Promise<boolean>;
  randomBytes?: (length: number) => Uint8Array;
};

function targetKey(target: MessageNotificationTarget): string {
  return `${target.kind === "group" ? "g" : "c"}:${target.id.toLowerCase()}`;
}

function generateOpaqueAlias(randomBytesFn?: (length: number) => Uint8Array): string {
  let bytes: Uint8Array;
  if (randomBytesFn) {
    bytes = randomBytesFn(NOTIFICATION_ALIAS_BYTES);
  } else {
    const fresh = new Uint8Array(new ArrayBuffer(NOTIFICATION_ALIAS_BYTES));
    globalThis.crypto.getRandomValues(fresh);
    bytes = fresh;
  }
  return bytesToBase64Url(bytes);
}

/**
 * Checks OS notification permission via optional expo-notifications when installed.
 * Returns true when absent/undetermined so bare/Android local notification builds keep working,
 * and false only when the user explicitly denied permission.
 */
export async function checkOptionalNotificationPermission(): Promise<boolean> {
  try {
    const modName = "expo-notifications";
    const mod = (await import(modName)) as {
      getPermissionsAsync?: () => Promise<{ granted?: boolean; status?: string }>;
    };
    if (typeof mod?.getPermissionsAsync !== "function") return true;
    const perm = await mod.getPermissionsAsync();
    if (perm?.granted === false && perm?.status === "denied") return false;
    return true;
  } catch {
    return true;
  }
}

export class MessageNotificationCoordinator {
  private readonly aliases = new Map<string, string>();
  private activeConversationKey: string | null = null;
  private appInForeground = true;

  constructor(private readonly deps: MessageNotificationCoordinatorDeps) {}

  setAppInForeground(inForeground: boolean): void {
    this.appInForeground = inForeground;
  }

  isAppInForeground(): boolean {
    return this.appInForeground;
  }

  /**
   * Registers the currently open conversation (1:1 or group) and clears any existing notification
   * for it. Returns an idempotent cleanup callback that clears active state only if still matched.
   */
  setActiveConversation(target: MessageNotificationTarget | null): () => void {
    if (!target || !target.id) {
      this.activeConversationKey = null;
      return () => undefined;
    }
    const key = targetKey(target);
    this.activeConversationKey = key;
    void this.cancelByKey(key);
    return () => {
      if (this.activeConversationKey === key) {
        this.activeConversationKey = null;
      }
    };
  }

  getAliasForTarget(target: MessageNotificationTarget): string {
    return this.getOrCreateAlias(targetKey(target));
  }

  private getOrCreateAlias(key: string): string {
    let alias = this.aliases.get(key);
    if (!alias) {
      alias = generateOpaqueAlias(this.deps.randomBytes);
      this.aliases.set(key, alias);
    }
    return alias;
  }

  private async cancelByKey(key: string): Promise<void> {
    const alias = this.aliases.get(key);
    if (!alias) return;
    await this.deps.native?.cancelLocalNotification?.(alias)?.catch(() => false);
  }

  /** Cancels any active local notification for the given 1:1 conversation or group ID. */
  async clearForConversation(conversationId: string): Promise<void> {
    if (!conversationId) return;
    const normalized = conversationId.toLowerCase();
    await Promise.all([
      this.cancelByKey(`c:${normalized}`),
      this.cancelByKey(`g:${normalized}`),
    ]);
  }

  async notifyIncomingMessage(target: MessageNotificationTarget): Promise<NotifyIncomingResult> {
    if (!this.deps.isNotificationsEnabled()) {
      return { shown: false, tokenized: false, suppressedReason: "disabled" };
    }
    if (this.deps.hasPermission) {
      const allowed = await this.deps.hasPermission().catch(() => true);
      if (!allowed) {
        return { shown: false, tokenized: false, suppressedReason: "permission_denied" };
      }
    }

    const key = targetKey(target);
    if (this.appInForeground && this.activeConversationKey === key) {
      await this.deps.native?.cancelGenericPendingNotification?.()?.catch(() => false);
      return { shown: false, tokenized: false, suppressedReason: "active_conversation" };
    }

    if (!this.deps.native?.showCoalescedLocalNotification && !this.deps.native?.showLocalNotification) {
      return { shown: false, tokenized: false, suppressedReason: "no_native" };
    }

    const alias = this.getOrCreateAlias(key);
    const res = await postRoutedLocalNotification({
      title: GENERIC_MESSAGE_NOTIFICATION_TITLE,
      body: GENERIC_MESSAGE_NOTIFICATION_BODY,
      route: target,
      tag: alias,
      replaceGenericPending: true,
      isDbOpen: this.deps.isDbOpen,
      isUnlocked: this.deps.isUnlocked,
      routeStore: this.deps.routeStore,
      native: this.deps.native,
    });
    return res;
  }

  /** Clears in-memory aliases and active conversation tracking (sign-out / duress wipe). */
  reset(): void {
    this.activeConversationKey = null;
    this.aliases.clear();
  }
}
