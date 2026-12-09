// Credential and digest helpers for the relay.
//
// Secrets are only ever stored as a SHA-256 hash so that reading Durable
// Object storage (backups, debugging, a future bug) never exposes a usable
// plaintext secret.

function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await sha256(value);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function secretMatchesHash(candidate: string, storedHashHex: string): Promise<boolean> {
  const candidateHashHex = await sha256Hex(candidate);
  return equalSha256Digests(candidateHashHex, storedHashHex);
}

export async function secretsMatch(candidate: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(candidate), sha256(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function equalSha256Digests(a: string, b: string, encoding: "hex" | "base64url" = "hex"): boolean {
  // Persisted digests use hex; an OAuth S256 challenge uses unpadded base64url.
  // Allocate both buffers at the encoding's fixed width, even for malformed inputs.
  const length = encoding === "hex" ? 64 : 43;
  const left = new Uint16Array(length);
  const right = new Uint16Array(length);
  for (let i = 0; i < length; i += 1) {
    left[i] = a.charCodeAt(i);
    right[i] = b.charCodeAt(i);
  }
  const equal = crypto.subtle.timingSafeEqual(left, right);
  return equal && a.length === length && b.length === length;
}

export function adminPassword(env: { RELAY_ADMIN_PASSWORD?: string; RELAY_ADMIN_TOKEN?: string }): string | undefined {
  return env.RELAY_ADMIN_PASSWORD ?? env.RELAY_ADMIN_TOKEN;
}

export async function adminResponse(handle: () => Promise<Response>): Promise<Response> {
  let response: Response;
  try {
    response = await handle();
  } catch {
    console.error("Relay admin operation failed.");
    response = Response.json({ error: "Relay admin operation failed." }, { status: 500 });
  }
  const result = new Response(response.body, response);
  result.headers.set("Cache-Control", "no-store");
  return result;
}

export function generatePairingSecret(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
