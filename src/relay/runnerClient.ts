// Local runner: the process a project owner runs on their own machine (or
// wherever the MCP runtime is reachable) that dials out to the relay Worker
// and forwards proxied requests to the local MCP HTTP server.
//
// Nothing here trusts the relay: every frame from the relay is parsed
// through the shared zod schemas in protocol.ts, and headers are filtered
// the same way on both hops so the local runtime's own Origin/Bearer checks
// keep working unchanged. This file never terminates the MCP bearer-token
// check itself; it just forwards the Authorization header byte-for-byte.

import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, type RawData } from "ws";
import { createProxyWebSocketAgent, proxyEnvOverride } from "../net/envProxy.js";
import {
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  RELAY_PROTOCOL_VERSION,
  base64ToBytes,
  bytesToBase64,
  filterHeaderPairs,
  parseRelayToRunnerMessage,
  splitIntoChunks,
  type RequestStartMessage,
  type RunnerToRelayMessage
} from "./protocol.js";

export const RUNNER_NAME = "mcp-repobridge-relay-runner";
export const RUNNER_VERSION = "0.1.0";
export const LOCAL_RELAY_AUTH_HEADER = "x-repobridge-local-relay-auth";

export type RelayRunnerOptions = {
  connectorId: string;
  relayBaseUrl: string;
  proxyUrl?: string;
  pairingSecret: string;
  localMcpUrl: string;
  localRelaySecret?: string;
  reconnectMinDelayMs: number;
  reconnectMaxDelayMs: number;
  headTimeoutMs: number;
  // Period of the keepalive this runner sends. Must be shorter than
  // heartbeatTimeoutMs, the silence after which it gives up on the connection.
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
};

export function buildAttachUrl(relayBaseUrl: string, connectorId: string): string {
  const url = new URL(relayBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/relay/${encodeURIComponent(connectorId)}/attach`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

// Runs until options.signal aborts, reconnecting with exponential backoff
// (plus jitter) whenever the relay connection drops. Connection failures never
// throw: they are reported through options.log so the CLI can keep printing a
// live log (mirrors dist/cli/codexWorker.js's stdout-per-cycle convention).
// Only an invalid configuration is rejected, up front.
export async function runRelayRunner(options: RelayRunnerOptions): Promise<void> {
  if (options.heartbeatIntervalMs >= options.heartbeatTimeoutMs) {
    throw new Error(
      `relay.heartbeatIntervalMs (${options.heartbeatIntervalMs}) must be smaller than relay.heartbeatTimeoutMs ` +
        `(${options.heartbeatTimeoutMs}); otherwise a healthy connection would be dropped as silent.`
    );
  }
  const log = options.log ?? ((): void => undefined);
  const attachUrl = buildAttachUrl(options.relayBaseUrl, options.connectorId);
  let backoffMs = options.reconnectMinDelayMs;

  while (!options.signal?.aborted) {
    try {
      log(`Connecting to ${attachUrl}`);
      await connectOnce(attachUrl, options, log);
      backoffMs = options.reconnectMinDelayMs;
    } catch (error) {
      log(`Relay connection ended: ${errorMessage(error)}`);
    }
    if (options.signal?.aborted) break;
    const jitterMs = Math.floor(Math.random() * Math.min(250, backoffMs));
    const waitMs = Math.min(backoffMs, options.reconnectMaxDelayMs) + jitterMs;
    log(`Reconnecting in ${waitMs}ms`);
    await sleepAbortable(waitMs, options.signal);
    backoffMs = Math.min(backoffMs * 2, options.reconnectMaxDelayMs);
  }
}

function connectOnce(url: string, options: RelayRunnerOptions, log: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const proxyAgent = createProxyWebSocketAgent(url, proxyEnvOverride(options.proxyUrl));
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${options.pairingSecret}` },
      ...(proxyAgent ? { agent: proxyAgent } : {})
    });
    const inFlight = new Map<string, AbortController>();
    let settled = false;
    let lastActivityAt = Date.now();

    // The relay object is allowed to hibernate, so it never pings us. Instead
    // this side sends KEEPALIVE_PING every heartbeatIntervalMs and the edge
    // answers KEEPALIVE_PONG without waking the object. Any inbound frame
    // counts as life; if nothing arrives for heartbeatTimeoutMs the
    // connection is silently dead (a NAT or firewall dropped packets without
    // ever delivering a close), so force a reconnect rather than idle forever
    // believing we are still attached.
    const keepaliveTimer = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.send(KEEPALIVE_PING);
    }, options.heartbeatIntervalMs);
    const staleCheckTimer = setInterval(() => {
      if (Date.now() - lastActivityAt > options.heartbeatTimeoutMs) {
        log("No activity from relay within heartbeat timeout; forcing reconnect.");
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
    }, Math.max(1000, Math.floor(options.heartbeatTimeoutMs / 3)));

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      clearInterval(staleCheckTimer);
      clearInterval(keepaliveTimer);
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      if (error) reject(error);
      else resolve();
    };

    const onAbort = (): void => {
      try {
        ws.close(1000, "runner shutting down");
      } catch {
        // ignore
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    ws.on("open", () => {
      log("Connected to relay.");
      send(ws, {
        type: "hello",
        version: RELAY_PROTOCOL_VERSION,
        connectorId: options.connectorId,
        runnerName: RUNNER_NAME,
        runnerVersion: RUNNER_VERSION
      });
    });

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      lastActivityAt = Date.now();
      if (isBinary) return;
      const text = rawDataToString(raw);
      if (text === KEEPALIVE_PONG) return;
      const message = parseRelayToRunnerMessage(text);
      if (!message) return;
      switch (message.type) {
        case "hello-ack":
          log(`Relay accepted connector "${message.connectorId}".`);
          break;
        case "request-start":
          void handleRequestStart(ws, message, options, inFlight, log);
          break;
        case "cancel": {
          const controller = inFlight.get(message.id);
          inFlight.delete(message.id);
          controller?.abort();
          break;
        }
      }
    });

    ws.on("close", (code: number, reason: Buffer) => {
      finish(new Error(`relay closed the connection (code ${code})${reason.length ? `: ${reason.toString("utf8")}` : ""}`));
    });
    ws.on("error", (error: Error) => finish(error));
  });
}

