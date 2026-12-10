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
