/**
 * FEAT-26: Helper for posting privacy-preserving local OS notifications from JS after decrypt.
 *
 * If the encrypted DB is open and the app is unlocked, mints a random 128-bit single-use token,
 * stores the route inside SQLCipher, and passes ONLY the token to the native notification API.
 * If the DB is locked/unavailable or token creation fails, posts the generic notification with NO
 * token so tapping it safely opens the chat list.
 */
import type {
  INotificationRouteStore,
  NotificationRouteTarget,
} from "@/lib/db/notification-route-store";

export type LocalNotificationNative = {
  showLocalNotification?: (
    title: string,
    body: string,
    token?: string | null,
  ) => Promise<boolean>;
} | null;

export type PostRoutedLocalNotificationParams = {
  title: string;
  body: string;
  route?: NotificationRouteTarget;
  isDbOpen: () => boolean;
  isUnlocked: () => boolean;
  routeStore: Pick<INotificationRouteStore, "create">;
  native: LocalNotificationNative;
};

export async function postRoutedLocalNotification(
  params: PostRoutedLocalNotificationParams,
): Promise<{ shown: boolean; tokenized: boolean }> {
  const show = params.native?.showLocalNotification;
  if (!show) return { shown: false, tokenized: false };

  let token: string | null = null;
  if (params.route && params.isUnlocked() && params.isDbOpen()) {
    try {
      token = await params.routeStore.create(params.route);
    } catch {
      // Never leak metadata or drop the alert when the DB cannot store a route token.
      token = null;
    }
  }

  const shown = await show(params.title, params.body, token).catch(() => false);
  return { shown: Boolean(shown), tokenized: token !== null };
}
