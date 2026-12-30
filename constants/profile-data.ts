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
  href?: "/edit-profile" | "/devices" | "/profile-themes" | "/video-quality" | "/privacy";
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
        subtitle: "Photos, videos, app files, and other files",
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
