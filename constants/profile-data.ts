import avatarImage from "@/assets/images/freakyyahh.jpg";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import type { ComponentProps } from "react";

export type ProfileAction = {
  id: string;
  title: string;
  value: string;
  icon: ComponentProps<typeof MaterialIcons>["name"];
  tone: "primary" | "success" | "warning";
};

export type SettingsItem = {
  id: string;
  title: string;
  subtitle: string;
  icon: ComponentProps<typeof MaterialIcons>["name"];
  value?: string;
  hasToggle?: boolean;
  enabled?: boolean;
  href?: "/edit-profile" | "/devices" | "/profile-themes" | "/video-quality";
};

export type SettingsSection = {
  id: string;
  title: string;
  items: SettingsItem[];
};

export const profile = {
  /** Shown centered under the avatar */
  name: "AmirMatin",
  /** @handle — also shown in the info panel row */
  handle: "@BestNigga",
  avatarInitials: "AM",
  avatarImage,

  phoneE164: "+989121234567",
  bio: "Building Smash. Secure chats, voice notes, and good typography.",
  birthday: "May 12, 1998",
};

export const profileActions: ProfileAction[] = [
  {
    id: "contacts",
    title: "Contacts",
    value: "248",
    icon: "contacts",
    tone: "primary",
  },
  {
    id: "groups",
    title: "Groups",
    value: "18",
    icon: "groups",
    tone: "success",
  },
  {
    id: "channels",
    title: "Channels",
    value: "7",
    icon: "campaign",
    tone: "warning",
  },
];

export const settingsSections: SettingsSection[] = [
  {
    id: "account",
    title: "Account",
    items: [
      {
        id: "edit-profile",
        href: "/edit-profile",
        title: "Edit profile",
        subtitle: "Name, username, avatar, and bio",
        icon: "person",
      },
      {
        id: "group-unverified-block",
        title: "Don't send to groups with unverified new members",
        subtitle: "Off by default. When on, this phone shares no group key with a new member, and does not send, until you verify their safety number.",
        icon: "verified-user",
        hasToggle: true,
        enabled: false,
      },
      {
        id: "privacy",
        title: "Privacy and safety",
        subtitle: "Blocked contacts, last seen, and calls",
        icon: "shield",
        value: "Strict",
      },
      {
        id: "devices",
        href: "/devices",
        title: "Linked devices",
        subtitle: "Manage active sessions",
        icon: "devices",
        value: "2",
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
        subtitle: "Mentions, calls, and priority chats",
        icon: "notifications",
        hasToggle: true,
        enabled: true,
      },
      {
        id: "fast-mode",
        title: "Fast mode",
        subtitle: "Reduce animations on slower devices",
        icon: "bolt",
        hasToggle: true,
        enabled: false,
      },
      {
        id: "appearance",
        href: "/profile-themes",
        title: "Appearance",
        subtitle: "Theme, wallpaper, and chat bubble style",
        icon: "palette",
        value: "System",
      },
    ],
  },
  {
    id: "media",
    title: "Media and storage",
    items: [
      {
        id: "auto-download",
        title: "Auto-download media",
        subtitle: "Photos, videos, APKs, and files",
        icon: "download",
        value: "Wi-Fi",
      },
      {
        id: "voice-video",
        title: "Voice and video messages",
        subtitle: "Recording quality and playback",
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
        title: "Local-only backups (Intranet mode)",
        subtitle: "Off by default. When on, encrypted backups can only be saved to this phone's local storage and cannot be shared to cloud apps.",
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
  network: { id: "network", title: "Network & connections" },
  data: { id: "data", title: "Chats, data & backup" },
  about: { id: "about", title: "About & diagnostics" },
  "account-management": { id: "account-management", title: "Account management & danger zone" },
} as const;
