import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/security.js";
import worker from "../src/worker.js";

const ADMIN_TOKEN = "test-admin-token";
const ADMIN_PASSWORD = "test-admin-password";
const ADMIN = `Bearer ${ADMIN_TOKEN}`;

function uniqueConnectorId(): string {
  return `console-${crypto.randomUUID()}`;
}

async function provisionWithBearer(connectorId: string, label?: string) {
  const response = await SELF.fetch(`http://relay.test/admin/connectors/${connectorId}`, {
    method: "POST",
    headers: { Authorization: ADMIN, "content-type": "application/json" },
    body: label ? JSON.stringify({ label }) : undefined
  });
  expect(response.status).toBe(201);
  return response.json<{ pairingSecret: string }>();
}

function extractSessionCookie(response: Response): string {
  const setCookie = response.headers.get("Set-Cookie");
  if (!setCookie) throw new Error("Expected a Set-Cookie header.");
  const match = setCookie.match(/relay_session=[^;]+/);
  if (!match) throw new Error(`Set-Cookie did not contain relay_session: ${setCookie}`);
  return match[0];
}

describe("GET /healthz and static fallback", () => {
  it("answers healthz without auth", async () => {
    const response = await SELF.fetch("http://relay.test/healthz");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });
});

describe("POST /admin/session (login)", () => {
  it("keeps the machine token and the human password scoped to their respective entry points", async () => {
    const login = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_TOKEN })
    });
    expect(login.status).toBe(401);
    const api = await SELF.fetch("http://relay.test/admin/connectors", {
      headers: { Authorization: `Bearer ${ADMIN_PASSWORD}` }
    });
    expect(api.status).toBe(401);
  });

  it("uses the legacy token for login when the human password is unset", async () => {
    const response = await worker.fetch(new Request("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_TOKEN })
    }), {
      CONNECTOR: env.CONNECTOR,
      REGISTRY: env.REGISTRY,
      RELAY_ADMIN_TOKEN: ADMIN_TOKEN
    });
    expect(response.status).toBe(200);
    expect(extractSessionCookie(response)).toMatch(/^relay_session=/);
  });

  it("rejects an empty body", async () => {
    const response = await SELF.fetch("http://relay.test/admin/session", { method: "POST" });
    expect(response.status).toBe(401);
  });

  it("rejects the wrong password", async () => {
    const response = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "definitely-wrong" })
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("accepts the correct password and sets an HttpOnly, SameSite=Strict session cookie", async () => {
    const response = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    expect(response.status).toBe(200);
    const setCookie = response.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("relay_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    // Scoped to /admin so the browser never sends it with /mcp/* requests.
    expect(setCookie).toContain("Path=/admin");
    expect(setCookie).not.toMatch(/Path=\/(;|$)/);
  });

  it("a session cookie from login grants access to an admin route without a bearer token", async () => {
    const loginResponse = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    const cookie = extractSessionCookie(loginResponse);

    const listResponse = await SELF.fetch("http://relay.test/admin/connectors", {
      headers: { Cookie: cookie }
    });
    expect(listResponse.status).toBe(200);
  });

  it("requires exact same-origin Origin and X-Relay-Console header on cookie-authenticated mutations (CSRF guard)", async () => {
    const id = uniqueConnectorId();
    const loginResponse = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "http://relay.test" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    expect(loginResponse.status).toBe(200);
    const cookie = extractSessionCookie(loginResponse);

    // Cross-origin login attempt must be rejected
    const badOriginLogin = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json", Origin: "http://evil.relay.test" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    expect(badOriginLogin.status).toBe(403);

    // Cookie-authenticated mutation without Origin -> 403
    expect(
      (
        await SELF.fetch(`http://relay.test/admin/connectors/${id}`, {
          method: "POST",
          headers: { Cookie: cookie, "content-type": "application/json", "X-Relay-Console": "1" },
          body: JSON.stringify({ authMode: "oauth" })
        })
      ).status
    ).toBe(403);

    // Cookie-authenticated mutation with cross-site/sibling Origin -> 403
    expect(
      (
        await SELF.fetch(`http://relay.test/admin/connectors/${id}`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: "http://sibling.relay.test",
            "content-type": "application/json",
            "X-Relay-Console": "1"
          },
          body: JSON.stringify({ authMode: "oauth" })
        })
      ).status
    ).toBe(403);

    // Cookie-authenticated mutation with same-origin Origin but missing X-Relay-Console -> 403
    expect(
      (
        await SELF.fetch(`http://relay.test/admin/connectors/${id}`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: "http://relay.test", "content-type": "application/json" },
          body: JSON.stringify({ authMode: "oauth" })
        })
      ).status
    ).toBe(403);

    // Exact same-origin Origin + X-Relay-Console: 1 -> 201
    const okCreate = await SELF.fetch(`http://relay.test/admin/connectors/${id}`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: "http://relay.test",
        "X-Relay-Console": "1",
        "content-type": "application/json"
      },
      body: JSON.stringify({ authMode: "oauth" })
    });
    expect(okCreate.status).toBe(201);
  });

  it("bearer token auth still works independently of any session cookie", async () => {
    const response = await SELF.fetch("http://relay.test/admin/connectors", {
      headers: { Authorization: ADMIN }
    });
    expect(response.status).toBe(200);
  });

  it("rejects admin routes with neither a bearer token nor a session cookie", async () => {
    const response = await SELF.fetch("http://relay.test/admin/connectors");
    expect(response.status).toBe(401);
  });

  it("rejects a made-up session cookie value", async () => {
    const response = await SELF.fetch("http://relay.test/admin/connectors", {
      headers: { Cookie: "relay_session=not-a-real-session-token" }
    });
    expect(response.status).toBe(401);
  });
});

