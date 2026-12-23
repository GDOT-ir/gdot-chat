import path from "node:path";
import { defineConfig } from "vitest/config";

import base from "./vitest.config";

/**
 * Server E2E: real API + Postgres (docker) + several real client stacks.
 *   npm run test:server-e2e
 * Set GDOT_SERVER_E2E_API_URL=http://127.0.0.1:PORT/v1 to reuse a running Testing API.
 */
const baseAlias = (base.resolve?.alias ?? {}) as Record<string, string>;

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["lib/**/*.server-e2e.test.ts"],
    exclude: ["**/node_modules/**"],
    globalSetup: ["lib/test/server-e2e/global-setup.ts"],
    setupFiles: ["lib/test/setup.ts", "lib/test/server-e2e/setup-env.ts"],
    testTimeout: 120_000,
    hookTimeout: 240_000,
    fileParallelism: false,
  },
  resolve: {
    ...base.resolve,
    alias: {
      ...baseAlias,
      // httpFetch must use fetch() in node (no XMLHttpRequest).
      "react-native": path.resolve(import.meta.dirname, "lib/test/server-e2e/react-native-web-stub.ts"),
    },
  },
});
