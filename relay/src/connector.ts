// RelayConnector is a Durable Object: one instance per connectorId (see
// worker.ts, which derives the instance via idFromName(connectorId)).
//
// It has three jobs:
//  1. Hold pairing-secret state (provision/rotate/revoke), set up by the
//     project owner through the admin API using RELAY_ADMIN_TOKEN.
//  2. Accept one authenticated WebSocket from the local runner
//     (handleAttach) and keep it open.
//  3. Translate each HTTP request on /mcp/:id (handleProxy) into framed
//     messages sent down that WebSocket, then stream the runner's framed
//     response back out as a normal streamed Response.
//
// Hibernation. The runner socket is accepted with the Hibernation WebSocket
// API (ctx.acceptWebSocket). While no request is being proxied this object
// holds no timers and no pending work, so the runtime may evict it from
// memory after ~10s while the socket stays connected, and duration billing
// stops until the next event. The runner's keepalive is answered by the
// runtime itself (setWebSocketAutoResponse) without waking the object.
//
// Anything that must outlive an eviction therefore lives in storage or in
// the socket attachment, never only in a field:
//   storage:    pairingSecretHash, label, createdAt, rotatedAt,
//               lastAttachAt, activeAttachId
//   attachment: { attachId, runner } on each runner socket
// `pending` (requests being proxied right now) is deliberately in memory
// only. Those requests are in flight, which keeps the object resident; the
// awake guard below makes that independent of how the runtime classifies an
// open response stream.

import { DurableObject } from "cloudflare:workers";
import {
  HOP_BY_HOP_HEADERS,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  MAX_REQUEST_BODY_BYTES,
  RELAY_PROTOCOL_VERSION,
  base64ToBytes,
  bytesToBase64,
  filterHeaderPairs,
  parseRunnerToRelayMessage,
  type HeaderPair,
  type RelayToRunnerMessage,
  type ResponseChunkMessage,
  type ResponseEndMessage,
  type ResponseErrorMessage,
  type ResponseHeadMessage
} from "./protocol.js";
import { adminResponse, generatePairingSecret, secretMatchesHash, sha256Hex } from "./security.js";
import type { ConnectorRegistry } from "./registry.js";
import { ConnectorOAuth, ensureOAuthTables, oauthErrorResponse } from "./connectorOAuth.js";
import {
  applyOAuthCors,
  buildWwwAuthenticateHeader,
  matchOAuthAdminRoute,
  matchOAuthRoute,
  OAuthError,
  readJsonObject,
  resolveCanonicalOrigin,
  type ConnectorAuthMode
} from "./oauth.js";

export interface Env {
  CONNECTOR: DurableObjectNamespace<RelayConnector>;
  REGISTRY: DurableObjectNamespace<ConnectorRegistry>;
  RELAY_ADMIN_TOKEN?: string;
  RELAY_ADMIN_PASSWORD?: string;
  RELAY_PUBLIC_ORIGIN?: string;
  RELAY_ADMIN_ORIGIN?: string;
  RELAY_DISABLE_CONSOLE?: string;
  RELAY_OAUTH_ALLOW_LOOPBACK_REDIRECTS?: string;
  RELAY_OAUTH_ALLOW_VERTEX_REDIRECT?: string;
  RELAY_OAUTH_ALLOWED_ORIGINS?: string;
  // Bound only when relay/console has been built and wrangler.toml's
  // [assets] block is active; see worker.ts's static-asset fallback.
  ASSETS?: Pick<Fetcher, "fetch">;
  // Overrides how long a request waits for the runner's response headers.
  // Unset in production (30s); the test suite sets a short value.
  RELAY_HEAD_TIMEOUT_MS?: string;
  // Overrides the interval of the in-flight guard timer, which also emits the
  // SSE heartbeat (see tickInFlightGuard). Unset in production (15s).
  RELAY_STREAM_HEARTBEAT_MS?: string;
}

const DEFAULT_HEAD_TIMEOUT_MS = 30000;
// While any request is in flight this object keeps an interval running. A
// scheduled timer is one of the documented conditions that block
// hibernation, so this makes "never evicted mid-request" a guarantee rather
// than an inference about open response streams. The same tick writes an SSE
// comment into every open event stream: an idle stream is otherwise never
// written to, so a client that disconnected would go unnoticed and keep this
// object awake (and the runner's local request open) forever. A failed
// write ends the request, which is what tells us the client is gone. The
// comment is only written between events (see endsSseEvent): the runner
// splits bodies at arbitrary byte offsets, and a comment landing inside a
// half-sent event would corrupt it.
const DEFAULT_STREAM_HEARTBEAT_MS = 15000;
const SSE_HEARTBEAT = new TextEncoder().encode(": keepalive\n\n");

