#!/bin/sh
# Builds and runs the C Argon2id test harness in a temporary directory (nothing left in the repo).
# With --gradle, also builds a host JNI library and runs the Kotlin unit tests against it.
set -e
cd "$(dirname "$0")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
${CC:-cc} -std=c99 -O3 -Wall -Wextra -Werror -o "$TMP/gdot_argon2id_test" gdot_argon2id_test.c
"$TMP/gdot_argon2id_test"

if [ "$1" = "--gradle" ]; then
  : "${JAVA_HOME:?JAVA_HOME is required for --gradle}"
  case "$(uname -s)" in
    Darwin) OS=darwin; EXT=dylib ;;
    *) OS=linux; EXT=so ;;
  esac
  ${CC:-cc} -std=c99 -O3 -shared -fPIC -I../common -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/$OS" \
    -o "$TMP/libgdot_argon2id.$EXT" ../common/gdot_argon2id.c ../android/src/main/cpp/gdot_argon2id_jni.c
  (cd ../../../android && GDOT_HOST_JNI_DIR="$TMP" ./gradlew :gdot-hardware-keys:testDebugUnitTest --rerun)
fi
