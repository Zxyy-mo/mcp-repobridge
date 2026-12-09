// Public entry point for the relay Worker.
//
// Routing only: this file decides which Durable Object instance a request
// belongs to and gates every /admin/* route (except the login endpoint
// itself) behind either RELAY_ADMIN_TOKEN or a valid admin console session
// cookie, before anything reaches a Durable Object. Connector-specific state
// and the runner WebSocket live in connector.ts; the cross-connector index
// and login sessions live in registry.ts.
//
// Routes:
//   GET    /healthz                               liveness check, no auth
//   *      /mcp/:connectorId                       ChatGPT-facing MCP endpoint, no Worker-level auth
//                                                   (per-connector OAuth is checked inside the DO)
//   GET    /.well-known/jwks.json                 relay public signing keys
//   *      /.well-known/* and /oauth/c/:id/*      connector OAuth discovery and endpoints
//   GET    /relay/:connectorId/attach              runner WebSocket upgrade, pairing secret checked inside the DO
//   POST   /admin/session                          console login (rate-limited, no auth required to attempt)
//   DELETE /admin/session                          console logout (idempotent, no auth required)
//   GET    /admin/connectors                       list all connectors with live status (admin auth)
//   POST   /admin/connectors/:connectorId          provision (admin auth)
//   PATCH  /admin/connectors/:connectorId          update label or authentication mode (admin auth)
//   *      /admin/connectors/:connectorId/oauth*   manage OAuth clients and grants (admin auth)
//   GET    /admin/connectors/:connectorId          status (admin auth)
//   DELETE /admin/connectors/:connectorId          revoke (admin auth)
//   POST   /admin/connectors/:connectorId/rotate   rotate secret (admin auth)
//   *      (anything else)                          static console assets (env.ASSETS), if configured
//
// "admin auth" accepts either header, checked in this order:
//   Authorization: Bearer <RELAY_ADMIN_TOKEN>   (unchanged, used by scripts/secure_bridge.mjs)
//   Cookie: relay_session=<token>               (set by POST /admin/session, used by the browser console)
// The console is only ever fetched same-origin, and /admin/* sends no CORS
// headers, so a third-party page cannot read admin responses even if it
// could induce a request; SameSite=Strict on the session cookie means such a
// request would not even carry the cookie. See docs/13-worker-relay.md.

import { RelayConnector, type Env } from "./connector.js";
import { ConnectorRegistry, type RelayRateLimit } from "./registry.js";
import { oauthErrorResponse, oauthLimitResponse } from "./connectorOAuth.js";
import { matchOAuthAdminRoute, matchOAuthRoute, OAuthError, parseRelayOrigin, readBoundedText, resolveCanonicalOrigin, type ConnectorAuthMode } from "./oauth.js";
import { adminPassword, adminResponse, generatePairingSecret as generateSessionToken, secretsMatch, sha256Hex } from "./security.js";

export { RelayConnector, ConnectorRegistry };
export type { Env };

const CONNECTOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_COOKIE_NAME = "relay_session";
const SESSION_COOKIE_PATH = "/admin";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RESERVED_PATH = /^\/(?:\.well-known|oauth|mcp|relay|admin|healthz)(?:\/|$)/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      return new Response("ok", { status: 200 });
    }

    if (url.pathname === "/.well-known/jwks.json" && (request.method === "GET" || request.method === "OPTIONS")) {
      return handleJwks(request, env);
    }

    const oauthRoute = matchOAuthRoute(url.pathname, request.method);
    if (oauthRoute) {
      const { connectorId, endpoint } = oauthRoute;
      if (!CONNECTOR_ID_PATTERN.test(connectorId)) return jsonResponse(400, { error: "Invalid connector id." });
      if (endpoint === "register" || endpoint === "authorize") {
        const lane = endpoint === "register" ? "oauth-register" : request.method === "POST" ? "oauth-consent" : "oauth-authorize";
        const retryAfter = await rateLimit(request, env, lane, connectorId);
        if (retryAfter) return oauthLimitResponse("Too many OAuth requests. Try again later.", retryAfter, endpoint === "authorize");
      }
      // Consent redirects belong to the browser. A DO subrequest must not follow them.
      const innerRequest = endpoint === "authorize" ? new Request(request, { redirect: "manual" }) : request;
      return dispatchToConnector(env, connectorId, innerRequest);
    }

    const mcpMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
    if (mcpMatch) {
      return dispatchToConnector(env, mcpMatch[1], request);
    }

    const attachMatch = url.pathname.match(/^\/relay\/([^/]+)\/attach$/);
    if (attachMatch) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected websocket", { status: 426 });
      }
      return dispatchToConnector(env, attachMatch[1], request);
    }

    if (url.pathname.startsWith("/admin/") || url.pathname === "/admin") {
      return adminResponse(async () => {
        if (consoleDisabled(env) && url.pathname === "/admin/session") return jsonResponse(404, { error: "Not found." });
        return checkAdminOrigin(request, env, url) ?? handleAdmin(request, env, url);
      });
    }

    if (RESERVED_PATH.test(url.pathname)) return jsonResponse(404, { error: "Not found." });

    if (env.ASSETS && !consoleDisabled(env)) {
      const rejection = checkAdminOrigin(request, env, url);
      if (rejection) return rejection;
      const asset = await env.ASSETS.fetch(request);
      const result = new Response(asset.body, asset);
      // The dialog's scroll lock injects CSS at runtime. Scripts are bundled assets.
      result.headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
      result.headers.set("X-Frame-Options", "DENY");
      result.headers.set("X-Content-Type-Options", "nosniff");
      result.headers.set("Referrer-Policy", "no-referrer");
      result.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
      if (url.protocol === "https:") result.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      else result.headers.delete("Strict-Transport-Security");
      return result;
    }
    return new Response("Not found", { status: 404 });
  }
};

function consoleDisabled(env: Env): boolean {
  return env.RELAY_DISABLE_CONSOLE === "true" || env.RELAY_DISABLE_CONSOLE === "1";
}

function checkAdminOrigin(request: Request, env: Env, url: URL): Response | undefined {
  const configured = env.RELAY_ADMIN_ORIGIN ?? env.RELAY_PUBLIC_ORIGIN;
  if (configured === undefined) return;
  try {
    const origin = resolveCanonicalOrigin(request, { RELAY_PUBLIC_ORIGIN: configured });
    const browserOrigin = request.headers.get("Origin");
    const host = request.headers.get("Host")?.toLowerCase();
    const explicitPortHost = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    if ((browserOrigin !== null && browserOrigin !== origin) ||
        (host !== undefined && host !== url.host && host !== explicitPortHost)) {
      return jsonResponse(403, { error: "Unexpected admin origin." });
    }
  } catch (error) {
    if (error instanceof OAuthError) return jsonResponse(error.status, { error: error.message });
    throw error;
  }
}

async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/admin/session") {
    const reqOrigin = request.headers.get("Origin");
    if (reqOrigin && reqOrigin !== url.origin) {
      return jsonResponse(403, { error: "Cross-origin admin session request rejected." });
    }
    if (request.method === "POST") return handleLogin(request, env);
    if (request.method === "DELETE") return handleLogout(request, env);
    return jsonResponse(405, { error: "Method not allowed." });
  }

  const authKind = await authorizeAdminRequest(request, env);
  if (authKind instanceof Response) return authKind;
  if (!authKind) {
    return jsonResponse(401, { error: "Missing or invalid admin credentials." });
  }
  const isMutation = request.method !== "GET" && request.method !== "HEAD";
  if (authKind === "cookie" && isMutation) {
    const reqOrigin = request.headers.get("Origin");
    const consoleHeader = request.headers.get("X-Relay-Console");
    if (reqOrigin !== url.origin || consoleHeader !== "1") {
      return jsonResponse(403, { error: "Forbidden cross-origin or missing console CSRF header." });
    }
  }

  if (url.pathname === "/admin/connectors" && request.method === "GET") {
    return handleListConnectors(env, env.RELAY_PUBLIC_ORIGIN === undefined ? url.origin : parseRelayOrigin(env.RELAY_PUBLIC_ORIGIN));
  }

  const rotateMatch = url.pathname.match(/^\/admin\/connectors\/([^/]+)\/rotate$/);
  if (rotateMatch && request.method === "POST") {
    return dispatchToConnector(env, rotateMatch[1], request);
  }

  const connectorMatch = url.pathname.match(/^\/admin\/connectors\/([^/]+)$/);
  if (connectorMatch && ["GET", "POST", "PATCH", "DELETE"].includes(request.method)) {
    return dispatchToConnector(env, connectorMatch[1], request);
  }

  const oauthAdmin = matchOAuthAdminRoute(url.pathname, request.method);
  if (oauthAdmin) return dispatchToConnector(env, oauthAdmin.connectorId, request);

  return jsonResponse(404, { error: "Not found." });
}

