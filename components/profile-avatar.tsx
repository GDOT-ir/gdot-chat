import { useMemo } from "react";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import {
  Image,
  type ImageSourcePropType,
  StyleSheet,
  View,
} from "react-native";

import { ThemedText } from "@/components/themed-text";

type ProfileAvatarProps = {
  initials: string;
  source?: ImageSourcePropType;
  size?: number;
};

export function ProfileAvatar({
  initials,
  source,
  size = 86,
}: ProfileAvatarProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const dim = { width: size, height: size, borderRadius: size / 2 };
  return (
    <View style={[styles.avatar, dim]}>
      {source ? (
        <Image source={source} style={[styles.image, dim]} resizeMode="cover" />
      ) : (
        <ThemedText
          style={[styles.initials, { fontSize: size * 0.34 }]}
          lightColor={colors.onTint}
        >
          {initials}
        </ThemedText>
      )}
      <View style={styles.statusDot} />
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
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
  },
  initials: {
    fontWeight: "800",
    letterSpacing: 1,
  },
  statusDot: {
    position: "absolute",
    right: 6,
    bottom: 6,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 3,
    borderColor: colors.surfaceElevated,
    backgroundColor: colors.success,
  },
});
