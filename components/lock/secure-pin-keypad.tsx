import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { APP_PIN_MAX_LENGTH, APP_PIN_MIN_LENGTH } from "@/lib/crypto/pin-kek";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type SecurePinKeypadProps = {
  minLength?: number;
  maxLength?: number;
  disabled?: boolean;
  busy?: boolean;
  submitLabel?: string;
  busyLabel?: string;
  submitTestID?: string;
  onSubmit: (pinBytes: Uint8Array) => void;
  onTooShort?: (minLength: number) => void;
  biometricLabel?: string;
  onBiometricPress?: () => void;
  /** Optional ref for tests to inspect buffer zeroing. */
  bufferRef?: React.MutableRefObject<Uint8Array | null>;
};

const DIGIT_ROWS: readonly (readonly number[])[] = [
  [1, 2, 3],
  [4, 5, 6],
  [7, 8, 9],
];

const MAX_VISIBLE_DOTS = 12;

/**
 * SEC-09 Phase 2: Custom themed in-app numeric PIN keypad.
 *
 * Entered digits are written directly into a mutable Uint8Array (ASCII 0x30..0x39) held in a ref;
 * React state only tracks the integer length for masked dot rendering. No TextInput is rendered
 * and no JS string of the PIN is created, preventing third-party OS keyboards (IMEs) from logging
 * digits and allowing deterministic zeroization (.fill(0)) on submit, clear, backspace, and unmount.
 */
