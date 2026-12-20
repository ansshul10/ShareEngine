import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      $lib: path.resolve(__dirname, "apps/web/src/lib"),
    },
  },
  test: {
    include: ["apps/**/*.test.ts", "bench/**/*.test.ts", "bench/**/*.test.mjs"],
  },
});
