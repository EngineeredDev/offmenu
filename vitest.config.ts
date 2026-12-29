import { defineConfig } from "vitest/config";

// Dev-only. Exported and in-cluster code never imports vitest; it runs on plain Node.
export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    // .claude/ holds other git worktrees of this repository in the main checkout.
    exclude: ["**/node_modules/**", ".claude/**", "coverage/**"],
    // Each test file in its own child process, as node --test does: process-wide state
    // (process.umask in infra/scripts/lib.ts, env, cwd) never leaks between files.
    pool: "forks",
    isolate: true,
    // node --test has no per-test timeout; the slowest tests here spawn git and Node many times.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      provider: "v8",
      include: ["**/*.ts"],
      exclude: ["**/*.test.ts", "**/node_modules/**", ".claude/**", "*.config.ts", "vitest.setup.ts"],
      reporter: ["text-summary"],
    },
  },
});
