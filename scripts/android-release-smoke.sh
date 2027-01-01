#!/usr/bin/env bash
set -euo pipefail
# Release smoke test for the Android emulator (CI and local).
# Usage: scripts/android-release-smoke.sh <path-to-apk>
#
# Passes only when the app's OWN first screen is showing:
#   - com.gdotchat.app is running,
#   - logcat has no FATAL EXCEPTION / AndroidRuntime crash for com.gdotchat.app,
#   - the resumed activity belongs to com.gdotchat.app and is not an Expo DevLauncher activity,
#   - the UI hierarchy contains an element of the logged-out first screen (login-register-link).
# Writes logcat, the UI dump and a screenshot to $RUNNER_TEMP (or a temp dir) for upload on failure.

APK="${1:-}"
if [[ -z "$APK" || ! -f "$APK" ]]; then
  echo "::error::APK not found: '${APK}'"
  exit 1
fi

OUT="${RUNNER_TEMP:-$(mktemp -d "${TMPDIR:-/tmp}/gdot-smoke.XXXXXX")}"
mkdir -p "$OUT"
PKG="com.gdotchat.app"
FIRST_SCREEN_ID="login-register-link"

adb install -r "$APK"
adb logcat -c
adb shell am start -W -n "$PKG/.MainActivity"

dump_ui() {
  adb shell uiautomator dump /sdcard/gdot-ui-dump.xml >/dev/null 2>&1 || true
  adb exec-out cat /sdcard/gdot-ui-dump.xml > "$OUT/ui-dump.xml" 2>/dev/null || true
}

# Wait up to 90 s for the first screen element; the checks below decide pass/fail.
found=0
for _ in $(seq 1 18); do
  sleep 5
  dump_ui
  if grep -q "resource-id=\"[^\"]*$FIRST_SCREEN_ID\"" "$OUT/ui-dump.xml" 2>/dev/null; then
    found=1
    break
  fi
done

adb logcat -d > "$OUT/logcat.txt" || true
adb exec-out screencap -p > "$OUT/screen.png" || true
dump_ui
resumed="$(adb shell dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity' | head -n 1 || true)"
focused="$(adb shell dumpsys window | grep -E 'mCurrentFocus' | head -n 1 || true)"
echo "Resumed: $resumed"
echo "Focused: $focused"
echo "Diagnostics directory: $OUT"

fail=0
pid_out="$(adb shell pidof "$PKG" || true)"
if ! grep -q '[0-9]' <<< "$pid_out"; then
  echo "::error::$PKG is not running after launch"
  fail=1
fi
fatal_lines="$(grep -A 3 -E 'FATAL EXCEPTION' "$OUT/logcat.txt" || true)"
if grep -q 'GDOTchat' <<< "$fatal_lines" || grep -q "Process: $PKG" <<< "$fatal_lines"; then
  echo "::error::FATAL EXCEPTION for $PKG found in logcat"
  fail=1
fi
runtime_lines="$(grep -E 'AndroidRuntime' "$OUT/logcat.txt" || true)"
if grep -q "$PKG" <<< "$runtime_lines" && grep -q 'FATAL EXCEPTION' "$OUT/logcat.txt"; then
  echo "::error::AndroidRuntime crash for $PKG found in logcat"
  fail=1
fi
if ! grep -q "$PKG/" <<< "$resumed"; then
  echo "::error::The resumed activity is not $PKG: $resumed"
  fail=1
fi
if grep -qi "DevLauncher" <<< "$resumed$focused"; then
  echo "::error::An Expo DevLauncher activity is in front, not the app's own screen"
  fail=1
fi
if [[ "$found" -ne 1 ]] && ! grep -q "resource-id=\"[^\"]*$FIRST_SCREEN_ID\"" "$OUT/ui-dump.xml" 2>/dev/null; then
  echo "::error::The app's first screen element ($FIRST_SCREEN_ID) was not found in the UI dump"
  fail=1
fi

if [[ "$fail" -ne 0 ]]; then
  exit 1
fi
echo "Release smoke test passed: $PKG is running, no crash, and its own first screen ($FIRST_SCREEN_ID) is showing."
