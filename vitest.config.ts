import path from "node:path";
import { defineConfig } from "vitest/config";

import { vitestSuiteFilters } from "./lib/test/vitest-suites";

const BASE_INCLUDE = ["lib/**/*.test.ts", "components/**/*.test.ts", "hooks/**/*.test.ts"];
// Needs docker + dotnet; run via `npm run test:server-e2e`.
const BASE_EXCLUDE = ["**/node_modules/**", "**/*.server-e2e.test.ts"];

export default defineConfig({
  plugins: [
    {
      // Vitest runs as ESM, where the loader's indirect Node require is unavailable.
      // Give only this test environment access to the actual built locale packs.
      name: "vitest-node-locale-packs",
      enforce: "pre",
      transform(code, id) {
        if (!id.split("?")[0].endsWith("/lib/i18n/pack-loader.ts")) return null;
        return code.replace(
          'const req = Function("return require")() as NodeJS.Require;',
          'const req = ((moduleId: string) => process.getBuiltinModule(moduleId)) as NodeJS.Require;',
        );
      },
    },
  ],
  define: {
    __DEV__: false,
  },
  test: {
    environment: "node",
    // GDOT_VITEST_SUITE=client|native splits env-dependent tests into their own CI job
    // (see lib/test/vitest-suites.ts). Unset runs everything.
    ...vitestSuiteFilters(process.env.GDOT_VITEST_SUITE, BASE_INCLUDE, BASE_EXCLUDE),
    setupFiles: ["lib/test/setup.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "."),
      // More-specific react-native paths must precede the package alias.
      "react-native/Libraries/Utilities/PolyfillFunctions": path.resolve(
        import.meta.dirname,
        "lib/test/polyfill-functions-stub.ts",
      ),
      "react-native": path.resolve(import.meta.dirname, "lib/test/react-native-stub.ts"),
      "react-native-quick-crypto": path.resolve(
        import.meta.dirname,
        "lib/test/quick-crypto-stub.ts",
      ),
      "expo-crypto": path.resolve(import.meta.dirname, "lib/test/expo-crypto-stub.ts"),
      "expo-localization": path.resolve(import.meta.dirname, "lib/test/expo-localization-stub.ts"),
      "gdot-hardware-keys": path.resolve(import.meta.dirname, "lib/test/gdot-hardware-keys-module-stub.ts"),
      "gdot-tls-pinning": path.resolve(import.meta.dirname, "lib/test/gdot-tls-pinning-module-stub.ts"),
      "gdot-apk-updater": path.resolve(import.meta.dirname, "lib/test/gdot-apk-updater-module-stub.ts"),
      "gdot-background-sync": path.resolve(import.meta.dirname, "lib/test/gdot-background-sync-module-stub.ts"),
      "expo-file-system": path.resolve(import.meta.dirname, "lib/test/expo-file-system-stub.ts"),
      "expo-sharing": path.resolve(import.meta.dirname, "lib/test/expo-sharing-stub.ts"),
      "expo-constants": path.resolve(import.meta.dirname, "lib/test/expo-constants-stub.ts"),
      "expo-secure-store": path.resolve(import.meta.dirname, "lib/test/expo-secure-store-stub.ts"),
      "expo-local-authentication": path.resolve(
        import.meta.dirname,
        "lib/test/expo-local-authentication-stub.ts",
      ),
      "@react-native-async-storage/async-storage": path.resolve(
        import.meta.dirname,
        "lib/test/async-storage-stub.ts",
      ),
    },
  },
});
