import type { Env as WorkerEnv } from "../src/worker.js";

// This installed @cloudflare/vitest-pool-workers version types `env` from
// "cloudflare:test" as the global Cloudflare.Env namespace interface (the
// same convention `wrangler types` uses), not a "cloudflare:test"-scoped
// ProvidedEnv. Extend it so env.CONNECTOR etc. are typed in tests.
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}
