import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    // Tests open real sockets and spawn real processes; keep files isolated.
    fileParallelism: true,
  },
});
