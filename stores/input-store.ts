import { PROFILE_PREF_KEYS, profilePrefsStorage } from "@/lib/storage/profile-prefs-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { t } from "@/lib/i18n";
/**
 * GC-15 (Telegram-style composer): what holding the action button records while the text box
 * is empty. A quick tap switches it; the last choice is remembered across chats and restarts.
 */
export type RecordMode = "voice" | "video";
/** @deprecated The composer no longer has a "send" mode for an empty text box. */
export type ComposerMode = RecordMode;

export const DEFAULT_RECORD_MODE: RecordMode = "video";
export const RECORD_HINT_TEXT = t("composer.recordHint");

type InputState = {
  recordMode: RecordMode;
  /** The one-time "Hold to record, tap to switch" hint was shown and dismissed. */
  recordHintSeen: boolean;
  focusedChatId: string | null;
};

type InputActions = {
  setRecordMode: (mode: RecordMode) => void;
  toggleRecordMode: () => RecordMode;
  markRecordHintSeen: () => void;
  setFocusedChat: (chatId: string | null) => void;
};

type InputStore = InputState & InputActions;

/** Drafts live in SQLCipher via useComposerDraft; only the record mode + hint flag persist here. */
export const useInputStore = create<InputStore>()(
  persist(
    (set, get) => ({
      recordMode: DEFAULT_RECORD_MODE,
      recordHintSeen: false,
      focusedChatId: null,

      setRecordMode: (recordMode) => set({ recordMode }),
      toggleRecordMode: () => {
        const next: RecordMode = get().recordMode === "video" ? "voice" : "video";
        set({ recordMode: next, recordHintSeen: true });
        return next;
      },
      markRecordHintSeen: () => {
        if (!get().recordHintSeen) set({ recordHintSeen: true });
      },
      setFocusedChat: (focusedChatId) => set({ focusedChatId }),
    }),
    {
      name: PROFILE_PREF_KEYS.composer,
      storage: createJSONStorage(() => profilePrefsStorage),
      partialize: (s) => ({ recordMode: s.recordMode, recordHintSeen: s.recordHintSeen }),
    },
  ),
);