const CLOSE_REPLACED = 4000;
const CLOSE_ROTATED = 4001;
const CLOSE_REVOKED = 4002;

// The runner is holder-of-a-pairing-secret trusted, not admin trusted, and
// proxied responses are served from the same origin as the admin console.
// These two lists (plus the content-type rule in buildResponseHeaders) are
// what keep a compromised runner from reaching the admin session:
//  - the browser's cookies are never forwarded to it, and
//  - nothing it returns can set cookies, widen CSP, or render as a document.
const REQUEST_HEADER_DENYLIST: ReadonlySet<string> = new Set(["cookie"]);
const RESPONSE_HEADER_DENYLIST: ReadonlySet<string> = new Set([
  "set-cookie",
  "set-cookie2",
  "clear-site-data",
  "content-security-policy",
  "content-security-policy-report-only",
  "service-worker-allowed",
  "strict-transport-security",
  "refresh",
  "content-disposition",
  "x-content-type-options",
  "cache-control"
]);
// The MCP Streamable HTTP transport only ever answers with these.
const PROXIED_CONTENT_TYPES: ReadonlySet<string> = new Set(["application/json", "text/event-stream"]);
// Statuses for which `new Response(body, ...)` throws.
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

type RunnerAttachment = { attachId: string; runner: { name: string; version: string } | null };

type ResponseHead = { status: number; headers: HeaderPair[] };

type PendingProxyRequest = {
  // Which runner connection this request was sent down. Frames and close
  // events from any other connection never touch it.
  attachId: string;
  grantId?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  headTimer: ReturnType<typeof setTimeout> | null;
  headSettled: boolean;
  eventStream: boolean;
  // Last few bytes forwarded (latin1), to tell whether an SSE event is half sent.
  tail: string;
  settleHead: (outcome: ResponseHead | Error) => void;
};