export function SecurePinKeypad({
  minLength = APP_PIN_MIN_LENGTH,
  maxLength = APP_PIN_MAX_LENGTH,
  disabled = false,
  busy = false,
  submitLabel = t("setPin.unlock"),
  busyLabel = t("setPin.stageSecuring"),
  submitTestID = "pin-unlock-button",
  onSubmit,
  onTooShort,
  biometricLabel,
  onBiometricPress,
  bufferRef,
}: SecurePinKeypadProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const bufRef = useRef<Uint8Array>(new Uint8Array(maxLength));
  const lenRef = useRef(0);
  const [length, setLength] = useState(0);

  useEffect(() => {
    if (bufferRef) bufferRef.current = bufRef.current;
    const buf = bufRef.current;
    return () => {
      buf.fill(0);
      lenRef.current = 0;
    };
  }, [bufferRef]);

  const wipeBuffer = useCallback(() => {
    bufRef.current.fill(0);
    lenRef.current = 0;
    setLength(0);
  }, []);

  const appendDigit = useCallback(
    (digit: number) => {
      if (disabled || busy) return;
      if (lenRef.current >= maxLength) return;
      bufRef.current[lenRef.current] = 0x30 + digit;
      lenRef.current += 1;
      setLength(lenRef.current);
    },
    [busy, disabled, maxLength],
  );

  const backspace = useCallback(() => {
    if (disabled || busy) return;
    if (lenRef.current === 0) return;
    lenRef.current -= 1;
    bufRef.current[lenRef.current] = 0;
    setLength(lenRef.current);
  }, [busy, disabled]);

  const clear = useCallback(() => {
    if (disabled || busy) return;
    wipeBuffer();
  }, [busy, disabled, wipeBuffer]);

  const handleSubmit = useCallback(() => {
    if (disabled || busy) return;
    if (lenRef.current < minLength) {
      onTooShort?.(minLength);
      return;
    }
    const out = bufRef.current.slice(0, lenRef.current);
    wipeBuffer();
    onSubmit(out);
  }, [busy, disabled, minLength, onSubmit, onTooShort, wipeBuffer]);

  const dotSlots = Math.max(minLength, Math.min(length, MAX_VISIBLE_DOTS));
  const overflowCount = Math.max(0, length - MAX_VISIBLE_DOTS);

  return (
    <View style={styles.root} testID="secure-pin-keypad">
      <View
        style={styles.dotsRow}
        testID="pin-dots"
        accessibilityLabel={t("keypad.digitsEntered", { length: length })}
      >
        {Array.from({ length: dotSlots }, (_, i) => (
          <View
            key={i}
            style={[styles.dot, i < length ? styles.dotFilled : styles.dotEmpty]}
            testID={i < length ? `pin-dot-filled-${i}` : `pin-dot-empty-${i}`}
          />
        ))}
        {overflowCount > 0 ? (
          <ThemedText style={styles.overflowText} testID="pin-dots-overflow">
            {`+${overflowCount}`}
          </ThemedText>
        ) : null}
      </View>

      <View style={styles.grid}>
        {DIGIT_ROWS.map((row, rowIdx) => (
          <View key={rowIdx} style={styles.row}>
            {row.map((digit) => (
              <ScalePressable
                key={digit}
                style={styles.keyButton}
                contentStyle={{ alignItems: "center", justifyContent: "center" }}
                disabled={disabled || busy}
                testID={`pin-key-${digit}`}
                accessibilityRole="button"
                accessibilityLabel={t("keypad.digit", { digit: digit })}
                onPress={() => appendDigit(digit)}
              >
                <ThemedText style={styles.keyText}>{String(digit)}</ThemedText>
              </ScalePressable>
            ))}
          </View>
        ))}

        <View style={styles.row}>
          <ScalePressable
            style={[styles.keyButton, styles.actionKey]}
            contentStyle={{ alignItems: "center", justifyContent: "center" }}
            disabled={disabled || busy || length === 0}
            testID="pin-key-clear"
            accessibilityRole="button"
            accessibilityLabel={t("keypad.clearA11y")}
            onPress={clear}
          >
            <ThemedText style={styles.actionKeyText}>{t("keypad.clear")}</ThemedText>
          </ScalePressable>

          <ScalePressable
            style={styles.keyButton}
            contentStyle={{ alignItems: "center", justifyContent: "center" }}
            disabled={disabled || busy}
            testID="pin-key-0"
            accessibilityRole="button"
            accessibilityLabel={t("keypad.digit0")}
            onPress={() => appendDigit(0)}
          >
            <ThemedText style={styles.keyText}>0</ThemedText>
          </ScalePressable>

          <ScalePressable
            style={[styles.keyButton, styles.actionKey]}
            contentStyle={{ alignItems: "center", justifyContent: "center" }}
            disabled={disabled || busy || length === 0}
            testID="pin-key-backspace"
            accessibilityRole="button"
            accessibilityLabel={t("keypad.backspace")}
            onPress={backspace}
          >
            <ThemedText style={styles.actionKeyText}>⌫</ThemedText>
          </ScalePressable>
        </View>
      </View>

      <ScalePressable
        style={styles.submitButton}
        contentStyle={{ alignItems: "center" }}
        disabled={disabled || busy}
        testID={submitTestID}
        accessibilityRole="button"
        accessibilityLabel={busy ? busyLabel : submitLabel}
        onPress={handleSubmit}
      >
        {busy ? (
          <View style={styles.busyRow}>
            <ActivityIndicator color={colors.onTint} />
            <ThemedText style={styles.submitText}>{busyLabel}</ThemedText>
          </View>
        ) : (
          <ThemedText style={styles.submitText}>{submitLabel}</ThemedText>
        )}
      </ScalePressable>

      {biometricLabel && onBiometricPress ? (
        <ScalePressable
          style={styles.secondaryButton}
          disabled={busy}
          testID="biometric-unlock-button"
          accessibilityRole="button"
          accessibilityLabel={t("lock.unlockWith", { biometric: biometricLabel })}
          onPress={onBiometricPress}
        >
          <ThemedText style={styles.secondaryText}>{t("lock.unlockWith", { biometric: biometricLabel })}</ThemedText>
        </ScalePressable>
      ) : null}
    </View>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    root: {
      alignSelf: "stretch",
      alignItems: "center",
      gap: 16,
    },
    dotsRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      flexWrap: "wrap",
      gap: 10,
      minHeight: 24,
      paddingVertical: 4,
    },
    dot: {
      width: 12,
      height: 12,
      borderRadius: 6,
      borderWidth: 1.5,
    },
    dotFilled: {
      backgroundColor: colors.tint,
      borderColor: colors.tint,
    },
    dotEmpty: {
      backgroundColor: colors.inputFill,
      borderColor: colors.inputBorder,
    },
    overflowText: {
      color: colors.textSecondary,
      fontSize: 13,
      fontWeight: "600",
      marginStart: 4,
    },
    grid: {
      gap: 12,
      alignItems: "center",
    },
    row: {
      flexDirection: "row",
      gap: 16,
    },
    keyButton: {
      width: 72,
      height: 56,
      borderRadius: 14,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      alignItems: "center",
      justifyContent: "center",
    },
    actionKey: {
      backgroundColor: colors.surfaceElevated,
    },
    keyText: {
      fontSize: 22,
      fontWeight: "600",
      color: colors.text,
    },
    actionKeyText: {
      fontSize: 15,
      fontWeight: "600",
      color: colors.textSecondary,
    },
    submitButton: {
      backgroundColor: colors.tint,
      paddingHorizontal: 32,
      paddingVertical: 14,
      borderRadius: 10,
      minWidth: 180,
      alignItems: "center",
    },
    busyRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    submitText: {
      color: colors.onTint,
      fontWeight: "600",
    },
    secondaryButton: {
      paddingHorizontal: 24,
      paddingVertical: 8,
    },
    secondaryText: {
      color: colors.tint,
      fontWeight: "600",
    },
  });
