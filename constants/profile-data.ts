import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import type { ComponentProps } from "react";

export type SettingsItem = {
  id: string;
  title: string;
  subtitle: string;
  icon: ComponentProps<typeof MaterialIcons>["name"];
  value?: string;
  hasToggle?: boolean;
  enabled?: boolean;
  href?: "/edit-profile" | "/devices" | "/profile-themes" | "/video-quality" | "/privacy" | "/auto-download";
};

export type SettingsSection = {
  id: string;
  title: string;
  items: SettingsItem[];
};

export const settingsSections: SettingsSection[] = [
  {
    id: "account",
    title: "Account",
    items: [
      {
        id: "edit-profile",
        href: "/edit-profile",
        title: "Edit profile",
        subtitle: "Display name, bio, phone, and birthday",
        icon: "person",
      },
      {
        id: "group-unverified-block",
        title: "Don't send to groups with unverified new members",
        subtitle: "Off by default. When on, this phone sends nothing to a group with a new member until you verify that member's safety number.",
        icon: "verified-user",
        hasToggle: true,
        enabled: false,
      },
      {
        id: "privacy",
        href: "/privacy",
        title: "Privacy and safety",
        subtitle: "Blocked contacts, who can message you, and invite links",
        icon: "shield",
      },
      {
        id: "devices",
        href: "/devices",
        title: "Your devices",
        subtitle: "Phones linked to your account",
        icon: "devices",

      },
    ],
  },
  {
    id: "experience",
    title: "Experience",
    items: [
      {
        id: "notifications",
        title: "Smart notifications",
        subtitle: "Show notifications for new messages",
        icon: "notifications",
        hasToggle: true,
        enabled: true,
      },
      {
        id: "fast-mode",
        title: "Lighter mode",
        subtitle: "Fewer animations and effects, for slower phones",
        icon: "bolt",
        hasToggle: true,
        enabled: false,
      },
      {
        id: "appearance",
        href: "/profile-themes",
        title: "Appearance",
        subtitle: "Choose the color theme",
        icon: "palette",
      },
    ],
  },
  {
    id: "media",
    title: "Media and storage",
    items: [
      {
        id: "auto-download",
        href: "/auto-download",
        title: "Auto-download media",
        subtitle: "Photos, videos, voice notes, and files from accepted contacts and groups",
        icon: "download",
      },
      {
        id: "voice-video",
        title: "Voice and video messages",
        subtitle: "Video recording quality",
        icon: "mic",
        href: "/video-quality",
      },
    ],
  },
  {
    id: "intranet",
    title: "Intranet & local-only",
    items: [
      {
        id: "intranet-local-backup-only",
        title: "Keep backups on this phone only",
        subtitle: "Off by default. When on, backups can only be saved on this phone, not shared to other apps.",
        icon: "phonelink-lock",
        hasToggle: true,
        enabled: false,
      },
    ],
  },
];

/** Presentation categories for the Settings screen. Preference definitions stay in settingsSections. */
export const settingsCategories = {
  account: { id: "account", title: "Account" },
  privacy: { id: "privacy", title: "Privacy" },
  security: { id: "security", title: "Security" },
  appearance: { id: "appearance", title: "Appearance & notifications" },
  network: { id: "network", title: "Servers & offline messaging" },
  data: { id: "data", title: "Chats, data & backup" },
  about: { id: "about", title: "About & help" },
  "account-management": { id: "account-management", title: "Account management & danger zone" },
} as const;
