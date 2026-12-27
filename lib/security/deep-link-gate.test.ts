/**
 * FEAT-26 + FEAT-28 security regression guard (wired into npm run security:check).
 *
 * Guarantees:
 *  1. Every route file under app/ is classified in ROUTE_CLASSIFICATION (ratchet: new routes fail).
 *  2. Sensitive routes are NEVER external-allowed.
 *  3. app/+native-intent.tsx intercepts incoming links and app/_layout.tsx mounts SafeRouteBridge.
 *  4. Server push dispatchers, client push transport, and native wake notifications add NO
 *     conversation/group/sender/message IDs or route tokens to push payloads or generic alerts.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ROUTE_CLASSIFICATION } from "@/lib/navigation/route-classification";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function listAppRoutes(dir: string, relPrefix = ""): string[] {
  const routes: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      routes.push(...listAppRoutes(full, rel));
      continue;
    }
    if (!entry.name.endsWith(".tsx")) continue;
    if (entry.name === "_layout.tsx" || entry.name === "+native-intent.tsx") continue;
    routes.push(rel.replace(/\.tsx$/, ""));
  }
  return routes.sort();
}

const MUST_NOT_BE_EXTERNAL = [
  "devices",
  "device-policy",
  "link-approve",
  "backup",
  "backup-create",
  "backup-restore",
  "duress-pin",
  "change-pin",
  "enable-biometrics",
  "server-add",
  "server-detail",
  "servers",
  "lock",
  "history-transfer",
  "setup-again",
  "(auth)/enter-recovery-code",
  "group-membership-confirm",
  "safety-number",
  "ChatRoom",
  "GroupRoom",
  "message-requests",
  "add-contact",
] as const;

const FORBIDDEN_PUSH_FIELDS = [
  /conversationId/i,
  /groupId/i,
  /chatId/i,
  /senderId/i,
  /messageId/i,
  /gdot_notification_token/i,
  /routeToken/i,
] as const;

describe("Deep-link gate & push privacy guard (FEAT-26 / FEAT-28)", () => {
  it("classifies every route file in app/ with no unclassified or stale entries", () => {
    const discovered = listAppRoutes(path.join(REPO_ROOT, "app"));
    const classified = Object.keys(ROUTE_CLASSIFICATION).sort();

    const unclassified = discovered.filter((r) => !classified.includes(r));
    const stale = classified.filter((r) => !discovered.includes(r));

    expect(unclassified, "Unclassified routes in app/").toEqual([]);
    expect(stale, "Stale entries in ROUTE_CLASSIFICATION").toEqual([]);
  });

  it("never marks sensitive or notification-only routes as external-allowed", () => {
    for (const route of MUST_NOT_BE_EXTERNAL) {
      const entry = (ROUTE_CLASSIFICATION as Record<string, { access: string }>)[route];
      expect(entry, `Missing classification for ${route}`).toBeDefined();
      expect(entry!.access, `${route} must not be external-allowed`).not.toBe("external-allowed");
    }
  });

  it("wires +native-intent.tsx and SafeRouteBridge at the app root", () => {
    const nativeIntent = readFileSync(path.join(REPO_ROOT, "app/+native-intent.tsx"), "utf8");
    expect(nativeIntent).toContain("redirectSystemPath");
    expect(nativeIntent).toContain("resolveExternalDeepLink");

    const layout = readFileSync(path.join(REPO_ROOT, "app/_layout.tsx"), "utf8");
    expect(layout).toContain("SafeRouteBridge");
  });

  it("keeps server push payloads and native wake alerts strictly wake-only and metadata-free", () => {
    const filesToCheck = [
      "server/GdotChat.Infrastructure/Push/FcmPushDispatcher.cs",
      "server/GdotChat.Infrastructure/Push/ApnsPushDispatcher.cs",
      "server/GdotChat.Infrastructure/Notifications/SignalRMessageNotifier.cs",
      "lib/push/push-transport.ts",
    ];
    for (const rel of filesToCheck) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      for (const pattern of FORBIDDEN_PUSH_FIELDS) {
        expect(src, `${rel} must not contain ${pattern}`).not.toMatch(pattern);
      }
    }

    const policy = readFileSync(
      path.join(
        REPO_ROOT,
        "modules/gdot-background-sync/android/src/main/java/expo/modules/gdotbackgroundsync/NotificationPolicy.kt",
      ),
      "utf8",
    );
    expect(policy).toContain('LOCKED_MESSAGE_BODY = "New encrypted message"');

    const bgModule = readFileSync(
      path.join(
        REPO_ROOT,
        "modules/gdot-background-sync/android/src/main/java/expo/modules/gdotbackgroundsync/GdotBackgroundSyncModule.kt",
      ),
      "utf8",
    );
    expect(bgModule).toContain("PendingIntent.FLAG_IMMUTABLE");

    const bgService = readFileSync(
      path.join(
        REPO_ROOT,
        "modules/gdot-background-sync/android/src/main/java/expo/modules/gdotbackgroundsync/GdotBackgroundSyncService.kt",
      ),
      "utf8",
    );
    expect(bgService).toContain("PendingIntent.FLAG_IMMUTABLE");
    expect(bgService).not.toContain("EXTRA_NOTIFICATION_TOKEN");
  });
});
