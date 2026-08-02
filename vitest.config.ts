import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Blanks real credentials before any test imports src/config.ts, so the
    // suite can never reach a live external service. See test/setup.ts.
    setupFiles: ["test/setup.ts"],
  },
});
