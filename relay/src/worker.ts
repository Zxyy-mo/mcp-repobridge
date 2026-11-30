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
//                                                   (the MCP bearer token is checked by the local runtime downstream, unchanged)
//   GET    /relay/:connectorId/attach              runner WebSocket upgrade, pairing secret checked inside the DO
//   POST   /admin/session                          console login (rate-limited, no auth required to attempt)
//   DELETE /admin/session                          console logout (idempotent, no auth required)
//   GET    /admin/connectors                       list all connectors with live status (admin auth)
//   POST   /admin/connectors/:connectorId          provision (admin auth)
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
import { ConnectorRegistry } from "./registry.js";
import { generatePairingSecret as generateSessionToken, sha256Hex } from "./security.js";

export { RelayConnector, ConnectorRegistry };
export type { Env };

const CONNECTOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_COOKIE_NAME = "relay_session";
const SESSION_COOKIE_PATH = "/admin";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      return new Response("ok", { status: 200 });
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

    if (url.pathname === "/admin/session") {
      if (request.method === "POST") return handleLogin(request, env);
      if (request.method === "DELETE") return handleLogout(request, env);
      return jsonResponse(405, { error: "Method not allowed." });
    }

    if (url.pathname.startsWith("/admin/")) {
      if (!(await isAuthorizedAdminRequest(request, env))) {
        return jsonResponse(401, { error: "Missing or invalid admin credentials." });
      }

      if (url.pathname === "/admin/connectors" && request.method === "GET") {
        return handleListConnectors(env);
      }

      const rotateMatch = url.pathname.match(/^\/admin\/connectors\/([^/]+)\/rotate$/);
      if (rotateMatch && request.method === "POST") {
        return dispatchToConnector(env, rotateMatch[1], request);
      }

      const connectorMatch = url.pathname.match(/^\/admin\/connectors\/([^/]+)$/);
      if (connectorMatch && ["GET", "POST", "DELETE"].includes(request.method)) {
        return dispatchToConnector(env, connectorMatch[1], request);
      }

      return jsonResponse(404, { error: "Not found." });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  }
};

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

async function handleListConnectors(env: Env): Promise<Response> {
  const registry = getRegistryStub(env);
  const indexEntries = await registry.list();

  const staleIds: string[] = [];
  const connectors = await Promise.all(
    indexEntries.map(async (entry) => {
      const stub = env.CONNECTOR.get(env.CONNECTOR.idFromName(entry.connectorId));
      try {
        const statusResponse = await stub.fetch(`https://internal/admin/connectors/${encodeURIComponent(entry.connectorId)}`);
        const status = (await statusResponse.json()) as {
          provisioned: boolean;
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
          label: entry.label,
          createdAt: entry.createdAt,
          rotatedAt: entry.rotatedAt,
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

  return jsonResponse(200, { connectors: connectors.filter((entry) => entry !== null) });
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (!env.RELAY_ADMIN_TOKEN) {
    return jsonResponse(500, { error: "Worker is missing its RELAY_ADMIN_TOKEN secret." });
  }
  const registry = getRegistryStub(env);
  const lock = await registry.checkLoginLock();
  if (lock.locked) return lockedResponse(lock.retryAfterMs);

  const body = await readJsonBody(request);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!timingSafeStringEquals(password, env.RELAY_ADMIN_TOKEN)) {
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
  const response = jsonResponse(429, { error: `Too many failed attempts. Try again in ${retryAfterSeconds}s.` });
  response.headers.set("Retry-After", String(retryAfterSeconds));
  return response;
}

async function isAuthorizedAdminRequest(request: Request, env: Env): Promise<boolean> {
  const authorization = request.headers.get("Authorization");
  const bearerToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
  if (bearerToken && env.RELAY_ADMIN_TOKEN && timingSafeStringEquals(bearerToken, env.RELAY_ADMIN_TOKEN)) {
    return true;
  }

  const sessionToken = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE_NAME];
  if (!sessionToken) return false;
  return getRegistryStub(env).validateSession(await sha256Hex(sessionToken));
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

function timingSafeStringEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await request.text();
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
