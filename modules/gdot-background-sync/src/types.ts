export type BackgroundSyncStatus = {
  running: boolean;
  connected: boolean;
  reconnectAttempts: number;
};

export type ExpiryReapResult = {
  shreddedBuckets: number;
  deletedFiles: number;
  clearedNotifications: boolean;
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
  /** P2-02: Register the PII-free expiry reaper manifest path for background key-shredding and file reaping. */
  configureExpiryReaper?(manifestPath: string): Promise<boolean>;
  /** P2-02: Run the native expiry reaper immediately on demand. */
  runExpiryReaperNow?(): Promise<ExpiryReapResult>;
  /** P2-13 / FEAT-26: Post a privacy-safe local OS notification with optional opaque single-use route token. */
  showLocalNotification?(title: string, body: string, token?: string | null): Promise<boolean>;
  /** FEAT-26 follow-up: Post/update a coalesced local notification keyed by an opaque non-PII alias tag. */
  showCoalescedLocalNotification?(
    title: string,
    body: string,
    tag: string,
    token?: string | null,
    replaceGenericPending?: boolean,
  ): Promise<boolean>;
  /** FEAT-26 follow-up: Cancel a coalesced local notification for the given opaque alias tag. */
  cancelLocalNotification?(tag: string): Promise<boolean>;
  /** FEAT-26 follow-up: Cancel the generic pre-decrypt wake notification (if currently shown). */
  cancelGenericPendingNotification?(): Promise<boolean>;
  /** FEAT-26: Read and clear a pending opaque notification route token from cold-start launch. */
  getLaunchNotificationToken?(): string | null;
  /** FEAT-26: Subscribe to warm notification taps carrying only an opaque route token. */
  addListener?(
    eventName: "onNotificationTap",
    listener: (event: { token: string }) => void,
  ): { remove(): void };
}
