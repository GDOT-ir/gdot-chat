/** One pinned host: TLS to host:port must present a chain matching one of `pins`. */
export type NativePinEntry = {
  host: string;
  port: number;
  /** base64 SHA-256 of DER SubjectPublicKeyInfo. Empty = refuse every connection to this host. */
  pins: string[];
  /** anchor: a CA certificate of the chain must match; leaf: the server certificate must match. */
  mode: "anchor" | "leaf";
};

export type NativePinFailure = {
  host: string;
  port: number;
  reason: "pin_mismatch" | "chain_invalid" | "no_pins" | "hostname";
  /** Pins (base64) of the certificates the server actually presented, leaf first. */
  chainPins: string[];
  /** ms since epoch. */
  at: number;
};

export type NativeProbeCert = { pin: string; subject: string; issuer: string; isCa: boolean; notAfter: number };
export type NativeProbeResult = { chain: NativeProbeCert[] };

export type GdotTlsPinningNative = {
  /** Replace the whole pin table (JSON NativePinEntry[]). Synchronous: applied before the call returns. */
  setPins(json: string): void;
  clearPins(): void;
  /** Number of pinned hosts (diagnostics). */
  pinnedHostCount(): number;
  /** The newest failure for this host (JSON NativePinFailure) or null. */
  lastFailure(host: string): string | null;
  /**
   * TLS handshake WITHOUT trusting the server, only to read its certificate chain (JSON
   * NativeProbeResult) for the one-time "confirm this server's fingerprint" step. No request is sent.
   */
  probe(host: string, port: number): Promise<string>;
  /**
   * Restart the JS runtime (profile switch).
   * Android exits and relaunches the app (void); iOS triggers RCTTriggerReloadCommandListeners (boolean).
   */
  restartApp(): boolean | void;
  /** "verified" on Android (JVM tests + device), "unverified" on iOS until tested on an iPhone. */
  platformStatus(): string;
};
