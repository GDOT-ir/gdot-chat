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
  if (!(e instanceof RecoveryCodeError)) return "Could not restore from this code.";
  switch (e.code) {
    case "WRONG_WORD_COUNT":
      return `The recovery code has ${RECOVERY_WORD_COUNT} words.`;
    case "UNKNOWN_WORD":
    case "AMBIGUOUS_WORD":
      return e.message.charAt(0).toUpperCase() + e.message.slice(1) + ".";
    case "BAD_CHECKSUM":
      return "These words are not a valid recovery code. Check for a typo or a swapped word.";
    case "BAD_SHARE_HEADER":
      return "Each backup piece starts with gdot-s1-…";
    case "NOT_ENOUGH_SHARES": {
      const counts = /^need (\d+) shares, got (\d+)$/.exec(e.message);
      return counts ? "Enter at least " + counts[1] + " backup pieces (you entered " + counts[2] + ")." : "Enter your backup pieces.";
    }
    case "DUPLICATE_SHARE":
      return "The same backup piece was entered twice.";
    case "SHARE_MISMATCH":
      return e.message === "shares belong to different recovery codes"
        ? "These backup pieces belong to different recovery codes."
        : "These backup pieces do not restore a recovery code.";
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
      <ThemedText type="title">Restore your account</ThemedText>
      <View style={styles.tabs}>
        <ScalePressable style={[styles.tab, mode === "words" && styles.tabOn]} contentStyle={{ alignItems: "center" }} onPress={() => setMode("words")} accessibilityState={{ selected: mode === "words" }}>
          <ThemedText>24 words</ThemedText>
        </ScalePressable>
        <ScalePressable style={[styles.tab, mode === "shares" && styles.tabOn]} contentStyle={{ alignItems: "center" }} onPress={() => setMode("shares")} accessibilityState={{ selected: mode === "shares" }}>
          <ThemedText>Backup pieces</ThemedText>
        </ScalePressable>
      </View>
      <WhatsThis
        testID="recovery-backup-pieces-help"
        text="When you created your recovery code, the app could also show backup pieces. Any 2 pieces together restore your 24 words."
      />

      {mode === "words" ? (
        <>
          <TextInput
            style={[styles.input, styles.multi]}
            placeholder="Recovery code (24 words)"
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            value={phrase}
            onChangeText={setPhrase}
          />
          <ThemedText style={styles.sub}>{`${tokenCount(phrase)} / ${RECOVERY_WORD_COUNT} words`}</ThemedText>
          {suggestions.length ? (
            <View style={styles.suggestRow} accessibilityLabel="Word suggestions">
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
              placeholder={`Backup piece ${i + 1}`}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              value={s}
              onChangeText={(t) => setShares((all) => all.map((x, j) => (j === i ? t : x)))}
            />
          ))}
          <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} onPress={() => setShares((all) => [...all, ""])}>
            <ThemedText>Add another backup piece</ThemedText>
          </ScalePressable>
        </>
      )}

      <TextInput
        style={styles.input}
        placeholder="Extra recovery password (only if you set one)"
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
        {busy ? <ActivityIndicator color={colors.onTint} accessibilityLabel="Restoring…" /> : <ThemedText style={styles.buttonText}>Restore</ThemedText>}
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
