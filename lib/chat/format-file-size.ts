import { getActiveLocale } from "@/lib/i18n";
import { formatBytesLocale } from "@/lib/i18n/format";

/** "834 B", "12 KB", "4.2 MB", "1.1 GB" (or Persian digits + translated units in fa) — for file bubbles. */
export function formatFileSize(bytes: number | null | undefined): string {
  return formatBytesLocale(bytes, getActiveLocale());
}
