// Pairing-secret helpers for the relay Durable Object.
//
// Secrets are only ever stored as a SHA-256 hash so that reading Durable
// Object storage (backups, debugging, a future bug) never exposes a usable
// plaintext secret. Comparison walks the full hash length regardless of an
// early mismatch so response timing cannot be used to guess the secret.

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function secretMatchesHash(candidate: string, storedHashHex: string): Promise<boolean> {
  const candidateHashHex = await sha256Hex(candidate);
  return constantTimeEquals(candidateHashHex, storedHashHex);
}

function constantTimeEquals(a: string, b: string): boolean {
  // Both inputs are hex-encoded SHA-256 digests, always 64 characters, so a
  // length mismatch only happens for malformed stored state, not attacker
  // input. Compare up to the longer length so timing does not vary with it.
  const length = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < length; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function generatePairingSecret(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
