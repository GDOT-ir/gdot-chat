import { t, type MessageKey } from "@/lib/i18n";
import type { LiveStatusEntry } from "./pir-status-types";

export interface FormattedStatusBadge {
  label: string;
  online: boolean;
}

export type PirTextKey = Extract<
  MessageKey,
  | "privacy.onlineStatusTitle"
  | "privacy.onlineStatusSub"
  | "privacy.onlineStatusContacts"
  | "privacy.onlineStatusNobody"
  | "privacy.onlineStatusReciprocalHint"
  | "status.online"
  | "status.lastActiveRecently"
  | "status.lastActiveMinutes"
  | "status.lastActiveHours"
  | "status.groupOnlineCount"
>;

export function pirText(key: PirTextKey, params?: { count: number }): string {
  switch (key) {
    case "status.lastActiveMinutes":
    case "status.lastActiveHours":
    case "status.groupOnlineCount":
      return t(key, params ?? { count: "{count}" });
    default:
      return t(key);
  }
}

export function formatContactStatusLabel(
  entry: LiveStatusEntry | null | undefined,
  nowMs: number = Date.now(),
): FormattedStatusBadge | null {
  if (!entry) return null;
  if (entry.online) {
    return { label: pirText("status.online"), online: true };
  }
  if (!entry.lastActiveBucketUnixS || entry.lastActiveBucketUnixS <= 0) {
    return null;
  }
  const diffMin = Math.max(0, Math.floor((nowMs / 1000 - entry.lastActiveBucketUnixS) / 60));
  if (diffMin < 5) {
    return { label: pirText("status.lastActiveRecently"), online: false };
  }
  if (diffMin < 60) {
    return { label: pirText("status.lastActiveMinutes", { count: diffMin }), online: false };
  }
  const diffHr = Math.max(1, Math.floor(diffMin / 60));
  return { label: pirText("status.lastActiveHours", { count: diffHr }), online: false };
}

export function formatGroupOnlineLabel(
  memberIds: readonly string[],
  liveByContact: Readonly<Record<string, LiveStatusEntry>>,
): FormattedStatusBadge | null {
  let onlineCount = 0;
  for (const id of memberIds) {
    if (liveByContact[id]?.online) onlineCount += 1;
  }
  if (onlineCount <= 0) return null;
  return { label: pirText("status.groupOnlineCount", { count: onlineCount }), online: true };
}