describe("DELETE /admin/session (logout)", () => {
  it("invalidates the session so the old cookie no longer grants access", async () => {
    const loginResponse = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    const cookie = extractSessionCookie(loginResponse);

    const logoutResponse = await SELF.fetch("http://relay.test/admin/session", {
      method: "DELETE",
      headers: { Cookie: cookie }
    });
    expect(logoutResponse.status).toBe(200);
    expect(logoutResponse.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(logoutResponse.headers.get("Set-Cookie")).toContain("Path=/admin");

    const afterLogout = await SELF.fetch("http://relay.test/admin/connectors", {
      headers: { Cookie: cookie }
    });
    expect(afterLogout.status).toBe(401);
  });

  it("is idempotent when called with no cookie at all", async () => {
    const response = await SELF.fetch("http://relay.test/admin/session", { method: "DELETE" });
    expect(response.status).toBe(200);
  });
});

describe("GET /admin/connectors (list)", () => {
  it("reflects provision, rotate, and revoke for connectors created through this endpoint", async () => {
    const idA = uniqueConnectorId();
    const idB = uniqueConnectorId();
    await provisionWithBearer(idA, "Project A");
    await provisionWithBearer(idB, "Project B");

    const afterCreate = await (await SELF.fetch("http://relay.test/admin/connectors", { headers: { Authorization: ADMIN } })).json<{
      connectors: Array<{ connectorId: string; label: string | null; rotatedAt: string | null; runnerAttached: boolean }>;
    }>();
    const idsAfterCreate = afterCreate.connectors.map((c) => c.connectorId);
    expect(idsAfterCreate).toContain(idA);
    expect(idsAfterCreate).toContain(idB);
    const entryA = afterCreate.connectors.find((c) => c.connectorId === idA);
    expect(entryA?.label).toBe("Project A");
    expect(entryA?.rotatedAt).toBeNull();
    expect(entryA?.runnerAttached).toBe(false);

    const rotateResponse = await SELF.fetch(`http://relay.test/admin/connectors/${idA}/rotate`, {
      method: "POST",
      headers: { Authorization: ADMIN }
    });
    expect(rotateResponse.status).toBe(200);

    const afterRotate = await (await SELF.fetch("http://relay.test/admin/connectors", { headers: { Authorization: ADMIN } })).json<{
      connectors: Array<{ connectorId: string; rotatedAt: string | null }>;
    }>();
    expect(afterRotate.connectors.find((c) => c.connectorId === idA)?.rotatedAt).not.toBeNull();

    const revokeResponse = await SELF.fetch(`http://relay.test/admin/connectors/${idB}`, {
      method: "DELETE",
      headers: { Authorization: ADMIN }
    });
    expect(revokeResponse.status).toBe(204);

    const afterRevoke = await (await SELF.fetch("http://relay.test/admin/connectors", { headers: { Authorization: ADMIN } })).json<{
      connectors: Array<{ connectorId: string }>;
    }>();
    expect(afterRevoke.connectors.map((c) => c.connectorId)).not.toContain(idB);
    expect(afterRevoke.connectors.map((c) => c.connectorId)).toContain(idA);
  });
});

describe("login lockout over HTTP", () => {
  // Runs last: it deliberately exhausts the shared login-lockout counter for
  // this file's single global registry singleton, which stays locked for
  // real minutes afterward. Ordered last so it cannot affect the tests above.
  it("locks out after repeated failed attempts and blocks even the correct password", async () => {
    const headers = { "content-type": "application/json", "CF-Connecting-IP": "192.0.2.10" };
    let lastStatus = 0;
    for (let i = 0; i < 5; i += 1) {
      const response = await SELF.fetch("http://relay.test/admin/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ password: "wrong-again" })
      });
      lastStatus = response.status;
    }
    expect(lastStatus).toBe(429);

    const correctPasswordResponse = await SELF.fetch("http://relay.test/admin/session", {
      method: "POST",
      headers,
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    expect(correctPasswordResponse.status).toBe(429);
    expect(correctPasswordResponse.headers.get("Retry-After")).toBeTruthy();
  });
});

describe("admin credential API quotas", () => {
  it("limits login, Bearer, and session verification independently before checking credentials", async () => {
    const registry = env.REGISTRY.get(env.REGISTRY.idFromName("registry"));
    const ip = "192.0.2.27";
    const ipHash = await sha256Hex(ip);
    await runInDurableObject(registry, (_instance, state) => {
      for (const [lane, count] of [["console-login", 12], ["admin-bearer", 120], ["console-session", 120]] as const) {
        state.storage.sql.exec(
          "INSERT INTO request_rate_limits (bucket, request_count, expires_at) VALUES (?, ?, ?)",
          `${lane}:ip:${ipHash}`, count, Date.now() + 60_000
        );
      }
    });
    const headers = { "CF-Connecting-IP": ip };
    const responses = await Promise.all([
      SELF.fetch("http://relay.test/admin/session", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ password: ADMIN_PASSWORD })
      }),
      SELF.fetch("http://relay.test/admin/connectors", { headers: { ...headers, Authorization: ADMIN } }),
      SELF.fetch("http://relay.test/admin/connectors", { headers: { ...headers, Cookie: "relay_session=example" } })
    ]);
    for (const response of responses) {
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(Number(response.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    }
  });
});
