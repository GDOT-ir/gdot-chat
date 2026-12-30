import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import type { ComponentProps } from "react";

import { t } from "@/lib/i18n";

export type SettingsItem = {
  id: string;
  title: string;
  subtitle: string;
  icon: ComponentProps<typeof MaterialIcons>["name"];
  value?: string;
  hasToggle?: boolean;
  enabled?: boolean;
  href?:
    | "/edit-profile"
    | "/devices"
    | "/profile-themes"
    | "/language"
    | "/calendar-digits"
    | "/video-quality"
    | "/privacy"
    | "/auto-download";
};

export type SettingsSection = {
  id: string;
  title: string;
  items: SettingsItem[];
};

export function getSettingsSections(): SettingsSection[] {
  return [
    {
      id: "account",
      title: t("settings.sectionAccount"),
      items: [
        {
          id: "edit-profile",
          href: "/edit-profile",
          title: t("settings.editProfile"),
          subtitle: t("settings.editProfileSub"),
          icon: "person",
        },
        {
          id: "group-unverified-block",
          title: t("settings.unverifiedGroups"),
          subtitle: t("settings.unverifiedGroupsSub"),
          icon: "verified-user",
          hasToggle: true,
          enabled: false,
        },
        {
          id: "privacy",
          href: "/privacy",
          title: t("settings.privacy"),
          subtitle: t("settings.privacySub"),
          icon: "shield",
        },
        {
          id: "devices",
          href: "/devices",
          title: t("settings.devices"),
          subtitle: t("settings.devicesSub"),
          icon: "devices",
        },
      ],
    },
    {
      id: "experience",
      title: t("settings.sectionExperience"),
      items: [
        {
          id: "notifications",
          title: t("settings.notifications"),
          subtitle: t("settings.notificationsSub"),
          icon: "notifications",
          hasToggle: true,
          enabled: true,
        },
        {
          id: "fast-mode",
          title: t("settings.lighterMode"),
          subtitle: t("settings.lighterModeSub"),
          icon: "bolt",
          hasToggle: true,
          enabled: false,
        },
        {
          id: "appearance",
          href: "/profile-themes",
          title: t("settings.appearance"),
          subtitle: t("settings.appearanceSub"),
          icon: "palette",
        },
        {
          id: "language",
          href: "/language",
          title: t("settings.language"),
          subtitle: t("settings.languageSub"),
          icon: "language",
        },
        {
          id: "calendar-digits",
          href: "/calendar-digits",
          title: t("settings.calendarDigits"),
          subtitle: t("settings.calendarDigitsSub"),
          icon: "calendar-today",
        },
      ],
    },
    {
      id: "media",
      title: t("settings.sectionMedia"),
      items: [
        {
          id: "auto-download",
          href: "/auto-download",
          title: t("settings.autoDownload"),
          subtitle: t("settings.autoDownloadSub"),
          icon: "download",
        },
        {
          id: "voice-video",
          title: t("settings.videoQuality"),
          subtitle: t("settings.videoQualitySub"),
          icon: "mic",
          href: "/video-quality",
        },
      ],
    },
    {
      id: "intranet",
      title: t("settings.sectionIntranet"),
      items: [
        {
          id: "intranet-local-backup-only",
          title: t("settings.localBackups"),
          subtitle: t("settings.localBackupsSub"),
          icon: "phonelink-lock",
          hasToggle: true,
          enabled: false,
        },
      ],
    },
  ];
}

export const settingsSections: SettingsSection[] = getSettingsSections();

export function getSettingsCategories() {
  return {
    account: { id: "account", title: t("settings.groupAccount") },
    privacy: { id: "privacy", title: t("settings.groupPrivacy") },
    security: { id: "security", title: t("settings.groupSecurity") },
    appearance: { id: "appearance", title: t("settings.groupAppearance") },
    network: { id: "network", title: t("settings.groupServers") },
    data: { id: "data", title: t("settings.groupData") },
    about: { id: "about", title: t("settings.groupAbout") },
    "account-management": { id: "account-management", title: t("settings.groupDanger") },
  } as const;
}

/** Presentation categories for the Settings screen. Preference definitions stay in settingsSections. */
export const settingsCategories = getSettingsCategories();
