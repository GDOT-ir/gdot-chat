/**
 * Plain-language UI: turns an error into a friendly message for the user.
 * Raw details go to the log only, after the crash-report scrubber removes secrets
 * and personal data. Known messages the app wrote for users are kept (with plain
 * rewrites for jargon); anything that looks internal gets the caller's fallback.
 */
import { devWarn } from "@/lib/ui/logger";
import { scrubCrashText } from "@/lib/telemetry/crash-scrubber";

import { t } from "@/lib/i18n";
/** Messages that are security warnings. Decision: their text stays exactly as it is. */
const SECURITY_WARNING_PATTERNS: RegExp[] = [
  /identity changed/i,
  /safety number/i,
  /security warning/i,
  /certificate/i,
  /fingerprint/i,
  /intercept/i,
  /different server/i,
  /key transparency/i,
  /transparency log/i,
  /witness/i,
  /device list/i,
  /secure hardware/i,
  /hardware/i,
];

/** Plain rewrites for known user-facing messages that contain jargon. */
const REWRITES: [RegExp, string | ((m: RegExpMatchArray) => string)][] = [
  [/^Session expired\. Please sign in again\.$/, t("friendlyErrors.sessionExpired")],
  [/^Native key-vault SQLCipher bridge is unavailable in this build$/, t("friendlyErrors.noSecurityComponent")],
  [/^Native key-vault bridge is unavailable in this build$/, t("friendlyErrors.noSecurityComponent")],
  [/^Corrupt PIN-wrapped KEK$/, t("friendlyErrors.lockDataDamaged")],
  [/^Enter a federated handle in the form username@server-domain\.$/, t("federation.handleHint")],
  [/^Remote Key Transparency witness quorum verification failed\.$/, t("federation.remoteQuorumFailed")],
  [/^Federated attachment download failed( \(HTTP.*)?$/, t("federation.downloadFailed")],
  [/^Downloaded APK SHA-256 verification failed\.$/, t("updates.securityCheckFailed")],
  [/^Self-hosted APK updates are only supported on Android\.$/, t("updates.androidOnly")],
  [/^APK download failed\.$/, t("updates.downloadFailed")],
  [/^This phone has no account identity\.$/, t("history.errNoIdentity")],
  [/^The sending device's signature does not verify\.$/, t("history.errSenderSignature")],
  [/^The end-of-history signature does not verify\.$/, t("history.errEndSignature")],
  [/^The other phone's signature does not verify\. Nothing was sent\.$/, t("history.errSignatureSent")],
  [/^That is already your policy\.$/, t("devicePolicy.alreadySetting")],
  [/^Making your account less strict needs your recovery code\.$/, t("devicePolicy.easierNeedsCode")],
  [/^This device can't verify contacts yet\. It gets its signing key once it's fully active\.$/, t("friendlyErrors.verifyWhenActive")],
  [/^A pin is 32 bytes: .*$/, t("serverErrors.badCode")],
  [/^Scan the server's code, enter its pin, or confirm its fingerprint first\.$/, t("serverErrors.scanFirst")],
  [/^This code has no pin\.$/, t("serverDetail.noSecurityCode")],
  [/^Peer delivery key rejected \(401\); waiting for valid key\.$/, t("friendlyErrors.waitingInviteCode")],
  [/^Peer device does not advertise sealed sender support\.$/, t("friendlyErrors.cantHideSender")],
  [/^Sealed send failed\.$/, t("friendlyErrors.sendSecurelyFailed")],
  [/^Do not use your app PIN\. Pick a different passphrase\.$/, t("backupPassword.notPin")],
  [/^The two passphrases are not the same\.$/, t("backupCreate.notSame")],
  [/^This passphrase is too weak\.$/, "This password is too weak."],
  [/^This passphrase is only fair\.$/, "This password is only fair."],
  [/^Too many wrong passphrases\. Try again later\.$/, "Too many wrong passwords. Try again later."],
  [/^The passphrase is not correct\.$/, "The password is not correct."],
  [/^The passphrase is not correct\. Wait a moment before trying again\.$/, "The password is not correct. Wait a moment before trying again."],
  [/^Fair\. A longer passphrase \(for example 5 or 6 random words\) is safer\.$/, t("backupPassword.fair")],
  [/^Your device signing keys are unavailable\. Unlock your account and try again\.$/, t("friendlyErrors.signingKeysUnavailable")],
  [/^Encrypted database key is missing\. Sign out and register again on this device\.$/, t("authErrors.kekMissing")],
];

/** Signs of an internal/developer error that should never be shown as-is. */
const INTERNAL_PATTERNS: RegExp[] = [
  /\b(nonce|KEK|USK|MIK|DSK|SQLCipher|Argon2|scrypt|libsignal|DSN|AEAD|ciphertext|prekey|pre-key|protobuf|sqlite|database is locked)\b/i,
  /\bHTTP\b|\bstatus \d{3}\b|\(\d{3}\)/,
  /must be \d+ bytes|bytes long|out of range|invalid (base64|length|format|state|argument)/i,
  /^(bad|invalid|missing|unknown|unexpected|failed|error|cannot|can't)\b.*\b(key|signature|header|payload|envelope|frame|chunk|version|state|handle|bridge|module|native)\b/i,
  /\b(undefined|null|NaN)\b/,
  /\b[a-z]+[A-Z][A-Za-z]*\b/, // camelCase identifiers
  /[_$][a-z]+|\b[a-z]+_[a-z]+\b/, // snake_case identifiers
  /\bat \S+ \(.*:\d+:\d+\)/, // stack frame
  /^\s*$/,
  /^[a-z]/, // developer messages usually start lowercase
  /[{}\[\]<>]|=>/,
];

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message ?? "";
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "";
}

/** Log the raw error for developers, with secrets and personal data scrubbed. */
export function logUiError(context: string, error: unknown): void {
  try {
    const name = error instanceof Error ? error.name : typeof error;
    const raw = rawMessage(error) || (error == null ? "" : String(error));
    devWarn("[ui-error] " + context + ": " + scrubCrashText(name + ": " + raw));
  } catch {
    // Logging must never break the screen.
  }
}

export function isSecurityWarningMessage(message: string): boolean {
  return SECURITY_WARNING_PATTERNS.some((re) => re.test(message));
}

/**
 * Friendly message for an error shown to the user.
 * @param fallback plain sentence used when the error is internal or empty.
 */
export function friendlyErrorMessage(error: unknown, fallback: string, context = "app"): string {
  logUiError(context, error);
  const raw = rawMessage(error).trim();
  if (!raw) return fallback;
  if (isSecurityWarningMessage(raw)) return raw;
  for (const [re, to] of REWRITES) {
    const m = raw.match(re);
    if (m) return typeof to === "string" ? to : to(m);
  }
  if (INTERNAL_PATTERNS.some((re) => re.test(raw))) return fallback;
  return raw;
}
