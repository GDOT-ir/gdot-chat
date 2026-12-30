/**
 * Enter a recovery code to restore: either the 24 words or ≥ threshold Shamir shares,
 * plus the optional passphrase. Word-list autocomplete for the word being typed.
 */
import { WhatsThis } from "@/components/whats-this";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useState , useMemo } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import {
  combineRecoveryShares,
  parseRecoveryPhrase,
  parseShare,
  RECOVERY_WORD_COUNT,
  RecoveryCodeError,
  suggestWords,
} from "@/lib/identity/recovery-code";

import { t } from "@/lib/i18n";
type Props = {
  onRestore: (r: { entropy: Uint8Array; passphrase: string }) => Promise<void> | void;
};

function lastToken(text: string): string {
  const m = /([A-Za-z]+)$/.exec(text);
  return m ? m[1]! : "";
}

function tokenCount(text: string): number {
  return text.split(/[^A-Za-z]+/).filter(Boolean).length;
}

function messageFor(e: unknown): string {
  if (!(e instanceof RecoveryCodeError)) return t("recovery.errGeneric");
  switch (e.code) {
    case "WRONG_WORD_COUNT":
      return t("recoveryEntry.wordCount", { count: RECOVERY_WORD_COUNT });
    case "UNKNOWN_WORD":
    case "AMBIGUOUS_WORD":
      return e.message.charAt(0).toUpperCase() + e.message.slice(1) + ".";
    case "BAD_CHECKSUM":
      return t("recoveryEntry.invalidWords");
    case "BAD_SHARE_HEADER":
      return t("recoveryEntry.sharePrefix");
    case "NOT_ENOUGH_SHARES": {
      const counts = /^need (\d+) shares, got (\d+)$/.exec(e.message);
      return counts ? t("recoveryEntry.needMoreShares", { needed: counts[1], entered: counts[2] }) : t("recoveryEntry.enterShares");
    }
    case "DUPLICATE_SHARE":
      return t("recoveryEntry.duplicateShare");
    case "SHARE_MISMATCH":
      return e.message === "shares belong to different recovery codes"
        ? t("recoveryEntry.differentCodes")
        : t("recoveryEntry.invalidShares");
    default:
      return e.message;
  }
}

export function RecoveryCodeEntry({ onRestore }: Props) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [mode, setMode] = useState<"words" | "shares">("words");
  const [phrase, setPhrase] = useState("");
  const [shares, setShares] = useState<string[]>(["", ""]);
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const token = lastToken(phrase);
  const suggestions = mode === "words" && token.length >= 2 ? suggestWords(token, 4).filter((w) => w !== token.toLowerCase()) : [];

  const applySuggestion = (w: string) => {
    setPhrase(`${phrase.slice(0, phrase.length - token.length)}${w} `);
  };

  const submit = async () => {
    setError(null);
    setBusy(true);
    try {
      const entropy =
        mode === "words"
          ? parseRecoveryPhrase(phrase)
          : await combineRecoveryShares(shares.filter((s) => s.trim()).map(parseShare));
      await onRestore({ entropy, passphrase });
    } catch (e) {
      setError(messageFor(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.wrap}>
      <ThemedText type="title">{t("recovery.restoreTitle")}</ThemedText>
      <View style={styles.tabs}>
        <ScalePressable style={[styles.tab, mode === "words" && styles.tabOn]} contentStyle={{ alignItems: "center" }} onPress={() => setMode("words")} accessibilityState={{ selected: mode === "words" }}>
          <ThemedText>{t("recovery.tab24")}</ThemedText>
        </ScalePressable>
        <ScalePressable style={[styles.tab, mode === "shares" && styles.tabOn]} contentStyle={{ alignItems: "center" }} onPress={() => setMode("shares")} accessibilityState={{ selected: mode === "shares" }}>
          <ThemedText>{t("recovery.tabShares")}</ThemedText>
        </ScalePressable>
      </View>
      <WhatsThis
        testID="recovery-backup-pieces-help"
        text={t("recovery.sharesHelp")}
      />

      {mode === "words" ? (
        <>
          <TextInput
            style={[styles.input, styles.multi]}
            placeholder={t("recovery.codePlaceholder")}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            value={phrase}
            onChangeText={setPhrase}
          />
          <ThemedText style={styles.sub}>{t("recovery.wordCount", { count: tokenCount(phrase), total: RECOVERY_WORD_COUNT })}</ThemedText>
          {suggestions.length ? (
            <View style={styles.suggestRow} accessibilityLabel={t("recovery.suggestionsA11y")}>
              {suggestions.map((w) => (
                <ScalePressable key={w} style={styles.chip} onPress={() => applySuggestion(w)}>
                  <ThemedText>{w}</ThemedText>
                </ScalePressable>
              ))}
            </View>
          ) : null}
        </>
      ) : (
        <>
          {shares.map((s, i) => (
            <TextInput
              key={i}
              style={[styles.input, styles.multi]}
              placeholder={t("recovery.shareN", { n: i + 1 })}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              value={s}
              onChangeText={(t) => setShares((all) => all.map((x, j) => (j === i ? t : x)))}
            />
          ))}
          <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} onPress={() => setShares((all) => [...all, ""])}>
            <ThemedText>{t("recovery.addShare")}</ThemedText>
          </ScalePressable>
        </>
      )}

      <TextInput
        style={styles.input}
        placeholder={t("common.extraRecoveryPasswordPlaceholder")}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        value={passphrase}
        onChangeText={setPassphrase}
      />
      {error ? (
        <ThemedText accessibilityRole="alert" style={styles.error}>
          {error}
        </ThemedText>
      ) : null}
      <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void submit()}>
        {busy ? <ActivityIndicator color={colors.onTint} accessibilityLabel={t("recovery.restoring")} /> : <ThemedText style={styles.buttonText}>{t("recovery.restore")}</ThemedText>}
      </ScalePressable>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  wrap: { gap: 12 },
  sub: { opacity: 0.75 },
  tabs: { flexDirection: "row", gap: 8 },
  tab: { flex: 1, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.surfaceBorder, alignItems: "center" },
  tabOn: { borderColor: colors.tint, backgroundColor: colors.infoSurface },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  multi: { minHeight: 96, textAlignVertical: "top" },
  suggestRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 16, borderWidth: 1, borderColor: colors.surfaceBorder },
  error: { color: colors.error },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center", marginTop: 8 },
  secondary: { padding: 12, alignItems: "center" },
  buttonText: { color: colors.onTint, fontWeight: "600" },
});
