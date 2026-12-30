import type { MessageKey } from "./en";
import { FA_AUTH } from "./fa/auth";
import { FA_CALENDAR } from "./fa/calendar";
import { FA_BACKUP_MESH_SERVERS } from "./fa/backup-mesh-servers";
import { FA_CHAT } from "./fa/chat";
import { FA_COMMON } from "./fa/common";
import { FA_SECURITY } from "./fa/security";
import { FA_SETTINGS } from "./fa/settings";

/** Full Persian (fa-IR) translation catalog approved by Arian (2026-12-30). */
export const FA_LOCALE_COMPLETE = true;

export const FA_MESSAGES: Record<MessageKey, string> = {
  ...FA_COMMON,
  ...FA_AUTH,
  ...FA_CHAT,
  ...FA_SECURITY,
  ...FA_SETTINGS,
  ...FA_BACKUP_MESH_SERVERS,
  ...FA_CALENDAR,
};
