/**
 * Plain-language UI: turns an error into a friendly message for the user.
 * Raw details go to the log only, after the crash-report scrubber removes secrets
 * and personal data. Known messages the app wrote for users are kept (with plain
 * rewrites for jargon); anything that looks internal gets the caller's fallback.
 */
import { scrubCrashText } from "@/lib/telemetry/crash-scrubber";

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
  [/^Session expired\. Please sign in again\.$/, "Your sign-in has expired. Please sign in again."],
  [/^Native key-vault SQLCipher bridge is unavailable in this build$/, "This version of the app can't protect your account securely. Install the latest version."],
  [/^Native key-vault bridge is unavailable in this build$/, "This version of the app can't protect your account securely. Install the latest version."],
  [/^Corrupt PIN-wrapped KEK$/, "The saved lock data on this phone is damaged. Sign out and set this phone up again."],
  [/^Enter a federated handle in the form username@server-domain\.$/, "To find someone on another server, type username@server-address."],
  [/^Remote Key Transparency witness quorum verification failed\.$/, "The other server couldn't be confirmed by its independent checkers."],
  [/^Federated attachment download failed( \(HTTP.*)?$/, "Could not download this file from the other server."],
  [/^Downloaded APK SHA-256 verification failed\.$/, "The downloaded update failed its security check and was not installed."],
  [/^Self-hosted APK updates are only supported on Android\.$/, "Updates from your server are only available on Android."],
  [/^APK download failed\.$/, "Could not download the update."],
  [/^This phone has no account identity\.$/, "This phone isn't set up yet."],
  [/^The sending device's signature does not verify\.$/, "The other phone couldn't be confirmed. Nothing was copied."],
  [/^The end-of-history signature does not verify\.$/, "The copied chats couldn't be confirmed. Nothing was kept."],
  [/^The other phone's signature does not verify\. Nothing was sent\.$/, "The other phone couldn't be confirmed. Nothing was sent."],
  [/^That is already your policy\.$/, "That's already your setting."],
  [/^Making your account less strict needs your recovery code\.$/, "Making these rules easier needs your recovery code."],
  [/^This device can't verify contacts yet\. It gets its signing key once it's fully active\.$/, "This device can't verify contacts yet. It can once it's fully active."],
  [/^A pin is 32 bytes: .*$/, "That doesn't look like a server security code. Copy it exactly as the admin gave it."],
  [/^Scan the server's code, enter its pin, or confirm its fingerprint first\.$/, "Scan the server's code, enter its security code, or confirm it first."],
  [/^This code has no pin\.$/, "This code has no server security code."],
  [/^Peer delivery key rejected \(401\); waiting for valid key\.$/, "Waiting for this contact's latest invite code."],
  [/^Peer device does not advertise sealed sender support\.$/, "This contact's app can't hide the sender."],
  [/^Sealed send failed\.$/, "Could not send securely."],
  [/^Do not use your app PIN\. Pick a different passphrase\.$/, "Do not use your app PIN. Pick a different password."],
  [/^The two passphrases are not the same\.$/, "The two passwords are not the same."],
  [/^This passphrase is too weak\.$/, "This password is too weak."],
  [/^This passphrase is only fair\.$/, "This password is only fair."],
  [/^Too many wrong passphrases\. Try again later\.$/, "Too many wrong passwords. Try again later."],
  [/^The passphrase is not correct\.$/, "The password is not correct."],
  [/^The passphrase is not correct\. Wait a moment before trying again\.$/, "The password is not correct. Wait a moment before trying again."],
  [/^Fair\. A longer passphrase \(for example 5 or 6 random words\) is safer\.$/, "Fair. A longer password (for example 5 or 6 random words) is safer."],
  [/^Your device signing keys are unavailable\. Unlock your account and try again\.$/, "Your device's security keys aren't available. Unlock the app and try again."],
  [/^Encrypted database key is missing\. Sign out and register again on this device\.$/, "The key that protects your chats on this phone is missing. Sign out and set this phone up again."],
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
    console.warn("[ui-error] " + context + ": " + scrubCrashText(name + ": " + raw));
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
