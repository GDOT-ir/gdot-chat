import { resetZustandStores, type ResettableStore } from "@/lib/session/reset-zustand-stores";
import { useAuthStore } from "@/stores/auth-store";
import { useChatsStore } from "@/stores/chats-store";
import { useContactsStore } from "@/stores/contacts-store";
import { useInputStore } from "@/stores/input-store";
import { useMediaStore } from "@/stores/media-store";
import { useMessagesStore } from "@/stores/messages-store";
import { useReactionsStore } from "@/stores/reactions-store";
import { useRecordingStore } from "@/stores/recording-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useThemeStore } from "@/stores/theme-store";

/** Every zustand store in the app. A new store must be added here (a test enforces it). */
export const ALL_STORES: Record<string, ResettableStore> = {
  auth: useAuthStore as unknown as ResettableStore,
  chats: useChatsStore as unknown as ResettableStore,
  contacts: useContactsStore as unknown as ResettableStore,
  input: useInputStore as unknown as ResettableStore,
  media: useMediaStore as unknown as ResettableStore,
  messages: useMessagesStore as unknown as ResettableStore,
  reactions: useReactionsStore as unknown as ResettableStore,
  recording: useRecordingStore as unknown as ResettableStore,
  settings: useSettingsStore as unknown as ResettableStore,
  theme: useThemeStore as unknown as ResettableStore,
};

/**
 * SEC-04: put every store back to its initial state and delete its persisted copy, so the next
 * account on this phone starts from nothing.
 */
export function resetAllStores(): Promise<void> {
  return resetZustandStores(Object.values(ALL_STORES));
}

/** Stores that hold one account's data (app-wide preferences such as theme and settings stay). */
export const ACCOUNT_STORE_NAMES = ["auth", "chats", "contacts", "messages", "reactions", "recording"] as const;

/**
 * Round 4: signing out of one server profile while others stay — reset only the account stores,
 * keep this phone's preferences.
 */
export function resetAccountStores(): Promise<void> {
  return resetZustandStores(ACCOUNT_STORE_NAMES.map((n) => ALL_STORES[n]!));
}
