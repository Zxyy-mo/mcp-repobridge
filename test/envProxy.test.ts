import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProxyWebSocketAgent,
  formatNetworkError,
  proxyAwareFetch,
  resolveEnvProxyUrl,
  shouldBypassProxy
} from "../src/net/envProxy.js";

describe("envProxy", () => {
  const servers: http.Server[] = [];
  const savedEnv = { ...process.env };

  afterEach(async () => {
    for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("always bypasses loopback addresses and respects NO_PROXY rules", () => {
    const env = {
      https_proxy: "http://127.0.0.1:7890",
      no_proxy: "internal.local, .corp.example, exact.example:8443"
    };
    expect(shouldBypassProxy(new URL("http://127.0.0.1:8765/mcp"), env)).toBe(true);
    expect(shouldBypassProxy(new URL("http://localhost:8765/mcp"), env)).toBe(true);
    expect(shouldBypassProxy(new URL("http://[::1]:8765/mcp"), env)).toBe(true);
    expect(shouldBypassProxy(new URL("https://internal.local/a"), env)).toBe(true);
    expect(shouldBypassProxy(new URL("https://api.corp.example/a"), env)).toBe(true);
    expect(shouldBypassProxy(new URL("https://exact.example:8443/a"), env)).toBe(true);
    expect(shouldBypassProxy(new URL("https://exact.example:443/a"), env)).toBe(false);
    expect(resolveEnvProxyUrl(new URL("https://relay.workers.dev/healthz"), env)?.origin).toBe("http://127.0.0.1:7890");
    expect(resolveEnvProxyUrl(new URL("wss://relay.workers.dev/relay/a/attach"), env)?.origin).toBe("http://127.0.0.1:7890");
    expect(createProxyWebSocketAgent("ws://127.0.0.1:8765/relay/a/attach", env)).toBeUndefined();
    expect(createProxyWebSocketAgent("wss://relay.workers.dev/relay/a/attach", env)).toBeDefined();
  });

  it("routes non-loopback HTTP requests through HTTP_PROXY and handles 204 responses", async () => {
    const seenUrls: string[] = [];
    const proxyServer = http.createServer((req, res) => {
      seenUrls.push(req.url ?? "");
      if (req.url === "http://relay.example.invalid/empty") {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: req.url, auth: req.headers.authorization }));
    });
    servers.push(proxyServer);
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = proxyServer.address();
    if (!addr || typeof addr === "string") throw new Error("Proxy failed to listen");

    process.env.HTTP_PROXY = `http://127.0.0.1:${addr.port}`;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    const okRes = await proxyAwareFetch("http://relay.example.invalid/admin/connectors/demo", {
      method: "GET",
      headers: { Authorization: "Bearer secret" },
      redirect: "manual"
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      proxied: "http://relay.example.invalid/admin/connectors/demo",
      auth: "Bearer secret"
    });

    const emptyRes = await proxyAwareFetch("http://relay.example.invalid/empty", {
      method: "DELETE",
      redirect: "manual"
    });
    expect(emptyRes.status).toBe(204);
    expect(seenUrls).toEqual([
      "http://relay.example.invalid/admin/connectors/demo",
      "http://relay.example.invalid/empty"
    ]);
  });

  it("unwraps Error.cause details cleanly in formatNetworkError", () => {
    const inner = Object.assign(new Error("connect ETIMEDOUT 104.21.0.1:443"), { code: "ETIMEDOUT" });
    const outer = new TypeError("fetch failed", { cause: inner });
    expect(formatNetworkError(outer)).toContain("ETIMEDOUT");
  });
});
