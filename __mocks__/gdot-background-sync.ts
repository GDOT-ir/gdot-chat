import type { GdotBackgroundSyncNative } from "../modules/gdot-background-sync/src/types";

let running = false;

const mock: GdotBackgroundSyncNative = {
  isSupported: () => true,
  startService: async () => {
    running = true;
    return true;
  },
  stopService: async () => {
    running = false;
    return true;
  },
  getStatus: () => ({ running, connected: running, reconnectAttempts: 0 }),
  isIgnoringBatteryOptimizations: () => false,
  requestIgnoreBatteryOptimizations: async () => true,
  cancelAllNotifications: async () => true,
};

export default mock;