async function handleRequestStart(
  ws: WebSocket,
  message: RequestStartMessage,
  options: RelayRunnerOptions,
  inFlight: Map<string, AbortController>,
  log: (line: string) => void
): Promise<void> {
  const controller = new AbortController();
  inFlight.set(message.id, controller);
  // Bounds only the wait for response headers. Once fetch() resolves this is
  // cleared, so an intentionally long-lived SSE body is never cut off by it.
  const headTimer = setTimeout(() => controller.abort(), options.headTimeoutMs);

  try {
    const target = new URL(options.localMcpUrl);
    if (message.query) target.search = message.query;

    const headers = new Headers();
    for (const [name, value] of message.headers) {
      if (name.toLowerCase() === LOCAL_RELAY_AUTH_HEADER) continue;
      headers.append(name, value);
    }
    if (options.localRelaySecret) {
      headers.set(LOCAL_RELAY_AUTH_HEADER, options.localRelaySecret);
    }

    const response = await fetch(target, {
      method: message.method,
      headers,
      // Never follow redirects on the credential-bearing local hop so internal
      // auth headers cannot leak to a redirected target.
      redirect: "manual",
      // Cast needed: TS's lib.dom BodyInit union does not structurally
      // accept the generic Uint8Array<ArrayBufferLike> this TS/node
      // combination infers, even though a Uint8Array is a valid body at
      // runtime (undici accepts any ArrayBufferView).
      body: message.bodyBase64 ? (base64ToBytes(message.bodyBase64) as BodyInit) : undefined,
      signal: controller.signal
    });
    clearTimeout(headTimer);

    send(ws, {
      type: "response-head",
      id: message.id,
      status: response.status,
      statusText: response.statusText,
      headers: filterHeaderPairs(response.headers.entries())
    });

    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const piece of splitIntoChunks(value)) {
          send(ws, { type: "response-chunk", id: message.id, dataBase64: bytesToBase64(piece) });
        }
      }
    }
    send(ws, { type: "response-end", id: message.id });
  } catch (error) {
    clearTimeout(headTimer);
    if (inFlight.has(message.id)) {
      log(`Local request ${message.method} ${message.path} failed: ${errorMessage(error)}`);
      send(ws, { type: "response-error", id: message.id, message: errorMessage(error) });
    }
    // else: the relay already canceled this request (downstream client gone)
    // and does not expect a response-error for it.
  } finally {
    inFlight.delete(message.id);
  }
}

function send(ws: WebSocket, message: RunnerToRelayMessage): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(message));
}

function rawDataToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return Buffer.from(new Uint8Array(raw)).toString("utf8");
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    // aborted while sleeping; the caller's loop condition will exit
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
