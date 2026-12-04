import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        // Test-only value; production sets this via `wrangler secret put`.
        // Short head timeout so the timeout path is testable; production uses 30s.
        bindings: {
          RELAY_ADMIN_TOKEN: "test-admin-token",
          RELAY_ADMIN_PASSWORD: "test-admin-password",
          RELAY_HEAD_TIMEOUT_MS: "1500",
          RELAY_PUBLIC_ORIGIN: "https://relay.test",
          RELAY_OAUTH_ALLOWED_ORIGINS: "https://gemini-ui.example"
        }
      }
    })
  ],
  test: {
    include: ["test/**/*.test.ts"]
  }
});
