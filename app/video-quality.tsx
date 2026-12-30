/**
 * Voice and video messages: recording quality for video messages.
 * Original records at the highest camera quality with no bitrate limit; HD and Standard cap it.
 */
import type { AppColorScheme } from "@/constants/theme";
import React, { useMemo } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import {
  VIDEO_RECORDING_QUALITIES,
  VIDEO_RECORDING_QUALITY_LABELS,
} from "@/lib/media/video-recording-quality";
import { useMediaStore } from "@/stores/media-store";
import { useColors } from "@/stores/theme-store";

export default function VideoQualityScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const quality = useMediaStore((s) => s.videoRecordingQuality);
  const setQuality = useMediaStore((s) => s.setVideoRecordingQuality);

  return (
    <ScrollView contentContainerStyle={styles.container} testID="video-quality-screen">
      <ThemedText style={styles.sub}>
        Choose the quality of the video messages you record. Lower quality makes smaller files that send and download faster.
      </ThemedText>
      <View accessibilityRole="radiogroup" style={styles.list}>
        {VIDEO_RECORDING_QUALITIES.map((q) => {
          const selected = q === quality;
          const label = VIDEO_RECORDING_QUALITY_LABELS[q];
          return (
            <ScalePressable
              key={q}
              testID={"video-quality-" + q}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={label.title}
              onPress={() => setQuality(q)}
              style={[styles.option, selected && styles.optionSelected]}
              contentStyle={styles.optionContent}
            >
              <View style={styles.optionText}>
                <ThemedText type="defaultSemiBold">{label.title}</ThemedText>
                <ThemedText style={styles.sub}>{label.subtitle}</ThemedText>
              </View>
              <View style={[styles.radio, selected && styles.radioSelected]}>
                {selected ? <View style={styles.radioDot} /> : null}
              </View>
            </ScalePressable>
          );
        })}
      </View>
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    container: { padding: 20, gap: 16 },
    sub: { color: colors.textMuted },
    list: { gap: 10 },
    option: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
    },
    optionContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      padding: 14,
    },
    optionSelected: { borderColor: colors.tint, borderWidth: 2 },
    optionText: { flex: 1, gap: 2 },
    radio: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 2,
      borderColor: colors.textMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    radioSelected: { borderColor: colors.tint },
    radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.tint },
  });
