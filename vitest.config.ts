import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __DEV__: false,
  },
  test: {
    environment: "node",
    include: ["lib/**/*.test.ts", "components/**/*.test.ts", "hooks/**/*.test.ts"],
    // Needs docker + dotnet; run via `npm run test:server-e2e`.
    exclude: ["**/node_modules/**", "**/*.server-e2e.test.ts"],
    setupFiles: ["lib/test/setup.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
      // More-specific react-native paths must precede the package alias.
      "react-native/Libraries/Utilities/PolyfillFunctions": path.resolve(
        __dirname,
        "lib/test/polyfill-functions-stub.ts",
      ),
      "react-native": path.resolve(__dirname, "lib/test/react-native-stub.ts"),
      "react-native-quick-crypto": path.resolve(
        __dirname,
        "lib/test/quick-crypto-stub.ts",
      ),
      "expo-crypto": path.resolve(__dirname, "lib/test/expo-crypto-stub.ts"),
      "gdot-hardware-keys": path.resolve(__dirname, "lib/test/gdot-hardware-keys-module-stub.ts"),
      "gdot-tls-pinning": path.resolve(__dirname, "lib/test/gdot-tls-pinning-module-stub.ts"),
      "gdot-apk-updater": path.resolve(__dirname, "lib/test/gdot-apk-updater-module-stub.ts"),
      "gdot-background-sync": path.resolve(__dirname, "lib/test/gdot-background-sync-module-stub.ts"),
      "expo-constants": path.resolve(__dirname, "lib/test/expo-constants-stub.ts"),
      "expo-secure-store": path.resolve(__dirname, "lib/test/expo-secure-store-stub.ts"),
      "expo-local-authentication": path.resolve(
        __dirname,
        "lib/test/expo-local-authentication-stub.ts",
      ),
      "@react-native-async-storage/async-storage": path.resolve(
        __dirname,
        "lib/test/async-storage-stub.ts",
      ),
    },
  },
});
