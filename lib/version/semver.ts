/**
 * P2-07: small, strict semver helpers ("MAJOR.MINOR.PATCH", optional "-pre" / "+build" suffix,
 * which is ignored for ordering — the same rule the server's ClientVersionGateMiddleware uses).
 */
const SEMVER = /^v?(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?(?:[-+][0-9A-Za-z.+-]*)?$/;

/** [major, minor, patch] or null when the text is not a version. */
export function parseSemver(text: string | null | undefined): [number, number, number] | null {
  if (typeof text !== "string") return null;
  const m = SEMVER.exec(text.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

/** -1 / 0 / 1, or null when either side is not a version. */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i]! !== y[i]!) return x[i]! < y[i]! ? -1 : 1;
  }
  return 0;
}

/** True only when both are valid versions and `version` is strictly older than `than`. */
export function isOlderVersion(version: string | null | undefined, than: string | null | undefined): boolean {
  return compareSemver(version, than) === -1;
}
