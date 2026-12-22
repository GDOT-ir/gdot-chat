import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { type ErrorInfo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { crashReporter } from "@/lib/telemetry/crash-reporter";
import { useColors } from "@/stores/theme-store";

interface CrashFallbackProps {
  onRetry: () => void;
}

function CrashFallbackView({ onRetry }: CrashFallbackProps) {
  const colors = useColors();

  return (
    <View
      testID="app-error-boundary-fallback"
      style={[styles.container, { backgroundColor: colors.background }]}
    >
      <View
        style={[
          styles.card,
          {
            backgroundColor: colors.surfaceElevated,
            borderColor: colors.errorBorder,
          },
        ]}
      >
        <View
          style={[
            styles.iconWrap,
            { backgroundColor: colors.errorSurface },
          ]}
        >
          <MaterialIcons name="error-outline" size={32} color={colors.error} />
        </View>
        <ThemedText type="subtitle" style={styles.title}>
          Something went wrong
        </ThemedText>
        <ThemedText
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
          style={styles.body}
        >
          A scrubbed crash report was saved locally. No messages, keys, or
          personal data were included.
        </ThemedText>
        <Pressable
          testID="app-error-boundary-retry"
          accessibilityRole="button"
          accessibilityLabel="Try again"
          onPress={onRetry}
          style={[styles.button, { backgroundColor: colors.tint }]}
        >
          <ThemedText
            type="defaultSemiBold"
            style={[styles.buttonText, { color: colors.onTint }]}
          >
            Try again
          </ThemedText>
        </Pressable>
      </View>
    </View>
  );
}

export interface AppErrorBoundaryProps {
  children: ReactNode;
  onRecordCrash?: (error: Error, componentStack?: string) => void;
}

interface AppErrorBoundaryState {
  hasError: boolean;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): AppErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = info.componentStack ?? undefined;
    if (this.props.onRecordCrash) {
      this.props.onRecordCrash(error, componentStack);
    } else {
      void crashReporter.recordCrash(error, {
        source: "error-boundary",
        componentStack,
      });
    }
  }

  private readonly handleRetry = () => {
    this.setState({ hasError: false });
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return <CrashFallbackView onRetry={this.handleRetry} />;
    }
    return this.props.children;
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  card: {
    width: "100%",
    maxWidth: 380,
    borderRadius: 20,
    borderWidth: 1,
    padding: 24,
    alignItems: "center",
    gap: 12,
  },
  iconWrap: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    textAlign: "center",
  },
  body: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  button: {
    marginTop: 4,
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 14,
  },
  buttonText: {
    fontSize: 15,
  },
});
