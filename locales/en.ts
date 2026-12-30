import { EN_AUTH } from "./en/auth";
import { EN_CALENDAR } from "./en/calendar";
import { EN_BACKUP_MESH_SERVERS } from "./en/backup-mesh-servers";
import { EN_CHAT } from "./en/chat";
import { EN_COMMON } from "./en/common";
import { EN_SECURITY } from "./en/security";
import { EN_SETTINGS } from "./en/settings";

export const EN_MESSAGES = {
  ...EN_COMMON,
  ...EN_AUTH,
  ...EN_CHAT,
  ...EN_SECURITY,
  ...EN_SETTINGS,
  ...EN_BACKUP_MESH_SERVERS,
  ...EN_CALENDAR,
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;
