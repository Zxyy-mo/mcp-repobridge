// The installed @cloudflare/vitest-pool-workers version exposes the newer
// cloudflareTest() Vite plugin API (defineWorkersConfig/poolOptions.workers
// from the docs is not exported by this version) - verified against
// node_modules/@cloudflare/vitest-pool-workers/dist/pool/index.d.mts.
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        // Test-only value; production sets this via `wrangler secret put`.
        // Short head timeout so the timeout path is testable; production uses 30s.
        bindings: { RELAY_ADMIN_TOKEN: "test-admin-token", RELAY_HEAD_TIMEOUT_MS: "1500" }
      }
    })
  ],
  test: {
    include: ["test/**/*.test.ts"]
  }
});
