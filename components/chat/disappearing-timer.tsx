/**
 * Phase 2 round 6: the disappearing-messages chip shown at the top of a 1:1 chat and of a group,
 * and its settings sheet. Same component for both (parity); in a group only admins can change it.
 */
import type { AppColorScheme } from "@/constants/theme";
import React, { useCallback, useEffect, useState , useMemo } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useAppServices } from "@/lib/services/app-services-context";
import { DISAPPEARING_OPTIONS_SEC, ttlChip, ttlLabel, type TimerState } from "@/lib/session/disappearing/timer-policy";
import { useColors } from "@/stores/theme-store";
import { useRoomSourceLoading } from "@/components/chat/room-message-list";

export function DisappearingTimerBar({
  conversationId,
  isGroup,
  testIDPrefix,
}: {
  conversationId: string;
  isGroup: boolean;
  testIDPrefix: string;
}) {
  const { disappearing } = useAppServices();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [state, setState] = useState<TimerState | null>(null);
  const markTimerSettled = useRoomSourceLoading(
    Boolean(disappearing && conversationId),
    conversationId,
  );
  const [canChange, setCanChange] = useState(!isGroup);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!disappearing || !conversationId) return;
    try {
      setState(await disappearing.getTimer(conversationId));
      setCanChange(await disappearing.canChangeTimer(conversationId, isGroup));
    } catch {
      /* locked */
    }
  }, [disappearing, conversationId, isGroup]);

  useEffect(() => {
    if (!disappearing || !conversationId) return;
    let alive = true;
    const fetchTimer = async () => {
      try {
        const nextState = await disappearing.getTimer(conversationId);
        const nextCan = await disappearing.canChangeTimer(conversationId, isGroup);
        if (alive) {
          setState(nextState);
          setCanChange(nextCan);
        }
      } catch {
        /* locked */
      }
      finally {
        if (alive) markTimerSettled();
      }
    };
    void fetchTimer();
    const unsub = disappearing.onChange((ids) => {
      if (ids.includes(conversationId)) void fetchTimer();
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [disappearing, conversationId, isGroup, markTimerSettled]);

  if (!disappearing) return null;
  const ttl = state?.ttlSec ?? 0;

  const choose = async (sec: number) => {
    if (!canChange || busy || sec === ttl) return;
    setBusy(true);
    setError(null);
    try {
      if (isGroup) await disappearing.setGroupTimer(conversationId, sec);
      else await disappearing.setConversationTimer(conversationId, sec);
      await load();
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the timer.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Pressable
        testID={`${testIDPrefix}-timer-chip`}
        accessibilityRole="button"
        accessibilityLabel={ttl > 0 ? `Disappearing messages: ${ttlLabel(ttl)}` : "Disappearing messages: off"}
        onPress={() => setOpen(true)}
        style={[styles.chip, { borderColor: colors.surfaceBorder, backgroundColor: ttl > 0 ? colors.surfaceElevated : "transparent" }]}
      >
        <ThemedText style={[styles.chipText, { color: ttl > 0 ? colors.text : colors.textMuted }]}>
          {ttl > 0 ? `⏱ ${ttlChip(ttl)} · Disappearing messages` : "⏱ Off"}
        </ThemedText>
      </Pressable>
      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <View style={styles.backdrop}>
          <View testID={`${testIDPrefix}-timer-sheet`} style={[styles.sheet, { backgroundColor: colors.surfaceElevated }]}>
            <ScrollView>
              <ThemedText type="subtitle">Disappearing messages</ThemedText>
              <ThemedText style={[styles.help, { color: colors.textMuted }]}>
                New messages, voice and video notes and reactions in this {isGroup ? "group" : "chat"} are removed from
                every device after the time you choose: for messages you send, from when they are sent; for messages
                you receive, from when you first see them (unread ones go after 4 weeks at the latest). Messages sent
                before the change keep the timer they were sent with.
              </ThemedText>
              <ThemedText style={[styles.help, { color: colors.textMuted }]}>
                This protects against someone getting into a phone later. It does not stop the people you talk to
                from taking a screenshot or copying a message.
              </ThemedText>
              {!canChange ? (
                <ThemedText testID={`${testIDPrefix}-timer-admin-only`} style={[styles.help, { color: colors.text }]}>
                  Only group admins can change this.
                </ThemedText>
              ) : null}
              {DISAPPEARING_OPTIONS_SEC.map((sec) => {
                const selected = sec === ttl;
                return (
                  <Pressable
                    key={sec}
                    testID={`${testIDPrefix}-timer-option-${sec}`}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, disabled: !canChange || busy }}
                    disabled={!canChange || busy}
                    onPress={() => void choose(sec)}
                    style={[styles.option, selected && { backgroundColor: colors.surface }]}
                  >
                    <ThemedText style={{ color: canChange ? colors.text : colors.textMuted }}>
                      {selected ? "● " : "○ "}
                      {ttlLabel(sec)}
                    </ThemedText>
                  </Pressable>
                );
              })}
              {error ? (
                <ThemedText testID={`${testIDPrefix}-timer-error`} style={styles.error}>
                  {error}
                </ThemedText>
              ) : null}
              <Pressable testID={`${testIDPrefix}-timer-close`} onPress={() => setOpen(false)} style={styles.option}>
                <ThemedText style={{ color: colors.tint }}>Close</ThemedText>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  chip: { alignSelf: "center", borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3, marginVertical: 4 },
  chipText: { fontSize: 12 },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: colors.overlay },
  sheet: { maxHeight: "80%", padding: 20, borderTopLeftRadius: 16, borderTopRightRadius: 16 },
  help: { fontSize: 13, marginTop: 8 },
  option: { paddingVertical: 12, paddingHorizontal: 4, borderRadius: 8 },
  error: { color: colors.error, marginTop: 8 },
});
