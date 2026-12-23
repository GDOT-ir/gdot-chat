import { useCallback, useRef, useState, type ComponentRef } from "react";
import { Platform, type View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Offset for react-native-keyboard-controller's KeyboardAvoidingView.
 *
 * The library computes its bottom padding from the view's `onLayout` frame,
 * which is relative to its parent, and compares it with the full screen height.
 * When the screen content starts below a native Stack header, that
 * parent-relative frame under-reports the view's bottom by the distance from
 * the top of the screen to the view, so the padding is short by exactly that
 * distance and the composer ends up under the keyboard.
 *
 * `keyboardVerticalOffset` adds that distance back. We measure it directly
 * instead of using a guessed constant:
 *  - `measureInWindow` gives the view's top. On Android this is relative to the
 *    app window below the status bar (measured on a Galaxy S23+ with
 *    edge-to-edge: it returned the header bar only, 56dp, while the content
 *    starts 89.6dp from the top of the screen).
 *  - On Android we therefore add the top safe-area inset (status bar, 33.4dp).
 *    iOS window coordinates already start at the top of the screen.
 */
/** Pure offset rule, exported for tests. */
export function computeKeyboardVerticalOffset(
  measuredTop: number,
  os: typeof Platform.OS,
  topInset: number,
): number {
  const top = Number.isFinite(measuredTop) && measuredTop > 0 ? measuredTop : 0;
  const statusBar =
    os === "android" && Number.isFinite(topInset) && topInset > 0 ? topInset : 0;
  return top + statusBar;
}

export function useKeyboardVerticalOffset() {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [measuredTop, setMeasuredTop] = useState(0);
  const insets = useSafeAreaInsets();

  const measure = useCallback(() => {
    ref.current?.measureInWindow((_x, y) => {
      if (typeof y === "number" && Number.isFinite(y) && y >= 0) {
        setMeasuredTop((prev) => (Math.abs(prev - y) < 0.5 ? prev : y));
      }
    });
  }, []);

  return {
    ref,
    offset: computeKeyboardVerticalOffset(measuredTop, Platform.OS, insets.top),
    onLayout: measure,
  };
}
