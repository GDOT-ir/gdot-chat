/**
 * Step 11 username whitelist — mirror of server UsernameRules.cs. After trim + lower-case:
 * 3–32 characters of a–z, 0–9 and underscore, starting with a letter (no look-alike Unicode).
 */
export const MIN_USERNAME_LENGTH = 3;
export const MAX_USERNAME_LENGTH = 32;
const PATTERN = /^[a-z][a-z0-9_]{2,31}$/;

export const USERNAME_RULE_MESSAGE =
  "Usernames are 3–32 characters: English letters a–z, digits and underscore, starting with a letter.";

export function normalizeUsername(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

export function isValidUsername(normalized: string): boolean {
  return PATTERN.test(normalized);
}
