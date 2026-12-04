// ConnectorRegistry is a single global Durable Object (always addressed via
// idFromName("registry"), see worker.ts's getRegistryStub) that holds shared relay state:
//
//   1. List every connector that exists, for the admin console.
//   2. Hold the single admin user's login sessions and the separate login and
//      OAuth consent password budgets, plus shared request quotas.
//   3. Hold the relay signing keys and issue access tokens via internal RPC.
//
// The connector index is best-effort. The
// pairing-secret hash that actually authorizes a runner attach lives only in
// each RelayConnector's own storage. If a write here ever failed after a
// connector's own state already changed, the console might show slightly
// stale metadata (for example a rotatedAt timestamp lagging one rotation),
// but that staleness can never cause an unauthorized attach or a wrong
// secret to be honored - handleListConnectors in worker.ts also self-heals
// by dropping (and asking this registry to forget) any indexed id whose own
// RelayConnector reports itself unprovisioned. See docs/13-worker-relay.md.

import { DurableObject } from "cloudflare:workers";
import { generateEs256SigningKeyPair, signEs256Jwt, type AccessTokenClaims, type ConnectorAuthMode, type PublicEcJwk } from "./oauth.js";

export type ConnectorIndexEntry = {
  connectorId: string;
  label: string | null;
  createdAt: string;
  rotatedAt: string | null;
  authMode: ConnectorAuthMode;
};

export type LoginLockState = { locked: boolean; retryAfterMs: number };

const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;
const CONSENT_FAILURE_LIMIT = 10;
const CONSENT_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMITS = {
  "admin-bearer": { ip: 120, global: 600 },
  "console-login": { ip: 12, global: 60 },
  "console-session": { ip: 120, global: 600 },
  "oauth-consent": { ip: 20, connector: 60, global: 300 },
  "oauth-register": { ip: 20, connector: 60, global: 300 },
  "oauth-authorize": { ip: 30, connector: 100, global: 600 }
} as const;
export type RelayRateLimit = keyof typeof RATE_LIMITS;
// Opportunistic cleanup on writes instead of a cron trigger: acceptable for
// a single-admin console's session table, which stays tiny.
const SESSION_SWEEP_PROBABILITY = 0.1;

type LoginStateRow = { failure_count: number; locked_until: number | null };
type ConnectorRow = {
  connector_id: string;
  label: string | null;
  created_at: string;
  rotated_at: string | null;
  auth_mode: ConnectorAuthMode;
};
type SigningKeyRow = { kid: string; private_jwk: string };
const RETIRED_KEY_WINDOW_MS = 2 * 60 * 60 * 1000;