export class RelayConnector extends DurableObject<Env> {
  readonly #oauth: ConnectorOAuth;
  private activeAttachId: string | null = null;
  private readonly pending = new Map<string, PendingProxyRequest>();
  private awakeGuard: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#oauth = new ConnectorOAuth(ctx.storage, env, (grantIds) => this.abortGrantStreams(grantIds));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE_PING, KEEPALIVE_PONG));
    ctx.blockConcurrencyWhile(async () => {
      ensureOAuthTables(ctx.storage.sql);
      this.activeAttachId = ctx.storage.kv.get<string>("activeAttachId") ?? null;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    const mcpMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
    if (mcpMatch) return this.handleMcp(request, mcpMatch[1]);

    const oauthRoute = matchOAuthRoute(url.pathname, request.method);
    if (oauthRoute) return this.#oauth.fetch(request, oauthRoute);

    const attachMatch = url.pathname.match(/^\/relay\/[^/]+\/attach$/);
    if (attachMatch) return this.handleAttach(request);

    if (url.pathname.startsWith("/admin/")) return adminResponse(() => this.handleAdmin(request, url));
    return jsonResponse(404, { error: "Not found." });
  }

  private async handleAdmin(request: Request, url: URL): Promise<Response> {
    const rotateMatch = url.pathname.match(/^\/admin\/connectors\/([^/]+)\/rotate$/);
    if (rotateMatch && request.method === "POST") return this.handleRotate(rotateMatch[1]);

    const adminMatch = url.pathname.match(/^\/admin\/connectors\/([^/]+)$/);
    if (adminMatch) {
      if (request.method === "DELETE") return this.handleRevoke(adminMatch[1]);
      if (request.method === "GET") return this.handleStatus();
      try {
        if (request.method === "POST") return await this.handleProvision(request, adminMatch[1]);
        if (request.method === "PATCH") return await this.handlePatch(request, adminMatch[1]);
      } catch (error) {
        if (error instanceof OAuthError) return jsonResponse(error.status, { error: error.message });
        throw error;
      }
    }

    const oauthAdmin = matchOAuthAdminRoute(url.pathname, request.method);
    if (oauthAdmin) return this.#oauth.admin(request, oauthAdmin);
    return jsonResponse(404, { error: "Not found." });
  }

  // ---- admin operations -------------------------------------------------

  private async handleProvision(request: Request, connectorId: string): Promise<Response> {
    const storage = this.ctx.storage;
    const conflict = () => jsonResponse(409, {
      error: "Connector already provisioned. Use POST /admin/connectors/:id/rotate for a new pairing secret."
    });
    if (storage.kv.get("pairingSecretHash")) return conflict();

    const body = await readJsonObject(request, true);
    if (body.authMode !== undefined && !isConnectorAuthMode(body.authMode)) {
      return jsonResponse(400, { error: "Invalid authMode." });
    }
    const label = typeof body.label === "string" ? body.label.slice(0, 200) : null;
    const authMode = body.authMode ?? "bearer";
    const authGeneration = crypto.randomUUID();
    const pairingSecret = generatePairingSecret();
    const pairingSecretHash = await sha256Hex(pairingSecret);
    if (storage.kv.get("pairingSecretHash")) return conflict();
    const createdAt = new Date().toISOString();
    await storage.put({ pairingSecretHash, label, authMode, authGeneration, createdAt });
    await this.syncRegistry((registry) => registry.recordProvisioned(connectorId, label, createdAt, authMode));
    return jsonResponse(201, { pairingSecret, label, authMode, authGeneration, createdAt });
  }

  private async handlePatch(request: Request, connectorId: string): Promise<Response> {
    const storage = this.ctx.storage;
    const kv = storage.kv;
    const notFound = () => jsonResponse(404, { error: "Connector is not provisioned yet." });
    if (!kv.get("pairingSecretHash")) return notFound();
    const body = await readJsonObject(request);
    if (!kv.get("pairingSecretHash")) return notFound();
    if (body.label !== undefined && body.label !== null && typeof body.label !== "string") {
      return jsonResponse(400, { error: "Invalid connector update." });
    }
    if (body.authMode !== undefined && !isConnectorAuthMode(body.authMode)) {
      return jsonResponse(400, { error: "Invalid authMode." });
    }

    const originalMode = this.#oauth.authMode;
    const originalGeneration = this.#oauth.authGeneration;
    const originalPairingHash = kv.get<string>("pairingSecretHash");
    const authMode = body.authMode ?? originalMode;
    const modeChanged = authMode !== originalMode;
    const planned = body.nextAuthGeneration !== undefined || body.expectedAuthGeneration !== undefined;
    const stale = () => jsonResponse(409, { error: "Connector credentials changed during authentication mode preparation." });
    if (planned) {
      if (!isConnectorAuthMode(body.authMode) ||
        !(typeof body.expectedAuthGeneration === "string" || body.expectedAuthGeneration === null) ||
        typeof body.nextAuthGeneration !== "string" ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(body.nextAuthGeneration) ||
        body.nextAuthGeneration === body.expectedAuthGeneration) {
        return jsonResponse(400, { error: "Invalid authentication mode transition." });
      }
      if ((!modeChanged && authMode !== "oauth") || body.expectedAuthGeneration !== originalGeneration) return stale();
    }
    const verifyLegacyPairing = body.expectedPairingSecret !== undefined;
    if (verifyLegacyPairing && (!planned || !originalPairingHash || typeof body.expectedPairingSecret !== "string" ||
        !await secretMatchesHash(body.expectedPairingSecret, originalPairingHash))) {
      return jsonResponse(403, { error: "Legacy connector pairing was not verified." });
    }
    const nextGeneration = typeof body.nextAuthGeneration === "string" ? body.nextAuthGeneration
      : modeChanged ? crypto.randomUUID() : null;
    const nextPairingSecret = nextGeneration ? generatePairingSecret() : null;
    const nextPairingSecretHash = nextPairingSecret ? await sha256Hex(nextPairingSecret) : null;
    if (!kv.get("pairingSecretHash")) return notFound();
    if ((verifyLegacyPairing && this.activeRunnerSocket()) ||
      this.#oauth.authMode !== originalMode || this.#oauth.authGeneration !== originalGeneration ||
      kv.get<string>("pairingSecretHash") !== originalPairingHash) return stale();
    const label = body.label === undefined ? kv.get<string | null>("label") ?? null : typeof body.label === "string" ? body.label.slice(0, 200) : null;
    const createdAt = kv.get<string>("createdAt") ?? null;
    const now = new Date().toISOString();
    const rotatedAt = nextGeneration ? now : kv.get<string>("rotatedAt") ?? null;
    storage.transactionSync(() => {
      if (body.label !== undefined) kv.put("label", label);
      if (nextGeneration) {
        kv.put("authMode", authMode);
        kv.put("authGeneration", nextGeneration);
        if (nextPairingSecretHash) {
          kv.put("pairingSecretHash", nextPairingSecretHash);
          kv.put("rotatedAt", now);
        }
        this.#oauth.invalidateAuthorization(modeChanged ? undefined : { from: originalGeneration, to: nextGeneration });
      }
    });
    if (nextGeneration) {
      this.failAllPending("Connector authorization changed.");
      await this.detachRunner(CLOSE_ROTATED, "connector authorization changed");
    }
    await this.syncRegistry(async (registry) => {
      await registry.recordUpdated(connectorId, {
        label: body.label === undefined ? undefined : label,
        authMode: body.authMode === undefined ? undefined : authMode
      });
      if (nextGeneration) {
        await registry.recordRotated(connectorId, now);
      }
    });
    return jsonResponse(200, {
      label,
      authMode,
      authGeneration: nextGeneration ?? originalGeneration,
      createdAt,
      rotatedAt,
      ...(nextPairingSecret ? { pairingSecret: nextPairingSecret } : {})
    });
  }

  private async handleRotate(connectorId: string): Promise<Response> {
    const existing = await this.ctx.storage.get<string>("pairingSecretHash");
    if (!existing) {
      return jsonResponse(404, { error: "Connector is not provisioned yet." });
    }
    const pairingSecret = generatePairingSecret();
    const now = new Date().toISOString();
    await this.ctx.storage.put({
      pairingSecretHash: await sha256Hex(pairingSecret),
      rotatedAt: now
    });
    await this.detachRunner(CLOSE_ROTATED, "pairing secret rotated");
    await this.syncRegistry((registry) => registry.recordRotated(connectorId, now));
    return jsonResponse(200, {
      pairingSecret,
      rotatedAt: now,
      authMode: this.#oauth.authMode,
      authGeneration: this.#oauth.authGeneration,
      supportsPlannedAuthModeChange: true
    });
  }

  private async handleRevoke(connectorId: string): Promise<Response> {
    await this.ctx.storage.deleteAll();
    ensureOAuthTables(this.ctx.storage.sql);
    // After deleteAll, so an attach that already passed its secret check but
    // has not yet finished is either rejected by the re-check or closed here.
    await this.detachRunner(CLOSE_REVOKED, "connector revoked");
    await this.syncRegistry((registry) => registry.remove(connectorId));
    return new Response(null, { status: 204 });
  }

  // Registry writes are best-effort: they make the admin console's list
  // complete and accurate, but must never block or fail the primary
  // operation above, whose result (this connector's own pairing-secret
  // hash) is the actual security-relevant state.
  private async syncRegistry(operation: (registry: DurableObjectStub<ConnectorRegistry>) => Promise<void>): Promise<void> {
    try {
      const registry = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("registry"));
      await operation(registry);
    } catch (error) {
      console.error("Failed to sync connector registry index:", error);
    }
  }

