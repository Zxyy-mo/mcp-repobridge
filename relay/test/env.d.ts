import type { Env as WorkerEnv } from "../src/worker.js";

// The Cloudflare test plugin and Wrangler use the global Cloudflare.Env
// interface for bindings and typed Durable Object stubs.
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}
