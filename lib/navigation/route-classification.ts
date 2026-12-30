/**
 * FEAT-28 + FEAT-26: Single source of truth classifying every Expo Router screen under app/.
 *
 * Enforced by lib/security/deep-link-gate.test.ts (wired into npm run security:check):
 * every route file in app/ must appear here. Adding a new route without classifying it fails CI.
 */

export type RouteAccess = "external-allowed" | "notification-only" | "internal-only";

export type RouteClassificationEntry = {
  access: RouteAccess;
  /** True if an external link to this route requires an in-app confirmation modal after unlock. */
  requiresConfirmation?: boolean;
  reason: string;
};

export const SAFE_FALLBACK_PATH = "/(tabs)/chats" as const;

export const ALLOWED_ABOUT_DOCS = ["privacy", "terms", "licenses"] as const;
export type AllowedAboutDoc = (typeof ALLOWED_ABOUT_DOCS)[number];

/**
 * Keys are route paths relative to app/ without file extension (excluding _layout.tsx and
 * +native-intent.tsx).
 */
export const ROUTE_CLASSIFICATION = Object.freeze({
  index: {
    access: "external-allowed",
    reason: "Entry redirect; sends signed-out users to login and signed-in users to lock.",
  },
  "(tabs)/chats": {
    access: "external-allowed",
    reason: "Primary chat list landing screen (accepts no parameters).",
  },
  about: {
    access: "external-allowed",
    reason: "Read-only About & Legal screen; only ?doc=privacy|terms|licenses is accepted.",
  },

  // Notification-only targets (reachable via single-use opaque SQLCipher token ONLY, never deep links).
  ChatRoom: {
    access: "notification-only",
    reason: "1:1 chat room; IDs must come from encrypted notification token (never spoofable query params).",
  },
  GroupRoom: {
    access: "notification-only",
    reason: "Group chat room; IDs must come from encrypted notification token (never external links).",
  },
  devices: {
    access: "notification-only",
    reason: "Own-device list (e.g. device-removal co-sign notification tap); blocked from external deep links.",
  },
  "link-approve": {
    access: "notification-only",
    reason: "Sensitive device-approval screen; strictly forbidden from external deep links.",
  },
  "message-requests": {
    access: "notification-only",
    reason: "Pending message requests list; reachable via notification token only.",
  },

  // Internal-only routes (never opened by external deep links or notification tokens).
  "(auth)/enter-recovery-code": {
    access: "internal-only",
    reason: "Recovery flow accepts sensitive mode/next parameters; internal navigation only.",
  },
  "(auth)/finish-registration": {
    access: "internal-only",
    reason: "Registration completion flow; internal navigation only.",
  },
  "(auth)/link-device": {
    access: "internal-only",
    reason: "Device-linking enrollment flow; internal navigation only.",
  },
  "(auth)/login": {
    access: "internal-only",
    reason: "Authentication screen; internal routing via auth guard only.",
  },
  "(auth)/recovery-code": {
    access: "internal-only",
    reason: "Recovery phrase display; sensitive internal flow only.",
  },
  "(auth)/register": {
    access: "internal-only",
    reason: "Account registration flow; internal navigation only.",
  },
  "(auth)/set-app-pin": {
    access: "internal-only",
    reason: "App lock PIN setup flow; sensitive internal navigation only.",
  },
  "(tabs)/contacts": {
    access: "internal-only",
    reason: "Contacts tab; reached through in-app navigation.",
  },
  "(tabs)/profile": {
    access: "internal-only",
    reason: "Profile tab; reached through in-app navigation.",
  },
  "(tabs)/settings": {
    access: "internal-only",
    reason: "Settings tab; reached through in-app navigation.",
  },
  "contact-qr": {
    access: "internal-only",
    reason: "Signed contact QR / fragment-only invite screen; incoming links enter via pending-contact-invite after unlock.",
  },
  "add-contact": {
    access: "internal-only",
    reason: "No external invite/QR deep-link format exists today; internal navigation only.",
  },
  backup: {
    access: "internal-only",
    reason: "Backup overview; sensitive internal navigation only.",
  },
  "backup-create": {
    access: "internal-only",
    reason: "Creates encrypted backup; sensitive internal navigation only.",
  },
  "backup-restore": {
    access: "internal-only",
    reason: "Restores backup and reads fresh parameter; sensitive internal navigation only.",
  },
  "blocked-users": {
    access: "internal-only",
    reason: "Blocked sender management; internal navigation only.",
  },
  privacy: {
    access: "internal-only",
    reason: "Privacy and safety settings; internal navigation only.",
  },
  "safety-checkup": {
    access: "internal-only",
    reason: "Safety checkup checklist; internal navigation only.",
  },
  CreateGroup: {
    access: "internal-only",
    reason: "Group creation screen; internal navigation only.",
  },
  "auto-download": {
    access: "internal-only",
    reason: "Auto-download media preference; internal navigation only.",
  },
  "video-quality": {
    access: "internal-only",
    reason: "Video message recording quality preference; internal navigation only.",
  },
  "device-policy": {
    access: "internal-only",
    reason: "Security device-approval policy screen; strictly forbidden from external links.",
  },
  "duress-pin": {
    access: "internal-only",
    reason: "Duress PIN configuration screen; strictly forbidden from external links.",
  },
  "change-pin": {
    access: "internal-only",
    reason: "Changes the app PIN or password; strictly forbidden from external links.",
  },
  "enable-biometrics": {
    access: "internal-only",
    reason: "Optional biometrics step after setup; internal navigation only.",
  },
  "edit-profile": {
    access: "internal-only",
    reason: "Profile editor; internal navigation only.",
  },
  "group-membership-confirm": {
    access: "internal-only",
    reason: "Legacy group membership signing confirmation; internal navigation only.",
  },
  GroupInfo: {
    access: "internal-only",
    reason: "Group info screen; internal navigation only.",
  },
  "history-transfer": {
    access: "internal-only",
    reason: "Reads mode/device parameters for device history transfer; strictly forbidden from external links.",
  },
  lock: {
    access: "internal-only",
    reason: "App lock screen; controlled exclusively by AppLockProvider.",
  },
  "mesh-diagnostics": {
    access: "internal-only",
    reason: "Internal diagnostics screen.",
  },
  language: {
    access: "internal-only",
    reason: "Language and RTL layout preference; internal navigation only.",
  },
  "calendar-digits": {
    access: "internal-only",
    reason: "Calendar and digit display preference; internal navigation only.",
  },
  "profile-themes": {
    access: "internal-only",
    reason: "Theme customization screen; internal navigation only.",
  },
  "safety-number": {
    access: "internal-only",
    reason: "Contact verification screen requiring peerUserId; internal navigation only.",
  },
  "server-add": {
    access: "internal-only",
    reason: "Adds server profile (public route); strictly forbidden from external deep links.",
  },
  "server-detail": {
    access: "internal-only",
    reason: "Server pin/trust controls (public route); strictly forbidden from external deep links.",
  },
  servers: {
    access: "internal-only",
    reason: "Server profile switcher (public route); strictly forbidden from external deep links.",
  },
  "setup-again": {
    access: "internal-only",
    reason: "Account/app re-setup screen; strictly forbidden from external deep links.",
  },
} satisfies Record<string, RouteClassificationEntry>);

export type ClassifiedRouteKey = keyof typeof ROUTE_CLASSIFICATION;

export function getRouteClassification(routeKey: string): RouteClassificationEntry | null {
  const key = routeKey as ClassifiedRouteKey;
  return Object.prototype.hasOwnProperty.call(ROUTE_CLASSIFICATION, key)
    ? ROUTE_CLASSIFICATION[key]
    : null;
}
