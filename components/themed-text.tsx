import { StyleSheet, Text, type TextProps } from "react-native";

import { useThemeColor } from "@/hooks/use-theme-color";
import { getVazirmatnFontFamily, useI18n } from "@/lib/i18n";

export type ThemedTextProps = TextProps & {
  lightColor?: string;
  darkColor?: string;
  type?:
    | "default"
    | "title"
    | "section"
    | "defaultSemiBold"
    | "subtitle"
    | "caption"
    | "link";
};

function weightForType(type: NonNullable<ThemedTextProps["type"]>): string {
  switch (type) {
    case "title":
    case "section":
    case "subtitle":
      return "700";
    case "defaultSemiBold":
      return "600";
    case "caption":
      return "500";
    default:
      return "400";
  }
}

export function ThemedText({
  style,
  lightColor,
  darkColor,
  type = "default",
  ...rest
}: ThemedTextProps) {
  const color = useThemeColor({ light: lightColor, dark: darkColor }, "text");
  const linkTint = useThemeColor({}, "tint");
  const { locale } = useI18n();
  const flat = locale === "fa" ? StyleSheet.flatten(style) : undefined;
  const faFont =
    locale === "fa"
      ? {
          fontFamily: getVazirmatnFontFamily(
            (flat as { fontWeight?: string | number } | undefined)?.fontWeight ?? weightForType(type),
          ),
        }
      : undefined;

  return (
    <Text
      style={[
        { color },
        type === "default" ? styles.default : undefined,
        type === "title" ? styles.title : undefined,
        type === "section" ? styles.section : undefined,
        type === "defaultSemiBold" ? styles.defaultSemiBold : undefined,
        type === "subtitle" ? styles.subtitle : undefined,
        type === "caption" ? styles.caption : undefined,
        type === "link" ? { ...styles.link, color: linkTint } : undefined,
        faFont,
        style,
      ]}
      {...rest}
    />
  );
}

const styles = StyleSheet.create({
  default: {
    fontSize: 16,
    lineHeight: 24,
  },
  defaultSemiBold: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: "600",
  },
  /** Screen titles */
  title: {
    fontSize: 32,
    fontWeight: "bold",
    lineHeight: 40,
  },
  /** Section headers (smaller than title) */
  section: {
    fontSize: 20,
    fontWeight: "700",
    lineHeight: 26,
  },
  subtitle: {
    fontSize: 20,
    fontWeight: "bold",
    lineHeight: 26,
  },
  caption: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "500",
  },
  link: {
    lineHeight: 30,
    fontSize: 16,
  },
});
