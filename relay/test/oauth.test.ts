import { SELF, env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  computeS256Challenge,
  generateEs256SigningKeyPair,
  resolveCanonicalOrigin,
  signEs256Jwt,
  validateRedirectUri,
  verifyEs256Jwt,
  type AccessTokenClaims,
  type ConnectorAuthMode,
  type OAuthClientSummary,
  type OAuthGrantSummary,
  type PublicEcJwk
} from "../src/oauth.js";
import type { RelayToRunnerMessage } from "../src/protocol.js";
import { bytesToBase64Url, sha256Hex } from "../src/security.js";

const ORIGIN = "https://relay.test";
const GEMINI = "https://gemini.google.com";
const EXTRA_ORIGIN = "https://gemini-ui.example";
const ADMIN_TOKEN = "test-admin-token";
const PASSWORD = "test-admin-password";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECTS = ["", "-sandbox", "-test"].flatMap((suffix) =>
  ["r", "a"].map((path) => `https://oauth-redirect${suffix}.googleusercontent.com/${path}/link?existing=1`)
);
const REDIRECT = REDIRECTS[0];
const STATE = "  literal + %26 %25 & é=  ";
const ERROR_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const CONSENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

type Provision = { pairingSecret: string; label: string | null; authMode: ConnectorAuthMode; authGeneration: string; createdAt: string };
type Client = { client_id: string; client_secret?: string; client_secret_expires_at?: number; redirect_uris: string[] };
type StaticClient = OAuthClientSummary & { clientSecret: string };
type Tokens = { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
type Authorization = { requestId: string; cookie: string; html: string };
type AdminOAuthStatus = { authMode: ConnectorAuthMode; authGeneration: string; staticClient: OAuthClientSummary | null; grants: OAuthGrantSummary[] };

const uid = () => `oauth-${crypto.randomUUID()}`;
const mcpPath = (id: string) => `/mcp/${id}`;
const oauthPath = (id: string) => `/oauth/c/${id}`;
const adminPath = (id: string) => `/admin/connectors/${id}`;
const resourceMetadata = (id: string) => `/.well-known/oauth-protected-resource${mcpPath(id)}`;
const connector = (id: string) => env.CONNECTOR.get(env.CONNECTOR.idFromName(id));
const clientIp = (id: string) => `2001:db8::${id.slice(-8, -4)}:${id.slice(-4)}`;

function call(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  const id = /^\/oauth\/c\/(oauth-[\w-]+)\//.exec(path)?.[1];
  if (id) headers.set("CF-Connecting-IP", clientIp(id));
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers });
}

