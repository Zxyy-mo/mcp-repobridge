export type ClientPreset =
  | "gemini-superassistant"
  | "gemini-devmode"
  | "local-cli"
  | "chatgpt";

export type SafetyMode =
  | "read-only-sandbox"
  | "read-only-strict"
  | "sandbox-plus-handoff"
  | "workspace-direct-edit";

export type AgentId = "agy" | "claude" | "codex";
export type AgentPaths = Partial<Record<AgentId, string>>;
export type AgentDiscoverySource = "path" | "npm-global" | "pnpm-global" | "vendor-default";
export type AgentProtocol = "acp" | "codex-app-server" | "claude-stream-json";
export type DiscoveredAgent = {
  id: AgentId;
  found: boolean;
  path?: string;
  source?: AgentDiscoverySource;
  protocol?: AgentProtocol;
  candidates: string[];
};
export type AgentDiscoveryResult = {
  agents: Record<AgentId, DiscoveredAgent>;
  scannedAt: string;
};
export type DetectedLocalProxy = {
  detected: boolean;
  proxyUrl?: string;
  source?: "env" | "windows-system" | "macos-system";
};
export function detectLocalProxyApi(): Promise<DetectedLocalProxy> {
  return apiRequest("/api/network/proxy/detect");
}
export function scanLocalAgents(projectRoot?: string): Promise<AgentDiscoveryResult> {
  return apiRequest("/api/handoff/agents/scan", {
    method: "POST",
    body: JSON.stringify(projectRoot ? { projectRoot } : {})
  });
}
export type HandoffDecision = "allow" | "deny" | "trust-task" | "revoke";
export type StudioNotice = { key: string; projectId: string; body: string };
export type NotificationSummary = { enabled: boolean; pendingCounts: Record<string, number>; events: StudioNotice[] };
export function notificationSummary(): Promise<NotificationSummary> {
  return apiRequest("/api/notifications/summary");
}
export function setOsNotifications(enabled: boolean): Promise<{ enabled: boolean }> {
  return apiRequest("/api/notifications/settings", { method: "POST", body: JSON.stringify({ enabled }) });
}
export function testOsNotification(): Promise<{ accepted: boolean }> {
  return apiRequest("/api/notifications/test", { method: "POST" });
}
export type HandoffPermission = {
  id: string;
  title: string;
  canTrustTask: boolean;
  requestedAt?: string;
  kind?: string;
  tool?: string;
  locations?: Array<{ path: string; outside: boolean }>;
  fields?: Array<{ key: string; value: string }>;
  diffs?: Array<{ path: string; oldText?: string; newText: string; truncated?: boolean }>;
};
export type HandoffTask = {
  taskId: string;
  title: string;
  providerId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  canceling?: boolean;
  grantId?: string;
  changedFiles?: string[];
  error?: string;
  prompt?: string;
  permission?: HandoffPermission;
};
export type UnmanagedQueuedTask = {
  taskId: string;
  title: string;
  createdAt?: string;
};
export type HandoffPolicy = { autoAllowWorkspaceEdits: boolean };
// legacyBackend: the running Studio server predates approval details, policy and local cancel.
export type HandoffStatus = {
  online: boolean;
  policy: HandoffPolicy;
  tasks: HandoffTask[];
  unmanagedQueued?: UnmanagedQueuedTask[];
  legacyBackend?: boolean;
};
function handoffUrl(projectId: string, action = ""): string {
  return `/api/projects/${encodeURIComponent(projectId)}/handoff${action}`;
}
export function handoffStatus(projectId: string, decision?: { taskId: string; id: string; decision: HandoffDecision }): Promise<HandoffStatus> {
  return apiRequest(handoffUrl(projectId), decision ? {
    method: "POST", body: JSON.stringify(decision)
  } : {});
}
export function cancelHandoffTask(projectId: string, taskId: string): Promise<HandoffStatus> {
  return apiRequest(handoffUrl(projectId, "/cancel"), { method: "POST", body: JSON.stringify({ taskId }) });
}
export function setHandoffPolicy(projectId: string, policy: HandoffPolicy): Promise<HandoffStatus> {
  return apiRequest(handoffUrl(projectId, "/policy"), { method: "POST", body: JSON.stringify(policy) });
}

export type TunnelMode = "none" | "cloudflare" | "worker-relay" | "external";
export type RelayAuthMode = "bearer" | "oauth";
export type SessionMode = "auto" | "stateful" | "stateless";
export type ToolProfile = "full" | "compact";
export type ToolResultMode = "text-and-structured" | "summary-only";

