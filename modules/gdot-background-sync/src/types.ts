export type BackgroundSyncStatus = {
  running: boolean;
  connected: boolean;
  reconnectAttempts: number;
};

export interface GdotBackgroundSyncNative {
  /** True on Android, false on iOS/web. */
  isSupported(): boolean;
  /** Start or update the Android dataSync foreground service targeting the active server hub. */
  startService(hubUrl: string, accessToken: string, clientVersion: string): Promise<boolean>;
  /** Stop the foreground service and dismiss the persistent connection notification. */
  stopService(): Promise<boolean>;
  /** Query current foreground service state. */
  getStatus(): BackgroundSyncStatus;
  /** Whether Android / Samsung One UI battery optimization is already disabled for this app. */
  isIgnoringBatteryOptimizations(): boolean;
  /** Open the Android system prompt / settings to exempt GDOT-chat from battery optimizations. */
  requestIgnoreBatteryOptimizations(): Promise<boolean>;
  /** Cancel all connection and message notifications (used on sign-out and duress wipe). */
  cancelAllNotifications(): Promise<boolean>;
}
