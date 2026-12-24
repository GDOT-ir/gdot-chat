import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Pressable,
  Share,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from "react-native";

import { ThemedText } from "@/components/themed-text";
import {
  crashReporter,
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
    Partial<Pick<typeof crashReporter, "getDsnPolicy">>;
  /** DSN host policy override (tests). Defaults to the reporter's homeserver-based policy. */
  dsnPolicy?: DsnPolicyOptions;
}

/**
 * Privacy-first crash reporting settings card (FEAT-09).
 * Off by default. Local scrubbed crash logs can always be exported or cleared manually;
 * enabling the opt-in switch sends scrubbed reports only to the user's configured
 * self-hosted GlitchTip / Sentry HTTPS DSN.
 */
export function CrashReportsCard({
  reporter = crashReporter,
  dsnPolicy,
}: CrashReportsCardProps) {
  const colors = useColors();
  const enabled = useSettingsStore(
    (state) => state.toggles[CRASH_TELEMETRY_TOGGLE_ID] === true,
  );
  const setToggle = useSettingsStore((state) => state.setToggle);
  const savedDsn = useSettingsStore((state) => state.crashTelemetryDsn);
  const setCrashTelemetryDsn = useSettingsStore(
    (state) => state.setCrashTelemetryDsn,
  );

  const [dsnInput, setDsnInput] = useState(savedDsn);
  const [crashCount, setCrashCount] = useState(0);
  const [busy, setBusy] = useState(false);

  const refreshCount = useCallback(async () => {
    const reports = await reporter.getCrashReports();
    setCrashCount(reports.length);
  }, [reporter]);

  useEffect(() => {
    let alive = true;
    void reporter.getCrashReports().then((reports) => {
      if (alive) setCrashCount(reports.length);
    });
    return () => {
      alive = false;
    };
  }, [reporter]);

  const [prevSavedDsn, setPrevSavedDsn] = useState(savedDsn);
  if (savedDsn !== prevSavedDsn) {
    setPrevSavedDsn(savedDsn);
    setDsnInput(savedDsn);
  }

  const resolvePolicy = (): DsnPolicyOptions | undefined => {
    if (dsnPolicy) return dsnPolicy;
    try {
      return reporter.getDsnPolicy?.();
    } catch {
      return undefined;
    }
  };

  // SEC-18: same validation as the upload path (HTTPS, public host, homeserver domain allow-list).
  const validateDsn = (value: string) => {
    const policy = resolvePolicy();
    return policy ? validateGlitchTipDsn(value, policy) : validateGlitchTipDsn(value);
  };

  const trimmedDsn = dsnInput.trim();
  const dsnCheck = trimmedDsn.length === 0 ? null : validateDsn(trimmedDsn);
  const dsnError = dsnCheck && !dsnCheck.ok ? dsnCheck.message : null;
  const dsnValid = dsnError === null;
  const savedDsnCheck = savedDsn.trim().length === 0 ? null : validateDsn(savedDsn);
  const savedDsnRejected = Boolean(savedDsnCheck && !savedDsnCheck.ok);

  const handleSaveDsn = () => {
    const trimmed = dsnInput.trim();
    if (trimmed.length > 0) {
      const check = validateDsn(trimmed);
      if (!check.ok) {
        Alert.alert("Invalid GlitchTip DSN", check.message);
        return;
      }
    }
    setCrashTelemetryDsn(trimmed);
  };

  const handleExport = async () => {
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
  };

  const handleClear = async () => {
    setBusy(true);
    try {
      await reporter.clearCrashReports();
      setCrashCount(0);
    } finally {
      setBusy(false);
    }
  };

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
              ? "Opt-in enabled. Sends only scrubbed crash reports to your self-hosted GlitchTip server when configured — never messages or personal data."
              : "Off by default. Crashes stay local only unless you export them or opt in with a self-hosted GlitchTip DSN."}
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
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.dsnLabel}
          >
            Self-hosted GlitchTip HTTPS DSN (optional)
          </ThemedText>
          <View style={styles.dsnRow}>
            <TextInput
              testID="settings-crash-dsn-input"
              value={dsnInput}
              onChangeText={setDsnInput}
              placeholder="https://<key>@crash.example.com/1"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.dsnInput,
                {
                  backgroundColor: colors.inputFill,
                  borderColor: dsnValid ? colors.inputBorder : colors.error,
                  color: colors.text,
                },
              ]}
            />
            <Pressable
              testID="settings-crash-dsn-save"
              accessibilityRole="button"
              onPress={handleSaveDsn}
              style={[styles.smallBtn, { backgroundColor: colors.tint }]}
            >
              <ThemedText
                type="defaultSemiBold"
                style={[styles.smallBtnText, { color: colors.onTint }]}
              >
                Save
              </ThemedText>
            </Pressable>
          </View>
          {dsnError && (
            <ThemedText
              testID="settings-crash-dsn-error"
              accessibilityRole="alert"
              lightColor={colors.error}
              darkColor={colors.error}
              style={styles.dsnError}
            >
              {dsnError}
            </ThemedText>
          )}
          {!dsnError && savedDsnRejected && savedDsnCheck && !savedDsnCheck.ok && (
            <ThemedText
              testID="settings-crash-dsn-saved-rejected"
              accessibilityRole="alert"
              lightColor={colors.error}
              darkColor={colors.error}
              style={styles.dsnError}
            >
              {"Saved DSN is not allowed, crash reports will not be uploaded. " +
                savedDsnCheck.message}
            </ThemedText>
          )}
          <ThemedText
            testID="settings-crash-dsn-hint"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.dsnHint}
          >
            Only HTTPS collectors on your homeserver&apos;s domain (e.g.
            crash.&lt;your-server&gt;) are accepted. Local, private, and IP
            addresses are rejected.
          </ThemedText>
        </View>
      )}

      <View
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
    gap: 2,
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
  },
  dsnError: {
    fontSize: 12,
    lineHeight: 16,
  },
  dsnHint: {
    fontSize: 11,
    lineHeight: 15,
  },
  dsnRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dsnInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
  },
  smallBtn: {
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  smallBtnText: {
    fontSize: 13,
  },
  footer: {
    borderTopWidth: 1,
    paddingTop: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  countText: {
    fontSize: 13,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  actionBtn: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  actionText: {
    fontSize: 13,
  },
});