export type SessionInfo = {
  authenticated: boolean;
  defaultProjectRoot: string;
  platform?: string;
  version: string;
  studioPort: number;
  mcpDefaultPort: number;
  trustedRelayBaseUrl?: string;
};

export type BridgeConfigSummary = {
  handoffAgents?: AgentPaths;
  port: number;
  host: string;
  authMode?: "static-bearer" | "relay-jwt";
  sessionMode: SessionMode;
  toolProfile: ToolProfile;
  toolResultMode: ToolResultMode;
  allowedOrigins: string[];
  allowedHosts: string[];
  allowExec: boolean;
  execMode: "denylist" | "allowlist";
  maxReadBytes: number;
  maxBatchReadBytes: number;
  maxOutputBytes: number;
  codexHandoffEnabled: boolean;
  extensionsEnabled: boolean;
  hostMcpEnabled: boolean;
  relayEnabled: boolean;
  relayAuthMode?: RelayAuthMode;
  relayBaseUrl?: string;
  relayProxyUrl?: string;
  relayConnectorId?: string;
};

export type BridgeStatusSnapshot = {
  running: boolean;
  legacyBridge?: true;
  runtimePid?: number;
  tunnelRunning?: boolean;
  tunnelPid?: number;
  tunnelMode?: string;
  relayConnectorId?: string;
  relayBaseUrl?: string;
  relayAuthMode?: RelayAuthMode;
  relayAttached?: boolean;
  relayLastError?: string;
  localMcpUrl?: string;
  publicMcpUrl?: string;
  configPath?: string;
  clientPreset?: ClientPreset;
  safetyMode?: SafetyMode;
  codexHandoffEnabled?: boolean;
  extensionsEnabled?: boolean;
  hostMcpEnabled?: boolean;
  codexWorkerCommand?: string;
  projectRoot?: string;
  startedAt?: string;
  stoppedAt?: string;
  toolNames?: string[];
  configSummary?: BridgeConfigSummary;
  token?: string;
};

export type EnvironmentInspection = {
  directEditAvailable?: boolean;
  projectRoot: string;
  exists: boolean;
  isDirectory: boolean;
  isGitRepo: boolean;
  gitBranch?: string;
  gitDirtyCount?: number;
  dockerInstalled: boolean;
  dockerRunning: boolean;
  cloudflaredInstalled: boolean;
  runtimeBuilt: boolean;
  hasExistingConfig: boolean;
  hasRelayState: boolean;
  savedRelayBaseUrl?: string;
  savedRelayConnectorId?: string;
  savedRelayAuthMode?: RelayAuthMode;
  status: BridgeStatusSnapshot;
};

export type ClientSnippetsBundle = {
  authMode?: "static-bearer" | "relay-jwt";
  superAssistantStdioConfig: string;
  superAssistantHttpConfig: string;
  superAssistantProxyCommand: string;
  superAssistantReadOnlyAllowlist: string[];
  antigravityMcpConfig: string;
  geminiCliSettingsConfig: string;
  remoteHttpEndpoint: string;
  bearerToken: string;
  stdioCommandPreview: string;
  oauthProtectedResourceUrl?: string;
};

export type AuditLogEntry = {
  timestamp: string;
  tool: string;
  action: "allow" | "deny" | string;
  summary?: Record<string, unknown>;
  resultSummary?: Record<string, unknown>;
  durationMs?: number;
  exitCode?: number | null;
  stdoutBytes?: number;
  stderrBytes?: number;
};

export type AuditStats = {
  total: number;
  allowed: number;
  denied: number;
  avgDurationMs?: number;
};

export type StudioProject = {
  id: string;
  name: string;
  projectRoot: string;
  port: number;
  clientPreset: ClientPreset;
  safetyMode: SafetyMode;
  handoffAgents?: AgentPaths;
  tunnel: TunnelMode;
  publicBaseUrl?: string;
  relayBaseUrl?: string;
  relayProxyUrl?: string;
  relayConnectorId?: string;
  relayAuthMode?: RelayAuthMode;
  toolProfile: ToolProfile;
  toolResultMode: ToolResultMode;
  sessionMode: SessionMode;
  maxReadBytes: number;
  maxBatchReadBytes?: number;
  maxOutputBytes?: number;
  allowedOrigins: string[];
  createdAt: string;
  updatedAt: string;
  status: BridgeStatusSnapshot;
  auditSummary: {
    total: number;
    allowed: number;
    denied: number;
  };
};

