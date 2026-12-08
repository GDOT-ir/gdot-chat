/**
 * Step 11: shown above the composer (1:1 and group) when this phone may not send because its keys
 * fell back to software storage on a phone with secure hardware. Updates live when the startup
 * audit reports the fallback after the screen opened.
 */
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import { isSendBlocked, SEND_BLOCKED_MESSAGE } from "@/lib/identity/send-block";

type Source = Pick<HardwareKeys, "recentFailures" | "onHardwareFailure">;
const usable = (s: Partial<Source> | null | undefined): s is Source =>
  !!s && typeof s.recentFailures === "function" && typeof s.onHardwareFailure === "function";

export function useSendBlocked(input: Partial<Source> | null | undefined): boolean {
  const source = usable(input) ? input : null;
  const [blocked, setBlocked] = useState(() => (source ? isSendBlocked(source) : false));
  useEffect(() => {
    if (!source) return;
    setBlocked(isSendBlocked(source));
    return source.onHardwareFailure(() => setBlocked(isSendBlocked(source)));
  }, [source]);
  return blocked;
}

export function SendBlockedBanner({ source }: { source: Partial<Source> | null | undefined }) {
  const blocked = useSendBlocked(source);
  if (!blocked) return null;
  return (
    <View style={styles.banner} testID="send-blocked-banner" accessibilityRole="alert">
      <ThemedText style={styles.text}>{SEND_BLOCKED_MESSAGE}</ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { backgroundColor: "#7f1d1d", paddingHorizontal: 12, paddingVertical: 8 },
  text: { color: "#fff", fontSize: 13 },
});
