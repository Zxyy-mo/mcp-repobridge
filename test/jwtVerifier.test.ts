import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_RELAY_AUTH_HEADER } from "../src/relay/runnerClient.js";
import { createRelayJwtVerifier } from "../src/server/jwtVerifier.js";
import { startHttpMcpServer, type RunningHttpMcpServer } from "../src/server/mcpServer.js";
import { testConfig } from "./helpers.js";

type TestSigningKey = {
  kid: string;
  privateKey: crypto.KeyObject;
  publicJwk: {
    kty: "EC";
    crv: "P-256";
    x: string;
    y: string;
    kid: string;
    alg: "ES256";
    use: "sig";
  };
};

function generateTestEs256Key(kid = "es256-test-1"): TestSigningKey {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error("Failed to export EC public JWK");
  return {
    kid,
    privateKey,
    publicJwk: {
      kty: "EC",
      crv: "P-256",
      x: jwk.x,
      y: jwk.y,
      kid,
      alg: "ES256",
      use: "sig"
    }
  };
}

function signTestJwt(
  key: TestSigningKey,
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {}
): string {
  const header = {
    alg: "ES256",
    typ: "at+jwt",
    kid: key.kid,
    ...headerOverrides
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign(
    "sha256",
    Buffer.from(signingInput, "ascii"),
    { key: key.privateKey, dsaEncoding: "ieee-p1363" }
  );
  return `${signingInput}.${signature.toString("base64url")}`;
}

function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://relay.example.com/oauth/c/proj-alpha",
    sub: "owner",
    aud: "https://relay.example.com/mcp/proj-alpha",
    cid: "proj-alpha",
    gen: "gen-1",
    gid: "grant-1",
    client_id: "dcr_client_1",
    scope: "mcp",
    token_use: "access",
    iat: now - 5,
    exp: now + 900,
    jti: "jti-1",
    ...overrides
  };
}

