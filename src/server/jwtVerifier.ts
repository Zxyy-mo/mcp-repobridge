import crypto from "node:crypto";
import { proxyAwareFetch } from "../net/envProxy.js";

export type PublicEcJwk = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  kid: string;
  alg?: string;
  use?: string;
};

export type RelayJwtVerifierConfig = {
  jwksUrl: string;
  expectedIssuer: string;
  expectedAudience: string;
  expectedConnectorId: string;
  expectedAuthGeneration?: string;
  requiredScope?: string;
  jwksCacheTtlMs?: number;
  clockSkewSec?: number;
  resourceMetadataUrl?: string;
};

export type VerifiedRelayJwtClaims = {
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
  jti?: string;
};

export type RelayJwtVerifyResult =
  | { ok: true; claims: VerifiedRelayJwtClaims }
  | { ok: false; code: "invalid_token" | "insufficient_scope"; reason: string };

export type RelayJwtVerifier = {
  verify(token: string, nowSec?: number): Promise<RelayJwtVerifyResult>;
  clearCache(): void;
};

const MAX_JWT_CHARS = 16 * 1024;
const MAX_JWKS_BODY_BYTES = 64 * 1024;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const MIN_UNKNOWN_KID_REFRESH_INTERVAL_MS = 10_000;
const MAX_ACCESS_TOKEN_TTL_SEC = 3_600;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

type CachedKeyEntry = {
  jwk: PublicEcJwk;
  publicKey: crypto.KeyObject;
};

export function createRelayJwtVerifier(
  config: RelayJwtVerifierConfig,
  deps: { fetchFn?: typeof fetch } = {}
): RelayJwtVerifier {
  assertAllowedJwksUrl(config.jwksUrl);
  const fetchFn = deps.fetchFn ?? proxyAwareFetch;
  const requiredScope = config.requiredScope ?? "mcp";
  const cacheTtlMs = config.jwksCacheTtlMs ?? 300_000;
  const clockSkewSec = config.clockSkewSec ?? 30;

  let cachedKeys = new Map<string, CachedKeyEntry>();
  let cacheExpiresAt = 0;
  let lastUnknownKidRefreshAt = -Infinity;
  let inFlightFetch: Promise<Map<string, CachedKeyEntry>> | null = null;

  async function loadKeys(forceRefresh: boolean): Promise<Map<string, CachedKeyEntry>> {
    const now = Date.now();
    if (!forceRefresh && cachedKeys.size > 0 && now < cacheExpiresAt) {
      return cachedKeys;
    }
    if (
      forceRefresh &&
      cachedKeys.size > 0 &&
      now - lastUnknownKidRefreshAt < MIN_UNKNOWN_KID_REFRESH_INTERVAL_MS
    ) {
      return cachedKeys;
    }
    if (inFlightFetch) {
      return inFlightFetch;
    }
    if (forceRefresh) {
      lastUnknownKidRefreshAt = now;
    }
    inFlightFetch = fetchJwksKeys(config.jwksUrl, fetchFn)
      .then((nextKeys) => {
        cachedKeys = nextKeys;
        cacheExpiresAt = Date.now() + cacheTtlMs;
        return nextKeys;
      })
      .finally(() => {
        inFlightFetch = null;
      });
    return inFlightFetch;
  }

  return {
    async verify(token: string, nowSec = Math.floor(Date.now() / 1000)): Promise<RelayJwtVerifyResult> {
      if (!token || token.length > MAX_JWT_CHARS) {
        return { ok: false, code: "invalid_token", reason: "Malformed JWT length." };
      }
      const parts = token.split(".");
      if (parts.length !== 3) {
        return { ok: false, code: "invalid_token", reason: "JWT must contain three segments." };
      }
      const [encodedHeader, encodedPayload, encodedSignature] = parts;
      if (
        !encodedHeader ||
        !encodedPayload ||
        !encodedSignature ||
        !BASE64URL_PATTERN.test(encodedHeader) ||
        !BASE64URL_PATTERN.test(encodedPayload) ||
        !BASE64URL_PATTERN.test(encodedSignature)
      ) {
        return { ok: false, code: "invalid_token", reason: "Invalid JWT base64url encoding." };
      }

      const header = parseBase64UrlJson(encodedHeader);
      if (!header || typeof header !== "object" || Array.isArray(header)) {
        return { ok: false, code: "invalid_token", reason: "Invalid JWT header JSON." };
      }
      const headerRecord = header as Record<string, unknown>;
      if (headerRecord.alg !== "ES256") {
        return { ok: false, code: "invalid_token", reason: "Unsupported JWT alg; expected ES256." };
      }
      if (headerRecord.typ !== "at+jwt") {
        return { ok: false, code: "invalid_token", reason: "Unsupported JWT typ; expected at+jwt." };
      }
      if (
        "jku" in headerRecord ||
        "x5u" in headerRecord ||
        "jwk" in headerRecord ||
        "x5c" in headerRecord ||
        "crit" in headerRecord
      ) {
        return { ok: false, code: "invalid_token", reason: "Forbidden JWT key-locator header parameter." };
      }
      const kid = typeof headerRecord.kid === "string" ? headerRecord.kid.trim() : "";
      if (!kid || kid.length > 128) {
        return { ok: false, code: "invalid_token", reason: "Missing or invalid JWT kid." };
      }

      const signatureBytes = decodeBase64UrlBytes(encodedSignature);
      if (!signatureBytes || signatureBytes.length !== 64) {
        return { ok: false, code: "invalid_token", reason: "Invalid ES256 signature length." };
      }

      let keys: Map<string, CachedKeyEntry>;
      try {
        keys = await loadKeys(false);
      } catch (error) {
        return {
          ok: false,
          code: "invalid_token",
          reason: `Failed to fetch JWKS: ${error instanceof Error ? error.message : String(error)}`
        };
      }

      let keyEntry = keys.get(kid);
      if (!keyEntry) {
        try {
          keys = await loadKeys(true);
          keyEntry = keys.get(kid);
        } catch (error) {
          return {
            ok: false,
            code: "invalid_token",
            reason: `Failed to refresh JWKS: ${error instanceof Error ? error.message : String(error)}`
          };
        }
      }
      if (!keyEntry) {
        return { ok: false, code: "invalid_token", reason: "Unknown JWT signing key id." };
      }

      const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");
      let signatureValid = false;
      try {
        signatureValid = crypto.verify(
          "sha256",
          signingInput,
          { key: keyEntry.publicKey, dsaEncoding: "ieee-p1363" },
          signatureBytes
        );
      } catch {
        signatureValid = false;
      }
      if (!signatureValid) {
        return { ok: false, code: "invalid_token", reason: "Invalid JWT cryptographic signature." };
      }

      const payload = parseBase64UrlJson(encodedPayload);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return { ok: false, code: "invalid_token", reason: "Invalid JWT payload JSON." };
      }
      return validateClaims(payload as Record<string, unknown>, {
        expectedIssuer: config.expectedIssuer,
        expectedAudience: config.expectedAudience,
        expectedConnectorId: config.expectedConnectorId,
        expectedAuthGeneration: config.expectedAuthGeneration,
        requiredScope,
        clockSkewSec,
        nowSec
      });
    },
    clearCache(): void {
      cachedKeys = new Map();
      cacheExpiresAt = 0;
      lastUnknownKidRefreshAt = -Infinity;
    }
  };
}

