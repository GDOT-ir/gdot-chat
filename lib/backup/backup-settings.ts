/**
 * Phase 3 round 3 — the app settings a backup carries, read from and written to the app's settings
 * stores. Only harmless preferences: switches (security switches are never turned off, see
 * mergeToggles), theme, and media preferences. Never the app PIN, lock, biometrics or duress.
 */
import { APP_THEMES, type ThemeId } from "@/constants/theme";
import { useMediaStore, type AutoDownloadPolicy, type ImageSendQuality, type VideoRecordingQuality } from "@/stores/media-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useThemeStore } from "@/stores/theme-store";

import type { BackupSettings } from "./backup-records";
import { mergeToggles } from "./backup-service";

export function readBackupSettings(): BackupSettings {
  const m = useMediaStore.getState();
  return {
    toggles: { ...useSettingsStore.getState().toggles },
    theme: useThemeStore.getState().themeId,
    media: {
      autoDownloadPolicy: m.autoDownloadPolicy,
      videoAutoplayInChat: m.videoAutoplayInChat,
      imageSendQuality: m.imageSendQuality,
      videoRecordingQuality: m.videoRecordingQuality,
    },
  };
}

const POLICIES: readonly string[] = ["wifi", "always", "never"];
const QUALITIES: readonly string[] = ["full", "balanced", "data_saver"];
const VIDEO: readonly string[] = ["original", "hd", "standard"];

export function applyBackupSettings(s: BackupSettings): void {
  useSettingsStore.setState({ toggles: mergeToggles(useSettingsStore.getState().toggles, s.toggles) });
  if (s.theme && APP_THEMES.some((t) => t.id === s.theme)) useThemeStore.getState().setThemeId(s.theme as ThemeId);
  const m = useMediaStore.getState();
  if (s.media.autoDownloadPolicy && POLICIES.includes(s.media.autoDownloadPolicy)) m.setAutoDownloadPolicy(s.media.autoDownloadPolicy as AutoDownloadPolicy);
  if (typeof s.media.videoAutoplayInChat === "boolean") m.setVideoAutoplayInChat(s.media.videoAutoplayInChat);
  if (s.media.imageSendQuality && QUALITIES.includes(s.media.imageSendQuality)) m.setImageSendQuality(s.media.imageSendQuality as ImageSendQuality);
  if (s.media.videoRecordingQuality && VIDEO.includes(s.media.videoRecordingQuality)) m.setVideoRecordingQuality(s.media.videoRecordingQuality as VideoRecordingQuality);
}