describe("createRelayJwtVerifier", () => {
  it("verifies a valid ES256 at+jwt token and caches JWKS", async () => {
    const key = generateTestEs256Key("k1");
    let fetchCalls = 0;
    const verifier = createRelayJwtVerifier(
      {
        jwksUrl: "https://relay.example.com/.well-known/jwks.json",
        expectedIssuer: "https://relay.example.com/oauth/c/proj-alpha",
        expectedAudience: "https://relay.example.com/mcp/proj-alpha",
        expectedConnectorId: "proj-alpha",
        expectedAuthGeneration: "gen-1",
        requiredScope: "mcp"
      },
      {
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify({ keys: [key.publicJwk] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
      }
    );

    const token = signTestJwt(key, baseClaims());
    const first = await verifier.verify(token);
    const second = await verifier.verify(token);
    expect(first).toMatchObject({ ok: true, claims: { cid: "proj-alpha", gid: "grant-1", gen: "gen-1" } });
    expect(second).toMatchObject({ ok: true });
    expect(fetchCalls).toBe(1);
  });

  it("rejects tampered signature, forbidden key-locator headers, wrong alg/typ, cross-connector aud/cid, and wrong authGeneration", async () => {
    const key = generateTestEs256Key("k1");
    const otherKey = generateTestEs256Key("k1");
    const verifier = createRelayJwtVerifier(
      {
        jwksUrl: "https://relay.example.com/.well-known/jwks.json",
        expectedIssuer: "https://relay.example.com/oauth/c/proj-alpha",
        expectedAudience: "https://relay.example.com/mcp/proj-alpha",
        expectedConnectorId: "proj-alpha",
        expectedAuthGeneration: "gen-1"
      },
      {
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [key.publicJwk] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
      }
    );

    expect(await verifier.verify(signTestJwt(otherKey, baseClaims()))).toMatchObject({
      ok: false,
      code: "invalid_token"
    });
    expect(await verifier.verify(signTestJwt(key, baseClaims(), { typ: "JWT" }))).toMatchObject({
      ok: false,
      code: "invalid_token"
    });
    expect(await verifier.verify(signTestJwt(key, baseClaims(), { jku: "https://evil.example/jwks.json" }))).toMatchObject({
      ok: false,
      code: "invalid_token"
    });
    expect(
      await verifier.verify(
        signTestJwt(key, baseClaims({ aud: "https://relay.example.com/mcp/proj-beta", cid: "proj-beta" }))
      )
    ).toMatchObject({ ok: false, code: "invalid_token" });
    expect(await verifier.verify(signTestJwt(key, baseClaims({ gen: "gen-old" })))).toMatchObject({
      ok: false,
      code: "invalid_token"
    });
    expect(await verifier.verify(signTestJwt(key, baseClaims({ scope: "profile" })))).toMatchObject({
      ok: false,
      code: "insufficient_scope"
    });
  });

  it("refreshes JWKS on unknown kid after key rotation", async () => {
    const key1 = generateTestEs256Key("k1");
    const key2 = generateTestEs256Key("k2");
    let activeKeys = [key1.publicJwk];
    let fetchCalls = 0;

    const verifier = createRelayJwtVerifier(
      {
        jwksUrl: "https://relay.example.com/.well-known/jwks.json",
        expectedIssuer: "https://relay.example.com/oauth/c/proj-alpha",
        expectedAudience: "https://relay.example.com/mcp/proj-alpha",
        expectedConnectorId: "proj-alpha"
      },
      {
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify({ keys: activeKeys }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
      }
    );

    expect((await verifier.verify(signTestJwt(key1, baseClaims()))).ok).toBe(true);
    expect(fetchCalls).toBe(1);

    // Unknown kid MUST trigger an immediate JWKS refresh right after an initial warm load (P3-3),
    // without clearing the cache.
    activeKeys = [key1.publicJwk, key2.publicJwk];
    expect((await verifier.verify(signTestJwt(key2, baseClaims()))).ok).toBe(true);
    expect(fetchCalls).toBe(2);
  });
});

describe("Streamable HTTP MCP server in relay-jwt mode & auto GET 405", () => {
  const TOKEN_ENV = "TEST_RELAY_JWT_LOCAL_SECRET";
  const tempRoots: string[] = [];
  let running: RunningHttpMcpServer | undefined;
  let jwksServer: http.Server | undefined;

  afterEach(async () => {
    if (running) {
      await running.close();
      running = undefined;
    }
    if (jwksServer) {
      await new Promise<void>((resolve) => jwksServer!.close(() => resolve()));
      jwksServer = undefined;
    }
    delete process.env[TOKEN_ENV];
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("requires both local relay auth header and valid ES256 JWT, enforces grant-bound sessions, and returns 405 for sessionless GET in auto mode", async () => {
    const key = generateTestEs256Key("k-http");
    jwksServer = http.createServer((req, res) => {
      if (req.url === "/.well-known/jwks.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [key.publicJwk] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => jwksServer!.listen(0, "127.0.0.1", () => resolve()));
    const jwksAddress = jwksServer.address();
    if (!jwksAddress || typeof jwksAddress === "string") throw new Error("JWKS server failed");
    const jwksOrigin = `http://127.0.0.1:${jwksAddress.port}`;

    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-jwt-http-")));
    tempRoots.push(root);
    process.env[TOKEN_ENV] = "local-relay-proof-secret";

    running = await startHttpMcpServer(
      testConfig(root, {
        server: {
          transport: "streamable-http",
          port: 0,
          authMode: "relay-jwt",
          authTokenEnv: TOKEN_ENV,
          sessionMode: "auto",
          allowedOrigins: ["https://gemini.google.com"],
          allowedHosts: ["127.0.0.1"],
          relayJwt: {
            jwksUrl: `${jwksOrigin}/.well-known/jwks.json`,
            expectedIssuer: "https://relay.example.com/oauth/c/proj-alpha",
            expectedAudience: "https://relay.example.com/mcp/proj-alpha",
            expectedConnectorId: "proj-alpha",
            expectedAuthGeneration: "gen-1",
            requiredScope: "mcp",
            jwksCacheTtlMs: 300_000,
            clockSkewSec: 30,
            resourceMetadataUrl: "https://relay.example.com/.well-known/oauth-protected-resource/mcp/proj-alpha"
          }
        },
        audit: { enabled: false }
      })
    );

    const grant1Jwt = signTestJwt(key, baseClaims({ gid: "grant-1" }));
    const grant1RefreshedJwt = signTestJwt(key, baseClaims({ gid: "grant-1", jti: "jti-2" }));
    const grant2Jwt = signTestJwt(key, baseClaims({ gid: "grant-2" }));
    const wrongScopeJwt = signTestJwt(key, baseClaims({ scope: "other" }));

    // 1. Direct caller without local relay secret header is rejected even with valid JWT!
    const directNoLocalSecret = await fetch(running.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${grant1Jwt}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    expect(directNoLocalSecret.status).toBe(401);

    // 2. Missing JWT returns 401 + WWW-Authenticate resource_metadata
    const missingJwt = await fetch(running.url, {
      method: "GET",
      headers: { [LOCAL_RELAY_AUTH_HEADER]: "local-relay-proof-secret" }
    });
    expect(missingJwt.status).toBe(401);
    expect(missingJwt.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://relay.example.com/.well-known/oauth-protected-resource/mcp/proj-alpha"'
    );

    // 3. Wrong scope returns 403 + insufficient_scope challenge
    const lowScope = await fetch(running.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        [LOCAL_RELAY_AUTH_HEADER]: "local-relay-proof-secret",
        authorization: `Bearer ${wrongScopeJwt}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    expect(lowScope.status).toBe(403);
    expect(lowScope.headers.get("www-authenticate")).toContain('error="insufficient_scope"');

    // 4. Authenticated sessionless GET in auto mode returns 405 with Allow: POST, OPTIONS
    const sessionlessGet = await fetch(running.url, {
      method: "GET",
      headers: {
        [LOCAL_RELAY_AUTH_HEADER]: "local-relay-proof-secret",
        authorization: `Bearer ${grant1Jwt}`
      }
    });
    expect(sessionlessGet.status).toBe(405);
    expect(sessionlessGet.headers.get("allow")).toBe("POST, OPTIONS");

    // 5. Initialize creates stateful session bound to grant-1; refreshed grant-1 JWT resumes it; grant-2 JWT gets 403
    const initResp = await fetch(running.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        [LOCAL_RELAY_AUTH_HEADER]: "local-relay-proof-secret",
        authorization: `Bearer ${grant1Jwt}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "gemini-test", version: "1.0.0" }
        }
      })
    });
    expect(initResp.status).toBe(200);
    const sessionId = initResp.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const sameGrantResume = await fetch(running.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
        [LOCAL_RELAY_AUTH_HEADER]: "local-relay-proof-secret",
        // Also verifies RFC 9110 case-insensitive Bearer scheme (P3-1).
        authorization: `bearer ${grant1RefreshedJwt}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    });
    expect(sameGrantResume.status).toBe(200);

    const otherGrantHijack = await fetch(running.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
        [LOCAL_RELAY_AUTH_HEADER]: "local-relay-proof-secret",
        authorization: `Bearer ${grant2Jwt}`
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })
    });
    expect(otherGrantHijack.status).toBe(403);
  });
});