function dispatchToConnector(env: Env, connectorId: string, request: Request): Response | Promise<Response> {
  if (!CONNECTOR_ID_PATTERN.test(connectorId)) {
    return jsonResponse(400, { error: "Invalid connector id." });
  }
  if (!env.CONNECTOR) {
    return jsonResponse(500, { error: "Worker is missing its CONNECTOR Durable Object binding." });
  }
  const id = env.CONNECTOR.idFromName(connectorId);
  return env.CONNECTOR.get(id).fetch(request);
}

function getRegistryStub(env: Env) {
  return env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
}

async function handleJwks(request: Request, env: Env): Promise<Response> {
  const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "GET, OPTIONS" } });
  }
  try {
    return Response.json({ keys: await getRegistryStub(env).getPublicJwks() }, { headers });
  } catch (error) {
    return oauthErrorResponse(error);
  }
}

async function handleListConnectors(env: Env, publicOrigin: string): Promise<Response> {
  const registry = getRegistryStub(env);
  const indexEntries = await registry.list();

  const staleIds: string[] = [];
  const connectors = await Promise.all(
    indexEntries.map(async (entry) => {
      const stub = env.CONNECTOR.get(env.CONNECTOR.idFromName(entry.connectorId));
      try {
        const statusResponse = await stub.fetch(`https://internal/admin/connectors/${encodeURIComponent(entry.connectorId)}`);
        if (!statusResponse.ok) throw new Error("Connector status unavailable.");
        const status = (await statusResponse.json()) as {
          provisioned: boolean;
          label: string | null;
          createdAt: string;
          rotatedAt: string | null;
          authMode: ConnectorAuthMode;
          authGeneration: string | null;
          oauthGrantCount: number;
          hasStaticOAuthClient: boolean;
          staticOAuthClientId: string | null;
          lastAttachAt: string | null;
          runnerAttached: boolean;
          runner: { name: string; version: string } | null;
        };
        if (!status.provisioned) {
          // The connector's own state is the source of truth; a registry row
          // for an unprovisioned connector is stale (for example a prior
          // revoke's best-effort registry.remove() call failed). Drop it
          // from this response and ask the registry to forget it so future
          // calls self-heal instead of repeating this mismatch forever.
          staleIds.push(entry.connectorId);
          return null;
        }
        return {
          connectorId: entry.connectorId,
          label: status.label,
          createdAt: status.createdAt,
          rotatedAt: status.rotatedAt,
          authMode: status.authMode,
          authGeneration: status.authGeneration,
          oauthGrantCount: status.oauthGrantCount,
          hasStaticOAuthClient: status.hasStaticOAuthClient,
          staticOAuthClientId: status.staticOAuthClientId,
          lastAttachAt: status.lastAttachAt,
          runnerAttached: status.runnerAttached,
          runner: status.runner
        };
      } catch {
        return {
          connectorId: entry.connectorId,
          label: entry.label,
          createdAt: entry.createdAt,
          rotatedAt: entry.rotatedAt,
          authMode: entry.authMode,
          authGeneration: null,
          oauthGrantCount: 0,
          hasStaticOAuthClient: false,
          staticOAuthClientId: null,
          lastAttachAt: null,
          runnerAttached: false,
          runner: null
        };
      }
    })
  );

  if (staleIds.length > 0) {
    await Promise.all(staleIds.map((id) => registry.remove(id).catch(() => undefined)));
  }

  return jsonResponse(200, { publicOrigin, connectors: connectors.filter((entry) => entry !== null) });
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const expectedPassword = adminPassword(env);
  if (!expectedPassword) {
    return jsonResponse(500, { error: "Worker is missing a relay admin password." });
  }
  const retryAfter = await rateLimit(request, env, "console-login");
  if (retryAfter) return adminLimitResponse("Too many login attempts.", retryAfter);
  const registry = getRegistryStub(env);
  const lock = await registry.checkLoginLock();
  if (lock.locked) return lockedResponse(lock.retryAfterMs);

  const body = await readJsonBody(request);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!await secretsMatch(password, expectedPassword)) {
    const failure = await registry.recordLoginFailure();
    if (failure.locked) return lockedResponse(failure.retryAfterMs);
    return jsonResponse(401, { error: "Invalid password." });
  }
  await registry.recordLoginSuccess();

  const token = generateSessionToken();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await registry.createSession(await sha256Hex(token), expiresAt);

  const response = jsonResponse(200, { ok: true });
  const isHttps = new URL(request.url).protocol === "https:";
  response.headers.append("Set-Cookie", buildSessionCookie(token, SESSION_TTL_MS / 1000, isHttps));
  return response;
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const token = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME];
  if (token) {
    const retryAfter = await rateLimit(request, env, "console-session");
    if (retryAfter) return adminLimitResponse("Too many admin session requests.", retryAfter);
    await getRegistryStub(env)
      .deleteSession(await sha256Hex(token))
      .catch(() => undefined);
  }
  const response = jsonResponse(200, { ok: true });
  const isHttps = new URL(request.url).protocol === "https:";
  response.headers.append("Set-Cookie", buildClearCookie(isHttps));
  return response;
}

