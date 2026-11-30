import { defineConfig } from "vitest/config";

// Scoped explicitly: relay/ is a separate npm package with its own
// vitest.config.ts that runs inside the Cloudflare Workers runtime via
// @cloudflare/vitest-pool-workers. Without this include/exclude, Vitest's
// default glob would also pick up relay/test/**, which imports
// "cloudflare:test" and fails under the default Node pool used here.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["relay/**", "node_modules/**"]
  }
});
