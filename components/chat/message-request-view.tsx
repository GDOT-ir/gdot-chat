import React, { memo } from "react";
import { StyleSheet, View } from "react-native";

import { PeerAvatar } from "@/components/peer-avatar";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";
import { RoomBottomBar } from "./room-layout";

import { t, tPlural } from "@/lib/i18n";
export type MessageRequestViewProps = {
  senderUserId?: string | null;
  contactName: string;
  pendingCount: number | null;
  error: string | null;
  busy: "accept" | "reject" | "block" | null;
  canAccept: boolean;
  onAccept: () => void;
  onReject: () => void;
  onBlock: () => void;
};

/**
 * Isolated quarantine/request mode view for unaccepted 1:1 chats.
 */
export const MessageRequestView = memo(function MessageRequestView({
  senderUserId,
  contactName,
  pendingCount,
  error,
  busy,
  canAccept,
  onAccept,
  onReject,
  onBlock,
}: MessageRequestViewProps) {
  const colors = useColors();

  return (
    <>
      <View style={styles.requestBody}>
        <View
          testID="chat-request-privacy-card"
          style={[
            styles.requestCard,
            {
              backgroundColor: colors.surfaceElevated,
              borderColor: colors.surfaceBorder,
            },
          ]}
        >
          {senderUserId ? (
            <View style={{ alignItems: "center", marginBottom: 4 }}>
              <PeerAvatar
                testID="message-request-view-avatar"
                userId={senderUserId}
                fallbackLabel={contactName}
                size={56}
                previewOnly
              />
            </View>
          ) : null}
          <ThemedText
            type="defaultSemiBold"
            style={[styles.requestCardTitle, { color: colors.text }]}
            lightColor={colors.text}
            darkColor={colors.text}
          >{t("requestView.title", { name: contactName })}</ThemedText>
          <ThemedText
            style={[styles.requestCardBody, { color: colors.textSecondary }]}
            lightColor={colors.textSecondary}
            darkColor={colors.textSecondary}
          >
            {t("requestView.body")}
          </ThemedText>
          {pendingCount !== null ? (
            <View
              style={[
                styles.requestCountPill,
                {
                  backgroundColor: colors.warningSurface,
                  borderColor: colors.warningBorder,
                },
              ]}
            >
              <ThemedText
                style={[styles.requestCountText, { color: colors.warning }]}
                lightColor={colors.warning}
                darkColor={colors.warning}
              >
                {tPlural(pendingCount, { one: "messageRequest.pending.one", other: "messageRequest.pending.other" })}
              </ThemedText>
            </View>
          ) : null}
          {error ? (
            <ThemedText
              style={[styles.requestErrorText, { color: colors.error }]}
              lightColor={colors.error}
              darkColor={colors.error}
            >
              {error}
            </ThemedText>
          ) : null}
        </View>
      </View>
      <RoomBottomBar
        testID="chat-request-action-bar"
        basePaddingBottom={12}
        style={[
          styles.requestActionBar,
          {
            borderTopColor: colors.surfaceBorder,
            backgroundColor: colors.surfaceElevated,
          },
        ]}
      >
        <ScalePressable
          testID="chat-request-accept-button"
          contentStyle={styles.actionBtnContent}
          accessibilityRole="button"
          disabled={busy !== null || !canAccept}
          onPress={onAccept}
          style={[
            styles.requestActionBtn,
            {
              backgroundColor: colors.primary,
              borderColor: colors.primary,
            },
          ]}
        >
          <ThemedText
            testID="chat-request-accept-button-label"
            numberOfLines={1}
            style={[styles.requestActionBtnText, { color: colors.onPrimary }]}
            lightColor={colors.onPrimary}
            darkColor={colors.onPrimary}
          >
            {busy === "accept" ? t("requestView.accepting") : t("requests.accept")}
          </ThemedText>
        </ScalePressable>
        <ScalePressable
          testID="chat-request-reject-button"
          contentStyle={styles.actionBtnContent}
          accessibilityRole="button"
          disabled={busy !== null}
          onPress={onReject}
          style={[
            styles.requestActionBtn,
            {
              backgroundColor: colors.surface,
              borderColor: colors.surfaceBorder,
            },
          ]}
        >
          <ThemedText
            testID="chat-request-reject-button-label"
            numberOfLines={1}
            style={[styles.requestActionBtnText, { color: colors.text }]}
            lightColor={colors.text}
            darkColor={colors.text}
          >
            {busy === "reject" ? t("requestView.rejecting") : t("requests.reject")}
          </ThemedText>
        </ScalePressable>
        <ScalePressable
          testID="chat-request-block-button"
          contentStyle={styles.actionBtnContent}
          accessibilityRole="button"
          disabled={busy !== null}
          onPress={onBlock}
          style={[
            styles.requestActionBtn,
            {
              backgroundColor: colors.errorSurface,
              borderColor: colors.errorBorder,
            },
          ]}
        >
          <ThemedText
            testID="chat-request-block-button-label"
            numberOfLines={1}
            style={[styles.requestActionBtnText, { color: colors.error }]}
            lightColor={colors.error}
            darkColor={colors.error}
          >
            {busy === "block" ? t("requestView.blocking") : t("requests.block")}
          </ThemedText>
        </ScalePressable>
      </RoomBottomBar>
    </>
  );
});

const styles = StyleSheet.create({
  requestBody: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  requestCard: {
    padding: 20,
    borderRadius: 18,
    borderWidth: 1,
    gap: 10,
  },
  requestCardTitle: {
    fontSize: 17,
  },
  requestCardBody: {
    fontSize: 14,
    lineHeight: 20,
  },
  requestCountPill: {
    alignSelf: "flex-start",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    marginTop: 2,
  },
  requestCountText: {
    fontSize: 12,
    fontWeight: "700",
  },
  requestErrorText: {
    fontSize: 13,
    marginTop: 4,
  },
  requestActionBar: {
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 14,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  requestActionBtn: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 11,
    paddingHorizontal: 10,
    borderRadius: 12,
    borderWidth: 1,
  },
  actionBtnContent: {
    alignItems: "center",
    justifyContent: "center",
  },
  requestActionBtnText: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: "700",
    textAlign: "center",
    includeFontPadding: false,
  },
});
