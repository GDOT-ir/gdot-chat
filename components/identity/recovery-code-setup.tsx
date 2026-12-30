/**
 * Show the 24-word recovery code once (screen capture blocked), then ask for 3 random
 * positions before continuing. Presentational: the caller owns the entropy.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { expandWord } from "@/lib/identity/recovery-code";

export const CONFIRM_WORD_COUNT = 3;

/** Distinct random 0-based positions, ascending. */
export function randomWordPositions(total: number, count = CONFIRM_WORD_COUNT): number[] {
  const picked = new Set<number>();
  const buf = new Uint32Array(1);
  while (picked.size < Math.min(count, total)) {
    crypto.getRandomValues(buf);
    picked.add(buf[0]! % total);
  }
  return [...picked].sort((a, b) => a - b);
}

type Props = {
  words: string[];
  shareTexts?: string[];
  onConfirmed: () => void;
  /** Blocks screenshots / recents thumbnails while mounted (Android FLAG_SECURE). */
  setScreenCaptureBlocked?: (blocked: boolean) => unknown;
  pickPositions?: (total: number) => number[];
};

export function RecoveryCodeSetup({ words, shareTexts, onConfirmed, setScreenCaptureBlocked, pickPositions = randomWordPositions }: Props) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [phase, setPhase] = useState<"show" | "confirm">("show");
  const [attempt, setAttempt] = useState(0);
  const positions = useMemo(() => pickPositions(words.length), [pickPositions, words.length, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const [answers, setAnswers] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void setScreenCaptureBlocked?.(true);
    return () => void setScreenCaptureBlocked?.(false);
  }, [setScreenCaptureBlocked]);

  const startConfirm = () => {
    setAnswers(positions.map(() => ""));
    setError(null);
    setPhase("confirm");
  };

  const onConfirm = () => {
    const wrong = positions.find((pos, i) => expandWord((answers[i] ?? "").trim().toLowerCase()) !== words[pos]);
    if (wrong !== undefined) {
      setError(`Word #${wrong + 1} does not match. Check what you wrote down.`);
      return;
    }
    onConfirmed();
  };

  const showAgain = () => {
    setAttempt((a) => a + 1);
    setPhase("show");
    setError(null);
  };

  if (phase === "show") {
    return (
      <View style={styles.wrap}>
        <ThemedText type="title">Your recovery code</ThemedText>
        <ThemedText style={styles.sub}>
          Write these 24 words down on paper, in order. They are the only way to recover your account if you lose
          all your devices. Never share them or store them in a screenshot.
        </ThemedText>
        <View style={styles.grid} accessibilityLabel="Recovery code words">
          {words.map((w, i) => (
            <ThemedText key={i} style={styles.word} testID={`recovery-word-${i + 1}`}>
              {`${i + 1}. ${w}`}
            </ThemedText>
          ))}
        </View>
        {shareTexts?.length ? (
          <View style={styles.shares}>
            <ThemedText type="defaultSemiBold">Backup shares (any 2 restore the code)</ThemedText>
            {shareTexts.map((s, i) => (
              <ThemedText key={i} selectable style={styles.share} testID={`recovery-share-${i + 1}`}>
                {s}
              </ThemedText>
            ))}
          </View>
        ) : null}
        <ScalePressable testID="recovery-wrote-down-button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={startConfirm}>
          <ThemedText style={styles.buttonText}>I wrote it down</ThemedText>
        </ScalePressable>
      </View>
    );
  }

  return (
    <View style={styles.wrap}>
      <ThemedText type="title">Confirm your code</ThemedText>
      <ThemedText style={styles.sub}>Enter these words from your recovery code.</ThemedText>
      {positions.map((pos, i) => (
        <TextInput
          key={`${attempt}-${pos}`}
          style={styles.input}
          testID={`recovery-confirm-input-${i}`}
          placeholder={`Word #${pos + 1}`}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          value={answers[i] ?? ""}
          onChangeText={(t) => setAnswers((a) => a.map((x, j) => (j === i ? t : x)))}
        />
      ))}
      {error ? (
        <ThemedText accessibilityRole="alert" style={styles.error}>
          {error}
        </ThemedText>
      ) : null}
      <ScalePressable testID="recovery-confirm-button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={onConfirm}>
        <ThemedText style={styles.buttonText}>Confirm</ThemedText>
      </ScalePressable>
      <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} onPress={showAgain}>
        <ThemedText>Show the words again</ThemedText>
      </ScalePressable>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  wrap: { gap: 12 },
  sub: { opacity: 0.75 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  word: { width: "30%", fontVariant: ["tabular-nums"] },
  shares: { gap: 6 },
  share: { fontFamily: "monospace", fontSize: 12 },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  error: { color: colors.error },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center", marginTop: 8 },
  secondary: { padding: 12, alignItems: "center" },
  buttonText: { color: colors.onTint, fontWeight: "600" },
});