function validateClaims(
  payload: Record<string, unknown>,
  expected: {
    expectedIssuer: string;
    expectedAudience: string;
    expectedConnectorId: string;
    expectedAuthGeneration?: string;
    requiredScope: string;
    clockSkewSec: number;
    nowSec: number;
  }
): RelayJwtVerifyResult {
  const { iss, sub, aud, cid, gen, gid, client_id, scope, token_use, iat, exp, nbf, jti } = payload;

  if (typeof iss !== "string" || iss !== expected.expectedIssuer) {
    return { ok: false, code: "invalid_token", reason: "JWT issuer mismatch." };
  }
  if (typeof aud !== "string" || aud !== expected.expectedAudience) {
    return { ok: false, code: "invalid_token", reason: "JWT audience mismatch." };
  }
  if (typeof cid !== "string" || cid !== expected.expectedConnectorId) {
    return { ok: false, code: "invalid_token", reason: "JWT connector id mismatch." };
  }
  if (expected.expectedAuthGeneration !== undefined) {
    if (typeof gen !== "string" || gen !== expected.expectedAuthGeneration) {
      return { ok: false, code: "invalid_token", reason: "JWT auth generation mismatch." };
    }
  } else if (gen !== undefined && typeof gen !== "string") {
    return { ok: false, code: "invalid_token", reason: "Malformed JWT auth generation." };
  }
  if (token_use !== "access") {
    return { ok: false, code: "invalid_token", reason: "JWT token_use must be access." };
  }
  if (typeof sub !== "string" || !sub.trim()) {
    return { ok: false, code: "invalid_token", reason: "Missing JWT subject." };
  }
  if (typeof gid !== "string" || !gid.trim()) {
    return { ok: false, code: "invalid_token", reason: "Missing JWT grant id." };
  }
  if (typeof client_id !== "string" || !client_id.trim()) {
    return { ok: false, code: "invalid_token", reason: "Missing JWT client_id." };
  }
  if (typeof scope !== "string") {
    return { ok: false, code: "invalid_token", reason: "Missing JWT scope." };
  }
  if (typeof iat !== "number" || !Number.isFinite(iat) || typeof exp !== "number" || !Number.isFinite(exp)) {
    return { ok: false, code: "invalid_token", reason: "Invalid JWT iat/exp timestamps." };
  }
  if (exp <= iat || exp - iat > MAX_ACCESS_TOKEN_TTL_SEC) {
    return { ok: false, code: "invalid_token", reason: "JWT lifetime exceeds allowed bounds." };
  }
  if (expected.nowSec > exp + expected.clockSkewSec) {
    return { ok: false, code: "invalid_token", reason: "JWT has expired." };
  }
  if (iat > expected.nowSec + expected.clockSkewSec) {
    return { ok: false, code: "invalid_token", reason: "JWT issued-at time is in the future." };
  }
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf) || nbf > expected.nowSec + expected.clockSkewSec) {
      return { ok: false, code: "invalid_token", reason: "JWT is not valid yet." };
    }
  }
  if (jti !== undefined && typeof jti !== "string") {
    return { ok: false, code: "invalid_token", reason: "Invalid JWT jti claim." };
  }

  const scopes = scope.split(/\s+/).filter(Boolean);
  if (expected.requiredScope && !scopes.includes(expected.requiredScope)) {
    return {
      ok: false,
      code: "insufficient_scope",
      reason: `JWT missing required scope "${expected.requiredScope}".`
    };
  }

  return {
    ok: true,
    claims: {
      iss,
      sub,
      aud,
      cid,
      ...(typeof gen === "string" ? { gen } : {}),
      gid,
      client_id,
      scope,
      token_use: "access",
      iat,
      exp,
      ...(typeof jti === "string" ? { jti } : {})
    }
  };
}

function assertAllowedJwksUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid relayJwt.jwksUrl: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("relayJwt.jwksUrl must not contain credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`relayJwt.jwksUrl must use https:// (received ${parsed.protocol}).`);
  }
}

async function fetchJwksKeys(jwksUrl: string, fetchFn: typeof fetch): Promise<Map<string, CachedKeyEntry>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
  try {
    const response = await fetchFn(jwksUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`JWKS endpoint returned HTTP ${response.status}`);
    }
    const rawBytes = await readBoundedResponseBytes(response, MAX_JWKS_BODY_BYTES);
    const parsed = JSON.parse(rawBytes.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { keys?: unknown }).keys)) {
      throw new Error("JWKS payload missing keys array.");
    }
    const result = new Map<string, CachedKeyEntry>();
    for (const candidate of (parsed as { keys: unknown[] }).keys) {
      const normalized = parsePublicEcJwk(candidate);
      if (!normalized) continue;
      try {
        const publicKey = crypto.createPublicKey({
          key: {
            kty: "EC",
            crv: "P-256",
            x: normalized.x,
            y: normalized.y
          },
          format: "jwk"
        });
        result.set(normalized.kid, { jwk: normalized, publicKey });
      } catch {
        // Ignore malformed individual key entries while accepting valid sibling keys.
      }
    }
    if (result.size === 0) {
      throw new Error("JWKS payload contained no usable ES256 public keys.");
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    return Buffer.from(await response.arrayBuffer());
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`JWKS response exceeds ${maxBytes} byte limit.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function parsePublicEcJwk(value: unknown): PublicEcJwk | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if ("d" in record) return null; // Never accept private key material in a public JWKS.
  if (record.kty !== "EC" || record.crv !== "P-256") return null;
  if (record.alg !== undefined && record.alg !== "ES256") return null;
  if (record.use !== undefined && record.use !== "sig") return null;
  if (
    typeof record.kid !== "string" ||
    !record.kid.trim() ||
    typeof record.x !== "string" ||
    !BASE64URL_PATTERN.test(record.x) ||
    typeof record.y !== "string" ||
    !BASE64URL_PATTERN.test(record.y)
  ) {
    return null;
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: record.x,
    y: record.y,
    kid: record.kid.trim(),
    ...(typeof record.alg === "string" ? { alg: record.alg } : {}),
    ...(typeof record.use === "string" ? { use: record.use } : {})
  };
}

function decodeBase64UrlBytes(encoded: string): Buffer | null {
  try {
    return Buffer.from(encoded, "base64url");
  } catch {
    return null;
  }
}

function parseBase64UrlJson(encoded: string): unknown {
  const bytes = decodeBase64UrlBytes(encoded);
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return null;
  }
}
