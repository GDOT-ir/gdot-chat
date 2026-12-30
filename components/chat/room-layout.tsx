import React, {
  createContext,
  useContext,
  type ReactNode,
} from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useKeyboardContext } from "react-native-keyboard-controller";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  type DerivedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  RoomInitialContentProvider,
  useRoomInitialLoading,
} from "@/components/chat/room-message-list";
import { ScreenTopAccent } from "@/components/screen-top-accent";
import { useColors } from "@/stores/theme-store";
import type { useSwipeBackGesture } from "@/hooks/use-swipe-back";

const RoomBottomInsetContext = createContext<DerivedValue<number> | null>(null);

type RoomLayoutProps = {
  mode: "chat" | "group";
  gesture: ReturnType<typeof useSwipeBackGesture>;
  fallbackBottomBar?: boolean;
  conversationId: string;
  initialLoading?: boolean;
  children: ReactNode;
};

function RoomInitialLoading({ loading }: { loading: boolean }) {
  useRoomInitialLoading(loading);
  return null;
}

/**
 * Shared screen layout for 1:1 and group chats. Keyboard overlap and the bottom safe area come
 * from the same keyboard-controller animation. The safe area is handed to the bottom bar so the
 * bar's own background extends to the screen edge.
 */
export function RoomLayout({
  mode,
  gesture,
  conversationId,
  initialLoading = false,
  fallbackBottomBar = false,
  children,
}: RoomLayoutProps) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { reanimated } = useKeyboardContext();
  // keyboard-controller reports an open keyboard as a negative height.
  const keyboardHeight = reanimated.height;
  const safeBottom =
    Number.isFinite(insets.bottom) && insets.bottom > 0 ? insets.bottom : 0;

  const liftStyle = useAnimatedStyle(() => ({
    paddingBottom: Math.max(0, -keyboardHeight.value),
  }));

  const bottomInset = useDerivedValue(() => {
    const lift = Math.max(0, -keyboardHeight.value);
    return Math.max(0, safeBottom - lift);
  });

  return (
    <View
      testID={mode === "chat" ? "chat-bottom-inset" : "group-bottom-inset"}
      style={[styles.fill, { backgroundColor: colors.background }]}
    >
      <GestureDetector gesture={gesture}>
        <View style={styles.fill} testID={mode === "chat" ? "chat-swipe-root" : "group-swipe-root"}>
          <ScreenTopAccent />
          <Animated.View
            testID={mode === "chat" ? "chat-keyboard-avoid" : "group-keyboard-avoid"}
            style={[
              styles.fill,
              { paddingBottom: Math.max(0, -keyboardHeight.value) },
              liftStyle,
            ]}
          >
            <RoomBottomInsetContext.Provider value={bottomInset}>
              <RoomInitialContentProvider resetKey={conversationId}>
                <RoomInitialLoading loading={initialLoading} />
                <View style={styles.fill}>
                  {children}
                  {fallbackBottomBar ? (
                    <RoomBottomInsetBar testID={mode === "chat" ? "chat-invite-bottom-bar" : "group-invite-bottom-bar"} />
                  ) : null}
                </View>
              </RoomInitialContentProvider>
            </RoomBottomInsetContext.Provider>
          </Animated.View>
        </View>
      </GestureDetector>
    </View>
  );
}

/** Bottom bar that paints the device safe area with its own background. */
export function RoomBottomBar({
  style,
  basePaddingBottom,
  testID,
  children,
}: {
  style: StyleProp<ViewStyle>;
  basePaddingBottom: number;
  testID?: string;
  children: ReactNode;
}) {
  const inset = useContext(RoomBottomInsetContext);
  const animatedStyle = useAnimatedStyle(() => ({
    paddingBottom: basePaddingBottom + (inset ? inset.value : 0),
  }));
  return (
    <Animated.View
      testID={testID}
      style={[
        style,
        { paddingBottom: basePaddingBottom + (inset ? inset.value : 0) },
        animatedStyle,
      ]}
    >
      {children}
    </Animated.View>
  );
}

/** Safe-area spacer for group invites and the brief period before invite state resolves. */
export function RoomBottomInsetBar({ testID }: { testID: string }) {
  const colors = useColors();
  return (
    <RoomBottomBar
      testID={testID}
      basePaddingBottom={0}
      style={{ backgroundColor: colors.surfaceElevated }}
    >
      {null}
    </RoomBottomBar>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