export type StartBridgePayload = {
  handoffAgents?: AgentPaths;
  projectRoot: string;
  clientPreset: ClientPreset;
  safetyMode: SafetyMode;
  tunnel: TunnelMode;
  port?: number;
  publicBaseUrl?: string;
  relayBaseUrl?: string;
  relayProxyUrl?: string;
  relayConnectorId?: string;
  relayAuthMode?: RelayAuthMode;
  relayAdminToken?: string;
  approveRelayBaseUrl?: boolean;
  sessionMode?: SessionMode;
  toolProfile?: ToolProfile;
  toolResultMode?: ToolResultMode;
  maxReadBytes?: number;
  maxBatchReadBytes?: number;
  maxOutputBytes?: number;
  allowedOrigins?: string[];
  restartIfRunning?: boolean;
};

export type AddProjectPayload = {
  name?: string;
  projectRoot: string;
  port?: number;
  clientPreset: ClientPreset;
  safetyMode: SafetyMode;
  handoffAgents?: AgentPaths;
  tunnel: TunnelMode;
  publicBaseUrl?: string;
  relayBaseUrl?: string;
  relayProxyUrl?: string;
  relayConnectorId?: string;
  relayAuthMode?: RelayAuthMode;
  relayAdminToken?: string;
  approveRelayBaseUrl?: boolean;
  toolProfile?: ToolProfile;
  toolResultMode?: ToolResultMode;
  sessionMode?: SessionMode;
  maxReadBytes?: number;
  maxBatchReadBytes?: number;
  maxOutputBytes?: number;
  allowedOrigins?: string[];
  autoStart?: boolean;
};

export class StudioApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

async function apiRequest<T>(urlPath: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined)
  };
  if (method !== "GET" && method !== "HEAD") {
    headers["X-Studio-Request"] = "1";
    if (!headers["Content-Type"] && init.body) {
      headers["Content-Type"] = "application/json";
    }
  }
  const response = await fetch(urlPath, {
    ...init,
    method,
    headers,
    credentials: "same-origin"
  });
  const text = await response.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message = typeof parsed?.error === "string" ? parsed.error : (text || `HTTP ${response.status}`);
    throw new StudioApiError(response.status, message);
  }
  return (parsed ?? {}) as T;
}

export function fetchSession(): Promise<SessionInfo> {
  return apiRequest<SessionInfo>("/api/session");
}

export function loginStudio(token: string): Promise<{ authenticated: boolean }> {
  return apiRequest("/api/session/login", {
    method: "POST",
    body: JSON.stringify({ token })
  });
}

export function logoutStudio(): Promise<{ authenticated: boolean }> {
  return apiRequest("/api/session/logout", { method: "POST" });
}

export function listProjectsApi(): Promise<{
  projects: StudioProject[];
  suggestedNextPort: number;
  nativeFolderPickerSupported: boolean;
}> {
  return apiRequest("/api/projects");
}

