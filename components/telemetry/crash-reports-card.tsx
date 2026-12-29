import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Pressable,
  Share,
  StyleSheet,
  Switch,
  View,
} from "react-native";

import { ThemedText } from "@/components/themed-text";
import {
  crashReporter,
  getBuildCrashTelemetryDsn,
  validateGlitchTipDsn,
  type DsnPolicyOptions,
} from "@/lib/telemetry/crash-reporter";
import {
  CRASH_TELEMETRY_TOGGLE_ID,
  useSettingsStore,
} from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

export interface CrashReportsCardProps {
  reporter?: Pick<
    typeof crashReporter,
    "getCrashReports" | "clearCrashReports" | "exportCrashReportsJson"
  > &
    Partial<Pick<typeof crashReporter, "getDsnPolicy" | "getConfiguredDsn">>;
  /** DSN host policy override (tests). Defaults to the reporter's homeserver-based policy. */
  dsnPolicy?: DsnPolicyOptions;
  /** Optional build-time DSN override (tests). Defaults to reporter.getConfiguredDsn / EXPO_PUBLIC_CRASH_TELEMETRY_DSN. */
  configuredDsn?: string;
}

/**
 * Privacy-first crash reporting settings card (FEAT-09 / SEC-69).
 * Off by default. Local scrubbed crash logs can always be exported or cleared manually;
 * enabling the opt-in switch sends scrubbed reports only to the build-configured
 * self-hosted GlitchTip / Sentry HTTPS DSN (never persisted in AsyncStorage).
 */
export function CrashReportsCard({
  reporter = crashReporter,
  dsnPolicy,
  configuredDsn,
}: CrashReportsCardProps) {
  const colors = useColors();
  const enabled = useSettingsStore(
    (state) => state.toggles[CRASH_TELEMETRY_TOGGLE_ID] === true,
  );
  const setToggle = useSettingsStore((state) => state.setToggle);

  const [crashCount, setCrashCount] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void reporter.getCrashReports().then((reports) => {
      if (alive) setCrashCount(reports.length);
    });
    return () => {
      alive = false;
    };
  }, [reporter]);

  const resolvePolicy = (): DsnPolicyOptions | undefined => {
    if (dsnPolicy) return dsnPolicy;
    try {
      return reporter.getDsnPolicy?.();
    } catch {
      return undefined;
    }
  };

  const activeDsn = (
    configuredDsn ??
    reporter.getConfiguredDsn?.() ??
    getBuildCrashTelemetryDsn()
  ).trim();
  const policy = resolvePolicy();
  const dsnCheck =
    activeDsn.length === 0
      ? null
      : policy
        ? validateGlitchTipDsn(activeDsn, policy)
        : validateGlitchTipDsn(activeDsn);
  const dsnRejected = Boolean(dsnCheck && !dsnCheck.ok);

  const handleExport = useCallback(async () => {
    setBusy(true);
    try {
      const json = await reporter.exportCrashReportsJson();
      await Share.share({
        title: "GDOT Chat crash log",
        message: json,
      });
    } catch {
      Alert.alert("Crash log", "Could not export crash log.");
    } finally {
      setBusy(false);
    }
  }, [reporter]);

  const handleClear = useCallback(async () => {
    setBusy(true);
    try {
      await reporter.clearCrashReports();
      setCrashCount(0);
    } finally {
      setBusy(false);
    }
  }, [reporter]);

  const countLabel =
    crashCount === 1 ? "1 saved crash" : `${crashCount} saved crashes`;

  return (
    <View
      testID="settings-crash-reports-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.row}>
        <MaterialIcons name="bug-report" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Crash reporting</ThemedText>
          <ThemedText
            testID="settings-crash-reports-subtitle"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {enabled
              ? "Opt-in enabled. Sends only scrubbed crash reports to the build-configured GlitchTip server — never messages or personal data."
              : "Off by default. Crashes stay local only unless you export them or opt in with a build-configured GlitchTip DSN."}
          </ThemedText>
        </View>
        <Switch
          testID="settings-crash-telemetry-switch"
          accessibilityLabel="Crash reporting"
          value={enabled}
          onValueChange={(next) => setToggle(CRASH_TELEMETRY_TOGGLE_ID, next)}
          trackColor={{ false: colors.surfaceBorder, true: colors.tint }}
          thumbColor={colors.onTint}
        />
      </View>

      {enabled && (
        <View style={styles.dsnBox}>
          <ThemedText
            testID="settings-crash-dsn-status"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.dsnLabel}
          >
            {activeDsn.length === 0
              ? "Collector endpoint: not configured in this build (reports stay local)."
              : dsnCheck?.ok
                ? `Collector endpoint configured (@${dsnCheck.dsn.host}).`
                : "Collector endpoint rejected by security policy."}
          </ThemedText>
          {dsnRejected && dsnCheck && !dsnCheck.ok && (
            <ThemedText
              testID="settings-crash-dsn-saved-rejected"
              accessibilityRole="alert"
              lightColor={colors.error}
              darkColor={colors.error}
              style={styles.dsnError}
            >
              {"Configured DSN is not allowed, crash reports will not be uploaded. " +
                dsnCheck.message}
            </ThemedText>
          )}
          <ThemedText
            testID="settings-crash-dsn-hint"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.dsnHint}
          >
            The collector DSN is supplied at build time via EXPO_PUBLIC_CRASH_TELEMETRY_DSN and is never saved to unencrypted device storage.
          </ThemedText>
        </View>
      )}

      <View
        testID="settings-crash-footer"
        style={[
          styles.footer,
          { borderTopColor: colors.surfaceBorder },
        ]}
      >
        <ThemedText
          testID="settings-crash-count"
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
          style={styles.countText}
        >
          {countLabel}
        </ThemedText>
        <View style={styles.actions}>
          <Pressable
            testID="settings-crash-export-btn"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleExport()}
            style={[
              styles.actionBtn,
              {
                backgroundColor: colors.surface,
                borderColor: colors.surfaceBorder,
              },
            ]}
          >
            <ThemedText type="defaultSemiBold" style={styles.actionText}>
              Export crash log
            </ThemedText>
          </Pressable>
          <Pressable
            testID="settings-crash-clear-btn"
            accessibilityRole="button"
            disabled={busy || crashCount === 0}
            onPress={() => void handleClear()}
            style={[
              styles.actionBtn,
              {
                backgroundColor: colors.surface,
                borderColor: colors.surfaceBorder,
                opacity: crashCount === 0 ? 0.5 : 1,
              },
            ]}
          >
            <ThemedText
              type="defaultSemiBold"
              style={[styles.actionText, { color: colors.error }]}
            >
              Clear
            </ThemedText>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  dsnBox: {
    gap: 6,
  },
  dsnLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  dsnError: {
    fontSize: 12,
    lineHeight: 16,
  },
  dsnHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  footer: {
    flexWrap: "wrap",
    maxWidth: "100%",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  countText: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 13,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    gap: 8,
  },
  actionBtn: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  actionText: {
    fontSize: 13,
  },
});
