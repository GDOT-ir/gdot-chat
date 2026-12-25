/** @type {import("jest").Config} */
process.env.EXPO_PUBLIC_API_URL =
  process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1";

module.exports = {
  preset: "jest-expo",
  resolver: "react-native-reanimated/jest/resolver.js",
  setupFiles: ["<rootDir>/node_modules/react-native-gesture-handler/jestSetup.js"],
  testMatch: ["**/__tests__/ui/**/*.test.tsx", "**/__tests__/hooks/**/*.test.tsx"],
  setupFilesAfterEnv: ["<rootDir>/__tests__/ui/setup.ts"],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/$1",
    "^gdot-encrypted-media$": "<rootDir>/__mocks__/gdot-encrypted-media.ts",
    "^gdot-hardware-keys$": "<rootDir>/__mocks__/gdot-hardware-keys.ts",
    "^gdot-tls-pinning$": "<rootDir>/__mocks__/gdot-tls-pinning.ts",
    "^gdot-apk-updater$": "<rootDir>/__mocks__/gdot-apk-updater.ts",
    "^gdot-background-sync$": "<rootDir>/__mocks__/gdot-background-sync.ts",
    "^react-native-quick-crypto$": "<rootDir>/lib/test/quick-crypto-stub.ts",
  },
  testTimeout: 20000,
  clearMocks: true,
  transformIgnorePatterns: [
    "/node_modules/(?!(.pnpm|react-native|@react-native|@react-native-community|expo|@expo|@expo-google-fonts|react-navigation|@react-navigation|@sentry/react-native|native-base|@noble|@borewit|zustand))",
    "/node_modules/react-native-reanimated/plugin/",
  ],
};