export function addProjectApi(
  payload: AddProjectPayload
): Promise<{ project: StudioProject; status: BridgeStatusSnapshot; snippets: ClientSnippetsBundle }> {
  return apiRequest("/api/projects", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateProjectApi(
  id: string,
  patch: Partial<AddProjectPayload>
): Promise<{ project: StudioProject }> {
  return apiRequest(`/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch)
  });
}

export function removeProjectApi(id: string, stopIfRunning = true): Promise<{ removed: StudioProject }> {
  return apiRequest(`/api/projects/${encodeURIComponent(id)}?stopIfRunning=${stopIfRunning ? "1" : "0"}`, {
    method: "DELETE"
  });
}

export function pickDirectoryApi(): Promise<{ supported: boolean; path?: string; cancelled?: boolean }> {
  return apiRequest("/api/fs/pick-directory", { method: "POST" });
}

export function pickFileApi(): Promise<{ supported: boolean; path?: string; cancelled?: boolean }> {
  return apiRequest("/api/fs/pick-file", { method: "POST" });
}

export function inspectProject(
  projectRoot: string,
  includeSecrets = false
): Promise<{ inspection: EnvironmentInspection; snippets: ClientSnippetsBundle }> {
  return apiRequest("/api/environment/inspect", {
    method: "POST",
    body: JSON.stringify({ projectRoot, includeSecrets })
  });
}

export function startBridgeApi(
  payload: StartBridgePayload
): Promise<{ status: BridgeStatusSnapshot; snippets: ClientSnippetsBundle }> {
  return apiRequest("/api/bridge/start", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function stopBridgeApi(
  projectRoot: string
): Promise<{ status: BridgeStatusSnapshot; snippets: ClientSnippetsBundle }> {
  return apiRequest("/api/bridge/stop", {
    method: "POST",
    body: JSON.stringify({ projectRoot })
  });
}

export function rotateBridgeApi(
  projectRoot: string,
  options?: {
    relayBaseUrl?: string;
    relayProxyUrl?: string;
    relayAdminToken?: string;
    approveRelayBaseUrl?: boolean;
  }
): Promise<{ status: BridgeStatusSnapshot; snippets: ClientSnippetsBundle }> {
  return apiRequest("/api/bridge/rotate", {
    method: "POST",
    body: JSON.stringify({
      projectRoot,
      relayBaseUrl: options?.relayBaseUrl || undefined,
      relayProxyUrl: options?.relayProxyUrl || undefined,
      relayAdminToken: options?.relayAdminToken || undefined,
      approveRelayBaseUrl: options?.approveRelayBaseUrl
    })
  });
}

export function fetchAuditTail(
  projectRoot: string,
  limit = 150
): Promise<{ entries: AuditLogEntry[]; stats?: AuditStats }> {
  const params = new URLSearchParams({
    projectRoot,
    limit: String(limit)
  });
  return apiRequest(`/api/audit/tail?${params.toString()}`);
}

export function exportSuperAssistantConfig(
  projectRoot: string,
  target: "superassistant-stdio" | "superassistant-http"
): Promise<{ filePath: string; proxyCommand: string }> {
  return apiRequest("/api/snippets/export", {
    method: "POST",
    body: JSON.stringify({ projectRoot, target })
  });
}

export function exportMultiProjectConfig(options: {
  projectIds?: string[];
  includeSecrets?: boolean;
  previewOnly?: boolean;
}): Promise<{
  filePath: string;
  proxyCommand: string;
  serverNames: string[];
  serverCount: number;
  configPreview: string;
}> {
  return apiRequest("/api/snippets/export-multi", {
    method: "POST",
    body: JSON.stringify(options)
  });
}

export type RelayOAuthGrantInfo = {
  grantId: string;
  clientId: string;
  clientName: string | null;
  scope: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
};

export type RelayOAuthStatus = {
  connectorId: string;
  relayBaseUrl: string;
  authMode: RelayAuthMode;
  authGeneration: string | null;
  staticClient: {
    clientId: string;
    clientName: string | null;
    createdAt: string;
  } | null;
  grants: RelayOAuthGrantInfo[];
};

export type RelayStaticOAuthClientCreated = {
  connectorId: string;
  relayBaseUrl: string;
  clientId: string;
  clientSecret: string;
  clientName: string | null;
  createdAt: string;
};

export type RelayOAuthAdminPayload = {
  projectRoot: string;
  relayBaseUrl?: string;
  relayProxyUrl?: string;
  relayConnectorId?: string;
  relayAdminToken?: string;
  approveRelayBaseUrl?: boolean;
};

export function fetchRelayOAuthStatusApi(
  payload: RelayOAuthAdminPayload
): Promise<{ oauthStatus: RelayOAuthStatus }> {
  return apiRequest("/api/relay/oauth/status", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function createRelayStaticOAuthClientApi(
  payload: RelayOAuthAdminPayload & { clientName?: string; allowVertexRedirect?: boolean }
): Promise<{ client: RelayStaticOAuthClientCreated }> {
  return apiRequest("/api/relay/oauth/static-client", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function deleteRelayStaticOAuthClientApi(
  payload: RelayOAuthAdminPayload
): Promise<{ ok: true }> {
  return apiRequest("/api/relay/oauth/static-client/delete", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function revokeRelayOAuthGrantApi(
  payload: RelayOAuthAdminPayload & { grantId?: string }
): Promise<{ ok: true }> {
  return apiRequest("/api/relay/oauth/revoke", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export type WorkspaceChange = {
  changeId: string;
  createdAt: number;
  status: "applied" | "interrupted" | "rolled_back";
  changes: { path: string; action: "create" | "modify" | "delete"; sha256: string | null }[];
  conflicts?: string[];
};

export type WorkspaceChangeDetail = {
  change: WorkspaceChange;
  files: { path: string; before: string | null; after: string | null; beforeTruncated: boolean; afterTruncated: boolean }[];
};

export function listWorkspaceEdits(projectId: string) {
  return apiRequest<{ history: WorkspaceChange[] }>(`/api/projects/${encodeURIComponent(projectId)}/workspace-edits`);
}

export function getWorkspaceEdit(projectId: string, changeId: string) {
  return apiRequest<WorkspaceChangeDetail>(`/api/projects/${encodeURIComponent(projectId)}/workspace-edits/${encodeURIComponent(changeId)}`);
}

export function undoWorkspaceEdit(projectId: string, changeId: string, operationId: string) {
  return apiRequest<WorkspaceChange>(`/api/projects/${encodeURIComponent(projectId)}/workspace-edits/${encodeURIComponent(changeId)}`, {
    method: "POST",
    body: JSON.stringify({ operationId })
  });
}
