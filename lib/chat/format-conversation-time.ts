import { getActiveLocale, t } from "@/lib/i18n";
import { formatDate, formatTime, formatWeekday } from "@/lib/i18n/format";

/** Relative label for conversation list rows. */
export function formatConversationTime(timestampMs: number): string {
  if (!timestampMs) return "";

  const now = new Date();
  const then = new Date(timestampMs);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfThenDay = new Date(
    then.getFullYear(),
    then.getMonth(),
    then.getDate(),
  ).getTime();
  const dayDiff = Math.round((startOfToday - startOfThenDay) / 86_400_000);
  const locale = getActiveLocale();

  if (dayDiff === 0) {
    if (locale === "fa") return formatTime(timestampMs, "fa");
    return then.toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
  }
  if (dayDiff === 1) return t("time.yesterday");
  if (dayDiff < 7) {
    if (locale === "fa") return formatWeekday(timestampMs, "fa");
    return then.toLocaleDateString(undefined, { weekday: "short" });
  }
  if (locale === "fa") return formatDate(timestampMs, "fa", { includeYear: false });
  return then.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
