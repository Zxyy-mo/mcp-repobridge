import type { Env } from "./connector.js";
import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  buildRedirectResponse,
  computeS256Challenge,
  connectorIssuer,
  connectorResource,
  extractClientCredentials,
  isValidPkceChallenge,
  isValidPkceVerifier,
  OAuthError,
  parseFormBodyStrict,
  parseQueryParamsStrict,
  randomHexId,
  readJsonObject,
  renderConsentPageHtml,
  renderOAuthErrorHtml,
  resolveCanonicalOrigin,
  validateRedirectUri,
  verifyEs256Jwt,
  type AccessTokenClaims,
  type ConnectorAuthMode,
  type OAuthAdminRoute,
  type OAuthClientSummary,
  type OAuthGrantSummary,
  type OAuthRoute,
  type PublicEcJwk,
  type TokenVerification
} from "./oauth.js";
import { adminPassword, equalSha256Digests, generatePairingSecret, sha256Hex } from "./security.js";

const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const GRANT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ACCESS_TTL_SEC = 900;
const LOCKOUT_MS = 5 * 60 * 1000;
const DCR_CLIENT_MAX = 100;
const DCR_EVICTION_AGE_MS = 24 * 60 * 60 * 1000;
const PENDING_AUTH_CONNECTOR_MAX = 100;
const PENDING_AUTH_CLIENT_MAX = 10;
const EVICTABLE_DCR_CLIENT = `c.is_static = 0
  AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id AND g.revoked_at IS NULL AND g.expires_at > ?)
  AND NOT EXISTS (SELECT 1 FROM oauth_pending_auth p WHERE p.client_id = c.client_id)
  AND NOT EXISTS (SELECT 1 FROM oauth_codes k WHERE k.client_id = c.client_id AND k.expires_at > ?)`;
const JWKS_CACHE_MS = 5 * 60 * 1000;
const JWKS_REFRESH_INTERVAL_MS = 10_000;
const CSRF_COOKIE = "relay_oauth_csrf";
const GUARDED_AUTH_PARAMS: ReadonlySet<string> = new Set([
  "client_id", "redirect_uri", "response_type", "scope", "state", "code_challenge", "code_challenge_method", "resource"
]);
const AUTH_METHODS = ["client_secret_basic", "client_secret_post", "none"] as const;
const GRANT_TYPES = ["authorization_code", "refresh_token"] as const;

type ClientAuthMethod = typeof AUTH_METHODS[number];
type OAuthContext = { connectorId: string; origin: string; issuer: string; resource: string; generation: string };
type ClientRow = {
  client_id: string;
  client_name: string | null;
  client_secret_hash: string | null;
  redirect_uris_json: string;
  allow_google_patterns: number;
  allow_vertex_pattern: number;
  token_endpoint_auth_method: ClientAuthMethod;
  auth_generation: string;
  created_at: number;
};
type AuthorizationRow = {
  client_id: string;
  redirect_uri: string;
  scope: string;
  code_challenge: string;
  resource: string;
  issuer: string;
  auth_generation: string;
  expires_at: number;
};
type PendingRow = AuthorizationRow & { request_id: string; csrf_hash: string; state: string | null };
type CodeRow = AuthorizationRow & { used_at: number | null; grant_id: string | null };
type GrantRow = {
  grant_id: string;
  client_id: string;
  client_name: string | null;
  scope: string;
  resource: string;
  issuer: string;
  auth_generation: string;
  created_at: number;
  last_used_at: number;
  expires_at: number;
  revoked_at: number | null;
};
type ConsentLock = { failure_count: number; locked_until: number | null };

