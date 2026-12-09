import { bytesToBase64Url } from "./security.js";

export type ConnectorAuthMode = "bearer" | "oauth";

export type PublicEcJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  alg: "ES256";
  use: "sig";
  kid: string;
};

export type AccessTokenClaims = {
  iss: string;
  sub: string;
  aud: string;
  cid: string;
  gen?: string;
  gid: string;
  client_id: string;
  scope: string;
  token_use: "access";
  iat: number;
  exp: number;
  jti: string;
};

export type OAuthClientSummary = { clientId: string; clientName: string | null; createdAt: number };
export type OAuthGrantSummary = OAuthClientSummary & {
  grantId: string;
  scope: string;
  lastUsedAt: number;
  expiresAt: number;
};

export class OAuthError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message);
  }
}

export function resolveCanonicalOrigin(request: Request, env: { RELAY_PUBLIC_ORIGIN?: string }): string {
  const origin = new URL(request.url).origin;
  const configured = env.RELAY_PUBLIC_ORIGIN;
  if (configured === undefined) return origin;

  const canonical = parseRelayOrigin(configured);
  if (origin !== canonical) throw new OAuthError(421, "invalid_request", "Unexpected relay origin.");
  return canonical;
}

export function parseRelayOrigin(configured: string): string {
  const url = URL.parse(configured);
  if (!url || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(configured) ||
      (url.protocol === "http:" && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(configured))) {
    throw new OAuthError(500, "server_error", "Invalid relay public origin configuration.");
  }
  return url.origin;
}

type RedirectOptions = { allowLoopback?: boolean; allowVertex?: boolean; explicitExactUris?: readonly string[] };
const GOOGLE_REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com"
]);
const VERTEX_REDIRECT = "https://vertexaisearch.cloud.google.com/oauth-redirect";

function parseRedirect(rawUri: string) {
  if (!rawUri || rawUri.length > 2048 || /[#\\\s\u0000-\u001f\u007f]/.test(rawUri)) return null;
  const parts = /^https?:\/\/([^/?]+)([^?]*)(\?.*)?$/i.exec(rawUri);
  if (!parts || parts[1].includes("@")) return null;
  const [, authority, path, query = ""] = parts;
  const url = URL.parse(rawUri);
  if (!url || url.username || url.password) return null;

  // Inspect the raw path before URL parsing normalizes dot segments. Decode
  // only path delimiters, dots, and nested escape markers on repeated passes.
  try {
    decodeURIComponent(path);
  } catch {
    return null;
  }
  let decoded = path;
  for (;;) {
    if (/(^|[/\\])\.\.($|[/\\])/.test(decoded)) return null;
    const next = decoded.replace(/%(2e|2f|5c|25)/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === decoded) break;
    decoded = next;
  }

  const loopback = /^(127\.0\.0\.1|\[::1\])(?::(\d+))?$/.exec(authority);
  const loopbackPort = loopback?.[2] === undefined ? null : Number(loopback[2]);
  const validLoopbackPort = loopbackPort === null || (loopbackPort > 0 && loopbackPort <= 65535);
  const loopbackHost = url.protocol === "http:" && validLoopbackPort && path.length > 0 ? loopback?.[1] : undefined;
  return { url, authority, path, query, loopbackHost, loopbackPort };
}

export function validateRedirectUri(rawUri: string, options: RedirectOptions = {}): boolean {
  const uri = parseRedirect(rawUri);
  if (!uri || (uri.url.protocol !== "https:" && !(options.allowLoopback && uri.loopbackHost))) return false;
  const { explicitExactUris } = options;
  if (explicitExactUris?.length) {
    return explicitExactUris.some((registered) => {
      if (rawUri === registered) return true;
      if (!options.allowLoopback || !uri.loopbackHost) return false;
      const target = parseRedirect(registered);
      return target?.loopbackHost === uri.loopbackHost && target.path === uri.path && target.query === uri.query;
    });
  }
  if (uri.loopbackHost) return uri.loopbackPort !== null;
  if (options.allowVertex && rawUri === VERTEX_REDIRECT) return true;
  return !uri.url.port && uri.authority.toLowerCase() === uri.url.hostname &&
    GOOGLE_REDIRECT_HOSTS.has(uri.url.hostname) && /^\/(r|a)\/.+/.test(uri.path) && /^\/(r|a)\/.+/.test(uri.url.pathname);
}

export async function readBoundedText(request: Request, maxBytes = 16384): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new OAuthError(413, "invalid_request", "Request body exceeds the limit.");
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof OAuthError) throw error;
    throw new OAuthError(400, "invalid_request", "Invalid UTF-8 request body.");
  } finally {
    reader.releaseLock();
  }
}

