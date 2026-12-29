# Kept for expo-sqlite reflection bridge (D-03 / SEC-09 Phase 2 native DB-key vault).
-keep class expo.modules.gdothardwarekeys.GdotNativeKeyVaultBridge {
    public static byte[] deriveProfileDbKey(java.lang.String, java.lang.String);
}

# JNI entry point bound by name from libgdot_argon2id.so.
-keep class expo.modules.gdothardwarekeys.CArgon2id {
    native <methods>;
}
