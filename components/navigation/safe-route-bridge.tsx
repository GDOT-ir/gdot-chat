/**
 * FEAT-26 + FEAT-28: Root bridge connecting native notification tap tokens and queued external
 * deep links to the shared safe route gate. Never bypasses the app lock screen.
 */
import gdotBackgroundSync from "gdot-background-sync";
import { type Href, usePathname, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Modal, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { hasPendingContactInvite, subscribePendingContactInvite } from "@/lib/navigation/pending-contact-invite";
import {
  safeRouteGate,
  type PendingConfirmation,
  type SafeHref,
} from "@/lib/navigation/safe-route-gate";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export function SafeRouteBridge() {
  const router = useRouter();
  const pathname = usePathname();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const services = useAppServices();
  const { isUnlocked, dbReady } = useAppLock();
  const [confirmation, setConfirmation] = useState<PendingConfirmation | null>(() =>
    safeRouteGate.getConfirmation(),
  );

  const navigate = useCallback(
    (href: SafeHref) => {
      router.push(href as Href);
    },
    [router],
  );

  // Pull cold-start launch token (read-and-clear on native) and subscribe to warm notification taps.
  useEffect(() => {
    const launchToken = gdotBackgroundSync?.getLaunchNotificationToken?.();
    if (launchToken) {
      safeRouteGate.enqueueNotificationToken(launchToken);
    }
    const sub = gdotBackgroundSync?.addListener?.("onNotificationTap", (event) => {
      if (event?.token) {
        safeRouteGate.enqueueNotificationToken(event.token);
      }
    });
    return () => {
      sub?.remove();
    };
  }, []);

  // Drain pending notification/deep-link navigation strictly after unlock + DB ready + off /lock.
  useEffect(() => {
    const attemptDrain = () => {
      setConfirmation(safeRouteGate.getConfirmation());
      if (!isUnlocked || !dbReady || pathname === "/lock") return;
      if (hasPendingContactInvite()) {
        router.push("/contact-qr" as Href);
        return;
      }
      if (!safeRouteGate.hasPending()) return;
      void safeRouteGate.drainIfReady({
        isUnlocked: () => services.appLockStore.isUnlocked,
        isDbOpen: () => services.db.isOpen(),
        routeStore: services.notificationRouteStore,
        navigate,
        conversationExists: async (id) => Boolean(await services.conversationStore.getById(id)),
        groupExists: async (id) => Boolean(await services.groupStore.getGroup(id)),
      });
    };

    attemptDrain();
    const unsubGate = safeRouteGate.subscribe(attemptDrain);
    const unsubInvite = subscribePendingContactInvite(attemptDrain);
    return () => {
      unsubGate();
      unsubInvite();
    };
  }, [isUnlocked, dbReady, pathname, services, navigate, router]);

  if (!confirmation) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => safeRouteGate.dismissPendingAction()}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <ThemedText type="subtitle">{confirmation.title}</ThemedText>
          <ThemedText style={styles.description}>{confirmation.description}</ThemedText>
          <View style={styles.actions}>
            <ScalePressable
              testID="safe-route-confirm-cancel"
              style={styles.secondaryButton}
              onPress={() => safeRouteGate.dismissPendingAction()}
            >
              <ThemedText>{t("mesh.cancel")}</ThemedText>
            </ScalePressable>
            <ScalePressable
              testID="safe-route-confirm-open"
              style={styles.primaryButton}
              onPress={() =>
                safeRouteGate.confirmPendingAction({
                  isUnlocked: () => services.appLockStore.isUnlocked,
                  navigate,
                })
              }
            >
              <ThemedText style={styles.primaryText}>{t("routeBridge.open")}</ThemedText>
            </ScalePressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function createStyles(colors: AppColorScheme) {
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      padding: 24,
      backgroundColor: colors.overlay,
    },
    card: {
      width: "100%",
      maxWidth: 360,
      borderRadius: 16,
      padding: 20,
      gap: 12,
      backgroundColor: colors.surfaceElevated,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
    },
    description: {
      color: colors.textSecondary,
    },
    actions: {
      flexDirection: "row",
      justifyContent: "flex-end",
      gap: 10,
      marginTop: 8,
    },
    secondaryButton: {
      paddingVertical: 10,
      paddingHorizontal: 16,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surface,
    },
    primaryButton: {
      paddingVertical: 10,
      paddingHorizontal: 16,
      borderRadius: 10,
      backgroundColor: colors.primary,
    },
    primaryText: {
      color: colors.onPrimary,
      fontWeight: "600",
    },
  });
}
