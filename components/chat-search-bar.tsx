import { useKeyboardPrivacyProps } from "@/lib/ui/keyboard-privacy-props";
import { NO_SHADOW, useLighterMode } from "@/lib/ui/lighter-mode";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useMemo, useState } from "react";
import {
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import Animated, {
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { t } from "@/lib/i18n";
function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace("#", "");
  const full =
    h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

type ChatSearchBarProps = {
  value: string;
  onChangeText: (text: string) => void;
  visible: boolean;
  isDark: boolean;
  /** Primary accent (hex), drives border + shadow */
  accentHex?: string;
  /** Top sweep bar color */
  glowHex?: string;
  style?: StyleProp<ViewStyle>;
};

export function ChatSearchBar({
  value,
  onChangeText,
  visible,
  isDark,
  accentHex: accentHexProp,
  glowHex: glowHexProp,
  style,
}: ChatSearchBarProps) {
  const colors = useColors();
  const keyboardPrivacy = useKeyboardPrivacyProps();
  const { lighterInterface } = useLighterMode();
  const accentHex = accentHexProp ?? colors.tint;
  const glowHex = glowHexProp ?? colors.accentGlow;
  const rgb = useMemo(() => hexToRgb(accentHex), [accentHex]);
  const [mounted, setMounted] = useState(visible);
  const reveal = useSharedValue(visible ? 1 : 0);
  const focus = useSharedValue(0);
  const sweep = useSharedValue(0);

  if (visible && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    if (visible) {
      reveal.set(withTiming(1, { duration: 220 }));
      return;
    }
    reveal.set(
      withTiming(0, { duration: 180 }, (finished) => {
        if (finished) {
          runOnJS(setMounted)(false);
        }
      }),
    );
  }, [reveal, visible]);

  useEffect(() => {
    return () => {
      cancelAnimation(sweep);
      cancelAnimation(focus);
    };
  }, [focus, sweep]);

  const onFocus = () => {
    focus.set(withTiming(1, { duration: 180 }));
    sweep.set(0);
    sweep.set(
      withTiming(1, { duration: 520 }, (finished) => {
        "worklet";
        if (finished) {
          focus.set(withTiming(0.65, { duration: 240 }));
        }
      }),
    );
  };

  const onBlur = () => {
    cancelAnimation(sweep);
    focus.set(withTiming(0, { duration: 180 }));
    sweep.set(withTiming(0, { duration: 120 }));
  };

  const wrapAnim = useAnimatedStyle(() => ({
    opacity: reveal.value,
    transform: [
      { translateY: interpolate(reveal.value, [0, 1], [-10, 0]) },
      { scale: interpolate(reveal.value, [0, 1], [0.98, 1]) },
    ],
  }));

  const borderAnim = useAnimatedStyle(() => ({
    borderColor: isDark
      ? `rgba(${rgb.r},${rgb.g},${rgb.b},${0.28 + focus.value * 0.55})`
      : `rgba(${rgb.r},${rgb.g},${rgb.b},${0.22 + focus.value * 0.5})`,
    shadowOpacity: 0.08 + focus.value * 0.18,
  }), [rgb.r, rgb.g, rgb.b, isDark]);

  const neonAnim = useAnimatedStyle(() => {
    const barW = 42;
    return {
      opacity: focus.value * 0.95,
      transform: [
        {
          translateX: interpolate(sweep.value, [0, 1], [-barW, 220]),
        },
      ],
    };
  });

  if (!mounted) return null;

  return (
    <Animated.View style={[styles.wrap, wrapAnim, style]}>
      <Animated.View
        style={[
          styles.shell,
          borderAnim,
          {
            backgroundColor: colors.inputFill,
            shadowColor: accentHex,
          },
          lighterInterface && NO_SHADOW,
        ]}
      >
        <View style={styles.neonClip} pointerEvents="none">
          <Animated.View
            style={[styles.neonBar, neonAnim, { backgroundColor: glowHex }]}
          />
        </View>
        <MaterialIcons
          name="search"
          size={20}
          color={colors.textMuted}
          style={styles.searchIcon}
        />
        <TextInput
          {...keyboardPrivacy}
          value={value}
          onChangeText={onChangeText}
          placeholder={t("chats.searchPlaceholder")}
          placeholderTextColor={colors.textMuted}
          style={[styles.input, { color: colors.text }]}
          onFocus={onFocus}
          onBlur={onBlur}
          returnKeyType="search"
          clearButtonMode="while-editing"
        />
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: 14,
    paddingBottom: 8,
  },
  shell: {
    minHeight: 42,
    borderRadius: 999,
    borderWidth: 1.5,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  neonClip: {
    ...StyleSheet.absoluteFill,
    borderRadius: 999,
    overflow: "hidden",
  },
  neonBar: {
    position: "absolute",
    top: 0,
    left: 0,
    height: 2,
    width: 42,
    borderRadius: 2,
  },
  searchIcon: {
    marginStart: 14,
  },
  input: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 9,
    paddingHorizontal: 10,
    paddingEnd: 14,
  },
});
