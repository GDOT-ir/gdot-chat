/**
 * FEAT-28: Root deep-link interceptor for Expo Router.
 *
 * Runs before Expo Router maps an incoming gdotchat:// URL to a screen, so sensitive routes
 * (devices, device-policy, link-approve, backup-restore, duress-pin, server-add, servers,
 * server-detail, lock, history-transfer, setup-again, ChatRoom, GroupRoom, etc.) can never be
 * opened directly or receive attacker-supplied parameters.
 */
import { resolveExternalDeepLink, safeRouteGate } from "@/lib/navigation/safe-route-gate";
import { appLockStore } from "@/lib/session/app-lock-store";

export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string {
  const result = resolveExternalDeepLink(path);

  if (!result.allowed) {
    return appLockStore.isUnlocked && !initial ? result.pathString : "/";
  }

  if (result.requiresConfirmation || !appLockStore.isUnlocked || initial) {
    safeRouteGate.enqueueDeepLink(result.pathString);
    return initial ? "/" : appLockStore.isUnlocked ? "/(tabs)/chats" : "/lock";
  }

  return result.pathString;
}
