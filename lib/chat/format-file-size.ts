/** "834 B", "12 KB", "4.2 MB", "1.1 GB" — for file bubbles. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const s = v < 10 ? v.toFixed(1).replace(/\.0$/, "") : String(Math.round(v));
  return `${s} ${units[i]}`;
}