function admin(path: string, method = "GET", body?: unknown) {
  return call(path, {
    method,
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function provision(id: string, authMode?: ConnectorAuthMode, label?: string) {
  const response = await admin(adminPath(id), "POST", { authMode, label });
  expect(response.status).toBe(201);
  return response.json<Provision>();
}

function registration(id: string, body: unknown) {
  return call(`${oauthPath(id)}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function register(id: string, overrides: Record<string, unknown> = {}) {
  const response = await registration(id, { redirect_uris: REDIRECTS, ...overrides });
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json<Client>();
}

function authorizationUrl(id: string, clientId: string, redirectUri = REDIRECT): string {
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code",
    state: STATE, code_challenge: CHALLENGE, code_challenge_method: "S256"
  });
  return `${oauthPath(id)}/authorize?${params}`;
}

async function begin(id: string, client: Client, redirect = REDIRECT): Promise<Authorization> {
  const response = await call(authorizationUrl(id, client.client_id, redirect));
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Security-Policy")).toBe(CONSENT_CSP);
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const cookie = response.headers.get("Set-Cookie") ?? "";
  expect(cookie).toMatch(/^relay_oauth_csrf=[\w-]+;/);
  expect(cookie).toContain(`Path=${oauthPath(id)}; HttpOnly; SameSite=Lax; Max-Age=600; Secure`);
  expect(cookie).not.toContain("Domain=");
  const html = await response.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  if (!requestId) throw new Error("Missing consent request ID");
  return { requestId, cookie: cookie.split(";")[0], html };
}

function form(path: string, fields: Record<string, string> | string, extraHeaders?: HeadersInit) {
  const headers = new Headers(extraHeaders);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/x-www-form-urlencoded; charset=utf-8");
  return call(path, { method: "POST", body: typeof fields === "string" ? fields : new URLSearchParams(fields), headers, redirect: "manual" });
}

function consent(id: string, auth: Authorization, decision = "approve", password = PASSWORD, origin: string | null = ORIGIN) {
  const headers = new Headers({ Cookie: auth.cookie });
  if (origin !== null) headers.set("Origin", origin);
  return form(`${oauthPath(id)}/authorize`, { request_id: auth.requestId, decision, password }, headers);
}

async function approve(id: string, client: Client, redirectUri = REDIRECT) {
  const response = await consent(id, await begin(id, client, redirectUri));
  expect(response.status).toBe(303);
  const target = new URL(response.headers.get("Location") ?? "");
  expect(target.searchParams.get("state")).toBe(STATE);
  expect(target.searchParams.get("iss")).toBe(`${ORIGIN}${oauthPath(id)}`);
  expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
  const code = target.searchParams.get("code");
  if (!code) throw new Error("Missing authorization code");
  return code;
}

function clientForm(client: Client) {
  return { client_id: client.client_id, ...(client.client_secret === undefined ? {} : { client_secret: client.client_secret }) };
}

function codeForm(code: string, redirectUri = REDIRECT) {
  return { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: VERIFIER };
}

function token(id: string, fields: Record<string, string> | string, headers?: HeadersInit) {
  return form(`${oauthPath(id)}/token`, fields, headers);
}

async function exchange(id: string, client: Client, code: string, redirectUri = REDIRECT) {
  return readTokens(await token(id, { ...clientForm(client), ...codeForm(code, redirectUri) }));
}

async function readTokens(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  const tokens = await response.json<Tokens>();
  expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 900, scope: "mcp" });
  return tokens;
}

function refresh(id: string, client: Client, refreshToken: string, fields: Record<string, string> = {}) {
  return token(id, { ...clientForm(client), grant_type: "refresh_token", refresh_token: refreshToken, ...fields });
}

function revoke(id: string, client: Client, value: string) {
  return form(`${oauthPath(id)}/revoke`, { ...clientForm(client), token: value });
}

function bearer(value: string): HeadersInit {
  return { Authorization: `Bearer ${value}`, Origin: GEMINI };
}

function edge(id: string, value: string) {
  return call(mcpPath(id), { headers: bearer(value) });
}

function decodeClaims(token: string): AccessTokenClaims {
  const payload = atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(payload, (char) => char.charCodeAt(0)))) as AccessTokenClaims;
}

async function attach(id: string, pairingSecret: string) {
  const response = await call(`/relay/${id}/attach`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("Missing runner WebSocket");
  const frames: RelayToRunnerMessage[] = [];
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") frames.push(JSON.parse(event.data) as RelayToRunnerMessage);
  });
  socket.accept();
  return { socket, frames };
}

async function waitForFrame<T extends RelayToRunnerMessage["type"]>(
  runner: Awaited<ReturnType<typeof attach>>, type: T
): Promise<Extract<RelayToRunnerMessage, { type: T }>> {
  const deadline = Date.now() + 2000;
  do {
    const index = runner.frames.findIndex((frame) => frame.type === type);
    if (index >= 0) return runner.frames.splice(index, 1)[0] as Extract<RelayToRunnerMessage, { type: T }>;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  throw new Error(`Runner never received ${type}`);
}

function send(runner: Awaited<ReturnType<typeof attach>>, frame: Record<string, unknown>) {
  runner.socket.send(JSON.stringify(frame));
}

describe("OAuth discovery and routing", () => {
  it("isolates legacy and OAuth connectors and challenges unauthenticated calls while the runner is offline", async () => {
    const legacy = uid();
    const oauth = uid();
    const missing = uid();
    expect(await provision(legacy)).toMatchObject({ authMode: "bearer", authGeneration: expect.any(String) });
    await provision(oauth, "oauth");
    for (const id of [legacy, missing]) {
      for (const path of [resourceMetadata(id), `/.well-known/oauth-authorization-server${oauthPath(id)}`, `${oauthPath(id)}/.well-known/openid-configuration`]) {
        const response = await call(path);
        expect(response.status).toBe(404);
        expect(response.headers.get("Content-Type")).toContain("application/json");
      }
      expect((await registration(id, { redirect_uris: REDIRECTS })).status).toBe(404);
    }
    expect((await call(mcpPath(legacy))).status).toBe(503);
    expect((await call(mcpPath(missing))).status).toBe(404);
    const response = await call(mcpPath(oauth), { headers: { Origin: GEMINI } });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(`Bearer realm="mcp", resource_metadata="${ORIGIN}${resourceMetadata(oauth)}"`);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(GEMINI);
    expect(response.headers.get("Vary")).toContain("Origin");
    expect(response.headers.get("Access-Control-Expose-Headers")).toBe("www-authenticate, mcp-session-id");
  });

  it("serves all four metadata paths and public-only JWKS with their preflights", async () => {
    const id = uid();
    await provision(id, "oauth");
    const issuer = `${ORIGIN}${oauthPath(id)}`;
    const metadata = {
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`, revocation_endpoint: `${issuer}/revoke`, jwks_uri: `${ORIGIN}/.well-known/jwks.json`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      revocation_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      scopes_supported: ["mcp"], authorization_response_iss_parameter_supported: true
    };
    const paths = [
      resourceMetadata(id),
      `/.well-known/oauth-authorization-server${oauthPath(id)}`,
      `${oauthPath(id)}/.well-known/oauth-authorization-server`,
      `${oauthPath(id)}/.well-known/openid-configuration`,
      "/.well-known/jwks.json"
    ];
    for (const [index, path] of paths.entries()) {
      const response = await call(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.get("Cache-Control")).toBe(index === 4 ? "public, max-age=300" : "public, max-age=60");
      const options = await call(path, { method: "OPTIONS" });
      expect(options.status).toBe(204);
      expect(options.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(options.headers.get("Access-Control-Allow-Methods")).toBe("GET, OPTIONS");
      if (index === 4) {
        const { keys } = await response.json<{ keys: PublicEcJwk[] }>();
        expect(keys.length).toBeGreaterThan(0);
        for (const key of keys) {
          expect(key).toEqual({
            kty: "EC", crv: "P-256", alg: "ES256", use: "sig", x: expect.any(String), y: expect.any(String),
            kid: expect.stringMatching(/^es256-[a-f0-9]{16}$/)
          });
        }
      } else {
        expect(await response.json()).toEqual(index === 0 ? {
          resource: `${ORIGIN}${mcpPath(id)}`, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: ["mcp"]
        } : metadata);
      }
    }
  });

  it("migrates a pre-OAuth index and publishes only active and recently retired keys across eviction", async () => {
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName(uid()));
    await registry.recordProvisioned("legacy", "Before OAuth", "2024-01-01T00:00:00.000Z");
    await runInDurableObject(registry, (_instance, state) => {
      state.storage.sql.exec("ALTER TABLE connectors DROP COLUMN auth_mode");
    });
    await evictDurableObject(registry);
    expect(await registry.list()).toEqual([{
      connectorId: "legacy", label: "Before OAuth", authMode: "bearer", createdAt: "2024-01-01T00:00:00.000Z", rotatedAt: null
    }]);
    await registry.recordUpdated("legacy", { label: null, authMode: "oauth" });
    expect((await registry.list())[0]).toMatchObject({ label: null, authMode: "oauth" });

    const [first] = await registry.getPublicJwks();
    await runInDurableObject(registry, (_instance, state) => {
      state.storage.sql.exec("UPDATE oauth_signing_keys SET retired_at = ?, active = 0 WHERE kid = ?", Date.now(), first.kid);
    });
    const [active, retired] = await registry.getPublicJwks();
    expect(active.kid).not.toBe(first.kid);
    expect(retired).toEqual(first);
    await runInDurableObject(registry, (_instance, state) => {
      state.storage.sql.exec("UPDATE oauth_signing_keys SET retired_at = ? WHERE kid = ?", Date.now() - 3 * 60 * 60 * 1000, first.kid);
    });
    await evictDurableObject(registry);
    expect(await registry.getPublicJwks()).toEqual([active]);
  });

  it("never gives reserved typo paths to the console and disregards forwarded origins", async () => {
    for (const path of ["/.well-known/nope", "/oauth/nope", "/mcp/a/b", "/relay/nope", "/admin/nope", "/healthz/nope", "/oauth", "/mcp"]) {
      const response = await admin(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
    const id = uid();
    await provision(id, "oauth");
    const response = await call(resourceMetadata(id), { headers: { "X-Forwarded-Host": "evil.example" } });
    expect(await response.json()).toMatchObject({ resource: `${ORIGIN}${mcpPath(id)}` });
    const mismatch = await SELF.fetch(`https://another.test${mcpPath(id)}`, { headers: { "X-Forwarded-Host": "relay.test" } });
    expect(mismatch.status).toBe(421);
    expect((await SELF.fetch(`https://another.test${resourceMetadata(id)}`)).status).toBe(421);
  });

  it("answers preflight before JWT and runner checks and controls allowed origins", async () => {
    const id = uid();
    await provision(id, "oauth");
    for (const origin of [GEMINI, EXTRA_ORIGIN]) {
      const response = await call(mcpPath(id), { method: "OPTIONS", headers: { Origin: origin, Authorization: "Bearer bad" } });
      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(response.headers.get("Access-Control-Allow-Methods")).toContain("POST");
      expect(response.headers.get("Access-Control-Allow-Headers")).toContain("authorization");
    }
    const rejected = await call(mcpPath(id), { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const originless = await call(mcpPath(id), { method: "OPTIONS" });
    expect(originless.status).toBe(204);
    expect(originless.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("OAuth enrollment and browser consent", () => {
  it("uses all six Google redirects, encodes Basic exactly once, and proxies JWTs with response isolation after hibernation", async () => {
    const id = uid();
    const provisioning = await provision(id, "oauth", '<img src=x onerror="explode()">');
    const client = await register(id, { client_name: "<script>explode()</script>" });
    expect(client.redirect_uris).toEqual(REDIRECTS);
    expect(client.client_secret_expires_at).toBe(0);
    const encodedClient = { ...client, client_id: "a+b:% é", client_secret: "secret+: %25 é" };
    const secretHash = await sha256Hex(encodedClient.client_secret);
    await runInDurableObject(connector(id), (_instance, state) => {
      state.storage.sql.exec("UPDATE oauth_clients SET client_id = ?, client_secret_hash = ? WHERE client_id = ?",
        encodedClient.client_id, secretHash, client.client_id);
    });
    const auth = await begin(id, encodedClient, REDIRECTS[5]);
    expect(auth.html).toContain("&lt;img src=x onerror=&quot;explode()&quot;&gt;");
    expect(auth.html).toContain("&lt;script&gt;explode()&lt;/script&gt;");
    expect(auth.html).toContain(`action="${oauthPath(id)}/authorize"`);
    expect(auth.html).not.toContain("<script>");
    const approval = await consent(id, auth);
    expect(approval.status).toBe(303);
    expect(approval.headers.get("Cache-Control")).toBe("no-store");
    expect(approval.headers.get("Referrer-Policy")).toBe("no-referrer");
    const location = new URL(approval.headers.get("Location") ?? "");
    expect(location.searchParams.get("existing")).toBe("1");
    expect(location.searchParams.get("state")).toBe(STATE);
    expect(location.searchParams.get("iss")).toBe(`${ORIGIN}${oauthPath(id)}`);
    const encodeBasic = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
    const authorization = `Basic ${btoa(`${encodeBasic(encodedClient.client_id)}:${encodeBasic(encodedClient.client_secret)}`)}`;
    const tokens = await readTokens(await token(id, codeForm(location.searchParams.get("code") ?? "", REDIRECTS[5]), { Authorization: authorization }));
    expect(decodeClaims(tokens.access_token)).toMatchObject({
      iss: `${ORIGIN}${oauthPath(id)}`, sub: "owner", aud: `${ORIGIN}${mcpPath(id)}`, cid: id, gen: provisioning.authGeneration,
      client_id: encodedClient.client_id, token_use: "access", scope: "mcp"
    });
    const runner = await attach(id, provisioning.pairingSecret);
    try {
      await evictDurableObject(connector(id));
      const responsePromise = call(mcpPath(id), {
        method: "POST",
        headers: { ...bearer(tokens.access_token), Cookie: "relay_session=secret", "Content-Type": "application/json" },
        body: '{"ping":true}'
      });
      const request = await waitForFrame(runner, "request-start");
      expect(atob(request.bodyBase64 ?? "")).toBe('{"ping":true}');
      expect(request.headers).toContainEqual(["authorization", `Bearer ${tokens.access_token}`]);
      expect(request.headers.some(([name]) => name === "cookie")).toBe(false);
      send(runner, {
        type: "response-head", id: request.id, status: 200, statusText: "", headers: [
          ["content-type", "text/html"], ["set-cookie", "relay_session=evil"], ["content-security-policy", "default-src *"],
          ["access-control-allow-origin", "*"], ["access-control-allow-credentials", "true"], ["mcp-session-id", "mcp-session"]
        ]
      });
      send(runner, { type: "response-chunk", id: request.id, dataBase64: btoa("<html>test</html>") });
      send(runner, { type: "response-end", id: request.id });
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Security-Policy")).toBe("sandbox");
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(GEMINI);
      expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect(response.headers.get("Mcp-Session-Id")).toBe("mcp-session");
      expect(await response.text()).toBe("<html>test</html>");
    } finally {
      runner.socket.close();
    }
  });

  it("validates redirect, client, PKCE and resource before redirecting for unsupported scope", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const start = authorizationUrl(id, client.client_id);
    const variants = [
      `${start}&state=duplicate`,
      `${start}&%63lient_id=duplicate`,
      `${start}&resource=https://untrusted.test/mcp/a`,
      start.replace("S256", "plain"),
      start.replace(CHALLENGE, "bad"),
      start.replace("=code&", "=token&"),
      `${authorizationUrl(id, "nonexistent")}&scope=read`,
      `${authorizationUrl(id, client.client_id, "https://evil.example/callback")}&scope=read`,
      authorizationUrl(id, client.client_id, REDIRECT.replace("existing=1", "existing=2"))
    ];
    for (const path of variants) {
      const response = await call(path, { redirect: "manual" });
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.get("Content-Security-Policy")).toBe(ERROR_CSP);
    }
    const unknownScope = await call(`${start}&scope=extra`, { redirect: "manual" });
    expect(unknownScope.status).toBe(303);
    expect(new URL(unknownScope.headers.get("Location") ?? "").searchParams.get("error")).toBe("invalid_scope");
  });

  it("rejects forged or repeated consent and redirects denial with the original state and issuer", async () => {
    const id = uid();
    await provision(id, "oauth");
    const auth = await begin(id, await register(id));
    expect((await consent(id, auth, "approve", PASSWORD, null)).status).toBe(403);
    expect((await consent(id, auth, "approve", PASSWORD, GEMINI)).status).toBe(403);
    expect((await consent(id, { ...auth, cookie: "relay_oauth_csrf=wrong" })).status).toBe(403);
    expect((await consent(id, { ...auth, cookie: `${auth.cookie}; ${auth.cookie}` })).status).toBe(403);
    const duplicates = await form(`${oauthPath(id)}/authorize`,
      `request_id=${auth.requestId}&decision=approve&%64ecision=deny`, { Cookie: auth.cookie, Origin: ORIGIN });
    expect(duplicates.status).toBe(400);
    const denied = await consent(id, auth, "deny", "");
    expect(denied.status).toBe(303);
    expect(denied.headers.get("Set-Cookie")).toContain("Max-Age=0");
    const location = new URL(denied.headers.get("Location") ?? "");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe(STATE);
    expect(location.searchParams.get("iss")).toBe(`${ORIGIN}${oauthPath(id)}`);
    expect((await consent(id, auth)).status).toBe(403);
  });

  it("locks after five failures per client without locking static clients, the admin console, or other connectors", async () => {
    const id = uid();
    const other = uid();
    await provision(id, "oauth");
    await provision(other, "oauth");
    const staticResp = await admin(`${adminPath(id)}/oauth-client`, "POST", { clientName: "Static Backup" });
    expect(staticResp.status).toBe(201);
    const staticRaw = await staticResp.json<StaticClient>();
    const staticClient: Client = { client_id: staticRaw.clientId, client_secret: staticRaw.clientSecret, redirect_uris: [] };
    const client = await register(id);
    const auth = await begin(id, client);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const failure = await consent(id, auth, "approve", "incorrect");
      expect(failure.status).toBe(attempt === 5 ? 429 : 401);
      if (attempt < 5) expect(await failure.text()).toContain(`value="${auth.requestId}"`);
      else expect(failure.headers.get("Set-Cookie")).toContain("Max-Age=0");
    }
    expect((await consent(id, auth)).status).toBe(403);
    const locked = await consent(id, await begin(id, client));
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);
    // Locking one DCR client must NOT lock a static client on the same connector (P2-5).
    expect(await approve(id, staticClient, REDIRECT)).toBeTruthy();
    expect((await admin("/admin/session", "POST", { password: PASSWORD })).status).toBe(200);
    expect(await approve(other, await register(other))).toBeTruthy();
    await runInDurableObject(connector(id), (_instance, state) => {
      state.storage.sql.exec("UPDATE oauth_consent_lockout SET locked_until = 1 WHERE client_id = ?", client.client_id);
    });
    expect(await approve(id, client)).toBeTruthy();
  });

  it("rejects the machine token at the OAuth consent page", async () => {
    const id = uid();
    await provision(id, "oauth");
    const auth = await begin(id, await register(id));
    expect((await consent(id, auth, "approve", ADMIN_TOKEN)).status).toBe(401);
    expect((await consent(id, auth)).status).toBe(303);
  });

  it("enforces the shared consent budget for newly registered clients and allows console recovery", async () => {
    const first = uid();
    const second = uid();
    await provision(first, "oauth");
    await provision(second, "oauth");
    const pending = await begin(first, await register(first));
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    await runInDurableObject(registry, (_instance, state) => {
      state.storage.sql.exec(`INSERT INTO oauth_consent_password_state (id, failure_count, expires_at) VALUES (1, 9, ?)
        ON CONFLICT(id) DO UPDATE SET failure_count = excluded.failure_count, expires_at = excluded.expires_at`, Date.now() + 300_000);
    });

    const limited = await consent(first, pending, "approve", "incorrect");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);

    const client = await register(second);
    const denied = await consent(second, await begin(second, client), "deny", "");
    expect(new URL(denied.headers.get("Location") ?? "").searchParams.get("error")).toBe("access_denied");
    expect((await consent(second, await begin(second, client))).status).toBe(429);
    expect((await admin("/admin/session", "POST", { password: PASSWORD })).status).toBe(200);
    expect(await approve(second, client)).toBeTruthy();
  });

  it("validates bounded DCR metadata and evicts only clients without live authorization state", async () => {
    const id = uid();
    await provision(id, "oauth");
    for (const patch of [
      { redirect_uris: [] },
      { redirect_uris: Array(17).fill(REDIRECT) },
      { redirect_uris: ["https://oauth-redirect.googleusercontent.com.evil.test/r/link"] },
      { redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/%2e%2e/link"] },
      { grant_types: ["password"] },
      { response_types: ["token"] },
      { token_endpoint_auth_method: "private_key_jwt" },
      { client_name: "a".repeat(121) }
    ]) {
      expect((await registration(id, { redirect_uris: REDIRECTS, ...patch })).status).toBe(400);
    }
    expect((await registration(id, { redirect_uris: REDIRECTS, overLimit: "a".repeat(16384) })).status).toBe(413);

    const first = await register(id, { token_endpoint_auth_method: "none", grant_types: ["authorization_code"] });
    expect(first.client_secret).toBeUndefined();
    const linkedClient = await register(id, { token_endpoint_auth_method: "client_secret_post" });
    await exchange(id, linkedClient, await approve(id, linkedClient));
    const pendingClient = await register(id);
    const auth = await begin(id, pendingClient);
    const codeClient = await register(id);
    const code = await approve(id, codeClient);
    await runInDurableObject(connector(id), (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec("UPDATE oauth_clients SET created_at = ? WHERE client_id = ?", now - 60_000, first.client_id);
      state.storage.sql.exec(
        "UPDATE oauth_clients SET created_at = ? WHERE client_id IN (?, ?)", now - 120_000, pendingClient.client_id, codeClient.client_id
      );
      for (let index = 4; index < 100; index += 1) {
        state.storage.sql.exec(`INSERT INTO oauth_clients (client_id, redirect_uris_json, token_endpoint_auth_method, auth_generation, created_at)
          SELECT ?, redirect_uris_json, token_endpoint_auth_method, auth_generation, ? FROM oauth_clients WHERE client_id = ?`,
          `filler-${index}`, now - 30_000 + index, first.client_id);
      }
    });
    expect((await registration(id, { redirect_uris: REDIRECTS })).status).toBe(201);
    expect((await call(authorizationUrl(id, first.client_id))).status).toBe(400);
    expect((await call(authorizationUrl(id, linkedClient.client_id))).status).toBe(200);
    expect((await consent(id, auth)).status).toBe(303);
    expect((await exchange(id, codeClient, code)).access_token).toBeTruthy();

    // When all 100 DCR clients have active grants, registration is capped with 429.
    await runInDurableObject(connector(id), (_instance, state) => {
      const generation = state.storage.kv.get<string>("authGeneration") ?? "gen";
      const now = Date.now();
      const rows = state.storage.sql
        .exec<{ client_id: string }>(
          `SELECT c.client_id FROM oauth_clients c
           WHERE c.is_static = 0
             AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)`
        )
        .toArray();
      for (const row of rows) {
        state.storage.sql.exec(
          `INSERT INTO oauth_grants (grant_id, client_id, scope, resource, issuer, refresh_token_hash, auth_generation, created_at, last_used_at, expires_at)
           VALUES (?, ?, 'mcp', ?, ?, ?, ?, ?, ?, ?)`,
          `g-${row.client_id}`,
          row.client_id,
          `${ORIGIN}${mcpPath(id)}`,
          `${ORIGIN}${oauthPath(id)}`,
          `hash-${row.client_id}`,
          generation,
          now,
          now,
          now + 3_600_000
        );
      }
    });
    const limited = await registration(id, { redirect_uris: REDIRECTS });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(limited.headers.get("Retry-After")).toBe("60");
  });

  it("caps pending authorization without evicting active requests and releases expired slots", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const auth = await begin(id, client);
    for (let index = 1; index < 10; index += 1) await begin(id, client);
    const limited = await call(authorizationUrl(id, client.client_id));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
    expect(await limited.text()).toContain("Too many pending authorization requests");
    expect((await consent(id, auth, "deny")).status).toBe(303);
    await begin(id, client);
    await runInDurableObject(connector(id), (_instance, state) => {
      state.storage.sql.exec(`
        UPDATE oauth_pending_auth SET expires_at = 1
        WHERE request_id = (SELECT request_id FROM oauth_pending_auth LIMIT 1)
      `);
    });
    await begin(id, client);
    const pendingCount = await runInDurableObject(connector(id), (_instance, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT count(*) AS count FROM oauth_pending_auth").one().count
    );
    expect(pendingCount).toBe(10);
  });

  it("applies separate request quotas before OAuth registration and consent reach the connector", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const auth = await begin(id, client);
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    await runInDurableObject(registry, (_instance, state) => {
      for (const [lane, count] of [["oauth-register", 60], ["oauth-consent", 60], ["oauth-authorize", 100]] as const) {
        state.storage.sql.exec(`
          INSERT INTO request_rate_limits (bucket, request_count, expires_at) VALUES (?, ?, ?)
          ON CONFLICT(bucket) DO UPDATE SET request_count = excluded.request_count, expires_at = excluded.expires_at
        `, `${lane}:connector:${id}`, count, Date.now() + 60_000);
      }
    });
    const limited = await registration(id, { redirect_uris: REDIRECTS });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "temporarily_unavailable" });
    for (const response of [await call(authorizationUrl(id, client.client_id)), await consent(id, auth)]) {
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBeTruthy();
      expect(await response.text()).toContain("Too many OAuth requests");
    }
  });
});

describe("OAuth token and grant lifecycle", () => {
  it("requires PKCE and exactly one client-auth method and revokes on verified code replay", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const code = await approve(id, client);
    const fields = { ...clientForm(client), ...codeForm(code) };
    const basic = { Authorization: `Basic ${btoa(`${client.client_id}:${client.client_secret}`)}` };
    for (const response of [
      await token(id, fields, basic),
      await token(id, { ...codeForm(code), client_id: "other" }, basic),
      await token(id, `${new URLSearchParams(fields)}&%63ode=extra`),
      await token(id, "client_id=%ff"),
      await token(id, fields, { "Content-Type": "application/json" }),
      await token(id, { ...fields, code_verifier: "A".repeat(43) }),
      await token(id, { ...fields, redirect_uri: REDIRECTS[1] }),
      await token(id, { ...fields, resource: `${ORIGIN}/mcp/other` })
    ]) {
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Pragma")).toBe("no-cache");
    }
    expect((await token(id, { ...fields, filler: "a".repeat(16384) })).status).toBe(413);
    expect((await token(id, { ...fields, client_secret: "wrong" })).status).toBe(401);
    const tokens = await readTokens(await token(id, fields));
    expect((await edge(id, tokens.access_token)).status).toBe(503);
    expect((await token(id, { ...fields, code_verifier: "A".repeat(43) })).status).toBe(400);
    expect((await edge(id, tokens.access_token)).status).toBe(503);
    const replay = await token(id, fields);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant", error_description: "Authorization code already used." });
    expect((await edge(id, tokens.access_token)).status).toBe(401);
    expect((await refresh(id, client, tokens.refresh_token)).status).toBe(400);
  });

  it("claims a code only once under concurrent redemption and revokes the winner on replay", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const code = await approve(id, client);
    const fields = { ...clientForm(client), ...codeForm(code) };
    const responses = await Promise.all([token(id, fields), token(id, fields)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
    const valid = responses.find(({ status }) => status === 200);
    if (!valid) throw new Error("No code redemption succeeded");
    expect((await edge(id, (await valid.json<Tokens>()).access_token)).status).toBe(401);
  });

  it("persists confidential linking and rotates public refresh tokens, revoking the grant on reuse", async () => {
    const id = uid();
    await provision(id, "oauth");
    const confidential = await register(id, { token_endpoint_auth_method: "client_secret_post" });
    const linked = await exchange(id, confidential, await approve(id, confidential));
    const renewed = await readTokens(await refresh(id, confidential, linked.refresh_token));
    expect(renewed.refresh_token).toBe(linked.refresh_token);
    expect(renewed.access_token).not.toBe(linked.access_token);
    expect(decodeClaims(renewed.access_token).gid).toBe(decodeClaims(linked.access_token).gid);
    expect((await refresh(id, confidential, linked.refresh_token, { scope: "admin" })).status).toBe(400);

    const publicClient = await register(id, { token_endpoint_auth_method: "none" });
    const publicTokens = await exchange(id, publicClient, await approve(id, publicClient));
    expect((await refresh(id, publicClient, publicTokens.refresh_token, { client_secret: "" })).status).toBe(401);
    const rotated = await readTokens(await refresh(id, publicClient, publicTokens.refresh_token));
    expect(rotated.refresh_token).not.toBe(publicTokens.refresh_token);
    // Rotate a SECOND time, then replay the ORIGINAL (2-rotations-old) token to verify full family tracking (P2-6).
    const rotatedTwice = await readTokens(await refresh(id, publicClient, rotated.refresh_token));
    expect(rotatedTwice.refresh_token).not.toBe(rotated.refresh_token);
    expect((await refresh(id, publicClient, publicTokens.refresh_token)).status).toBe(400);
    expect((await refresh(id, publicClient, rotatedTwice.refresh_token)).status).toBe(400);
    expect((await edge(id, rotatedTwice.access_token)).status).toBe(401);
    expect((await edge(id, renewed.access_token)).status).toBe(503);
  });

  it("rejects cross-connector tokens, expired state, revoked or mismatched generations, and insufficient scope", async () => {
    const id = uid();
    const other = uid();
    const original = await provision(id, "oauth");
    await provision(other, "oauth");
    const client = await register(id);
    const expiredConsent = await begin(id, client);
    await runInDurableObject(connector(id), (_instance, state) => {
      state.storage.sql.exec("UPDATE oauth_pending_auth SET expires_at = 1 WHERE request_id = ?", expiredConsent.requestId);
    });
    expect((await consent(id, expiredConsent)).status).toBe(403);
    const expiredCode = await approve(id, client);
    await runInDurableObject(connector(id), (_instance, state) => {
      state.storage.sql.exec("UPDATE oauth_codes SET expires_at = 1");
    });
    expect((await token(id, { ...clientForm(client), ...codeForm(expiredCode) })).status).toBe(400);
    const tokens = await exchange(id, client, await approve(id, client));
    expect((await edge(other, tokens.access_token)).status).toBe(401);
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const scopeLess = await registry.signAccessToken({ ...decodeClaims(tokens.access_token), scope: "other" });
    const denied = await edge(id, scopeLess);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope", scope="mcp"');
    expect(denied.headers.get("Access-Control-Allow-Origin")).toBe(GEMINI);

    const pending = await begin(id, client);
    const bearerMode = await admin(adminPath(id), "PATCH", { authMode: "bearer", label: null });
    expect(bearerMode.status).toBe(200);
    const patch = await bearerMode.json<Provision>();
    expect(patch.authGeneration).not.toBe(original.authGeneration);
    expect((await call(resourceMetadata(id))).status).toBe(404);
    expect((await edge(id, tokens.access_token)).status).toBe(503);
    const enabled = await admin(adminPath(id), "PATCH", { authMode: "oauth" });
    expect(enabled.status).toBe(200);
    expect((await enabled.json<Provision>()).authGeneration).not.toBe(patch.authGeneration);
    expect((await edge(id, tokens.access_token)).status).toBe(401);
    expect((await consent(id, pending)).status).toBe(403);
    expect((await (await admin(`${adminPath(id)}/oauth`)).json<AdminOAuthStatus>()).grants).toEqual([]);
    expect((await admin(adminPath(id), "DELETE")).status).toBe(204);
    expect((await admin(`${adminPath(id)}/oauth`)).status).toBe(404);
    const recreated = await provision(id, "oauth");
    expect(recreated.authGeneration).not.toBe(original.authGeneration);
    expect((await edge(id, tokens.access_token)).status).toBe(401);
    expect((await register(id)).client_id).toBeTruthy();
  });

  it("invalidates access and refresh grants only after a matching planned OAuth generation change", async () => {
    const id = uid();
    const original = await provision(id, "oauth");
    const client = await register(id);
    const tokens = await exchange(id, client, await approve(id, client));
    const check = () => call(mcpPath(id), { method: "HEAD", headers: { Authorization: `Bearer ${tokens.access_token}` } });
    const next = crypto.randomUUID();
    const renew = (expected: string) => admin(adminPath(id), "PATCH", { authMode: "oauth", expectedAuthGeneration: expected, nextAuthGeneration: next });
    expect((await renew("stale")).status).toBe(409);
    expect((await admin(adminPath(id), "PATCH", { authMode: "oauth", expectedAuthGeneration: original.authGeneration,
      nextAuthGeneration: next, expectedPairingSecret: "stale-legacy-secret" })).status).toBe(403);
    expect((await check()).status).toBe(204);
    expect(await (await renew(original.authGeneration)).json()).toMatchObject({ authMode: "oauth", authGeneration: next });
    expect((await check()).status).toBe(401);
    expect((await refresh(id, client, tokens.refresh_token)).status).toBe(400);
    expect(await (await admin(adminPath(id) + "/oauth")).json()).toMatchObject({ grants: [] });
    const renewed = await exchange(id, client, await approve(id, client));
    expect((await call(mcpPath(id), { method: "HEAD", headers: { Authorization: `Bearer ${renewed.access_token}` } })).status).toBe(204);
  });

  it("confirms active grants for deferred publication without a runner", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const tokens = await exchange(id, client, await approve(id, client));
    const check = () => call(`/mcp/${id}`, {
      method: "HEAD", headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    const active = await check();
    expect(active.status).toBe(204);
    expect(active.headers.get("X-RepoBridge-Grant-Active")).toBe("1");
    await revoke(id, client, tokens.refresh_token);
    const revoked = await check();
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("X-RepoBridge-Grant-Active")).toBeNull();
  });

  it("revokes using either token only for the authenticated client and returns success for unknown tokens", async () => {
    const id = uid();
    await provision(id, "oauth");
    const client = await register(id);
    const otherClient = await register(id);
    const first = await exchange(id, client, await approve(id, client));
    const second = await exchange(id, client, await approve(id, client));
    expect((await revoke(id, { client_id: client.client_id, redirect_uris: [] }, first.refresh_token)).status).toBe(401);
    expect((await revoke(id, otherClient, first.refresh_token)).status).toBe(200);
    expect((await revoke(id, otherClient, first.access_token)).status).toBe(200);
    expect((await edge(id, first.access_token)).status).toBe(503);
    const revoked = await revoke(id, client, first.refresh_token);
    expect(revoked.status).toBe(200);
    expect(revoked.headers.get("Cache-Control")).toBe("no-store");
    expect(await revoked.json()).toEqual({});
    expect((await edge(id, first.access_token)).status).toBe(401);
    expect((await revoke(id, client, second.access_token)).status).toBe(200);
    expect((await refresh(id, client, second.refresh_token)).status).toBe(400);
    const unknown = await revoke(id, client, "nobody.matches.this");
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({});
  });

  it("supports static Google callbacks, insists on the approved redirect at exchange, and exposes safe admin summaries", async () => {
    const id = uid();
    const path = `${adminPath(id)}/oauth-client`;
    expect((await admin(path, "POST", {})).status).toBe(404);
    expect((await admin(adminPath(id), "POST", { authMode: "invalid" })).status).toBe(400);
    const provisioned = await provision(id, "oauth");
    expect((await admin(adminPath(id), "PATCH", { authMode: 0 })).status).toBe(400);
    expect((await admin(path, "POST", { redirectUris: [] })).status).toBe(400);
    const created = await admin(path, "POST", { clientName: "Gemini" });
    expect(created.status).toBe(201);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const staticClient = await created.json<StaticClient>();
    expect(staticClient.clientId).toMatch(/^static_[a-f0-9]{16}$/);
    const client = { client_id: staticClient.clientId, client_secret: staticClient.clientSecret, redirect_uris: [] };
    const callback = "https://oauth-redirect.googleusercontent.com/r/new-connector-id";
    const code = await approve(id, client, callback);
    expect((await token(id, { ...clientForm(client), ...codeForm(code, `${callback}-different`) })).status).toBe(400);
    const tokens = await exchange(id, client, code, callback);
    const status = await (await admin(`${adminPath(id)}/oauth`)).json<AdminOAuthStatus>();
    expect(status).toMatchObject({
      authMode: "oauth", authGeneration: provisioned.authGeneration,
      staticClient: { clientId: client.client_id, clientName: "Gemini" }, grants: [{ clientId: client.client_id, scope: "mcp" }]
    });
    expect(JSON.stringify(status)).not.toContain(staticClient.clientSecret);
    expect(JSON.stringify(status)).not.toContain("hash");
    const listed = await (await admin("/admin/connectors")).json<{ connectors: unknown[] }>();
    expect(listed.connectors).toContainEqual(expect.objectContaining({
      connectorId: id, authMode: "oauth", authGeneration: status.authGeneration, oauthGrantCount: 1,
      hasStaticOAuthClient: true, staticOAuthClientId: client.client_id
    }));
    const exact = "https://example.com/callback";
    const replaced = await admin(path, "POST", { redirectUris: [exact] });
    expect(replaced.status).toBe(201);
    expect((await edge(id, tokens.access_token)).status).toBe(401);
    const replacement = await replaced.json<StaticClient>();
    expect((await call(authorizationUrl(id, replacement.clientId, callback))).status).toBe(400);
    const newClient = { client_id: replacement.clientId, client_secret: replacement.clientSecret, redirect_uris: [exact] };
    const newTokens = await exchange(id, newClient, await approve(id, newClient, exact), exact);
    expect((await admin(path, "DELETE")).status).toBe(204);
    expect((await edge(id, newTokens.access_token)).status).toBe(401);
    expect(await (await admin(adminPath(id))).json()).toMatchObject({
      oauthGrantCount: 0, hasStaticOAuthClient: false, staticOAuthClientId: null
    });
  });

  it("cancels static-client streams on replacement and OAuth streams on a mode switch", async () => {
    const id = uid();
    const { pairingSecret } = await provision(id, "oauth");
    const staticResponse = await admin(`${adminPath(id)}/oauth-client`, "POST", { allowVertexRedirect: true });
    expect(staticResponse.status).toBe(201);
    const staticClient = await staticResponse.json<StaticClient>();
    const client = { client_id: staticClient.clientId, client_secret: staticClient.clientSecret, redirect_uris: [] };
    const vertex = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const staticTokens = await exchange(id, client, await approve(id, client, vertex), vertex);
    const dynamic = await register(id);
    const dynamicTokens = await exchange(id, dynamic, await approve(id, dynamic));
    const runner = await attach(id, pairingSecret);
    try {
      const pendingStatic = edge(id, staticTokens.access_token);
      const staticRequest = await waitForFrame(runner, "request-start");
      const pendingDynamic = edge(id, dynamicTokens.access_token);
      const dynamicRequest = await waitForFrame(runner, "request-start");
      expect((await admin(`${adminPath(id)}/oauth-client`, "POST")).status).toBe(201);
      expect(await waitForFrame(runner, "cancel")).toMatchObject({ id: staticRequest.id });
      expect((await pendingStatic).status).toBe(502);
      const modeSwitchResp = await admin(adminPath(id), "PATCH", { authMode: "bearer" });
      expect(modeSwitchResp.status).toBe(200);
      const modeSwitchJson = await modeSwitchResp.json<Provision>();
      // Mode switch must rotate pairingSecret, detach the old runner, and clear static OAuth clients (P1-2, P2-4).
      expect(modeSwitchJson.pairingSecret).toBeTruthy();
      expect(modeSwitchJson.pairingSecret).not.toBe(pairingSecret);
      expect((await pendingDynamic).status).toBe(502);
      // Old pairingSecret must be rejected on re-attach; new pairingSecret succeeds.
      const staleAttach = await call(`/relay/${id}/attach`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${pairingSecret}` }
      });
      expect(staleAttach.status).toBe(401);
      const freshRunner = await attach(id, modeSwitchJson.pairingSecret);
      freshRunner.socket.close();
      // Static client must have been cleared by the mode switch (no ghost static client in admin status).
      const oauthAfterSwitch = await (await admin(`${adminPath(id)}/oauth`)).json<AdminOAuthStatus>();
      expect(oauthAfterSwitch.staticClient).toBeNull();
      expect(oauthAfterSwitch.grants).toEqual([]);
    } finally {
      runner.socket.close();
    }
  });

  it("rechecks a grant after reading the proxy body and before sending any runner frame", async () => {
    const id = uid();
    const { pairingSecret } = await provision(id, "oauth");
    const client = await register(id);
    const tokens = await exchange(id, client, await approve(id, client));
    const runner = await attach(id, pairingSecret);
    try {
      const grantId = decodeClaims(tokens.access_token).gid;
      const status = await runInDurableObject(connector(id), async (instance) => {
        let markReading!: () => void;
        const bodyReading = new Promise<void>((resolve) => { markReading = resolve; });
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start: (streamController) => { controller = streamController; },
          pull: markReading
        }, { highWaterMark: 0 });
        const mcp = instance.fetch(new Request(`${ORIGIN}${mcpPath(id)}`, { headers: bearer(tokens.access_token), body, method: "POST" }));
        // Hold the request at the body read until the SQL grant is revoked.
        await Promise.race([bodyReading, mcp.then(({ status }) => { throw new Error(`Proxy responded before reading the body: ${status}`); })]);
        const revoked = await instance.fetch(new Request(`${ORIGIN}${adminPath(id)}/oauth-grants/${grantId}`, { method: "DELETE" }));
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
        return { revokeStatus: revoked.status, proxyStatus: (await mcp).status };
      });
      expect(status).toEqual({ revokeStatus: 204, proxyStatus: 401 });
      expect(runner.frames).toEqual([]);
    } finally {
      runner.socket.close();
    }
  });

  it("cancels a live stream for a revoked grant without disturbing another grant", async () => {
    const id = uid();
    const { pairingSecret } = await provision(id, "oauth");
    const client = await register(id);
    const first = await exchange(id, client, await approve(id, client));
    const second = await exchange(id, client, await approve(id, client));
    const runner = await attach(id, pairingSecret);
    try {
      const startStream = async (tokens: Tokens) => {
        const pending = edge(id, tokens.access_token);
        const { id: requestId } = await waitForFrame(runner, "request-start");
        send(runner, { type: "response-head", id: requestId, status: 200, statusText: "", headers: [["content-type", "text/event-stream"]] });
        return { requestId, reader: (await pending).body!.getReader() };
      };
      const running = await startStream(first);
      const isolated = await startStream(second);
      const grantId = decodeClaims(first.access_token).gid;
      expect((await admin(`${adminPath(id)}/oauth-grants/${grantId}`, "DELETE")).status).toBe(204);
      expect(await waitForFrame(runner, "cancel")).toMatchObject({ id: running.requestId });
      expect((await running.reader.read()).done).toBe(true);
      send(runner, { type: "response-chunk", id: isolated.requestId, dataBase64: btoa("data: still streaming\n\n") });
      expect(new TextDecoder().decode((await isolated.reader.read()).value)).toBe("data: still streaming\n\n");
      expect((await admin(`${adminPath(id)}/oauth-grants`, "DELETE")).status).toBe(204);
      expect(await waitForFrame(runner, "cancel")).toMatchObject({ id: isolated.requestId });
      expect((await isolated.reader.read()).done).toBe(true);
      expect((await edge(id, second.access_token)).status).toBe(401);
    } finally {
      runner.socket.close();
    }
  });
});

describe("OAuth cryptographic and URI boundaries", () => {
  it("checks canonical origin without trusting proxy headers", () => {
    const request = new Request("http://localhost:1234/mcp/a", { headers: { "X-Forwarded-Host": "evil.example" } });
    expect(resolveCanonicalOrigin(request, {})).toBe("http://localhost:1234");
    expect(resolveCanonicalOrigin(request, { RELAY_PUBLIC_ORIGIN: "http://localhost:1234" })).toBe("http://localhost:1234");
    expect(() => resolveCanonicalOrigin(request, { RELAY_PUBLIC_ORIGIN: "https://example.com" })).toThrow(expect.objectContaining({ status: 421 }));
    for (const configured of ["http://example.com", "https://relay.test/mcp", "https://relay.test?", "https://relay.test#", "https://@relay.test"]) {
      expect(() => resolveCanonicalOrigin(request, { RELAY_PUBLIC_ORIGIN: configured })).toThrow(expect.objectContaining({ status: 500 }));
    }
  });

  it("rejects deceptive redirects and permits exact or opt-in callbacks with literal loopback port variation", () => {
    for (const uri of [
      "", `${REDIRECT}#`, "http://oauth-redirect.googleusercontent.com/r/id", "https://oauth-redirect.googleusercontent.com:8443/r/id",
      "https://user@oauth-redirect.googleusercontent.com/r/id", "https://oauth-redirect.googleusercontent.com@evil.test/r/id",
      "https://oauth-redirect.googleusercontent.com.evil.test/r/id", "https://oauth-redirect.googleusercontent.com/r/",
      "https://oauth-redirect.googleusercontent.com/r/../id", "https://oauth-redirect.googleusercontent.com/r/x/%2E./id",
      "https://oauth-redirect.googleusercontent.com/r/x/%252e%252e/id", `https://oauth-redirect.googleusercontent.com/r/${"a".repeat(2048)}`
    ]) expect(validateRedirectUri(uri)).toBe(false);
    for (const uri of [...REDIRECTS, "https://oauth-redirect.googleusercontent.com/r/100%25"]) expect(validateRedirectUri(uri)).toBe(true);
    const vertex = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    expect(validateRedirectUri(vertex)).toBe(false);
    expect(validateRedirectUri(vertex, { allowVertex: true })).toBe(true);
    expect(validateRedirectUri(`${vertex}/extra`, { allowVertex: true })).toBe(false);
    expect(validateRedirectUri("http://127.0.0.1:13/path")).toBe(false);
    for (const host of ["127.0.0.1", "[::1]"]) {
      const options = { allowLoopback: true, explicitExactUris: [`http://${host}:8080/callback?a=1`] };
      expect(validateRedirectUri(`http://${host}:9999/callback?a=1`, options)).toBe(true);
      expect(validateRedirectUri(`http://${host}:80/callback?a=1`, options)).toBe(true);
      expect(validateRedirectUri(`http://${host}:9999/callback?a=2`, options)).toBe(false);
      expect(validateRedirectUri(`http://${host}:9999/other?a=1`, options)).toBe(false);
      expect(validateRedirectUri(`http://${host}:9999`, { allowLoopback: true })).toBe(false);
      expect(validateRedirectUri(`http://${host}/callback`, { allowLoopback: true })).toBe(false);
      expect(validateRedirectUri(`http://${host}:9999/callback?a=1`, {
        allowLoopback: true, explicitExactUris: [`http://${host}/callback?a=1`]
      })).toBe(true);
    }
    for (const host of ["localhost", "127.1", "2130706433", "127.0.0.2"]) {
      expect(validateRedirectUri(`http://${host}:8080/callback`, { allowLoopback: true })).toBe(false);
    }
    expect(validateRedirectUri(REDIRECT, { explicitExactUris: ["https://example.com/callback"] })).toBe(false);
  });

  it("verifies ES256, JWT type, binding, lifetime and protected header rules", async () => {
    expect(await computeS256Challenge(VERIFIER)).toBe(CHALLENGE);
    const id = uid();
    const expected = { issuer: `${ORIGIN}${oauthPath(id)}`, audience: `${ORIGIN}${mcpPath(id)}`, connectorId: id, authGeneration: "gen", nowSec: 1000 };
    const claims: AccessTokenClaims = {
      iss: expected.issuer, aud: expected.audience, sub: "owner", cid: id, gen: "gen",
      gid: "grant", client_id: "client", token_use: "access", scope: "mcp", iat: 1000, exp: 1900, jti: "jwt"
    };
    const { publicJwk, privateJwk } = await generateEs256SigningKeyPair();
    const sign = (changes: Partial<AccessTokenClaims> = {}) => signEs256Jwt(privateJwk, publicJwk.kid, { ...claims, ...changes });
    const signed = await sign();
    expect(await verifyEs256Jwt(signed, [publicJwk], expected)).toEqual({ ok: true, claims });
    expect(await verifyEs256Jwt(signed, [], expected)).toEqual({ ok: false, reason: "unknown_kid" });
    for (const change of [
      { iss: ORIGIN }, { aud: ORIGIN }, { cid: "other" }, { gen: "stale" }, { gid: "" },
      { iat: 1001 }, { exp: 999 }, { exp: 4601 }, { exp: 1000 }
    ]) expect(await verifyEs256Jwt(await sign(change), [publicJwk], expected)).toEqual({ ok: false, reason: "invalid_token" });
    const [header, payload, sig] = signed.split(".");
    const encode = (input: object) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(input)));
    const cryptoKey = await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    for (const change of [
      { alg: "none" }, { typ: "JWT" }, { kid: "" }, { jku: "https://evil.example" }, { x5u: "https://evil.example" },
      { jwk: publicJwk }, { crit: ["x"] }
    ]) {
      const prohibitedHeader = encode({ alg: "ES256", typ: "at+jwt", kid: publicJwk.kid, ...change });
      const input = `${prohibitedHeader}.${payload}`;
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cryptoKey, new TextEncoder().encode(input));
      expect(await verifyEs256Jwt(`${input}.${bytesToBase64Url(new Uint8Array(signature))}`, [publicJwk], expected))
        .toEqual({ ok: false, reason: "invalid_token" });
    }
    for (const malformed of [`${signed}=`, `${signed}.extra`, `${header}.${payload}.AA`, `${header}.${encode({ ...claims, sub: "other" })}.${sig}`]) {
      expect(await verifyEs256Jwt(malformed, [publicJwk], expected)).toEqual({ ok: false, reason: "invalid_token" });
    }
  });
});