// Explicit <unknown> Env: this DO never reads bindings off `this.env` (all
// its data comes from its own SQL storage), so it does not need the
// project's Cloudflare.Env augmentation that DurableObject's default type
// parameter otherwise pulls in.
export class ConnectorRegistry extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS connectors (
          connector_id TEXT PRIMARY KEY,
          label TEXT,
          created_at TEXT NOT NULL,
          rotated_at TEXT
        )
      `);
      const columns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(connectors)").toArray();
      if (!columns.some(({ name }) => name === "auth_mode")) {
        ctx.storage.sql.exec("ALTER TABLE connectors ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'bearer'");
      }
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS oauth_signing_keys (
          kid TEXT PRIMARY KEY,
          public_jwk TEXT NOT NULL,
          private_jwk TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          retired_at INTEGER
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS login_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          failure_count INTEGER NOT NULL DEFAULT 0,
          locked_until INTEGER
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS oauth_consent_password_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          failure_count INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS request_rate_limits (
          bucket TEXT PRIMARY KEY,
          request_count INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS request_rate_limits_expiry ON request_rate_limits(expires_at);
      `);
    });
  }

  async recordProvisioned(
    connectorId: string,
    label: string | null,
    createdAt: string,
    authMode: ConnectorAuthMode = "bearer"
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO connectors (connector_id, label, created_at, rotated_at, auth_mode) VALUES (?, ?, ?, NULL, ?)
       ON CONFLICT(connector_id) DO UPDATE SET label = excluded.label, created_at = excluded.created_at, auth_mode = excluded.auth_mode`,
      connectorId,
      label,
      createdAt,
      authMode
    );
  }

  async recordUpdated(connectorId: string, fields: { label?: string | null; authMode?: ConnectorAuthMode }): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE connectors SET label = CASE WHEN ? THEN ? ELSE label END, auth_mode = COALESCE(?, auth_mode) WHERE connector_id = ?`,
      Number(fields.label !== undefined), fields.label ?? null, fields.authMode ?? null, connectorId
    );
  }

  async recordRotated(connectorId: string, rotatedAt: string): Promise<void> {
    this.ctx.storage.sql.exec(`UPDATE connectors SET rotated_at = ? WHERE connector_id = ?`, rotatedAt, connectorId);
  }

  async remove(connectorId: string): Promise<void> {
    this.ctx.storage.sql.exec(`DELETE FROM connectors WHERE connector_id = ?`, connectorId);
  }

  async list(): Promise<ConnectorIndexEntry[]> {
    const rows = this.ctx.storage.sql
      .exec<ConnectorRow>(`SELECT connector_id, label, created_at, rotated_at, auth_mode FROM connectors ORDER BY created_at DESC`)
      .toArray();
    return rows.map((row) => ({
      connectorId: row.connector_id,
      label: row.label,
      createdAt: row.created_at,
      authMode: row.auth_mode,
      rotatedAt: row.rotated_at
    }));
  }

  async getPublicJwks(): Promise<PublicEcJwk[]> {
    await this.#ensureActiveSigningKey();
    return this.ctx.storage.sql.exec<{ public_jwk: string }>(
      "SELECT public_jwk FROM oauth_signing_keys WHERE active = 1 OR retired_at >= ? ORDER BY active DESC, created_at DESC",
      Date.now() - RETIRED_KEY_WINDOW_MS
    ).toArray().map(({ public_jwk }) => JSON.parse(public_jwk) as PublicEcJwk);
  }

  async signAccessToken(claims: AccessTokenClaims): Promise<string> {
    const key = await this.#ensureActiveSigningKey();
    return signEs256Jwt(JSON.parse(key.private_jwk) as JsonWebKey, key.kid, claims);
  }

  async #ensureActiveSigningKey(): Promise<SigningKeyRow> {
    const activeKey = () => this.ctx.storage.sql.exec<SigningKeyRow>(
      "SELECT kid, private_jwk FROM oauth_signing_keys WHERE active = 1 ORDER BY created_at DESC LIMIT 1"
    ).toArray()[0];
    const existing = activeKey();
    if (existing) return existing;
    const { publicJwk, privateJwk } = await generateEs256SigningKeyPair();
    // Another first caller may have installed the key during Web Crypto.
    const concurrent = activeKey();
    if (concurrent) return concurrent;
    const privateJson = JSON.stringify(privateJwk);
    this.ctx.storage.sql.exec(
      "INSERT INTO oauth_signing_keys (kid, public_jwk, private_jwk, created_at) VALUES (?, ?, ?, ?)",
      publicJwk.kid, JSON.stringify(publicJwk), privateJson, Date.now()
    );
    return { kid: publicJwk.kid, private_jwk: privateJson };
  }

  async createSession(tokenHash: string, expiresAt: number): Promise<void> {
    this.sweepExpiredSessions();
    this.ctx.storage.sql.exec(`INSERT OR REPLACE INTO sessions (token_hash, expires_at) VALUES (?, ?)`, tokenHash, expiresAt);
  }

  async validateSession(tokenHash: string): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ expires_at: number }>(`SELECT expires_at FROM sessions WHERE token_hash = ?`, tokenHash)
      .toArray();
    const row = rows[0];
    if (!row) return false;
    if (row.expires_at <= Date.now()) {
      this.ctx.storage.sql.exec(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash);
      return false;
    }
    return true;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.ctx.storage.sql.exec(`DELETE FROM sessions WHERE token_hash = ?`, tokenHash);
  }

  // The global, connector, and IP buckets are evaluated together. A request
  // rejected by one bucket cannot consume another bucket's remaining budget.
  async consumeRateLimit(lane: RelayRateLimit, ipHash: string, connectorId?: string): Promise<number> {
    const now = Date.now();
    const expiresAt = now - (now % RATE_LIMIT_WINDOW_MS) + RATE_LIMIT_WINDOW_MS;
    const limits = RATE_LIMITS[lane];
    const buckets: { key: string; limit: number }[] = [
      { key: `${lane}:global`, limit: limits.global },
      { key: `${lane}:ip:${ipHash}`, limit: limits.ip }
    ];
    if ("connector" in limits && connectorId) {
      buckets.push({ key: `${lane}:connector:${connectorId}`, limit: limits.connector });
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM request_rate_limits WHERE expires_at <= ?", now);
      for (const { key, limit } of buckets) {
        const count = sql.exec<{ request_count: number }>(
          "SELECT request_count FROM request_rate_limits WHERE bucket = ?", key
        ).toArray()[0]?.request_count ?? 0;
        if (count >= limit) return Math.ceil((expiresAt - now) / 1000);
      }
      for (const { key } of buckets) {
        sql.exec(
          `INSERT INTO request_rate_limits (bucket, request_count, expires_at) VALUES (?, 1, ?)
           ON CONFLICT(bucket) DO UPDATE SET request_count = request_count + 1`, key, expiresAt
        );
      }
      return 0;
    });
  }

  async checkLoginLock(): Promise<LoginLockState> {
    const state = this.loadLoginState();
    if (state.locked_until && state.locked_until > Date.now()) {
      return { locked: true, retryAfterMs: state.locked_until - Date.now() };
    }
    return { locked: false, retryAfterMs: 0 };
  }

  // Called on every failed login attempt. Locks out further attempts once
  // LOGIN_FAILURE_LIMIT is reached, and re-extends the lockout window if a
  // guess arrives while already locked, so continued guessing cannot shorten
  // the effective lockout by timing requests around its expiry.
  async recordLoginFailure(): Promise<LoginLockState> {
    const state = this.loadLoginState();
    const alreadyLocked = Boolean(state.locked_until && state.locked_until > Date.now());
    const failureCount = state.failure_count + 1;
    const lockedUntil = failureCount >= LOGIN_FAILURE_LIMIT || alreadyLocked ? Date.now() + LOGIN_LOCKOUT_MS : state.locked_until;
    this.ctx.storage.sql.exec(
      `INSERT INTO login_state (id, failure_count, locked_until) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET failure_count = excluded.failure_count, locked_until = excluded.locked_until`,
      failureCount,
      lockedUntil
    );
    if (lockedUntil && lockedUntil > Date.now()) {
      return { locked: true, retryAfterMs: lockedUntil - Date.now() };
    }
    return { locked: false, retryAfterMs: 0 };
  }

  async recordLoginSuccess(): Promise<void> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO login_state (id, failure_count, locked_until) VALUES (1, 0, NULL)
        ON CONFLICT(id) DO UPDATE SET failure_count = 0, locked_until = NULL`);
      // An authenticated console sign-in can restore OAuth approval even if
      // the public consent endpoint has exhausted the shared password budget.
      sql.exec("DELETE FROM oauth_consent_password_state WHERE id = 1");
    });
  }

  async recordConsentPasswordAttempt(passwordMatches: boolean): Promise<number> {
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const now = Date.now();
      const sql = storage.sql;
      const stored = sql.exec<{ failure_count: number; expires_at: number }>(
        "SELECT failure_count, expires_at FROM oauth_consent_password_state WHERE id = 1"
      ).toArray()[0];
      const current = stored && stored.expires_at > now ? stored : undefined;
      if (current && current.failure_count >= CONSENT_FAILURE_LIMIT) {
        return Math.ceil((current.expires_at - now) / 1000);
      }
      if (passwordMatches) return 0;

      // Every connector uses the same approval password. Starting the window
      // on the first failure gives retries a fixed expiry, even during lockout.
      const failures = (current?.failure_count ?? 0) + 1;
      const expiresAt = current?.expires_at ?? now + CONSENT_FAILURE_WINDOW_MS;
      sql.exec(`INSERT INTO oauth_consent_password_state (id, failure_count, expires_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET failure_count = excluded.failure_count, expires_at = excluded.expires_at`, failures, expiresAt);
      return failures >= CONSENT_FAILURE_LIMIT ? Math.ceil((expiresAt - now) / 1000) : 0;
    });
  }

  private loadLoginState(): LoginStateRow {
    const rows = this.ctx.storage.sql
      .exec<LoginStateRow>(`SELECT failure_count, locked_until FROM login_state WHERE id = 1`)
      .toArray();
    const state = rows[0];
    if (state?.locked_until != null && state.locked_until <= Date.now()) {
      this.ctx.storage.sql.exec("DELETE FROM login_state WHERE id = 1");
      return { failure_count: 0, locked_until: null };
    }
    return state ?? { failure_count: 0, locked_until: null };
  }

  private sweepExpiredSessions(): void {
    if (Math.random() > SESSION_SWEEP_PROBABILITY) return;
    this.ctx.storage.sql.exec(`DELETE FROM sessions WHERE expires_at <= ?`, Date.now());
  }
}
