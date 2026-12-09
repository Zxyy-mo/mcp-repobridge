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

export type ConnectorAuthMode = "bearer" | "oauth";

export type ConnectorSummary = {
  mcpUrl: string;
  connectorId: string;
  label: string | null;
  createdAt: string;
  rotatedAt: string | null;
  authMode: ConnectorAuthMode;
  authGeneration: string | null;
  oauthGrantCount: number;
  hasStaticOAuthClient: boolean;
  staticOAuthClientId: string | null;
  lastAttachAt: string | null;
  runnerAttached: boolean;
  runner: { name: string; version: string } | null;
};

export type OAuthGrantSummary = {
  grantId: string;
  clientId: string;
  clientName: string | null;
  scope: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
};

export type ConnectorOAuthStatus = {
  authMode: ConnectorAuthMode;
  authGeneration: string | null;
  staticClient: {
    clientId: string;
    clientName: string | null;
    createdAt: number;
  } | null;
  grants: OAuthGrantSummary[];
};

export type CreatedStaticOAuthClient = {
  clientId: string;
  clientSecret: string;
  clientName: string | null;
  createdAt: number;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  headers.set("X-Relay-Console", "1");
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
    headers
  });
  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      if (response.ok) throw new ApiError(response.status, "Relay returned an invalid JSON response.");
    }
  }
  if (!response.ok) {
    const message = body !== null && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error
      : `Request failed with status ${response.status}`;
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
  const body = await request<{ publicOrigin: string; connectors: Omit<ConnectorSummary, "mcpUrl">[] }>("/admin/connectors");
  return body.connectors.map(connector => ({
    ...connector, mcpUrl: `${body.publicOrigin}/mcp/${encodeURIComponent(connector.connectorId)}`
  }));
}

export type ProvisionResult = {
  connectorId: string;
  pairingSecret: string;
  label: string | null;
  authMode: ConnectorAuthMode;
  authGeneration: string | null;
  createdAt: string;
};

export async function createConnector(
  label: string,
  authMode: ConnectorAuthMode = "bearer"
): Promise<ProvisionResult> {
  const connectorId = generateConnectorId();
  const payload: Record<string, unknown> = { authMode };
  if (label) payload.label = label;
  const result = await request<{
    pairingSecret: string;
    label: string | null;
    authMode: ConnectorAuthMode;
    authGeneration: string | null;
    createdAt: string;
  }>(`/admin/connectors/${encodeURIComponent(connectorId)}`, {
    method: "POST",
    body: JSON.stringify(payload)
  });
  return { connectorId, ...result };
}

export function updateConnectorAuthMode(
  connectorId: string,
  authMode: ConnectorAuthMode
): Promise<{ authMode: ConnectorAuthMode; authGeneration: string | null; pairingSecret?: string }> {
  return request(`/admin/connectors/${encodeURIComponent(connectorId)}`, {
    method: "PATCH",
    body: JSON.stringify({ authMode })
  });
}

export function getConnectorOAuth(connectorId: string): Promise<ConnectorOAuthStatus> {
  return request(`/admin/connectors/${encodeURIComponent(connectorId)}/oauth`);
}

export function createStaticOAuthClient(
  connectorId: string,
  clientName?: string
): Promise<CreatedStaticOAuthClient> {
  return request(`/admin/connectors/${encodeURIComponent(connectorId)}/oauth-client`, {
    method: "POST",
    body: JSON.stringify(clientName ? { clientName } : {})
  });
}

export function deleteStaticOAuthClient(connectorId: string): Promise<void> {
  return request(`/admin/connectors/${encodeURIComponent(connectorId)}/oauth-client`, {
    method: "DELETE"
  });
}

export function revokeOAuthGrants(connectorId: string, grantId?: string): Promise<void> {
  const path = grantId
    ? `/admin/connectors/${encodeURIComponent(connectorId)}/oauth-grants/${encodeURIComponent(grantId)}`
    : `/admin/connectors/${encodeURIComponent(connectorId)}/oauth-grants`;
  return request(path, { method: "DELETE" });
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
