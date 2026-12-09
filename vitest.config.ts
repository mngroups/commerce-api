import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    // PGlite instances are CPU-heavy when many test files run in parallel.
    hookTimeout: 30_000,
    testTimeout: 30_000,
    include: ["{src,api,scripts}/**/__tests__/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "dist/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov", "json-summary"],
      include: ["src/**/*.ts", "api/**/*.ts"],
      exclude: [
        "**/__tests__/**",
        "src/server.ts",
        "src/db/migrate.ts",
        "src/db/migrations/**",
        "src/db/schema/**",
      ],
      thresholds: { lines: 80, statements: 80, functions: 80, branches: 80 },
    },
  },
});
