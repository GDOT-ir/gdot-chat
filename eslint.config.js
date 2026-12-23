// https://docs.expo.dev/guides/using-eslint/
// ESM (package.json has "type": "module"); eslint-config-expo has no "exports" map, so import the file path.
import { defineConfig } from "eslint/config";
import expoConfig from "eslint-config-expo/flat.js";

export default defineConfig([
  expoConfig,
  {
    // eslint-config-expo@58 enables React Compiler rules as errors; keep them as warnings
    // during the SDK 58 upgrade to avoid risky behavioral refactors across 42 files.
    rules: {
      "react-hooks/refs": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
    },
  },
  {
    // jest.mock / vi.mock factories run before imports and must use require().
    files: ["__tests__/**", "**/*.test.ts", "**/*.test.tsx"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    // Hermes has no global crypto.randomUUID (it threw during registration). Use
    // randomUUID from @/lib/crypto/random-id (expo-crypto) in app code instead.
    files: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"],
    ignores: [
      "lib/crypto/random-id.ts",
      "lib/test/**",
      "__tests__/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.server-e2e.test.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "MemberExpression[object.name='crypto'][property.name='randomUUID'], MemberExpression[computed=true][object.name='crypto'][property.value='randomUUID']",
          message: "Do not use the global crypto.randomUUID() (missing on Hermes). Use randomUUID from @/lib/crypto/random-id.",
        },
        {
          selector:
            "MemberExpression[property.name='randomUUID'][object.type='MemberExpression'][object.object.name='globalThis'][object.property.name='crypto'], MemberExpression[computed=true][property.value='randomUUID'][object.type='MemberExpression'][object.object.name='globalThis'][object.property.name='crypto']",
          message: "Do not use globalThis.crypto.randomUUID() (missing on Hermes). Use randomUUID from @/lib/crypto/random-id.",
        },
      ],
    },
  },
  {
    files: ["e2e/**/*.e2e.cjs", "e2e/harness/**/*.cjs", "e2e/harness/**/*.mjs", ".detoxrc.cjs", "e2e/jest.config.cjs"],
    languageOptions: {
      globals: {
        describe: "readonly",
        it: "readonly",
        test: "readonly",
        expect: "readonly",
        beforeAll: "readonly",
        afterAll: "readonly",
        beforeEach: "readonly",
        afterEach: "readonly",
        device: "readonly",
        element: "readonly",
        by: "readonly",
        waitFor: "readonly",
        Buffer: "readonly",
        fetch: "readonly",
        process: "readonly",
        console: "readonly",
        setTimeout: "readonly",
        URL: "readonly",
      },
    },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    ignores: [
      "dist/*",
      "server/**",
      "modules/**/android/**",
      "modules/**/ios/**",
      "coverage/**",
      "artifacts/**",
      ".expo/**",
      "test-vectors/**",
    ],
  },
]);