  private async handleStatus(): Promise<Response> {
    const kv = this.ctx.storage.kv;
    // Derived from the live socket rather than cached in a field, so it stays
    // correct across hibernation and after the runner disconnects.
    const socket = this.activeRunnerSocket();
    return jsonResponse(200, {
      provisioned: Boolean(kv.get("pairingSecretHash")),
      supportsPlannedAuthModeChange: true,
      label: kv.get<string | null>("label") ?? null,
      createdAt: kv.get<string>("createdAt") ?? null,
      rotatedAt: kv.get<string>("rotatedAt") ?? null,
      lastAttachAt: kv.get<string>("lastAttachAt") ?? null,
      ...this.#oauth.adminStatus,
      runnerAttached: socket !== null,
      runner: socket ? (readAttachment(socket)?.runner ?? null) : null
    });
  }

  // ---- runner attach ----------------------------------------------------

  private async handleAttach(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const pairingSecretHash = await this.ctx.storage.get<string>("pairingSecretHash");
    if (!pairingSecretHash) {
      return jsonResponse(404, { error: "Connector is not provisioned." });
    }
    const authorization = request.headers.get("Authorization");
    const secret = authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
    if (!secret || !(await secretMatchesHash(secret, pairingSecretHash))) {
      return jsonResponse(401, { error: "Invalid pairing secret." });
    }
    // The digest above is asynchronous, so a rotate or revoke may have landed
    // in the meantime; the secret we just accepted must still be the current one.
    if ((await this.ctx.storage.get<string>("pairingSecretHash")) !== pairingSecretHash) {
      return jsonResponse(401, { error: "Invalid pairing secret." });
    }

    const attachId = crypto.randomUUID();
    const now = new Date().toISOString();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // No await between here and the end of this block, so two concurrent
    // attaches are serialised and the later one always replaces the earlier.
    this.closeRunnerSockets(CLOSE_REPLACED, "replaced by a new runner connection");
    this.failAllPending("The runner connection was replaced.");
    this.ctx.acceptWebSocket(server, [attachId]);
    server.serializeAttachment({ attachId, runner: null } satisfies RunnerAttachment);
    this.activeAttachId = attachId;

    await this.ctx.storage.put({ activeAttachId: attachId, lastAttachAt: now });
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- HTTP -> WebSocket proxy -----------------------------------------

  private async handleMcp(request: Request, connectorId: string): Promise<Response> {
    if (!this.ctx.storage.kv.get("pairingSecretHash")) {
      return jsonResponse(404, { error: "Connector is not provisioned." });
    }
    if (this.#oauth.authMode === "bearer") return this.handleProxy(request, connectorId);

    const requestOrigin = request.headers.get("Origin");
    const corsOrigin = this.allowedCorsOrigin(requestOrigin);
    const preflight = request.method === "OPTIONS";
    let response: Response;
    try {
      const origin = resolveCanonicalOrigin(request, this.env);
      if (preflight) {
        response = requestOrigin !== null && !corsOrigin
          ? jsonResponse(403, { error: "Origin is not allowed." })
          : new Response(null, { status: 204 });
      } else {
        response = await this.handleOAuthProxy(request, connectorId, origin);
      }
    } catch (error) {
      response = oauthErrorResponse(error);
    }
    applyOAuthCors(response.headers, corsOrigin, preflight);
    return response;
  }

  private allowedCorsOrigin(requestOrigin: string | null): string | null {
    if (requestOrigin === "https://gemini.google.com") return requestOrigin;
    const configured = this.env.RELAY_OAUTH_ALLOWED_ORIGINS?.split(",").map((origin) => origin.trim()) ?? [];
    return requestOrigin && configured.includes(requestOrigin) ? requestOrigin : null;
  }

  private async handleOAuthProxy(request: Request, connectorId: string, origin: string): Promise<Response> {
    const generation = this.#oauth.authGeneration;
    const authorization = request.headers.get("Authorization");
    const token = /^Bearer +([^\s,]+)$/i.exec(authorization ?? "")?.[1];
    if (!token || !generation) return oauthChallenge(origin, connectorId, authorization === null ? undefined : "invalid_token");

    const verification = await this.#oauth.verifyAccessToken(token, origin, connectorId, generation);
    if (!verification.ok || !this.#oauth.isActiveGrant(verification.claims.gid, generation)) {
      return oauthChallenge(origin, connectorId, "invalid_token");
    }
    if (!verification.claims.scope.split(" ").includes("mcp")) {
      return oauthChallenge(origin, connectorId, "insufficient_scope");
    }
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 204,
        headers: { "Cache-Control": "no-store", "X-RepoBridge-Grant-Active": "1" }
      });
    }
    return this.handleProxy(request, connectorId, { origin, generation, grantId: verification.claims.gid });
  }

  private async handleProxy(
    request: Request,
    connectorId: string,
    auth?: { origin: string; generation: string; grantId: string }
  ): Promise<Response> {
    if (!this.activeRunnerSocket()) {
      return jsonResponse(503, { error: "No relay runner is connected for this connector." });
    }

    const bodyBytes = await readBoundedBody(request);
    if (bodyBytes === "too-large") {
      return jsonResponse(413, { error: "Request body exceeds the relay limit." });
    }

    // Body reads yield. Revalidate the grant and mode before dispatching.
    if (auth && !this.#oauth.isActiveGrant(auth.grantId, auth.generation)) {
      return oauthChallenge(auth.origin, connectorId, "invalid_token");
    }
    if (!auth && this.#oauth.authMode === "oauth") {
      let response: Response;
      try {
        response = oauthChallenge(resolveCanonicalOrigin(request, this.env), connectorId, "invalid_token");
      } catch (error) {
        response = oauthErrorResponse(error);
      }
      applyOAuthCors(response.headers, this.allowedCorsOrigin(request.headers.get("Origin")));
      return response;
    }

    // Resolve again: the runner may have been replaced while the body was read.
    const ws = this.activeRunnerSocket();
    const attachId = this.activeAttachId;
    if (!ws || !attachId) {
      return jsonResponse(503, { error: "No relay runner is connected for this connector." });
    }

    const id = crypto.randomUUID();
    const url = new URL(request.url);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      // The client went away or gave up: stop the runner's local request too.
      cancel: () => this.abandonRequest(id)
    });

    const outcome = await new Promise<ResponseHead | Error>((settleHead) => {
      const headTimer = setTimeout(() => this.timeOutRequest(id), this.headTimeoutMs());
      this.pending.set(id, { attachId, grantId: auth?.grantId, controller, headTimer, headSettled: false, eventStream: false, tail: "", settleHead });
      this.refreshAwakeGuard();
      // enable_request_signal (wrangler.toml): the runtime aborts this when it
      // notices the client is gone. On local workerd that happened after a
      // failed write (so the heartbeat bounds it) and not at all for a client
      // that left before the response head, which the head timeout covers.
      request.signal.addEventListener("abort", () => this.abandonRequest(id), { once: true });

      const sent = this.sendFrame(ws, {
        type: "request-start",
        id,
        method: request.method,
        path: url.pathname,
        query: url.search.replace(/^\?/, ""),
        headers: filterHeaderPairs(request.headers.entries()).filter(
          ([name]) => !REQUEST_HEADER_DENYLIST.has(name.toLowerCase())
        ),
        bodyBase64: bodyBytes ? bytesToBase64(bodyBytes) : null
      });
      if (!sent) this.failRequest(id, "The runner connection is not writable.");
    });

    if (outcome instanceof Error) {
      return jsonResponse(502, { error: outcome.message });
    }

    try {
      const headers = buildResponseHeaders(outcome.headers);
      if (NULL_BODY_STATUSES.has(outcome.status) || request.method === "HEAD") {
        // Nothing to stream. The runner's trailing response-end is ignored.
        this.dropPending(id);
        return new Response(null, { status: outcome.status, headers });
      }
      return new Response(readable, { status: outcome.status, headers });
    } catch (error) {
      this.abandonRequest(id);
      return jsonResponse(502, { error: error instanceof Error ? error.message : "Invalid response from the runner." });
    }
  }

  // ---- runner socket events (Hibernation API handlers) ------------------

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string") return;
    const attachment = readAttachment(ws);
    // Frames from a runner that has been replaced or detached are ignored.
    if (!attachment || attachment.attachId !== this.activeAttachId) return;
    const message = parseRunnerToRelayMessage(data);
    if (!message) return;

    switch (message.type) {
      case "hello":
        ws.serializeAttachment({
          attachId: attachment.attachId,
          runner: { name: message.runnerName, version: message.runnerVersion }
        } satisfies RunnerAttachment);
        this.sendFrame(ws, { type: "hello-ack", version: RELAY_PROTOCOL_VERSION, connectorId: message.connectorId });
        break;
      case "response-head":
        this.onResponseHead(ws, attachment.attachId, message);
        break;
      case "response-chunk":
        this.onResponseChunk(ws, attachment.attachId, message);
        break;
      case "response-end":
        this.onResponseEnd(attachment.attachId, message);
        break;
      case "response-error":
        this.onResponseError(attachment.attachId, message);
        break;
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // Complete the closing handshake; a socket we closed ourselves is already closed.
    try {
      ws.close(safeCloseCode(code), "closing");
    } catch {
      // already closed
    }
    await this.onRunnerSocketGone(ws, "The runner disconnected.");
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.onRunnerSocketGone(ws, "The runner socket failed.");
  }

  private async onRunnerSocketGone(ws: WebSocket, reason: string): Promise<void> {
    const attachment = readAttachment(ws);
    if (!attachment) return;
    // Only this connection's own requests fail. A late close of a socket that
    // has already been replaced must not disturb the replacement.
    this.failPendingFor(attachment.attachId, reason);
    if (attachment.attachId === this.activeAttachId) {
      this.activeAttachId = null;
      await this.ctx.storage.delete("activeAttachId");
    }
  }

  private onResponseHead(ws: WebSocket, attachId: string, message: ResponseHeadMessage): void {
    const pending = this.pendingFor(message.id, attachId);
    if (!pending) {
      this.sendFrame(ws, { type: "cancel", id: message.id });
      return;
    }
    if (pending.headSettled) return;
    pending.headSettled = true;
    pending.eventStream = message.headers.some(
      ([name, value]) => name.toLowerCase() === "content-type" && value.split(";")[0].trim().toLowerCase() === "text/event-stream"
    );
    if (pending.headTimer) {
      clearTimeout(pending.headTimer);
      pending.headTimer = null;
    }
    pending.settleHead({ status: message.status, headers: message.headers });
  }

  private onResponseChunk(ws: WebSocket, attachId: string, message: ResponseChunkMessage): void {
    const pending = this.pendingFor(message.id, attachId);
    if (!pending) {
      // The relay no longer tracks this request (client gone, timed out, or
      // state lost): tell the runner to stop producing data for it.
      this.sendFrame(ws, { type: "cancel", id: message.id });
      return;
    }
    if (!pending.headSettled) return;
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(message.dataBase64);
    } catch {
      this.failRequest(message.id, "The runner sent a chunk that is not valid base64.");
      this.sendFrame(ws, { type: "cancel", id: message.id });
      return;
    }
    try {
      pending.controller.enqueue(bytes);
      pending.tail = (pending.tail + latin1Tail(bytes)).slice(-4);
    } catch {
      this.abandonRequest(message.id);
    }
  }

  private onResponseEnd(attachId: string, message: ResponseEndMessage): void {
    const pending = this.pendingFor(message.id, attachId);
    if (!pending || !pending.headSettled) return;
    try {
      pending.controller.close();
    } catch {
      // the client already cancelled
    }
    this.dropPending(message.id);
  }

  private onResponseError(attachId: string, message: ResponseErrorMessage): void {
    if (!this.pendingFor(message.id, attachId)) return;
    this.failRequest(message.id, message.message);
  }

  // ---- pending request bookkeeping -------------------------------------

  private pendingFor(id: string, attachId: string): PendingProxyRequest | undefined {
    const pending = this.pending.get(id);
    return pending && pending.attachId === attachId ? pending : undefined;
  }

  private dropPending(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.headTimer) clearTimeout(pending.headTimer);
    this.pending.delete(id);
    this.refreshAwakeGuard();
  }

  // Ends a request whose peer is gone (client cancelled, or head timeout) and
  // tells the runner to stop the corresponding local request.
  // The response stream is closed as well: to the runtime a response whose
  // body never ends is still a request in flight, which would keep this
  // object resident forever.
  private abandonRequest(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    // Still waiting for the head: release handleProxy, otherwise that request
    // never returns and keeps this object resident forever.
    if (!pending.headSettled) pending.settleHead(new Error("The request was abandoned."));
    this.dropPending(id);
    try {
      pending.controller.close();
    } catch {
      // already cancelled or closed
    }
    this.sendCancel(pending.attachId, id);
  }

  private timeOutRequest(id: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    pending.headTimer = null;
    pending.settleHead(new Error("Timed out waiting for the runner to respond."));
    this.abandonRequest(id);
  }

  // Fails a request with an error the client will see (502 before the head,
  // an aborted stream after it).
  private failRequest(id: string, reason: string): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    const error = new Error(reason);
    if (pending.headSettled) {
      try {
        pending.controller.error(error);
      } catch {
        // the client already cancelled
      }
    } else {
      pending.settleHead(error);
    }
    this.dropPending(id);
  }

  private failPendingFor(attachId: string, reason: string): void {
    for (const [id, pending] of [...this.pending]) {
      if (pending.attachId === attachId) this.failRequest(id, reason);
    }
  }

  private abortGrantStreams(grantIds?: readonly string[]): void {
    const revoked = grantIds && new Set(grantIds);
    for (const [id, pending] of this.pending) {
      if (pending.grantId && (!revoked || revoked.has(pending.grantId))) this.abandonRequest(id);
    }
  }

  private failAllPending(reason: string): void {
    for (const id of [...this.pending.keys()]) this.failRequest(id, reason);
  }

  private refreshAwakeGuard(): void {
    if (this.pending.size > 0 && this.awakeGuard === null) {
      this.awakeGuard = setInterval(() => this.tickInFlightGuard(), this.streamHeartbeatMs());
    } else if (this.pending.size === 0 && this.awakeGuard !== null) {
      clearInterval(this.awakeGuard);
      this.awakeGuard = null;
    }
  }

  private tickInFlightGuard(): void {
    for (const [id, pending] of [...this.pending]) {
      if (!pending.headSettled || !pending.eventStream || !endsSseEvent(pending.tail)) continue;
      try {
        pending.controller.enqueue(SSE_HEARTBEAT);
      } catch {
        this.abandonRequest(id);
      }
    }
  }

  private streamHeartbeatMs(): number {
    const configured = Number(this.env.RELAY_STREAM_HEARTBEAT_MS);
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_STREAM_HEARTBEAT_MS;
  }

  private headTimeoutMs(): number {
    const configured = Number(this.env.RELAY_HEAD_TIMEOUT_MS);
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_HEAD_TIMEOUT_MS;
  }

  // ---- runner sockets ---------------------------------------------------

  private socketFor(attachId: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets(attachId)) {
      if (ws.readyState === WebSocket.OPEN) return ws;
    }
    return null;
  }

  private activeRunnerSocket(): WebSocket | null {
    return this.activeAttachId ? this.socketFor(this.activeAttachId) : null;
  }

  private sendFrame(ws: WebSocket, message: RelayToRunnerMessage): boolean {
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private sendCancel(attachId: string, id: string): void {
    const ws = this.socketFor(attachId);
    if (ws) this.sendFrame(ws, { type: "cancel", id });
  }

  private closeRunnerSockets(code: number, reason: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(code, reason);
      } catch {
        // already closing
      }
    }
  }

  private async detachRunner(code: number, reason: string): Promise<void> {
    this.activeAttachId = null;
    const removal = this.ctx.storage.delete("activeAttachId");
    this.closeRunnerSockets(code, reason);
    this.failAllPending(reason);
    await removal;
  }
}

