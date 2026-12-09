import fs from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { readBoundedResponseBytes } from "../src/net/boundedResponse.js";
import {
  createProxyWebSocketAgent,
  formatNetworkError,
  normalizeRelayProxyUrl,
  parseWindowsProxyServer,
  proxyAwareFetch,
  proxyEnvOverride,
  resolveEnvProxyUrl,
  shouldBypassProxy
} from "../src/net/envProxy.js";
import { startStudioServer, type RunningStudioServer } from "../src/studio/studioServer.js";
import { privateFixture } from "./helpers.js";

describe("envProxy", () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];
  let studio: RunningStudioServer | undefined;
  const savedEnv = { ...process.env };

  afterEach(async () => {
    if (studio) {
      await studio.close().catch(() => undefined);
      studio = undefined;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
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

  it("returns proxied headers before the body ends and cancels abandoned reads", async () => {
    let finishResponse!: () => void;
    let notifyClosed: (() => void) | undefined;
    const proxyServer = http.createServer((_req, res) => {
      finishResponse = () => res.end("after");
      const notify = notifyClosed;
      res.once("close", () => notify?.());
      res.writeHead(200);
      res.write("before");
    });
    servers.push(proxyServer);
    proxyServer.listen(0, "127.0.0.1");
    await once(proxyServer, "listening");
    const address = proxyServer.address() as { port: number };
    process.env.HTTP_PROXY = `http://127.0.0.1:${address.port}`;
    process.env.NO_PROXY = "";

    const response = await proxyAwareFetch("http://relay.example.invalid/stream", { signal: AbortSignal.timeout(2000) });
    finishResponse();
    expect(await response.text()).toBe("beforeafter");

    const closed = new Promise<void>((resolve) => { notifyClosed = resolve; });
    const abandoned = await proxyAwareFetch("http://relay.example.invalid/stream", { signal: AbortSignal.timeout(2000) });
    await abandoned.body?.cancel();
    await closed;
  });

  it("cancels a response as soon as its byte budget is reached", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(5)); },
      cancel() { canceled = true; }
    });
    await expect(readBoundedResponseBytes(new Response(body), 4)).rejects.toThrow("4 byte limit");
    expect(canceled).toBe(true);
  });

  it("normalizes explicit proxy URLs, parses Windows proxy strings, and overrides fetch env per call", async () => {
    expect(normalizeRelayProxyUrl("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(normalizeRelayProxyUrl("http://127.0.0.1:7897/")).toBe("http://127.0.0.1:7897");
    expect(normalizeRelayProxyUrl("https://proxy.example.com:8443")).toBe("https://proxy.example.com:8443");
    expect(() => normalizeRelayProxyUrl("socks5://127.0.0.1:7890")).toThrow(/Unsupported proxy protocol/);
    expect(() => normalizeRelayProxyUrl("http://127.0.0.1:7890/path")).toThrow(/must not contain a path/);

    expect(parseWindowsProxyServer("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(parseWindowsProxyServer("http=127.0.0.1:7890;https=127.0.0.1:7897")).toBe("http://127.0.0.1:7897");
    expect(parseWindowsProxyServer("   ")).toBeUndefined();

    const baseEnv = { EXISTING: "1" };
    expect(proxyEnvOverride(undefined, baseEnv)).toBe(baseEnv);
    expect(proxyEnvOverride("   ", baseEnv)).toBe(baseEnv);
    expect(proxyEnvOverride("127.0.0.1:7897", baseEnv)).toMatchObject({
      EXISTING: "1",
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897"
    });

    const proxyServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ viaExplicitOverride: req.url }));
    });
    servers.push(proxyServer);
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = proxyServer.address() as { port: number };

    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;

    const response = await proxyAwareFetch(
      "http://relay.example.invalid/admin/connectors/demo",
      { method: "GET", redirect: "manual" },
      proxyEnvOverride(`http://127.0.0.1:${addr.port}`, {})
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ viaExplicitOverride: "http://relay.example.invalid/admin/connectors/demo" });
  });

  it("exposes authenticated proxy detection and persists/clears per-project relayProxyUrl in Studio", async () => {
    const projectDir = await privateFixture("repobridge-proxy-studio-");
    tempDirs.push(projectDir);

    studio = await startStudioServer({
      port: 0,
      defaultProjectRoot: projectDir,
      bootstrapToken: "proxy-test-token"
    });

    const unauth = await fetch(`${studio.url}/api/network/proxy/detect`);
    expect(unauth.status).toBe(401);

    const headers = {
      Authorization: `Bearer ${studio.bootstrapToken}`,
      "Content-Type": "application/json",
      "X-Studio-Request": "1"
    };
    const detected = await fetch(`${studio.url}/api/network/proxy/detect`, { headers });
    expect(detected.status).toBe(200);
    const detectedBody = (await detected.json()) as { detected: boolean; proxyUrl?: string };
    expect(typeof detectedBody.detected).toBe("boolean");

    const listed = (await (await fetch(`${studio.url}/api/projects`, { headers })).json()) as {
      projects: Array<{ id: string; relayProxyUrl?: string }>;
    };
    const projectId = listed.projects[0].id;
    expect(listed.projects[0].relayProxyUrl).toBeUndefined();

    const patched = await fetch(`${studio.url}/api/projects/${projectId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ relayProxyUrl: "127.0.0.1:7897" })
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { project: { relayProxyUrl?: string } }).project.relayProxyUrl).toBe(
      "http://127.0.0.1:7897"
    );

    const cleared = await fetch(`${studio.url}/api/projects/${projectId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ relayProxyUrl: "" })
    });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { project: { relayProxyUrl?: string } }).project.relayProxyUrl).toBeUndefined();
  });
});
