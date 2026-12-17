/** Phase 3 round 3 — small text helpers shared by the backup screens. */
export function formatBackupSize(n: number): string {
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

export function formatBackupDate(ms: number): string {
  return new Date(ms).toLocaleString();
}
