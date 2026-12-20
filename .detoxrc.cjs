/** @type {Detox.DetoxConfig} */
const apiPort = Number(process.env.GDOT_E2E_API_PORT || 5066);
const metroPort = Number(process.env.GDOT_E2E_METRO_PORT || 8081);
const avdName = process.env.GDOT_E2E_AVD || "Pixel_10_Pro_XL";

module.exports = {
  testRunner: {
    args: {
      $0: "jest",
      config: "e2e/jest.config.cjs",
    },
    jest: {
      setupTimeout: 240000,
    },
  },
  apps: {
    "android.intranet.debug": {
      type: "android.apk",
      binaryPath: "android/app/build/outputs/apk/intranet/debug/app-intranet-debug.apk",
      testBinaryPath:
        "android/app/build/outputs/apk/androidTest/intranet/debug/app-intranet-debug-androidTest.apk",
      build:
        "cd android && ./gradlew :app:assembleIntranetDebug :app:assembleIntranetDebugAndroidTest -DtestBuildType=debug -PreactNativeArchitectures=arm64-v8a --no-parallel",
      reversePorts: [metroPort, apiPort],
    },
  },
  devices: {
    emulator: {
      type: "android.emulator",
      device: {
        avdName,
      },
    },
  },
  configurations: {
    "android.emu.debug": {
      device: "emulator",
      app: "android.intranet.debug",
    },
  },
};
