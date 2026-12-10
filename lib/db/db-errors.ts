/** Thrown when the DB is closing or closed for app lock. Callers should cancel quietly. */
export class DbLockedError extends Error {
  readonly code = "DB_LOCKED" as const;

  constructor(message = "DB_LOCKED") {
    super(message);
    this.name = "DbLockedError";
  }
}

export function isDbLockedError(error: unknown): boolean {
  if (error instanceof DbLockedError) return true;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "DB_LOCKED"
  ) {
    return true;
  }
  return false;
}

/**
 * True for lock/close races that sync, replenish, media, and retries should swallow.
 * Includes legacy expo-sqlite messages from closes that raced before the gate.
 */
export function isQuietDbCancel(error: unknown): boolean {
  if (isDbLockedError(error)) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg === "DB not open" ||
    /access to closed resource/i.test(msg) ||
    /nativestatement\.finalizeasync/i.test(msg) ||
    /nativedatabase\.closeasync/i.test(msg)
  );
}

/**
 * GC-16: the native SQLite handle behind our JS wrapper is gone (expo-sqlite shares one
 * NativeDatabase per path; a garbage-collected duplicate wrapper closes it under us). Every later
 * call then fails with "Call to function 'NativeDatabase.prepareAsync' has been rejected. → Caused
 * by: java.lang.NullPointerException". Retrying on that handle can never succeed.
 */
export function isDeadNativeHandleError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  if (/NullPointerException/i.test(msg)) return true;
  return /Native(Database|Statement)\.\w+.*has been rejected/is.test(msg) && /access to closed resource/i.test(msg);
}

/** Message of the {@link DbLockedError} raised when the native handle died (see isDeadNativeHandleError). */
export const DB_HANDLE_DEAD = "DB_HANDLE_DEAD";

/**
 * deleteDatabase could not release the native SQLite handle (still "currently open" after the
 * bounded force-release). Not a quiet cancel: registration / sign-out show it. A full app restart
 * frees the handle.
 */
export class NativeDatabaseStillOpenError extends Error {
  readonly code = "DB_STILL_OPEN" as const;

  constructor(
    readonly attempts: number,
    readonly detail?: unknown,
  ) {
    super(
      `The encrypted database is still held open by the system after ${attempts} attempts. Close Gdot Chat completely and open it again, then retry.`,
    );
    this.name = "NativeDatabaseStillOpenError";
  }
}
