/**
 * Step 11: shown above the composer (1:1 and group) when this phone may not send because its keys
 * fell back to software storage on a phone with secure hardware. Updates live when the startup
 * audit reports the fallback after the screen opened.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useEffect, useState , useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { getAppGateState, subscribeAppGate, type AppGateState } from "@/lib/app-gate/app-gate";
import { composerBlock, type ComposerBlock } from "@/lib/identity/composer-block";
import type { HardwareKeys } from "@/lib/identity/hardware-keys";
import type { BlockReason } from "@/lib/identity/peer-directory";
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

/**
 * Phase 2 round 0: the composer's combined block (app gate, software fallback, 1:1 peer block).
 * Rooms grey out and disable send / record while this is non-null.
 */
export function useComposerBlock(
  input: Partial<Source> | null | undefined,
  peerBlocked?: BlockReason | null,
): ComposerBlock {
  const softwareFallback = useSendBlocked(input);
  const [gate, setGate] = useState<AppGateState>(() => getAppGateState());
  useEffect(() => {
    setGate(getAppGateState());
    return subscribeAppGate(setGate);
  }, []);
  return composerBlock({ appGate: gate, softwareFallback, peerBlocked });
}

/**
 * `block` (from useComposerBlock) explains whatever greyed out the composer; without it only the
 * software-key fallback is shown.
 */
export function SendBlockedBanner({ source, block }: { source: Partial<Source> | null | undefined; block?: ComposerBlock }) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const blocked = useSendBlocked(source);
  const message = block ? block.message : blocked ? SEND_BLOCKED_MESSAGE : null;
  if (!message) return null;
  return (
    <View style={styles.banner} testID="send-blocked-banner" accessibilityRole="alert">
      <ThemedText style={styles.text}>{message}</ThemedText>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  banner: { backgroundColor: colors.error, paddingHorizontal: 12, paddingVertical: 8 },
  text: { color: colors.onError, fontSize: 13 },
});
