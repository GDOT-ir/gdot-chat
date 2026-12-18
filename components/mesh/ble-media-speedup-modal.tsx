/**
 * Round 8 — Non-blocking prompt shown when sending media while the only active
 * peer link is an unpaired Bluetooth Low Energy (BLE) connection.
 * Offers to pair for faster Classic Bluetooth RFCOMM transfer, or continue over BLE.
 */
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React from "react";
import { Modal, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";

export interface BleMediaSpeedupModalProps {
  visible: boolean;
  peerLabel?: string;
  pairing?: boolean;
  onPairAndUpgrade: () => void;
  onContinueBle: () => void;
}

export function BleMediaSpeedupModal({
  visible,
  peerLabel,
  pairing = false,
  onPairAndUpgrade,
  onContinueBle,
}: BleMediaSpeedupModalProps) {
  const isDark = (useColorScheme() ?? "light") === "dark";

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onContinueBle}
    >
      <View style={styles.backdrop} testID="ble-speedup-modal">
        <View
          style={[
            styles.dialog,
            {
              backgroundColor: isDark ? "#122033" : "#FFFFFF",
              borderColor: isDark ? "#23344E" : "#E2E8F0",
            },
          ]}
        >
          <View style={styles.header}>
            <MaterialIcons name="bluetooth-searching" size={24} color="#2563EB" />
            <ThemedText type="defaultSemiBold" style={styles.title}>
              Faster media transfer available
            </ThemedText>
          </View>

          <ThemedText
            lightColor="#475569"
            darkColor="#CBD5E1"
            style={styles.body}
          >
            {peerLabel
              ? `${peerLabel} is currently connected over Bluetooth Low Energy (BLE), which is slower for photos, voice notes, and files. Pair over Bluetooth to switch to a faster transfer, or continue sending over BLE.`
              : "This peer is currently connected over Bluetooth Low Energy (BLE), which is slower for photos, voice notes, and files. Pair over Bluetooth to switch to a faster transfer, or continue sending over BLE."}
          </ThemedText>

          <View style={styles.actions}>
            <ScalePressable
              testID="ble-speedup-pair-btn"
              accessibilityRole="button"
              disabled={pairing}
              onPress={onPairAndUpgrade}
              style={[styles.primaryBtn, pairing && styles.disabledBtn]}
            >
              <ThemedText style={styles.primaryBtnText}>
                {pairing ? "Pairing..." : "Pair for faster transfer"}
              </ThemedText>
            </ScalePressable>

            <ScalePressable
              testID="ble-speedup-continue-btn"
              accessibilityRole="button"
              disabled={pairing}
              onPress={onContinueBle}
              style={[
                styles.secondaryBtn,
                {
                  borderColor: isDark ? "#334155" : "#CBD5E1",
                  backgroundColor: isDark ? "#1B2B44" : "#F8FAFC",
                },
              ]}
            >
              <ThemedText style={styles.secondaryBtnText}>
                Continue over BLE
              </ThemedText>
            </ScalePressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.55)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  dialog: {
    width: "100%",
    maxWidth: 380,
    borderRadius: 16,
    borderWidth: 1,
    padding: 18,
    gap: 12,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  title: {
    fontSize: 16,
    flex: 1,
  },
  body: {
    fontSize: 13.5,
    lineHeight: 20,
  },
  actions: {
    gap: 10,
    marginTop: 4,
  },
  primaryBtn: {
    backgroundColor: "#2563EB",
    borderRadius: 10,
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  disabledBtn: {
    opacity: 0.6,
  },
  primaryBtnText: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "600",
  },
  secondaryBtn: {
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
});