export async function readJsonObject(request: Request, allowEmpty = false): Promise<Record<string, unknown>> {
  const raw = await readBoundedText(request);
  if (allowEmpty && !raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value)) return value;
  } catch {
    // Invalid JSON and non-object values share the same response.
  }
  throw new OAuthError(400, "invalid_request", "Expected a JSON object.");
}

function formDecode(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, " "));
}

export async function parseFormBodyStrict(request: Request, maxBytes = 16384): Promise<Record<string, string>> {
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!/^application\/x-www-form-urlencoded\s*(?:;\s*charset\s*=\s*(?:"utf-8"|utf-8)\s*)?$/i.test(contentType)) {
    throw new OAuthError(400, "invalid_request", "Expected a UTF-8 form body.");
  }
  const body = await readBoundedText(request, maxBytes);
  const form: Record<string, string> = Object.create(null);
  if (!body) return form;
  try {
    for (const pair of body.split("&")) {
      const separator = pair.indexOf("=");
      if (separator < 1) throw new Error();
      const key = formDecode(pair.slice(0, separator));
      if (Object.hasOwn(form, key)) throw new Error();
      form[key] = formDecode(pair.slice(separator + 1));
    }
    return form;
  } catch {
    throw new OAuthError(400, "invalid_request", "Malformed form or duplicate parameter.");
  }
}

export function parseQueryParamsStrict(url: URL, guardedKeys: ReadonlySet<string>): URLSearchParams {
  for (const key of guardedKeys) {
    if (url.searchParams.getAll(key).length > 1) {
      throw new OAuthError(400, "invalid_request", "Duplicate query parameter.");
    }
  }
  return url.searchParams;
}

export function extractClientCredentials(request: Request, form: Record<string, string>) {
  const authorization = request.headers.get("Authorization");
  if (authorization === null) return { clientId: form.client_id, clientSecret: form.client_secret };
  const match = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
  let clientId: string;
  let clientSecret: string;
  try {
    if (!match || match[1].length % 4 !== 0) throw new Error();
    const decoded = atob(match[1]);
    if (btoa(decoded) !== match[1]) throw new Error();
    const separator = decoded.indexOf(":");
    if (separator < 0 || /[^\x21-\x7e]/.test(decoded)) throw new Error();
    clientId = formDecode(decoded.slice(0, separator));
    clientSecret = formDecode(decoded.slice(separator + 1));
  } catch {
    throw new OAuthError(401, "invalid_client", "Invalid Basic credentials.");
  }
  if (form.client_secret !== undefined || (form.client_id !== undefined && form.client_id !== clientId)) {
    throw new OAuthError(400, "invalid_request", "Competing client credentials.");
  }
  return { clientId, clientSecret };
}

export function isValidPkceChallenge(value: string): boolean {
  return /^[A-Za-z0-9_-]{43,128}$/.test(value);
}

