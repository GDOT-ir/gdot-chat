export type SqlParams = (string | number | null | boolean | Uint8Array)[];

export interface RunResult {
  changes: number;
  lastInsertRowId: number;
}

export interface IDatabase {
  open(passphrase: string | Uint8Array): Promise<void>;
  /** D-03 / SEC-09 Phase 2: open using an opaque native key-vault handle (K never touches Hermes). */
  openWithNativeVault?(vaultHandle: string): Promise<void>;
  close(): Promise<void>;
  isOpen(): boolean;
  /** Remove the on-disk DB file (no-op if missing). Caller must close first or this closes. */
  deleteDatabase(): Promise<void>;
  run(sql: string, params?: SqlParams): Promise<RunResult>;
  getFirst<T>(sql: string, params?: SqlParams): Promise<T | null>;
  getAll<T>(sql: string, params?: SqlParams): Promise<T[]>;
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * GC-16: called once when the native handle died under an open DB (it is dropped and every later
   * call fails with DbLockedError until the next open). Returns the unsubscribe function.
   */
  onDeadHandle?(listener: (error: unknown) => void): () => void;
}
