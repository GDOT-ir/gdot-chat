import { useMemo } from "react";
import {
  Image,
  type ImageSourcePropType,
  StyleSheet,
  type StyleProp,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { NO_SHADOW, useLighterMode } from "@/lib/ui/lighter-mode";
import { useColors } from "@/stores/theme-store";

export type AvatarFallbackAppearance = {
  style: StyleProp<ViewStyle>;
  textStyle: StyleProp<TextStyle>;
  textColor: string;
};

export type ProfileAvatarProps = {
  initials: string;
  /** Full decrypted photo URI (e.g. in-memory data:image/jpeg;base64,...). */
  photoUri?: string | null;
  /** Blurred 2–4 KB inline preview URI used while full photo downloads or offline. */
  previewUri?: string | null;
  /** Legacy image source prop. */
  source?: ImageSourcePropType;
  size?: number;
  testID?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
  /** Shared appearance for the initials fallback, used to keep 1:1 and group avatars identical. */
  fallbackAppearance?: AvatarFallbackAppearance;
};

/**
 * Shared profile avatar with 3-tier fallback:
 * full photo -> blurred inline preview -> colored initials.
 */
export function ProfileAvatar({
  initials,
  photoUri,
  previewUri,
  source,
  size = 86,
  testID,
  accessibilityLabel,
  onPress,
  fallbackAppearance,
}: ProfileAvatarProps) {
  const { lighterInterface } = useLighterMode();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const dim = { width: size, height: size, borderRadius: size / 2 };

  const fullSource: ImageSourcePropType | undefined = photoUri
    ? { uri: photoUri }
    : source;

  const content = (
    <View
      testID={onPress ? undefined : testID}
      style={
        fallbackAppearance && !fullSource && !previewUri
          ? fallbackAppearance.style
          : [styles.avatar, dim, lighterInterface && NO_SHADOW]
      }
    >
      {fullSource ? (
        <Image
          testID={testID ? `${testID}-image` : undefined}
          source={fullSource}
          style={[styles.image, dim]}
          resizeMode="cover"
        />
      ) : previewUri ? (
        <Image
          testID={testID ? `${testID}-preview` : undefined}
          source={{ uri: previewUri }}
          blurRadius={4}
          style={[styles.image, dim]}
          resizeMode="cover"
        />
      ) : (
        <ThemedText
          testID={testID ? `${testID}-initials` : undefined}
          style={fallbackAppearance ? fallbackAppearance.textStyle : [styles.initials, { fontSize: size * 0.34 }]}
          lightColor={fallbackAppearance ? fallbackAppearance.textColor : colors.onTint}
          darkColor={fallbackAppearance ? fallbackAppearance.textColor : colors.onTint}
        >
          {initials}
        </ThemedText>
      )}
    </View>
  );

  if (!onPress) return content;

  return (
    <ScalePressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      contentStyle={styles.pressContent}
    >
      {content}
    </ScalePressable>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    pressContent: {
      alignItems: "center",
      justifyContent: "center",
    },
    image: {
      overflow: "hidden",
    },
    avatar: {
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: colors.tint,
      shadowColor: colors.shadow,
      shadowOffset: { width: 0, height: 12 },
      shadowOpacity: 0.25,
      shadowRadius: 18,
      elevation: 8,
      overflow: "hidden",
    },
    initials: {
      fontWeight: "800",
      letterSpacing: 1,
    },
  });
