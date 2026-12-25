export const DB_NAME = "gdot.db";
export const SECURE_STORE_KEK_KEY = "gdot.db.kek";
/** biometric | pin — chosen once at first KEK creation. */
export const SECURE_STORE_KEK_MODE_KEY = "gdot.db.kek.mode";
/**
 * Non-auth marker that a biometric KEK exists. Presence checks must use this
 * (or the mode key) — never decrypt {@link SECURE_STORE_KEK_KEY} just to probe.
 */
export const SECURE_STORE_KEK_PRESENT_KEY = "gdot.db.kek.present";
/** Retired pre-round-2 PIN-only blob key (P2-20: never unlocked; only deleted on write/wipe). */
export const SECURE_STORE_PIN_WRAPPED_KEK_KEY = "gdot.db.kek.pin";
export const MIGRATIONS_TABLE = "schema_migrations";
export const SECURE_STORE_PIN_LOCKOUT_KEY = "gdot.db.pin.lockout";
/**
 * Phase 2 round 2: JSON LocalKeyEnvelope — the DB key wrapped by HKDF(H ‖ Argon2id(PIN)), H held
 * by this phone's hardware key. Replaces SECURE_STORE_PIN_WRAPPED_KEK_KEY (P2-20: legacy fallback removed).
 */
export const SECURE_STORE_LOCAL_KEY_ENVELOPE_KEY = "gdot.db.key.env";
/** Non-auth marker of the fingerprint copy's format: "p1" = it holds P (never the DB key). */
export const SECURE_STORE_KEK_BIO_FORMAT_KEY = "gdot.db.kek.bio.fmt";
/** Phase 2 round 3: wipe after this many wrong PINs ("5" | "10" | "20"; default 10, D4). */
export const SECURE_STORE_PIN_ATTEMPT_LIMIT_KEY = "gdot.db.pin.limit";

/** Phase 2 round 4: duress PIN verifier (always present once a PIN is set; random when unused). */
export const SECURE_STORE_DURESS_KEY = "gdot.db.duress";

/** Phase 2 round 5: auto-lock / privacy-screen settings (not secret; reset by every wipe). */
export const SECURE_STORE_LOCK_PREFS_KEY = "gdot.lock.prefs";

/** SEC-34: one-time migration marker recording that non-auth kek SecureStore keys use *_THIS_DEVICE_ONLY. */
export const SECURE_STORE_KEK_ACCESSIBILITY_MIGRATED_KEY = "gdot.db.kek.acc.v1";

/** SEC-44: one-time migration marker recording that auth identifier SecureStore keys use *_THIS_DEVICE_ONLY. */
export const SECURE_STORE_AUTH_ACCESSIBILITY_MIGRATED_KEY = "gdot.auth.acc.v1";

/** SEC-44: one-time migration marker recording that lock prefs SecureStore key uses *_THIS_DEVICE_ONLY. */
export const SECURE_STORE_LOCK_PREFS_ACCESSIBILITY_MIGRATED_KEY = "gdot.lock.prefs.acc.v1";
