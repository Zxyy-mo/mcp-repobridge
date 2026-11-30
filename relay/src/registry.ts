// ConnectorRegistry is a single global Durable Object (always addressed via
// idFromName("registry"), see worker.ts's getRegistryStub) that exists
// purely to make two things possible that no single per-connector
// RelayConnector can do on its own:
//
//   1. List every connector that exists, for the admin console.
//   2. Hold the single admin user's login sessions and brute-force lockout
//      counter, since those are global, not scoped to any one connector.
//
// This registry is a best-effort *index*, not a source of truth. The
// pairing-secret hash that actually authorizes a runner attach lives only in
// each RelayConnector's own storage. If a write here ever failed after a
// connector's own state already changed, the console might show slightly
// stale metadata (for example a rotatedAt timestamp lagging one rotation),
// but that staleness can never cause an unauthorized attach or a wrong
// secret to be honored - handleListConnectors in worker.ts also self-heals
// by dropping (and asking this registry to forget) any indexed id whose own
// RelayConnector reports itself unprovisioned. See docs/13-worker-relay.md.

import { DurableObject } from "cloudflare:workers";

export type ConnectorIndexEntry = {
  connectorId: string;
  label: string | null;
  createdAt: string;
  rotatedAt: string | null;
};

export type LoginLockState = { locked: boolean; retryAfterMs: number };

const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;
// Opportunistic cleanup on writes instead of a cron trigger: acceptable for
// a single-admin console's session table, which stays tiny.
const SESSION_SWEEP_PROBABILITY = 0.1;

type LoginStateRow = { failure_count: number; locked_until: number | null };
type ConnectorRow = { connector_id: string; label: string | null; created_at: string; rotated_at: string | null };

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
    });
  }

  async recordProvisioned(connectorId: string, label: string | null, createdAt: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO connectors (connector_id, label, created_at, rotated_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT(connector_id) DO UPDATE SET label = excluded.label, created_at = excluded.created_at`,
      connectorId,
      label,
      createdAt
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
      .exec<ConnectorRow>(`SELECT connector_id, label, created_at, rotated_at FROM connectors ORDER BY created_at DESC`)
      .toArray();
    return rows.map((row) => ({
      connectorId: row.connector_id,
      label: row.label,
      createdAt: row.created_at,
      rotatedAt: row.rotated_at
    }));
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
    this.ctx.storage.sql.exec(
      `INSERT INTO login_state (id, failure_count, locked_until) VALUES (1, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET failure_count = 0, locked_until = NULL`
    );
  }

  private loadLoginState(): LoginStateRow {
    const rows = this.ctx.storage.sql
      .exec<LoginStateRow>(`SELECT failure_count, locked_until FROM login_state WHERE id = 1`)
      .toArray();
    return rows[0] ?? { failure_count: 0, locked_until: null };
  }

  private sweepExpiredSessions(): void {
    if (Math.random() > SESSION_SWEEP_PROBABILITY) return;
    this.ctx.storage.sql.exec(`DELETE FROM sessions WHERE expires_at <= ?`, Date.now());
  }
}
