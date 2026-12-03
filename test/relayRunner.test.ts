import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { KEEPALIVE_PING, KEEPALIVE_PONG } from "../src/relay/protocol.js";
import { LOCAL_RELAY_AUTH_HEADER, runRelayRunner, type RelayRunnerOptions } from "../src/relay/runnerClient.js";

type FakeRelay = {
  port: number;
  nextConnection: () => Promise<WsSocket>;
  close: () => Promise<void>;
};

function startFakeRelay(): Promise<FakeRelay> {
  return new Promise((resolve) => {
    const pendingWaiters: Array<(ws: WsSocket) => void> = [];
    const queue: WsSocket[] = [];
    const wss = new WebSocketServer({ port: 0 }, () => {
      const address = wss.address() as AddressInfo;
      resolve({
        port: address.port,
        nextConnection: () =>
          new Promise((res) => {
            const existing = queue.shift();
            if (existing) res(existing);
            else pendingWaiters.push(res);
          }),
        close: () => new Promise((res) => wss.close(() => res()))
      });
    });
    wss.on("connection", (ws) => {
      const waiter = pendingWaiters.shift();
      if (waiter) waiter(ws);
      else queue.push(ws);
    });
  });
}

// A persistent listener that queues every decoded message. This matters:
// the runner can emit response-head/response-chunk/response-end back to
// back with no real async gap between them, and they can arrive in one
// underlying TCP read. Awaiting `ws.once("message", ...)` sequentially would
// lose messages emitted synchronously before the next `.once()` call
// re-subscribes (the follow-up await only resumes on a later microtask).
// Queuing from a single always-on listener avoids that race entirely.
type MessageQueue = { next: () => Promise<any>; keepalives: () => number };

