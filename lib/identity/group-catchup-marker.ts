/**
 * Persisted "group catch-up done" marker per linked device (step 8 group parity): a device that
 * becomes ACTIVE shares its group sender keys / asks for the members' keys exactly once, even when
 * the app was closed at activation time. Keyed by device id (a re-linked phone gets a new id),
 * value carries no secret.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

import { activeNames } from "@/lib/servers/active-profile";

export const GROUPS_CAUGHT_UP_PREFIX = activeNames().asyncPrefix("gdot.link.groupsCaughtUp.");

type KeyValue = { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void> };

export function groupCatchUpMarker(storage: KeyValue = AsyncStorage) {
  return {
    has: async (deviceId: string) => (await storage.getItem(GROUPS_CAUGHT_UP_PREFIX + deviceId.toLowerCase())) === "1",
    mark: async (deviceId: string) => {
      await storage.setItem(GROUPS_CAUGHT_UP_PREFIX + deviceId.toLowerCase(), "1");
    },
  };
}