function readAttachment(ws: WebSocket): RunnerAttachment | null {
  const value = ws.deserializeAttachment() as RunnerAttachment | null | undefined;
  return value && typeof value.attachId === "string" ? value : null;
}

// A Close frame may carry codes (1005/1006/1015) that must never be sent back.
function safeCloseCode(code: number): number {
  return code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000;
}

function latin1Tail(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes.subarray(Math.max(0, bytes.length - 4)));
}

// True at the start of a stream and after a blank line (any mix of LF, CR and
// CRLF), i.e. wherever a comment cannot land inside an event.
function endsSseEvent(tail: string): boolean {
  return tail === "" || tail.replace(/\r\n?/g, "\n").endsWith("\n\n");
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null | "too-large"> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BODY_BYTES) {
      await reader.cancel();
      return "too-large";
    }
    chunks.push(value);
  }
  if (total === 0) return null;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function buildResponseHeaders(pairs: HeaderPair[]): Headers {
  const headers = new Headers();
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || RESPONSE_HEADER_DENYLIST.has(lower)) continue;
    try {
      headers.append(name, value);
    } catch {
      // A header the runtime refuses to represent; dropping it is safer than failing the request.
    }
  }

  const mediaType = (headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!PROXIED_CONTENT_TYPES.has(mediaType)) {
    headers.set("content-type", "application/octet-stream");
    headers.set("content-disposition", "attachment");
  }
  // Even a mislabelled body must not execute on the admin origin: `sandbox`
  // gives any document an opaque origin (no cookies, no same-origin fetch).
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox");
  headers.set("cache-control", "no-store");
  return headers;
}

function isConnectorAuthMode(value: unknown): value is ConnectorAuthMode {
  return value === "bearer" || value === "oauth";
}

function oauthChallenge(origin: string, connectorId: string, error?: "invalid_token" | "insufficient_scope"): Response {
  const forbidden = error === "insufficient_scope";
  const response = jsonResponse(forbidden ? 403 : 401, { error: error ?? "Authorization required." });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("WWW-Authenticate", buildWwwAuthenticateHeader(origin, connectorId, error && {
    code: error, scope: forbidden ? "mcp" : undefined
  }));
  return response;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-content-type-options": "nosniff" }
  });
}