function queueMessages(ws: WsSocket): MessageQueue {
  const queue: unknown[] = [];
  const waiters: Array<(value: unknown) => void> = [];
  let keepalives = 0;
  ws.on("message", (raw) => {
    const text = raw.toString("utf8");
    // The keepalive is a plain text frame, not JSON.
    if (text === KEEPALIVE_PING) {
      keepalives += 1;
      return;
    }
    const parsed: unknown = JSON.parse(text);
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  return {
    keepalives: () => keepalives,
    next: () => {
      const existing = queue.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    }
  };
}

type FakeLocalServer = {
  port: number;
  abortedPaths: string[];
  close: () => Promise<void>;
};

// Mimics the real mcp-repobridge HTTP server closely enough to exercise the
// runner's header handling, JSON echo, streaming, and cancellation paths
// without depending on the full runtime (Docker/MCP SDK) in a unit test.
// Routes by method, matching the real server: POST carries JSON-RPC calls,
// GET opens the long-lived listen stream, both on the same /mcp path (the
// runner always targets its configured localMcpUrl's path regardless of
// what public path/connector id the request frame carries).
function startFakeLocalServer(): Promise<FakeLocalServer> {
  return new Promise((resolve) => {
    const abortedPaths: string[] = [];
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        const timer = setInterval(() => res.write("data: more\n\n"), 15);
        res.on("close", () => {
          clearInterval(timer);
          if (!res.writableEnded) abortedPaths.push(req.url ?? "");
        });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString("utf8");
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          echo: body ? JSON.parse(body) : null,
          sawHeader: req.headers["x-test-header"] ?? null,
          sawLocalRelayAuth: req.headers[LOCAL_RELAY_AUTH_HEADER] ?? null
        })
      );
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({ port: address.port, abortedPaths, close: () => new Promise((res) => server.close(() => res())) });
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("relay runner client", () => {
  let relay: FakeRelay | undefined;
  let local: FakeLocalServer | undefined;
  let controller: AbortController | undefined;
  let runnerPromise: Promise<void> | undefined;

  afterEach(async () => {
    controller?.abort();
    await runnerPromise?.catch(() => undefined);
    await relay?.close();
    await local?.close();
    relay = undefined;
    local = undefined;
    controller = undefined;
    runnerPromise = undefined;
  });

  function startRunner(overrides: Partial<RelayRunnerOptions> = {}): void {
    controller = new AbortController();
    runnerPromise = runRelayRunner({
      connectorId: "test-connector",
      relayBaseUrl: `http://127.0.0.1:${relay!.port}`,
      pairingSecret: "test-secret",
      localMcpUrl: `http://127.0.0.1:${local!.port}/mcp`,
      reconnectMinDelayMs: 20,
      reconnectMaxDelayMs: 100,
      headTimeoutMs: 2000,
      heartbeatIntervalMs: 60000,
      heartbeatTimeoutMs: 120000,
      signal: controller.signal,
      log: () => undefined,
      ...overrides
    });
  }

  it("sends hello on connect and proxies a POST request end to end", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    startRunner();

    const ws = await relay.nextConnection();
    const messages = queueMessages(ws);
    const hello = await messages.next();
    expect(hello).toMatchObject({ type: "hello", connectorId: "test-connector" });

    ws.send(JSON.stringify({
      type: "request-start",
      id: "req-1",
      method: "POST",
      path: "/mcp",
      query: "",
      headers: [["content-type", "application/json"], ["x-test-header", "abc"]],
      bodyBase64: Buffer.from(JSON.stringify({ hello: "world" })).toString("base64")
    }));

    const head = await messages.next();
    expect(head).toMatchObject({ type: "response-head", id: "req-1", status: 201 });
    expect(
      head.headers.some(([name, value]: [string, string]) => name.toLowerCase() === "content-type" && value.includes("application/json"))
    ).toBe(true);

    const bodyChunks: Buffer[] = [];
    let message = await messages.next();
    while (message.type === "response-chunk") {
      bodyChunks.push(Buffer.from(message.dataBase64, "base64"));
      message = await messages.next();
    }
    expect(message.type).toBe("response-end");
    expect(JSON.parse(Buffer.concat(bodyChunks).toString("utf8"))).toEqual({
      echo: { hello: "world" },
      sawHeader: "abc",
      sawLocalRelayAuth: null
    });
  });

  it("strips spoofed local relay auth headers from external frames and injects the configured localRelaySecret", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    startRunner({ localRelaySecret: "trusted-local-secret" });

    const ws = await relay.nextConnection();
    const messages = queueMessages(ws);
    await messages.next(); // hello

    ws.send(
      JSON.stringify({
        type: "request-start",
        id: "req-auth-1",
        method: "POST",
        path: "/mcp/test-connector",
        query: "",
        headers: [
          ["content-type", "application/json"],
          ["X-RepoBridge-Local-Relay-Auth", "spoofed-value"]
        ],
        bodyBase64: Buffer.from(JSON.stringify({ ok: true })).toString("base64")
      })
    );

    const head = await messages.next();
    expect(head).toMatchObject({ type: "response-head", id: "req-auth-1", status: 201 });
    const bodyChunks: Buffer[] = [];
    let msg = await messages.next();
    while (msg.type === "response-chunk") {
      bodyChunks.push(Buffer.from(msg.dataBase64, "base64"));
      msg = await messages.next();
    }
    expect(msg.type).toBe("response-end");
    expect(JSON.parse(Buffer.concat(bodyChunks).toString("utf8"))).toMatchObject({
      sawLocalRelayAuth: "trusted-local-secret"
    });
  });

  it("streams multiple chunks for a long-lived response and aborts the local request on cancel", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    startRunner();

    const ws = await relay.nextConnection();
    const messages = queueMessages(ws);
    await messages.next(); // hello

    ws.send(JSON.stringify({
      type: "request-start",
      id: "req-2",
      method: "GET",
      path: "/mcp",
      query: "",
      headers: [],
      bodyBase64: null
    }));

    const head = await messages.next();
    expect(head).toMatchObject({ type: "response-head", id: "req-2", status: 200 });

    const firstChunk = await messages.next();
    expect(firstChunk.type).toBe("response-chunk");
    const secondChunk = await messages.next();
    expect(secondChunk.type).toBe("response-chunk");

    ws.send(JSON.stringify({ type: "cancel", id: "req-2" }));
    await waitFor(() => local!.abortedPaths.length > 0);
  });

  it("sends a keepalive on the configured interval", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    startRunner({ heartbeatIntervalMs: 30, heartbeatTimeoutMs: 5000 });

    const ws = await relay.nextConnection();
    const messages = queueMessages(ws);
    await messages.next(); // hello
    await waitFor(() => messages.keepalives() >= 3);
  });

  it("reconnects when nothing at all arrives from the relay within heartbeatTimeoutMs", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    // The fake relay never answers the keepalive, so the connection looks dead.
    startRunner({ heartbeatIntervalMs: 100, heartbeatTimeoutMs: 400 });

    const ws1 = await relay.nextConnection();
    await queueMessages(ws1).next(); // hello
    const ws2 = await relay.nextConnection();
    expect(await queueMessages(ws2).next()).toMatchObject({ type: "hello" });
  }, 10000);

  it("treats the relay's keepalive reply as life and stays connected", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    startRunner({ heartbeatIntervalMs: 100, heartbeatTimeoutMs: 400 });

    const ws = await relay.nextConnection();
    ws.on("message", (raw) => {
      if (raw.toString("utf8") === KEEPALIVE_PING) ws.send(KEEPALIVE_PONG);
    });
    const outcome = await Promise.race([
      relay.nextConnection().then(() => "reconnected"),
      new Promise<string>((resolve) => setTimeout(() => resolve("stayed"), 2500))
    ]);
    expect(outcome).toBe("stayed");
  }, 10000);

  it("clears the keepalive and watchdog timers of every connection it opens", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    // Track only the two intervals this module creates (recognisable by their
    // delays) so unrelated timers in the test process cannot interfere.
    const keepaliveMs = 30;
    const watchdogMs = Math.max(1000, Math.floor(5000 / 3));
    const created = new Set<unknown>();
    const cleared = new Set<unknown>();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((handler: any, delay?: number, ...rest: any[]) => {
      const timer = realSetInterval(handler, delay, ...rest);
      if (delay === keepaliveMs || delay === watchdogMs) created.add(timer);
      return timer;
    }) as typeof setInterval;
    globalThis.clearInterval = ((timer?: any) => {
      cleared.add(timer);
      return realClearInterval(timer);
    }) as typeof clearInterval;
    try {
      startRunner({ heartbeatIntervalMs: keepaliveMs, heartbeatTimeoutMs: 5000 });
      const ws1 = await relay.nextConnection();
      await queueMessages(ws1).next(); // hello
      ws1.terminate(); // first connection dies, the runner reconnects
      const ws2 = await relay.nextConnection();
      await queueMessages(ws2).next(); // hello again
      controller!.abort();
      await runnerPromise;
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
    expect(created.size).toBe(4); // two connections x (keepalive + watchdog)
    for (const timer of created) expect(cleared.has(timer)).toBe(true);
  });

  it("refuses a keepalive interval that would make healthy connections look silent", async () => {
    await expect(
      runRelayRunner({
        connectorId: "c",
        relayBaseUrl: "http://127.0.0.1:1",
        pairingSecret: "s",
        localMcpUrl: "http://127.0.0.1:1/mcp",
        reconnectMinDelayMs: 10,
        reconnectMaxDelayMs: 10,
        headTimeoutMs: 100,
        heartbeatIntervalMs: 500,
        heartbeatTimeoutMs: 400
      })
    ).rejects.toThrow(/smaller than/);
  });

  it("reconnects with a fresh hello after the relay connection drops", async () => {
    relay = await startFakeRelay();
    local = await startFakeLocalServer();
    startRunner();

    const ws1 = await relay.nextConnection();
    await queueMessages(ws1).next(); // hello
    ws1.terminate();

    const ws2 = await relay.nextConnection();
    const hello2 = await queueMessages(ws2).next();
    expect(hello2).toMatchObject({ type: "hello", connectorId: "test-connector" });
  });
});
