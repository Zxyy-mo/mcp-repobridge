import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Proxies API calls to a locally running `wrangler dev` (default port 8787)
// so `npm run dev` here gives real HMR against the actual Worker + Durable
// Objects instead of a mocked backend. Production builds ignore this block
// entirely; the built assets are served by that same Worker (see
// relay/wrangler.toml's [assets] block), so no proxy is needed there.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/admin": "http://127.0.0.1:8787",
      "/mcp": "http://127.0.0.1:8787",
      "/relay": "http://127.0.0.1:8787",
      "/healthz": "http://127.0.0.1:8787"
    }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true
  }
});