function lockedResponse(retryAfterMs: number): Response {
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return adminLimitResponse("Too many failed attempts.", retryAfterSeconds);
}

function adminLimitResponse(message: string, retryAfterSeconds: number): Response {
  const response = jsonResponse(429, { error: `${message} Try again in ${retryAfterSeconds}s.` });
  response.headers.set("Retry-After", String(retryAfterSeconds));
  return response;
}

async function rateLimit(request: Request, env: Env, lane: RelayRateLimit, connectorId?: string): Promise<number> {
  // Cloudflare supplies this header. Ignore forwarded address lists, which can
  // include caller-controlled values. Local requests without an IP share a bucket.
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  return getRegistryStub(env).consumeRateLimit(lane, await sha256Hex(ip), connectorId);
}

async function authorizeAdminRequest(request: Request, env: Env): Promise<"bearer" | "cookie" | Response | null> {
  const authorization = request.headers.get("Authorization");
  const bearerToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
  let bearerRetryAfter = 0;
  if (bearerToken && env.RELAY_ADMIN_TOKEN) {
    bearerRetryAfter = await rateLimit(request, env, "admin-bearer");
    if (!bearerRetryAfter && await secretsMatch(bearerToken, env.RELAY_ADMIN_TOKEN)) return "bearer";
  }

  const sessionToken = !consoleDisabled(env) && parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME];
  if (sessionToken) {
    const retryAfter = await rateLimit(request, env, "console-session");
    if (retryAfter) return adminLimitResponse("Too many admin session requests.", retryAfter);
    if (await getRegistryStub(env).validateSession(await sha256Hex(sessionToken))) return "cookie";
  }
  return bearerRetryAfter ? adminLimitResponse("Too many admin Bearer requests.", bearerRetryAfter) : null;
}

function parseCookies(header: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(";")) {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex < 0) continue;
    const name = part.slice(0, separatorIndex).trim();
    const value = part.slice(separatorIndex + 1).trim();
    if (name) result[name] = decodeCookieValue(value);
  }
  return result;
}

function decodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function buildSessionCookie(token: string, maxAgeSeconds: number, isHttps: boolean): string {
  // Path=/admin, not /: the browser then never attaches the session to
  // /mcp/* requests, whose responses come from a runner and are not trusted
  // with the admin session.
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Path=${SESSION_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.floor(maxAgeSeconds)}`
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function buildClearCookie(isHttps: boolean): string {
  const parts = [`${SESSION_COOKIE_NAME}=`, `Path=${SESSION_COOKIE_PATH}`, "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await readBoundedText(request);
    if (!text) return null;
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-content-type-options": "nosniff" }
  });
}
