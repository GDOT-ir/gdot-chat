/**
 * Test double for expo-sqlite's Android native layer, modelling the parts that matter for handle
 * lifecycle bugs (SQLiteModule.kt): ONE reference-counted native object per database path
 * (`openDatabaseAsync` on a cached path adds a reference and returns the same object),
 * `closeAsync` releases ONE reference and drops the cache entry at zero, `deleteDatabaseAsync`
 * throws "currently open" while an entry is cached, and a garbage-collected JS wrapper closes the
 * binding (every later call on that native object NPEs) WITHOUT releasing its reference.
 *
 * One shared instance on globalThis (module registries may be reset between imports).
 * Framework-neutral (no vitest/jest imports): vitest and jest mock "expo-sqlite" with `fake.module`.
 * `fake.reset()` before every test; every test builds its own wrappers.
 */
export type FakeNative = {
  id: number;
  refCount: number;
  isClosed: boolean;
  /** The JNI binding was closed (GC'd wrapper): calls NPE, the cache entry stays. */
  bindingDead: boolean;
};

const rejected = (fn: string, cause: string) => new Error(`Call to function '${fn}' has been rejected.\n→ Caused by: ${cause}`);

export class FakeWrapper {
  closeCalls = 0;
  constructor(
    readonly native: FakeNative,
    private readonly fake: FakeExpoSqlite,
  ) {}

  private use(fn: string): void {
    if (this.native.isClosed) throw rejected(`NativeDatabase.${fn}`, "Access to closed resource");
    if (this.native.bindingDead) throw rejected(`NativeDatabase.${fn}`, "java.lang.NullPointerException");
  }

  async execAsync(sql: string): Promise<void> {
    this.use("execAsync");
    this.fake.sqlLog.push(sql);
  }

  async getFirstAsync(sql: string): Promise<unknown> {
    this.use("prepareAsync");
    this.fake.sqlLog.push(sql);
    this.fake.failSql?.(sql);
    return sql === "PRAGMA secure_delete" ? { secure_delete: 1 } : { c: 1 };
  }

  async getAllAsync(sql: string): Promise<unknown[]> {
    this.use("prepareAsync");
    this.fake.sqlLog.push(sql);
    this.fake.failSql?.(sql);
    return [];
  }

  async runAsync(sql: string): Promise<{ changes: number; lastInsertRowId: number }> {
    this.use("prepareAsync");
    this.fake.sqlLog.push(sql);
    this.fake.failSql?.(sql);
    return { changes: 1, lastInsertRowId: 1 };
  }

  async closeAsync(): Promise<void> {
    this.closeCalls += 1;
    this.fake.closeCalls += 1;
    const queued = this.fake.closeFailures.shift();
    if (queued) throw queued;
    // maybeThrowForClosedDatabase
    if (this.native.isClosed) throw rejected("NativeDatabase.closeAsync", "Access to closed resource");
    // removeCachedDatabase: release one reference; the entry goes at zero (before the close itself)
    const idx = this.fake.cache.indexOf(this.native);
    if (idx < 0) return;
    this.native.refCount -= 1;
    if (this.native.refCount > 0) return;
    this.fake.cache.splice(idx, 1);
    // closeDatabase → sqlite3_close on a dead binding fails AFTER the entry was removed
    if (this.native.bindingDead) throw rejected("NativeDatabase.closeAsync", "java.lang.NullPointerException");
    this.native.isClosed = true;
  }
}

export class FakeExpoSqlite {
  cache: FakeNative[] = [];
  wrappers: FakeWrapper[] = [];
  sqlLog: string[] = [];
  openCalls = 0;
  deleteCalls = 0;
  closeCalls = 0;
  fileExists = true;
  /** Next closeAsync calls reject with these (any wrapper), in order. */
  closeFailures: Error[] = [];
  /** Hold every openDatabaseAsync until this resolves. */
  openGate: Promise<void> | null = null;
  /** Next deleteDatabaseAsync rejects with this (once). */
  deleteError: Error | null = null;
  /** Names passed to openDatabaseAsync / deleteDatabaseAsync (only the app's DB may appear). */
  openNames: string[] = [];
  deleteNames: string[] = [];
  /** Called with each statement; throw to fail it. */
  failSql: ((sql: string) => void) | null = null;
  private nextId = 1;

  reset(): void {
    this.cache = [];
    this.wrappers = [];
    this.sqlLog = [];
    this.openCalls = 0;
    this.deleteCalls = 0;
    this.closeCalls = 0;
    this.fileExists = true;
    this.closeFailures = [];
    this.openGate = null;
    this.failSql = null;
    this.deleteError = null;
    this.openNames = [];
    this.deleteNames = [];
    this.nextId = 1;
  }

  /** The `expo-sqlite` module surface the app uses. */
  readonly module = {
    openDatabaseAsync: async (name: string): Promise<FakeWrapper> => {
      this.openCalls += 1;
      this.openNames.push(name);
      this.fileExists = true; // ensureDatabasePathExistsAsync creates the file
      if (this.openGate) await this.openGate;
      let native = this.cache[0];
      if (native) native.refCount += 1;
      else {
        native = { id: this.nextId++, refCount: 1, isClosed: false, bindingDead: false };
        this.cache.push(native);
      }
      const w = new FakeWrapper(native, this);
      this.wrappers.push(w);
      return w;
    },
    deleteDatabaseAsync: async (name: string): Promise<void> => {
      this.deleteCalls += 1;
      this.deleteNames.push(name);
      if (this.deleteError) {
        const e = this.deleteError;
        this.deleteError = null;
        throw e;
      }
      if (this.cache.length > 0) {
        throw rejected(
          "ExpoSQLite.deleteDatabaseAsync",
          "Unable to delete database '/data/data/app/files/SQLite/gdot.db' that is currently open. Close it prior to deletion.",
        );
      }
      if (!this.fileExists) throw rejected("ExpoSQLite.deleteDatabaseAsync", "Database 'gdot.db' not found");
      this.fileExists = false;
    },
  };

  /** A JS wrapper was garbage-collected: sharedObjectDidRelease closes the binding, keeps the reference. */
  gc(wrapper: FakeWrapper): void {
    wrapper.native.bindingDead = true;
  }

  /** Total references the native cache holds for the database (0 = nothing cached). */
  get refCount(): number {
    return this.cache.reduce((n, c) => n + c.refCount, 0);
  }

  /** Wrappers whose native object is cached, usable and not closed. */
  get liveCount(): number {
    return this.cache.filter((c) => !c.isClosed && !c.bindingDead).length;
  }
}

/** The shared instance both test runners mock expo-sqlite with. */
export const fakeExpoSqlite: FakeExpoSqlite = ((globalThis as { __fakeExpoSqlite?: FakeExpoSqlite }).__fakeExpoSqlite ??= new FakeExpoSqlite());