export function ensureOAuthTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY, client_secret_hash TEXT, client_name TEXT, redirect_uris_json TEXT NOT NULL,
      allow_google_patterns INTEGER NOT NULL DEFAULT 0, allow_vertex_pattern INTEGER NOT NULL DEFAULT 0,
      token_endpoint_auth_method TEXT NOT NULL, is_static INTEGER NOT NULL DEFAULT 0,
      auth_generation TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_pending_auth (
      request_id TEXT PRIMARY KEY, csrf_hash TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
      scope TEXT NOT NULL, state TEXT, code_challenge TEXT NOT NULL, resource TEXT NOT NULL,
      issuer TEXT NOT NULL, auth_generation TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL,
      code_challenge TEXT NOT NULL, resource TEXT NOT NULL, issuer TEXT NOT NULL, auth_generation TEXT NOT NULL,
      grant_id TEXT, expires_at INTEGER NOT NULL, used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_grants (
      grant_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT, scope TEXT NOT NULL,
      resource TEXT NOT NULL, issuer TEXT NOT NULL, auth_generation TEXT NOT NULL, refresh_token_hash TEXT NOT NULL UNIQUE,
      prev_refresh_token_hash TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_consent_lockout (
      client_id TEXT PRIMARY KEY, failure_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_rotated_tokens (
      token_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, client_id TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS oauth_static_client ON oauth_clients(is_static) WHERE is_static = 1;
    CREATE INDEX IF NOT EXISTS oauth_grants_client ON oauth_grants(client_id);
    CREATE INDEX IF NOT EXISTS oauth_grants_prev_refresh ON oauth_grants(prev_refresh_token_hash) WHERE prev_refresh_token_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS oauth_rotated_tokens_grant ON oauth_rotated_tokens(grant_id);
    CREATE INDEX IF NOT EXISTS oauth_pending_auth_client ON oauth_pending_auth(client_id, expires_at);
    CREATE INDEX IF NOT EXISTS oauth_pending_auth_expiry ON oauth_pending_auth(expires_at);
    CREATE INDEX IF NOT EXISTS oauth_codes_client ON oauth_codes(client_id, expires_at);
    CREATE INDEX IF NOT EXISTS oauth_codes_expiry ON oauth_codes(expires_at);
  `);
  // Migrate legacy singleton oauth_consent_lockout(id) schema if present.
  const lockoutColumns = sql.exec<{ name: string }>("PRAGMA table_info(oauth_consent_lockout)").toArray();
  if (!lockoutColumns.some((col) => col.name === "client_id")) {
    sql.exec(`
      DROP TABLE oauth_consent_lockout;
      CREATE TABLE oauth_consent_lockout (
        client_id TEXT PRIMARY KEY, failure_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER
      );
    `);
  }
  sql.exec(`
    CREATE TRIGGER IF NOT EXISTS oauth_remove_client_lockout AFTER DELETE ON oauth_clients
    BEGIN
      DELETE FROM oauth_consent_lockout WHERE client_id = OLD.client_id;
    END;
  `);
}

export class ConnectorOAuth {
  private jwks: PublicEcJwk[] = [];
  private jwksExpiresAt = 0;
  private lastUnknownKidRefreshAt = -Infinity;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Env,
    private readonly abortGrantStreams: (grantIds?: readonly string[]) => void
  ) {}

  get authMode(): ConnectorAuthMode {
    return this.storage.kv.get<ConnectorAuthMode>("authMode") ?? "bearer";
  }

  get authGeneration(): string | null {
    return this.storage.kv.get<string>("authGeneration") ?? null;
  }

  private get registry() {
    return this.env.REGISTRY.get(this.env.REGISTRY.idFromName("registry"));
  }

  isActiveGrant(grantId: string, generation: string): boolean {
    return this.isCurrentGeneration(generation) && Boolean(this.storage.sql.exec(
      "SELECT 1 FROM oauth_grants WHERE grant_id = ? AND auth_generation = ? AND revoked_at IS NULL AND expires_at > ?",
      grantId, generation, Date.now()
    ).toArray()[0]);
  }

  private isCurrentGeneration(generation: string): boolean {
    return Boolean(this.storage.kv.get("pairingSecretHash")) && this.authMode === "oauth" && this.authGeneration === generation;
  }

  async verifyAccessToken(token: string, origin: string, connectorId: string, generation: string): Promise<TokenVerification> {
    const now = Date.now();
    if (now >= this.jwksExpiresAt) await this.loadJwks();
    const expected = {
      issuer: connectorIssuer(origin, connectorId),
      audience: connectorResource(origin, connectorId),
      connectorId,
      authGeneration: generation
    };
    const verification = await verifyEs256Jwt(token, this.jwks, expected);
    if (verification.ok || verification.reason !== "unknown_kid" || Date.now() - this.lastUnknownKidRefreshAt < JWKS_REFRESH_INTERVAL_MS) {
      return verification;
    }
    this.lastUnknownKidRefreshAt = Date.now();
    await this.loadJwks();
    return verifyEs256Jwt(token, this.jwks, expected);
  }

  private async loadJwks(): Promise<void> {
    this.jwks = await this.registry.getPublicJwks();
    this.jwksExpiresAt = Date.now() + JWKS_CACHE_MS;
  }

  private get staticClient(): OAuthClientSummary | null {
    return this.storage.sql.exec<OAuthClientSummary>(
      "SELECT client_id AS clientId, client_name AS clientName, created_at AS createdAt FROM oauth_clients WHERE is_static = 1"
    ).toArray()[0] ?? null;
  }

  get adminStatus() {
    const staticClient = this.staticClient;
    const count = this.storage.sql.exec<{ count: number }>(
      "SELECT count(*) AS count FROM oauth_grants WHERE revoked_at IS NULL AND expires_at > ? AND auth_generation = ?",
      Date.now(), this.authGeneration
    ).one().count;
    return {
      authMode: this.authMode,
      authGeneration: this.authGeneration,
      oauthGrantCount: count,
      hasStaticOAuthClient: Boolean(staticClient),
      staticOAuthClientId: staticClient?.clientId ?? null
    };
  }

  private grantSummaries(): OAuthGrantSummary[] {
    return this.storage.sql.exec<OAuthGrantSummary>(`
      SELECT grant_id AS grantId, client_id AS clientId, client_name AS clientName, scope,
        created_at AS createdAt, last_used_at AS lastUsedAt, expires_at AS expiresAt
      FROM oauth_grants WHERE revoked_at IS NULL AND expires_at > ? AND auth_generation = ?
      ORDER BY created_at DESC`, Date.now(), this.authGeneration).toArray();
  }

  invalidateAuthorization(renewClients?: { from: string | null; to: string }): void {
    const sql = this.storage.sql;
    sql.exec("UPDATE oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL", Date.now());
    sql.exec("DELETE FROM oauth_pending_auth; DELETE FROM oauth_codes; DELETE FROM oauth_rotated_tokens");
    if (renewClients) {
      // Client registration survives a capability change. Each client must obtain new consent.
      sql.exec("UPDATE oauth_clients SET auth_generation = ? WHERE auth_generation = ?", renewClients.to, renewClients.from);
    } else {
      sql.exec("DELETE FROM oauth_clients; DELETE FROM oauth_consent_lockout");
    }
  }

  async admin(request: Request, route: OAuthAdminRoute): Promise<Response> {
    const provisioning = this.storage.kv.get<string>("createdAt");
    if (!provisioning || !this.storage.kv.get("pairingSecretHash")) return this.notProvisioned();
    try {
      switch (route.action) {
        case "status":
          return oauthJson(200, {
            authMode: this.authMode, authGeneration: this.authGeneration, staticClient: this.staticClient, grants: this.grantSummaries()
          });
        case "create-client":
          return await this.createStaticClient(request, provisioning, this.authGeneration);
        case "delete-client":
          this.abortGrantStreams(this.storage.transactionSync(() => this.deleteStaticClient()));
          return new Response(null, { status: 204 });
        case "revoke-grants":
          this.revokeGrants(route.grantId);
          return new Response(null, { status: 204 });
      }
    } catch (error) {
      return oauthErrorResponse(error);
    }
  }

  private notProvisioned(): Response {
    return oauthJson(404, { error: "Not found." });
  }

  private async createStaticClient(request: Request, provisioning: string, originalGeneration: string | null): Promise<Response> {
    const body = await readJsonObject(request, true);
    const clientName = readClientName(body.clientName);
    if (body.allowVertexRedirect !== undefined && typeof body.allowVertexRedirect !== "boolean") {
      throw new OAuthError(400, "invalid_request", "Invalid Vertex redirect setting.");
    }
    const redirectUris = body.redirectUris === undefined ? [] : readRedirectUris(body.redirectUris);
    for (const uri of redirectUris) {
      if (!validateRedirectUri(uri, { allowLoopback: this.allowLoopback, explicitExactUris: redirectUris })) {
        throw new OAuthError(400, "invalid_request", "Invalid redirect URI.");
      }
    }
    const clientId = randomHexId("static_");
    const clientSecret = generatePairingSecret();
    const hash = await sha256Hex(clientSecret);
    if (this.storage.kv.get("createdAt") !== provisioning || !this.storage.kv.get("pairingSecretHash") ||
        this.authGeneration !== originalGeneration) return this.notProvisioned();

    const createdAt = Date.now();
    const generation = this.authGeneration ?? crypto.randomUUID();
    const revokedGrantIds = this.storage.transactionSync(() => {
      if (!originalGeneration) this.storage.kv.put("authGeneration", generation);
      const grantIds = this.deleteStaticClient();
      this.storage.sql.exec(`
        INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris_json,
          allow_google_patterns, allow_vertex_pattern, token_endpoint_auth_method, is_static, auth_generation, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'client_secret_basic', 1, ?, ?)`,
        clientId, hash, clientName, JSON.stringify(redirectUris), Number(redirectUris.length === 0),
        Number(body.allowVertexRedirect === true), generation, createdAt
      );
      return grantIds;
    });
    this.abortGrantStreams(revokedGrantIds);
    return oauthJson(201, { clientId, clientSecret, clientName, createdAt });
  }

  private deleteStaticClient(): string[] {
    const client = this.staticClient;
    if (!client) return [];
    const sql = this.storage.sql;
    const grants = sql.exec<{ grant_id: string }>(
      "UPDATE oauth_grants SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL RETURNING grant_id",
      Date.now(), client.clientId
    ).toArray();
    sql.exec("DELETE FROM oauth_pending_auth WHERE client_id = ?", client.clientId);
    sql.exec("DELETE FROM oauth_codes WHERE client_id = ?", client.clientId);
    sql.exec("DELETE FROM oauth_clients WHERE client_id = ?", client.clientId);
    return grants.map((grant) => grant.grant_id);
  }

  private revokeGrants(grantId?: string): void {
    if (grantId === undefined) {
      this.storage.sql.exec("UPDATE oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL", Date.now());
      this.abortGrantStreams();
    } else {
      this.storage.sql.exec(
        "UPDATE oauth_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL", Date.now(), grantId
      );
      this.abortGrantStreams([grantId]);
    }
  }

  private get allowLoopback(): boolean {
    return this.env.RELAY_OAUTH_ALLOW_LOOPBACK_REDIRECTS === "true";
  }

  private get allowVertex(): boolean {
    return this.env.RELAY_OAUTH_ALLOW_VERTEX_REDIRECT === "true";
  }

  async fetch(request: Request, { connectorId, endpoint }: OAuthRoute): Promise<Response> {
    const generation = this.authGeneration;
    const tokenEndpoint = endpoint === "token";
    try {
      if (!generation || !this.isCurrentGeneration(generation)) {
        return oauthJson(404, { error: "Not found." }, tokenEndpoint);
      }
      const origin = resolveCanonicalOrigin(request, this.env);
      const context = {
        connectorId, origin, issuer: connectorIssuer(origin, connectorId), resource: connectorResource(origin, connectorId), generation
      };
      switch (endpoint) {
        case "resource":
          return discoveryResponse(request, buildProtectedResourceMetadata(origin, connectorId));
        case "metadata":
          return discoveryResponse(request, buildAuthorizationServerMetadata(origin, connectorId));
        case "register":
          return await this.register(request, context);
        case "authorize":
          return await (request.method === "GET" ? this.beginAuthorization(request, context) : this.finishAuthorization(request, context));
        case "token":
          return await this.token(request, context);
        case "revoke":
          return await this.revoke(request, context);
      }
    } catch (error) {
      if (endpoint === "authorize" && error instanceof OAuthError && error.status < 500 && error.status !== 421) {
        return renderOAuthErrorHtml(error.message, error.status);
      }
      return oauthErrorResponse(error, tokenEndpoint);
    }
  }

  private async register(request: Request, context: OAuthContext): Promise<Response> {
    const body = await readJsonObject(request);
    const redirectUris = readRedirectUris(body.redirect_uris);
    if (!redirectUris.every((uri) => validateRedirectUri(uri, { allowLoopback: this.allowLoopback, allowVertex: this.allowVertex }))) {
      throw new OAuthError(400, "invalid_redirect_uri", "Invalid redirect URI.");
    }
    const grantTypes = body.grant_types === undefined ? GRANT_TYPES : body.grant_types;
    const responseTypes = body.response_types === undefined ? ["code"] : body.response_types;
    const method = body.token_endpoint_auth_method === undefined ? "client_secret_basic" : body.token_endpoint_auth_method;
    if (!Array.isArray(grantTypes) || !grantTypes.every((type) => contains(GRANT_TYPES, type)) ||
        !Array.isArray(responseTypes) || !responseTypes.includes("code") || !responseTypes.every((type) => typeof type === "string") ||
        !contains(AUTH_METHODS, method)) {
      throw new OAuthError(400, "invalid_client_metadata", "Invalid registration metadata.");
    }
    const clientName = readClientName(body.client_name);
    const clientId = randomHexId("dcr_");
    const clientSecret = method === "none" ? undefined : generatePairingSecret();
    const hash = clientSecret ? await sha256Hex(clientSecret) : null;
    if (!this.isCurrentGeneration(context.generation)) return this.notProvisioned();
    const now = Date.now();
    const sql = this.storage.sql;
    const registered = this.storage.transactionSync(() => {
      this.sweepExpiredAuthorization(now);
      sql.exec(`
        DELETE FROM oauth_clients AS c WHERE ${EVICTABLE_DCR_CLIENT} AND c.created_at <= ?
      `, now, now, now - DCR_EVICTION_AGE_MS);
      const { count } = sql.exec<{ count: number }>("SELECT count(*) AS count FROM oauth_clients WHERE is_static = 0").one();
      const excess = count - DCR_CLIENT_MAX + 1;
      if (excess > 0) {
        sql.exec(`
          DELETE FROM oauth_clients WHERE client_id IN (
            SELECT c.client_id FROM oauth_clients c WHERE ${EVICTABLE_DCR_CLIENT}
            ORDER BY c.created_at ASC, c.client_id ASC LIMIT ?
          )
        `, now, now, excess);
        if (sql.exec<{ count: number }>("SELECT count(*) AS count FROM oauth_clients WHERE is_static = 0").one().count >= DCR_CLIENT_MAX) {
          return false;
        }
      }
      sql.exec(`
        INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris_json,
          token_endpoint_auth_method, auth_generation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        clientId, hash, clientName, JSON.stringify(redirectUris), method, context.generation, now
      );
      return true;
    });
    if (!registered) return oauthLimitResponse("Registration limit reached.", 60);
    return oauthJson(201, {
      client_id: clientId, client_id_issued_at: Math.floor(now / 1000), client_name: clientName ?? undefined,
      redirect_uris: redirectUris, grant_types: grantTypes, response_types: responseTypes, token_endpoint_auth_method: method,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {})
    });
  }

  private findClient(clientId: string | null | undefined, context: OAuthContext): ClientRow | undefined {
    if (!clientId) return undefined;
    return this.storage.sql.exec<ClientRow>(
      "SELECT * FROM oauth_clients WHERE client_id = ? AND auth_generation = ?", clientId, context.generation
    ).toArray()[0];
  }

  private async authenticateClient(request: Request, form: Record<string, string>, context: OAuthContext): Promise<ClientRow> {
    const { clientId, clientSecret } = extractClientCredentials(request, form);
    const client = this.findClient(clientId, context);
    const suppliedHash = clientSecret === undefined ? null : await sha256Hex(clientSecret);
    if (!client || !this.clientIsCurrent(client, context) ||
        (client.token_endpoint_auth_method === "none"
          ? suppliedHash !== null
          : !suppliedHash || !client.client_secret_hash || !equalSha256Digests(suppliedHash, client.client_secret_hash))) {
      throw new OAuthError(401, "invalid_client", "Invalid client credentials.");
    }
    return client;
  }

  private clientIsCurrent(client: ClientRow, context: OAuthContext): boolean {
    return this.isCurrentGeneration(context.generation) && Boolean(this.findClient(client.client_id, context));
  }

  private checkResource(resource: string | null | undefined, context: OAuthContext): void {
    if (resource !== undefined && resource !== null && resource !== context.resource) {
      throw new OAuthError(400, "invalid_target", "Invalid resource.");
    }
  }

  private async beginAuthorization(request: Request, context: OAuthContext): Promise<Response> {
    const query = parseQueryParamsStrict(new URL(request.url), GUARDED_AUTH_PARAMS);
    const client = this.findClient(query.get("client_id"), context);
    const redirectUri = query.get("redirect_uri") ?? "";
    const state = query.get("state") ?? undefined;
    if (!client || !validateRedirectUri(redirectUri, {
      allowLoopback: this.allowLoopback,
      allowVertex: this.allowVertex || Boolean(client.allow_vertex_pattern),
      explicitExactUris: client.allow_google_patterns ? undefined : JSON.parse(client.redirect_uris_json) as string[]
    })) {
      throw new OAuthError(400, "invalid_request", "Unknown client or invalid redirect URI.");
    }
    const challenge = query.get("code_challenge") ?? "";
    if (query.get("response_type") !== "code" || query.get("code_challenge_method") !== "S256" || !isValidPkceChallenge(challenge)) {
      throw new OAuthError(400, "invalid_request", "Authorization requires response type code and S256 PKCE.");
    }
    this.checkResource(query.get("resource"), context);
    const scope = query.get("scope") ?? "mcp";
    if (!isScopeSubset(scope, "mcp")) {
      return buildRedirectResponse(redirectUri, { error: "invalid_scope", state, iss: context.issuer });
    }
    const requestId = crypto.randomUUID();
    const csrf = generatePairingSecret();
    const csrfHash = await sha256Hex(csrf);
    if (!this.clientIsCurrent(client, context)) return this.notProvisioned();
    const now = Date.now();
    this.sweepExpiredAuthorization(now);
    const retryAfter = this.pendingAuthRetryAfter(client.client_id, now);
    if (retryAfter) return oauthLimitResponse("Too many pending authorization requests. Try again later.", retryAfter, true);
    this.storage.sql.exec(`
      INSERT INTO oauth_pending_auth (request_id, csrf_hash, client_id, redirect_uri, scope, state,
        code_challenge, resource, issuer, auth_generation, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      requestId, csrfHash, client.client_id, redirectUri, scope, state ?? null, challenge,
      context.resource, context.issuer, context.generation, now + PENDING_TTL_MS
    );
    const response = this.consentPage(context, client, { request_id: requestId, redirect_uri: redirectUri, scope });
    response.headers.set("Set-Cookie", csrfCookie(context, csrf, PENDING_TTL_MS / 1000));
    return response;
  }

  private sweepExpiredAuthorization(now: number): void {
    const sql = this.storage.sql;
    sql.exec("DELETE FROM oauth_pending_auth WHERE expires_at <= ?", now);
    // Retain redeemed codes while their grants can still be used, for replay detection.
    sql.exec(`DELETE FROM oauth_codes WHERE expires_at <= ? AND NOT EXISTS (
      SELECT 1 FROM oauth_grants WHERE grant_id = oauth_codes.grant_id AND revoked_at IS NULL AND expires_at > ?
    )`, now, now);
  }

  private pendingAuthRetryAfter(clientId: string, now: number): number {
    const { retry_at } = this.storage.sql.exec<{ retry_at: number | null }>(`
      SELECT MAX(retry_at) AS retry_at FROM (
        SELECT MIN(expires_at) AS retry_at FROM oauth_pending_auth HAVING COUNT(*) >= ?
        UNION ALL
        SELECT MIN(expires_at) AS retry_at FROM oauth_pending_auth WHERE client_id = ? HAVING COUNT(*) >= ?
      )
    `, PENDING_AUTH_CONNECTOR_MAX, clientId, PENDING_AUTH_CLIENT_MAX).one();
    return retry_at === null ? 0 : Math.ceil((retry_at - now) / 1000);
  }

  private async finishAuthorization(request: Request, context: OAuthContext): Promise<Response> {
    if (request.headers.get("Origin") !== context.origin) {
      throw new OAuthError(403, "invalid_request", "The consent form must be submitted from this relay.");
    }
    parseQueryParamsStrict(new URL(request.url), GUARDED_AUTH_PARAMS);
    const form = await parseFormBodyStrict(request);
    const csrf = readCsrfCookie(request);
    if (!csrf) {
      throw new OAuthError(
        403,
        "invalid_request",
        "Authorization session cookie is missing or expired. Return to your client and start connecting again."
      );
    }
    if (!form.request_id || (form.decision !== "approve" && form.decision !== "deny")) {
      throw new OAuthError(403, "invalid_request", "Invalid consent submission.");
    }
    const approving = form.decision === "approve";
    const code = approving ? generatePairingSecret() : "";
    const password = adminPassword(this.env);
    const [csrfHash, expectedPassword, actualPassword, codeHash] = await Promise.all([
      sha256Hex(csrf),
      approving && password ? sha256Hex(password) : null,
      approving ? sha256Hex(form.password ?? "") : null,
      approving ? sha256Hex(code) : null
    ]);
    let now = Date.now();
    this.sweepExpiredAuthorization(now);
    const pending = this.storage.sql.exec<PendingRow>("SELECT * FROM oauth_pending_auth WHERE request_id = ?", form.request_id).toArray()[0];
    const client = pending && this.findClient(pending.client_id, context);
    if (!pending || !client || !this.isCurrentGeneration(context.generation) || !matchesContext(pending, context) ||
        pending.expires_at <= now || !equalSha256Digests(csrfHash, pending.csrf_hash)) {
      throw new OAuthError(403, "invalid_request", "Consent request expired or could not be verified.");
    }
    const shouldIssueCode = approving && codeHash !== null;
    if (shouldIssueCode) {
      const clientRetry = this.consentRetryAfter(this.loadConsentLock(pending.client_id), now);
      if (clientRetry) return this.rejectLockedConsent(context, pending.request_id, clientRetry);

      const passwordMatches = expectedPassword !== null && actualPassword !== null &&
        equalSha256Digests(actualPassword, expectedPassword);
      const globalRetry = await this.registry.recordConsentPasswordAttempt(passwordMatches);
      now = Date.now();
      // The pending request or client can be consumed or invalidated while the
      // registry checks the relay-wide budget.
      if (pending.expires_at <= now || !this.clientIsCurrent(client, context) || !this.storage.sql.exec(
        "SELECT 1 FROM oauth_pending_auth WHERE request_id = ?", pending.request_id
      ).toArray().length) {
        throw new OAuthError(403, "invalid_request", "Consent request expired or could not be verified.");
      }
      if (globalRetry) return this.rejectLockedConsent(context, pending.request_id, globalRetry);

      const lock = this.loadConsentLock(pending.client_id);
      const currentRetry = this.consentRetryAfter(lock, now);
      if (currentRetry) return this.rejectLockedConsent(context, pending.request_id, currentRetry);
      if (!passwordMatches) {
        const retryAfter = this.recordConsentFailure(pending.client_id, lock, now);
        if (retryAfter) return this.rejectLockedConsent(context, pending.request_id, retryAfter);
        return this.consentPage(context, client, pending, 401, "Invalid password.");
      }
    }
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      if (sql.exec("DELETE FROM oauth_pending_auth WHERE request_id = ?", pending.request_id).rowsWritten !== 1) {
        throw new OAuthError(403, "invalid_request", "Consent request already used.");
      }
      if (shouldIssueCode) {
        sql.exec("DELETE FROM oauth_consent_lockout WHERE client_id = ?", pending.client_id);
        sql.exec(`
          INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge,
            resource, issuer, auth_generation, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          codeHash, pending.client_id, pending.redirect_uri, pending.scope, pending.code_challenge,
          pending.resource, pending.issuer, pending.auth_generation, now + CODE_TTL_MS
        );
      }
    });
    const result = shouldIssueCode ? { code } : { error: "access_denied" };
    const response = buildRedirectResponse(pending.redirect_uri, { ...result, state: pending.state ?? undefined, iss: context.issuer });
    response.headers.set("Set-Cookie", csrfCookie(context, "", 0));
    return response;
  }

  private consentPage(
    context: OAuthContext, client: ClientRow, pending: Pick<PendingRow, "request_id" | "redirect_uri" | "scope">,
    status?: number, error?: string
  ): Response {
    return renderConsentPageHtml({
      connectorId: context.connectorId, connectorLabel: this.storage.kv.get<string | null>("label") ?? null,
      clientId: client.client_id, clientName: client.client_name, redirectUri: pending.redirect_uri,
      scope: pending.scope, requestId: pending.request_id, error
    }, status);
  }

  private loadConsentLock(clientId: string): ConsentLock | undefined {
    return this.storage.sql.exec<ConsentLock>(
      "SELECT failure_count, locked_until FROM oauth_consent_lockout WHERE client_id = ?", clientId
    ).toArray()[0];
  }

  private consentRetryAfter(lock: ConsentLock | undefined, now: number): number {
    return lock?.locked_until && lock.locked_until > now ? Math.ceil((lock.locked_until - now) / 1000) : 0;
  }

  private recordConsentFailure(clientId: string, lock: ConsentLock | undefined, now: number): number {
    const failures = (lock?.locked_until ? 0 : lock?.failure_count ?? 0) + 1;
    const until = failures >= 5 ? now + LOCKOUT_MS : null;
    this.storage.sql.exec(`INSERT INTO oauth_consent_lockout (client_id, failure_count, locked_until) VALUES (?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET failure_count = excluded.failure_count, locked_until = excluded.locked_until`,
      clientId, failures, until);
    return until ? LOCKOUT_MS / 1000 : 0;
  }

  private rejectLockedConsent(context: OAuthContext, requestId: string, retryAfter: number): Response {
    this.storage.sql.exec("DELETE FROM oauth_pending_auth WHERE request_id = ?", requestId);
    const response = oauthLimitResponse("Too many failed attempts. Try again later.", retryAfter, true);
    response.headers.set("Set-Cookie", csrfCookie(context, "", 0));
    return response;
  }

  private async token(request: Request, context: OAuthContext): Promise<Response> {
    const form = await parseFormBodyStrict(request);
    const client = await this.authenticateClient(request, form, context);
    this.checkResource(form.resource, context);
    if (form.grant_type === "authorization_code") return this.exchangeCode(form, client, context);
    if (form.grant_type === "refresh_token") return this.refresh(form, client, context);
    throw new OAuthError(400, "unsupported_grant_type", "Unsupported grant type.");
  }

  private async exchangeCode(form: Record<string, string>, client: ClientRow, context: OAuthContext): Promise<Response> {
    if (!form.code || !form.redirect_uri || !form.code_verifier) {
      throw new OAuthError(400, "invalid_request", "Code, redirect URI and PKCE verifier are required.");
    }
    if (!isValidPkceVerifier(form.code_verifier)) throw invalidGrant();
    const refreshToken = generatePairingSecret();
    const [codeHash, challenge, refreshHash] = await Promise.all([
      sha256Hex(form.code), computeS256Challenge(form.code_verifier), sha256Hex(refreshToken)
    ]);
    const checkCode = () => {
      const row = this.storage.sql.exec<CodeRow>("SELECT * FROM oauth_codes WHERE code_hash = ?", codeHash).toArray()[0];
      if (!row || !this.clientIsCurrent(client, context) || !matchesContext(row, context) || row.client_id !== client.client_id ||
          row.redirect_uri !== form.redirect_uri || !equalSha256Digests(challenge, row.code_challenge, "base64url")) throw invalidGrant();
      if (row.used_at !== null) {
        if (row.grant_id) this.revokeGrants(row.grant_id);
        throw invalidGrant("Authorization code already used.");
      }
      if (row.expires_at <= Date.now()) throw invalidGrant();
      return row;
    };
    const code = checkCode();
    const grantId = crypto.randomUUID();
    // Sign before consuming the code. Signer failure leaves the request retryable,
    // and the second check handles state changes during the RPC.
    const accessToken = await this.signAccessToken(context, client.client_id, grantId, code.scope);
    checkCode();
    const now = Date.now();
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      if (sql.exec("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", now, codeHash).rowsWritten !== 1) {
        throw invalidGrant("Authorization code already used.");
      }
      sql.exec(`INSERT INTO oauth_grants (grant_id, client_id, client_name, scope, resource, issuer, auth_generation,
        refresh_token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        grantId, client.client_id, client.client_name, code.scope, context.resource, context.issuer, context.generation,
        refreshHash, now, now, now + GRANT_TTL_MS
      );
      sql.exec("UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?", grantId, codeHash);
      sql.exec("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?", now, client.client_id);
    });
    return tokenResponse(accessToken, refreshToken, code.scope);
  }

  private async refresh(form: Record<string, string>, client: ClientRow, context: OAuthContext): Promise<Response> {
    if (!form.refresh_token) throw new OAuthError(400, "invalid_request", "Refresh token is required.");
    const rotate = client.token_endpoint_auth_method === "none";
    const refreshToken = rotate ? generatePairingSecret() : form.refresh_token;
    const [hash, nextHash] = await Promise.all([sha256Hex(form.refresh_token), rotate ? sha256Hex(refreshToken) : null]);
    const sql = this.storage.sql;
    const checkGrant = () => {
      if (!this.clientIsCurrent(client, context)) throw invalidGrant();
      const grant = sql.exec<GrantRow>(
        "SELECT * FROM oauth_grants WHERE refresh_token_hash = ? AND client_id = ?", hash, client.client_id
      ).toArray()[0];
      if (!grant && rotate) {
        const previous = sql.exec<GrantRow>(
          "SELECT * FROM oauth_grants WHERE prev_refresh_token_hash = ? AND client_id = ?", hash, client.client_id
        ).toArray()[0] ?? sql.exec<GrantRow>(`
          SELECT g.* FROM oauth_rotated_tokens rt
          JOIN oauth_grants g ON g.grant_id = rt.grant_id
          WHERE rt.token_hash = ? AND rt.client_id = ?
        `, hash, client.client_id).toArray()[0];
        if (previous && matchesContext(previous, context)) this.revokeGrants(previous.grant_id);
      }
      if (!grant || !matchesContext(grant, context) || grant.revoked_at !== null || grant.expires_at <= Date.now()) {
        throw invalidGrant();
      }
      return grant;
    };
    const grant = checkGrant();
    const scope = form.scope ?? grant.scope;
    if (!isScopeSubset(scope, grant.scope)) throw new OAuthError(400, "invalid_scope", "Scope exceeds the original grant.");
    const accessToken = await this.signAccessToken(context, client.client_id, grant.grant_id, scope);
    checkGrant();
    const now = Date.now();
    this.storage.transactionSync(() => {
      if (nextHash !== null) {
        const nextExpiry = now + GRANT_TTL_MS;
        sql.exec("DELETE FROM oauth_rotated_tokens WHERE expires_at <= ?", now);
        sql.exec(`INSERT OR REPLACE INTO oauth_rotated_tokens (token_hash, grant_id, client_id, expires_at)
          VALUES (?, ?, ?, ?)`, hash, grant.grant_id, client.client_id, nextExpiry);
        sql.exec(`UPDATE oauth_grants SET prev_refresh_token_hash = refresh_token_hash, refresh_token_hash = ?,
          expires_at = ?, last_used_at = ? WHERE grant_id = ?`, nextHash, nextExpiry, now, grant.grant_id);
      } else {
        sql.exec("UPDATE oauth_grants SET expires_at = ?, last_used_at = ? WHERE grant_id = ?", now + GRANT_TTL_MS, now, grant.grant_id);
      }
      sql.exec("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?", now, client.client_id);
    });
    return tokenResponse(accessToken, refreshToken, scope);
  }

  private signAccessToken(context: OAuthContext, clientId: string, grantId: string, scope: string): Promise<string> {
    const iat = Math.floor(Date.now() / 1000);
    const claims: AccessTokenClaims = {
      iss: context.issuer, sub: "owner", aud: context.resource, cid: context.connectorId, gen: context.generation,
      gid: grantId, client_id: clientId, scope, token_use: "access", iat, exp: iat + ACCESS_TTL_SEC, jti: crypto.randomUUID()
    };
    return this.registry.signAccessToken(claims);
  }

  private async revoke(request: Request, context: OAuthContext): Promise<Response> {
    const form = await parseFormBodyStrict(request);
    if (!form.token) throw new OAuthError(400, "invalid_request", "Token is required.");
    const client = await this.authenticateClient(request, form, context);
    const hash = await sha256Hex(form.token);
    const verification = form.token.split(".").length === 3
      ? await this.verifyAccessToken(form.token, context.origin, context.connectorId, context.generation)
      : null;
    if (!this.clientIsCurrent(client, context)) throw new OAuthError(401, "invalid_client", "Invalid client credentials.");
    const grantId = verification?.ok && verification.claims.client_id === client.client_id ? verification.claims.gid : null;
    const grants = this.storage.sql.exec<{ grant_id: string }>(`UPDATE oauth_grants SET revoked_at = ? WHERE client_id = ? AND auth_generation = ?
      AND resource = ? AND issuer = ? AND revoked_at IS NULL
      AND (refresh_token_hash = ? OR prev_refresh_token_hash = ? OR grant_id = ?) RETURNING grant_id`,
      Date.now(), client.client_id, context.generation, context.resource, context.issuer, hash, hash, grantId
    ).toArray();
    this.abortGrantStreams(grants.map((grant) => grant.grant_id));
    return oauthJson(200, {});
  }
}

function matchesContext(row: { auth_generation: string; issuer: string; resource: string }, context: OAuthContext): boolean {
  return row.auth_generation === context.generation && row.issuer === context.issuer && row.resource === context.resource;
}

function contains<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return allowed.some((candidate) => candidate === value);
}

function isScopeSubset(scope: string, grantedScope: string): boolean {
  const granted = grantedScope.split(" ");
  return scope.split(" ").every((entry) => entry.length > 0 && granted.includes(entry));
}

function discoveryResponse(request: Request, metadata: object): Response {
  const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=60" };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "GET, OPTIONS" } });
  }
  return Response.json(metadata, { headers });
}

function readRedirectUris(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16 || !value.every((uri): uri is string => typeof uri === "string")) {
    throw new OAuthError(400, "invalid_redirect_uri", "Expected one to sixteen redirect URIs.");
  }
  return value;
}

function readClientName(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length > 120) throw new OAuthError(400, "invalid_client_metadata", "Invalid client name.");
  return value;
}

function csrfCookie(context: OAuthContext, value: string, maxAge: number): string {
  const secure = new URL(context.origin).protocol === "https:" ? "; Secure" : "";
  return `${CSRF_COOKIE}=${value}; Path=/oauth/c/${encodeURIComponent(context.connectorId)}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readCsrfCookie(request: Request): string | null {
  const entries = (request.headers.get("Cookie") ?? "").split(";").map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(`${CSRF_COOKIE}=`));
  return entries.length === 1 ? entries[0].slice(CSRF_COOKIE.length + 1) : null;
}

function invalidGrant(message = "Invalid or expired grant."): OAuthError {
  return new OAuthError(400, "invalid_grant", message);
}

function oauthJson(status: number, body: unknown, isTokenEndpoint = false): Response {
  const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (isTokenEndpoint) headers.set("Pragma", "no-cache");
  return Response.json(body, { status, headers });
}

export function oauthLimitResponse(message: string, retryAfter: number, authorizationPage = false): Response {
  const response = authorizationPage
    ? renderOAuthErrorHtml(message, 429)
    : oauthJson(429, { error: "temporarily_unavailable", error_description: message });
  response.headers.set("Retry-After", String(retryAfter));
  return response;
}

export function oauthErrorResponse(error: unknown, isTokenEndpoint = false): Response {
  if (error instanceof OAuthError) {
    const response = oauthJson(error.status, { error: error.code, error_description: error.message || undefined }, isTokenEndpoint);
    if (error.code === "invalid_client") response.headers.set("WWW-Authenticate", 'Basic realm="relay-oauth"');
    return response;
  }
  console.error("Relay OAuth operation failed.");
  return oauthJson(500, { error: "server_error" }, isTokenEndpoint);
}

function tokenResponse(accessToken: string, refreshToken: string, scope: string): Response {
  return oauthJson(200, {
    access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token: refreshToken, scope
  }, true);
}