export function isValidPkceVerifier(value: string): boolean {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

export async function computeS256Challenge(verifier: string): Promise<string> {
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export function randomHexId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return prefix + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const P256 = { name: "ECDSA", namedCurve: "P-256" };
const ES256 = { name: "ECDSA", hash: "SHA-256" };

export async function generateEs256SigningKeyPair(): Promise<{ publicJwk: PublicEcJwk; privateJwk: JsonWebKey & { kid: string } }> {
  const keys = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  if (!("publicKey" in keys)) throw new Error("Failed to generate an ES256 key pair.");
  const [publicKey, privateJwk] = await Promise.all([
    crypto.subtle.exportKey("jwk", keys.publicKey),
    crypto.subtle.exportKey("jwk", keys.privateKey)
  ]);
  if (publicKey instanceof ArrayBuffer || privateJwk instanceof ArrayBuffer) throw new Error("Expected JWK key material.");
  const { x, y } = publicKey;
  if (!x || !y) throw new Error("Missing ES256 public key coordinates.");
  const kid = randomHexId("es256-");
  return { publicJwk: { kty: "EC", crv: "P-256", x, y, alg: "ES256", use: "sig", kid }, privateJwk: { ...privateJwk, kid } };
}

function encodeJson(value: object): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

export async function signEs256Jwt(privateJwk: JsonWebKey, kid: string, claims: AccessTokenClaims): Promise<string> {
  const input = `${encodeJson({ alg: "ES256", typ: "at+jwt", kid })}.${encodeJson(claims)}`;
  const key = await crypto.subtle.importKey("jwk", privateJwk, P256, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign(ES256, key, new TextEncoder().encode(input)));
  if (signature.byteLength !== 64) throw new Error("Invalid ES256 signature length.");
  return `${input}.${bytesToBase64Url(signature)}`;
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  if (bytesToBase64Url(bytes) !== value) throw new Error("Invalid base64url encoding.");
  return bytes;
}

function decodeJson(value: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ExpectedToken = {
  issuer: string;
  audience: string;
  connectorId: string;
  authGeneration?: string;
  clockSkewSec?: number;
  nowSec?: number;
};

export type TokenVerification = { ok: true; claims: AccessTokenClaims } | { ok: false; reason: "invalid_token" | "unknown_kid" };

function matchesClaims(value: unknown, expected: ExpectedToken): value is AccessTokenClaims {
  if (!isRecord(value)) return false;
  const { iss, aud, cid, gen, token_use, gid, sub, client_id, scope, jti, exp, iat } = value;
  const now = expected.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = expected.clockSkewSec ?? 0;
  return Number.isFinite(now) && Number.isFinite(skew) && skew >= 0 &&
    iss === expected.issuer && aud === expected.audience && cid === expected.connectorId && token_use === "access" &&
    (expected.authGeneration === undefined || gen === expected.authGeneration) &&
    typeof gid === "string" && gid.length > 0 && typeof sub === "string" && typeof scope === "string" &&
    typeof client_id === "string" && typeof jti === "string" && (gen === undefined || typeof gen === "string") &&
    typeof exp === "number" && typeof iat === "number" && Number.isFinite(exp) && Number.isFinite(iat) &&
    now <= exp + skew && iat <= now + skew && exp > iat && exp - iat <= 3600;
}

export async function verifyEs256Jwt(token: string, jwks: PublicEcJwk[], expected: ExpectedToken): Promise<TokenVerification> {
  const invalid = { ok: false, reason: "invalid_token" } as const;
  if (token.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return invalid;
  const [encodedHeader, encodedClaims, encodedSignature] = token.split(".");
  try {
    const header = decodeJson(decodeBase64Url(encodedHeader));
    if (!isRecord(header) || header.alg !== "ES256" || header.typ !== "at+jwt" ||
        typeof header.kid !== "string" || !header.kid || ["jku", "x5u", "jwk", "crit"].some((name) => Object.hasOwn(header, name))) {
      return invalid;
    }
    const signature = decodeBase64Url(encodedSignature);
    if (signature.byteLength !== 64) return invalid;
    const claims = decodeJson(decodeBase64Url(encodedClaims));
    const jwk = jwks.find((candidate) => candidate.kid === header.kid);
    if (!jwk) return { ok: false, reason: "unknown_kid" };
    const key = await crypto.subtle.importKey("jwk", jwk, P256, false, ["verify"]);
    const input = new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`);
    if (!(await crypto.subtle.verify(ES256, key, signature, input)) || !matchesClaims(claims, expected)) return invalid;
    return { ok: true, claims };
  } catch {
    return invalid;
  }
}

export function connectorResource(origin: string, connectorId: string): string {
  return `${origin}/mcp/${encodeURIComponent(connectorId)}`;
}

export function connectorIssuer(origin: string, connectorId: string): string {
  return `${origin}/oauth/c/${encodeURIComponent(connectorId)}`;
}

export function buildProtectedResourceMetadata(origin: string, connectorId: string) {
  return {
    resource: connectorResource(origin, connectorId),
    authorization_servers: [connectorIssuer(origin, connectorId)],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"]
  };
}

export function buildAuthorizationServerMetadata(origin: string, connectorId: string) {
  const issuer = connectorIssuer(origin, connectorId);
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    jwks_uri: `${origin}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    revocation_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    scopes_supported: ["mcp"],
    authorization_response_iss_parameter_supported: true
  };
}

function quoteHeader(value: string): string {
  return `"${value.replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "\\$&")}"`;
}

export function buildWwwAuthenticateHeader(
  origin: string,
  connectorId: string,
  error?: { code: "invalid_token" | "insufficient_scope"; description?: string; scope?: string }
): string {
  const metadata = `${origin}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(connectorId)}`;
  const parts = [`Bearer realm="mcp"`, `resource_metadata=${quoteHeader(metadata)}`];
  if (error) parts.push(`error=${quoteHeader(error.code)}`);
  if (error?.description) parts.push(`error_description=${quoteHeader(error.description)}`);
  if (error?.scope) parts.push(`scope=${quoteHeader(error.scope)}`);
  return parts.join(", ");
}

export function applyOAuthCors(headers: Headers, origin: string | null, preflight = false): void {
  // The runner cannot set or override the OAuth CORS policy.
  for (const name of [...headers.keys()]) {
    if (name.startsWith("access-control-")) headers.delete(name);
  }
  const vary = headers.get("Vary")?.split(",").map((name) => name.trim().toLowerCase());
  if (!vary?.includes("origin") && !vary?.includes("*")) headers.append("Vary", "Origin");
  if (!origin) return;
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Expose-Headers", "www-authenticate, mcp-session-id");
  if (preflight) {
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id");
  }
}

const ERROR_HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff"
};

function consentHtmlHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    // same-origin ensures native <form method="post"> sends the exact relay Origin
    // (instead of Origin: null under no-referrer) while never leaking Referer cross-origin.
    "Referrer-Policy": "same-origin",
    // Intentionally omit form-action on the zero-JS, base-uri-'none' consent page:
    // Chromium evaluates form-action against the ENTIRE multi-hop redirect chain after
    // a 303 form POST (e.g. relay -> oauth-redirect.googleusercontent.com -> gemini.google.com
    // -> mobile deep link), which silently aborts legitimate OAuth callbacks if restricted.
    // Redirect destinations are strictly enforced server-side by validateRedirectUri().
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff"
  };
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return value.replace(/[&<>"']/g, (char) => entities[char]);
}

function htmlPage(title: string, content: string, status: number, headers: Record<string, string>): Response {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{font:1rem/1.5 system-ui,sans-serif;background:#edf2f7;color:#172338;margin:0;padding:1rem}
main{max-width:36rem;margin:clamp(1rem,8vw,5rem) auto;padding:clamp(1rem,5vw,2rem);background:white;border-radius:1rem}
h1{line-height:1.15}dt,label{font-weight:650}dd{margin:0 0 .8rem;overflow-wrap:anywhere}
input,button{font:inherit;padding:.55rem;border:1px solid #526278;border-radius:.35rem}input{width:100%;box-sizing:border-box;margin:.4rem 0 1rem}
button{cursor:pointer}.approve{background:#193e76;color:white}.error{color:#8b1a1a}
</style></head><body><main><h1>${title}</h1>${content}</main></body></html>`, { status, headers });
}

export function renderConsentPageHtml(input: {
  connectorId: string;
  connectorLabel: string | null;
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  scope: string;
  requestId: string;
  error?: string;
}, status = 200): Response {
  const { connectorId, connectorLabel, clientId, clientName, redirectUri, scope, requestId, error } = input;
  const action = `/oauth/c/${encodeURIComponent(connectorId)}/authorize`;
  return htmlPage("Authorize connector access", `
${error ? `<p role="alert" class="error">${escapeHtml(error)}</p>` : ""}
<dl><dt>Connector</dt><dd>${escapeHtml(connectorLabel ?? connectorId)} <code>(${escapeHtml(connectorId)})</code></dd>
<dt>Client</dt><dd>${escapeHtml(clientName ?? clientId)} <code>(${escapeHtml(clientId)})</code></dd>
<dt>Redirect URI</dt><dd>${escapeHtml(redirectUri)}</dd>
<dt>Scope</dt><dd>${escapeHtml(scope)}</dd></dl>
<form action="${escapeHtml(action)}" method="post">
<input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
<label for="password">Relay admin password</label>
<input id="password" name="password" type="password" autocomplete="current-password">
<button class="approve" type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`, status, consentHtmlHeaders());
}

export function renderOAuthErrorHtml(message: string, status = 400): Response {
  return htmlPage("Authorization unavailable", `<p>${escapeHtml(message)}</p>`, status, ERROR_HTML_HEADERS);
}

export function buildRedirectResponse(redirectUri: string, params: Record<string, string | undefined>): Response {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  return new Response(null, {
    status: 303,
    headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }
  });
}

export type OAuthRoute = { connectorId: string; endpoint: "resource" | "metadata" | "register" | "authorize" | "token" | "revoke" };

export function matchOAuthRoute(path: string, method: string): OAuthRoute | null {
  if (method === "GET" || method === "OPTIONS") {
    const resource = /^\/\.well-known\/oauth-protected-resource\/mcp\/([^/]+)$/.exec(path);
    if (resource) return { connectorId: resource[1], endpoint: "resource" };
    const metadata = /^\/\.well-known\/oauth-authorization-server\/oauth\/c\/([^/]+)$/.exec(path) ??
      /^\/oauth\/c\/([^/]+)\/\.well-known\/(?:oauth-authorization-server|openid-configuration)$/.exec(path);
    if (metadata) return { connectorId: metadata[1], endpoint: "metadata" };
  }
  const action = /^\/oauth\/c\/([^/]+)\/(register|authorize|token|revoke)$/.exec(path);
  if (!action) return null;
  const [, connectorId, endpoint] = action;
  if (endpoint === "authorize" && (method === "GET" || method === "POST")) return { connectorId, endpoint };
  if (method === "POST" && (endpoint === "register" || endpoint === "token" || endpoint === "revoke")) return { connectorId, endpoint };
  return null;
}

export type OAuthAdminRoute = { connectorId: string } & (
  | { action: "status" | "create-client" | "delete-client" }
  | { action: "revoke-grants"; grantId?: string }
);

export function matchOAuthAdminRoute(path: string, method: string): OAuthAdminRoute | null {
  const match = /^\/admin\/connectors\/([^/]+)\/(oauth|oauth-client|oauth-grants)(?:\/([^/]+))?$/.exec(path);
  if (!match) return null;
  const [, connectorId, endpoint, grantId] = match;
  if (endpoint === "oauth-grants" && method === "DELETE") return { connectorId, action: "revoke-grants", grantId };
  if (grantId) return null;
  if (endpoint === "oauth" && method === "GET") return { connectorId, action: "status" };
  if (endpoint === "oauth-client" && method === "POST") return { connectorId, action: "create-client" };
  if (endpoint === "oauth-client" && method === "DELETE") return { connectorId, action: "delete-client" };
  return null;
}
