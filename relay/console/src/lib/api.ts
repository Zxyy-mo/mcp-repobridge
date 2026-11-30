// Thin fetch wrapper for this console's own Worker (same origin, so no CORS
// setup is needed and none is provided by the backend). Every call is
// explicit about credentials: "same-origin" so the session cookie is always
// sent/received regardless of the default fetch() behavior for the current
// browser, rather than relying on an implicit default.

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type ConnectorSummary = {
  connectorId: string;
  label: string | null;
  createdAt: string;
  rotatedAt: string | null;
  lastAttachAt: string | null;
  runnerAttached: boolean;
  runner: { name: string; version: string } | null;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init
  });
  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    const message = typeof body.error === "string" ? body.error : `Request failed with status ${response.status}`;
    throw new ApiError(response.status, message);
  }
  return body as T;
}

export function login(password: string): Promise<{ ok: true }> {
  return request("/admin/session", { method: "POST", body: JSON.stringify({ password }) });
}

export function logout(): Promise<{ ok: true }> {
  return request("/admin/session", { method: "DELETE" });
}

export async function listConnectors(): Promise<ConnectorSummary[]> {
  const body = await request<{ connectors: ConnectorSummary[] }>("/admin/connectors");
  return body.connectors;
}

export type ProvisionResult = { connectorId: string; pairingSecret: string; label: string | null; createdAt: string };

export async function createConnector(label: string): Promise<ProvisionResult> {
  const connectorId = generateConnectorId();
  const result = await request<{ pairingSecret: string; label: string | null; createdAt: string }>(
    `/admin/connectors/${encodeURIComponent(connectorId)}`,
    { method: "POST", body: JSON.stringify(label ? { label } : {}) }
  );
  return { connectorId, ...result };
}

export function rotateConnector(connectorId: string): Promise<{ pairingSecret: string; rotatedAt: string }> {
  return request(`/admin/connectors/${encodeURIComponent(connectorId)}/rotate`, { method: "POST" });
}

export function revokeConnector(connectorId: string): Promise<void> {
  return request(`/admin/connectors/${encodeURIComponent(connectorId)}`, { method: "DELETE" });
}

// Connector ids are opaque routing labels chosen client-side at creation
// time (see docs/13-worker-relay.md): not a secret, just needs to be
// URL-safe and hard to collide with another project's id by accident.
function generateConnectorId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function mcpUrlFor(connectorId: string): string {
  return `${window.location.origin}/mcp/${encodeURIComponent(connectorId)}`;
}
