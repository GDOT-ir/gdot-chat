/**
 * Keyboard privacy security:check guard:
 * - Verifies keyboardPrivacyProps(false) disables autocorrect, spellcheck, autofill,
 *   and textContentType.
 * - Verifies all listed sensitive inputs wire useKeyboardPrivacyProps().
 * - Verifies PIN / recovery fields stay always-off (never conditioned on keyboard learning).
 * - Verifies the Android ReactEditText patch sets IME_FLAG_NO_PERSONALIZED_LEARNING.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { keyboardPrivacyProps } from "@/lib/ui/keyboard-privacy-props";

const REPO_ROOT = path.resolve(__dirname, "../..");

const SENSITIVE_INPUT_FILES = Object.freeze([
  "components/chat/composer/composer-input-shell.tsx",
  "components/chat-search-bar.tsx",
  "app/CreateGroup.tsx",
  "app/edit-profile.tsx",
  "app/devices.tsx",
]);

const ALWAYS_OFF_PIN_AND_RECOVERY_FILES = Object.freeze([
  "app/(auth)/set-app-pin.tsx",
  "app/change-pin.tsx",
  "app/lock.tsx",
  "app/duress-pin.tsx",
  "app/device-policy.tsx",
  "components/identity/recovery-code-entry.tsx",
  "components/identity/recovery-code-setup.tsx",
]);

describe("keyboard privacy guard", () => {
  it("applies all keyboard privacy protections when Keyboard learning is OFF", () => {
    const off = keyboardPrivacyProps(false);
    expect(off.autoCorrect).toBe(false);
    expect(off.spellCheck).toBe(false);
    expect(off.autoComplete).toBe("off");
    expect(off.importantForAutofill).toBe("no");
    expect(off.textContentType).toBe("none");
  });

  it("wires useKeyboardPrivacyProps into every listed sensitive input file", () => {
    for (const rel of SENSITIVE_INPUT_FILES) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(src, `${rel} must use useKeyboardPrivacyProps`).toContain("useKeyboardPrivacyProps");
    }
  });

  it("keeps PIN and recovery input screens independent of the Keyboard learning toggle", () => {
    for (const rel of ALWAYS_OFF_PIN_AND_RECOVERY_FILES) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(src, `${rel} must not use useKeyboardPrivacyProps`).not.toContain(
        "useKeyboardPrivacyProps",
      );
    }
  });

  it("patches Android ReactEditText to set IME_FLAG_NO_PERSONALIZED_LEARNING", () => {
    const patch = readFileSync(
      path.join(REPO_ROOT, "patches/react-native+0.88.2.patch"),
      "utf8",
    );
    expect(patch).toContain("IME_FLAG_NO_PERSONALIZED_LEARNING");
    expect(patch).toContain("TYPE_TEXT_FLAG_NO_SUGGESTIONS");
  });
});
