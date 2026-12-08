// https://docs.expo.dev/guides/using-eslint/
// ESM (package.json has "type": "module"); eslint-config-expo has no "exports" map, so import the file path.
import { defineConfig } from "eslint/config";
import expoConfig from "eslint-config-expo/flat.js";

export default defineConfig([
  expoConfig,
  {
    // jest.mock / vi.mock factories run before imports and must use require().
    files: ["__tests__/**", "**/*.test.ts", "**/*.test.tsx"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    ignores: [
      "dist/*",
      "server/**",
      "modules/**/android/**",
      "modules/**/ios/**",
      "coverage/**",
      ".expo/**",
      "test-vectors/**",
    ],
  },
]);
