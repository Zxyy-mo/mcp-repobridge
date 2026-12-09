import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { WorkspaceEditService } from "../workspaceEdit/service.js";
import { PolicyError, StructuredToolError } from "../policy/errors.js";
import { AgentPathsSchema, SafetyModeSchema } from "../config/config.js";
import {
  awaitingLocalApproval,
  cancelCodexTask,
  scanCodexTasks,
  LocalPermissionDecision,
  readApprovalPolicy,
  readCodexTask,
  updateTaskPermission,
  writeApprovalPolicy,
  type CodexTask
} from "../codexHandoff/taskStore.js";
import { isMissingFile } from "../utils/safeFile.js";
import { detectLocalSystemProxy } from "../net/envProxy.js";
import { discoverLocalAgents } from "../codexHandoff/agentDiscovery.js";
import { listWorkerHeartbeats } from "../codexHandoff/workerHeartbeat.js";
import {
  DEFAULT_MCP_PORT,
  REPO_ROOT,
  commandExists,
  createRelayStaticOAuthClient,
  deleteRelayStaticOAuthClient,
  ensureSafeStateDir,
  getBridgeStatus,
  getEnvTrustedRelayBaseUrl,
  getRelayConnectorOAuthStatus,
  inspectEnvironment,
  readRecentAuditEntries,
  readRuntimeConfigIfExists,
  resolveStatePaths,
  restartBridge,
  revokeRelayOAuthGrant,
  rotateBridge,
  stopBridge,
  writePrivateFileAtomic,
  type BridgeStartOptions,
  type SafetyMode
} from "../control/bridgeController.js";
import {
  generateClientSnippets,
  generateMultiProjectSuperAssistantConfig,
  superAssistantProxyCommand,
  type MultiProjectSnippetEntry
} from "../control/clientSnippets.js";
import {
  StudioProjectRegistry,
  defaultStudioRegistryPath,
  type StudioProjectRecord
} from "./projectRegistry.js";
import { secretEquals } from "../utils/secretEquals.js";
import { TaskNotifications } from "./taskNotifications.js";
import { readJsonRequestBody, RequestBodyError } from "../server/requestBody.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_STUDIO_PORT = 8766;
const STUDIO_COOKIE_NAME = "repobridge_studio_session";
const MAX_STUDIO_BODY_BYTES = 256 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const STUDIO_LOGIN_TICKET_TTL_MS = 5 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_LOCKOUT_MS = 60 * 1000;

export type StudioServerOptions = {
  port?: number;
  defaultProjectRoot?: string;
  staticDir?: string;
  bootstrapToken?: string;
  runtimeEntry?: string;
  trustedRelayBaseUrls?: string[];
  registryPath?: string;
};

export type RunningStudioServer = {
  port: number;
  url: string;
  authUrl: string;
  bootstrapToken: string;
  close(): Promise<void>;
};

const LoginSchema = z.object({
  token: z.string().min(1).max(512)
});

const ProjectRootSchema = z.object({
  projectRoot: z.string().min(1).max(4096),
  includeSecrets: z.boolean().optional()
});

const ScanAgentsSchema = z.object({
  projectRoot: z.string().min(1).max(4096).optional()
});

const BridgeStartRequestSchema = z.object({
  handoffAgents: AgentPathsSchema.optional(),
  projectRoot: z.string().min(1).max(4096),
  clientPreset: z.enum(["gemini-superassistant", "gemini-devmode", "local-cli", "chatgpt"]).optional(),
  safetyMode: SafetyModeSchema.optional(),
  tunnel: z.enum(["none", "local", "external", "cloudflare", "worker-relay"]).default("none"),
  port: z.number().int().min(1).max(65535).optional(),
  publicBaseUrl: z.string().url().optional().or(z.literal("")),
  relayBaseUrl: z.string().url().optional().or(z.literal("")),
  relayProxyUrl: z.string().max(1024).optional(),
  relayConnectorId: z.string().max(128).optional(),
  relayAuthMode: z.enum(["bearer", "oauth"]).optional(),
  relayAdminToken: z.string().max(512).optional(),
  approveRelayBaseUrl: z.boolean().optional(),
  sessionMode: z.enum(["stateful", "auto", "stateless"]).optional(),
  toolProfile: z.enum(["full", "compact"]).optional(),
  toolResultMode: z.enum(["summary-only", "text-and-structured"]).optional(),
  maxReadBytes: z.number().int().positive().max(16 * 1024 * 1024).optional(),
  maxBatchReadBytes: z.number().int().positive().max(32 * 1024 * 1024).optional(),
  maxOutputBytes: z.number().int().positive().max(4 * 1024 * 1024).optional(),
  allowedOrigins: z.array(z.string().min(1)).max(50).optional(),
  allowedHosts: z.array(z.string().min(1)).max(50).optional(),
  execMode: z.enum(["denylist", "allowlist"]).optional(),
  allowedCommands: z.array(z.string().min(1)).max(100).optional(),
  extensions: z.boolean().optional(),
  skillDirs: z.array(z.string().min(1)).max(50).optional(),
  restartIfRunning: z.boolean().optional()
});

const RotateRequestSchema = z.object({
  projectRoot: z.string().min(1).max(4096),
  relayBaseUrl: z.string().url().optional().or(z.literal("")),
  relayProxyUrl: z.string().max(1024).optional(),
  relayAdminToken: z.string().max(512).optional(),
  approveRelayBaseUrl: z.boolean().optional()
});

const ExportSnippetSchema = z.object({
  projectRoot: z.string().min(1).max(4096),
  target: z.enum(["superassistant-stdio", "superassistant-http"])
});

const AddProjectSchema = z.object({
  name: z.string().max(120).optional(),
  projectRoot: z.string().min(1).max(4096),
  port: z.number().int().min(1).max(65535).optional(),
  clientPreset: z.enum(["gemini-superassistant", "gemini-devmode", "local-cli", "chatgpt"]).optional(),
  safetyMode: SafetyModeSchema.optional(),
  handoffAgents: AgentPathsSchema.optional(),
  tunnel: z.enum(["none", "local", "external", "cloudflare", "worker-relay"]).optional(),
  publicBaseUrl: z.string().url().optional().or(z.literal("")),
  relayBaseUrl: z.string().url().optional().or(z.literal("")),
  relayProxyUrl: z.string().max(1024).optional(),
  relayConnectorId: z.string().max(128).optional(),
  relayAuthMode: z.enum(["bearer", "oauth"]).optional(),
  relayAdminToken: z.string().max(512).optional(),
  approveRelayBaseUrl: z.boolean().optional(),
  toolProfile: z.enum(["full", "compact"]).optional(),
  toolResultMode: z.enum(["summary-only", "text-and-structured"]).optional(),
  sessionMode: z.enum(["stateful", "auto", "stateless"]).optional(),
  maxReadBytes: z.number().int().positive().max(16 * 1024 * 1024).optional(),
  maxBatchReadBytes: z.number().int().positive().max(32 * 1024 * 1024).optional(),
  maxOutputBytes: z.number().int().positive().max(4 * 1024 * 1024).optional(),
  allowedOrigins: z.array(z.string().min(1)).max(50).optional(),
  autoStart: z.boolean().optional()
});

const UpdateProjectSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  clientPreset: z.enum(["gemini-superassistant", "gemini-devmode", "local-cli", "chatgpt"]).optional(),
  safetyMode: SafetyModeSchema.optional(),
  handoffAgents: AgentPathsSchema.optional(),
  tunnel: z.enum(["none", "local", "external", "cloudflare", "worker-relay"]).optional(),
  publicBaseUrl: z.string().url().optional().or(z.literal("")),
  relayBaseUrl: z.string().url().optional().or(z.literal("")),
  relayProxyUrl: z.string().max(1024).optional(),
  relayConnectorId: z.string().max(128).optional(),
  relayAuthMode: z.enum(["bearer", "oauth"]).optional(),
  toolProfile: z.enum(["full", "compact"]).optional(),
  toolResultMode: z.enum(["summary-only", "text-and-structured"]).optional(),
  sessionMode: z.enum(["stateful", "auto", "stateless"]).optional(),
  maxReadBytes: z.number().int().positive().max(16 * 1024 * 1024).optional(),
  maxBatchReadBytes: z.number().int().positive().max(32 * 1024 * 1024).optional(),
  maxOutputBytes: z.number().int().positive().max(4 * 1024 * 1024).optional(),
  allowedOrigins: z.array(z.string().min(1)).max(50).optional()
});

const MultiExportSchema = z.object({
  projectIds: z.array(z.string().min(1)).max(50).optional(),
  includeSecrets: z.boolean().optional(),
  previewOnly: z.boolean().optional()
});

const RelayOAuthAdminRequestSchema = z.object({
  projectRoot: z.string().min(1).max(4096),
  relayBaseUrl: z.string().url().optional().or(z.literal("")),
  relayProxyUrl: z.string().max(1024).optional(),
  relayConnectorId: z.string().max(128).optional(),
  relayAdminToken: z.string().max(512).optional(),
  approveRelayBaseUrl: z.boolean().optional()
});

const RelayStaticOAuthClientRequestSchema = RelayOAuthAdminRequestSchema.extend({
  clientName: z.string().max(120).optional(),
  allowVertexRedirect: z.boolean().optional()
});

const RelayOAuthRevokeRequestSchema = RelayOAuthAdminRequestSchema.extend({
  grantId: z.string().max(128).optional()
});

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2"
};

export async function startStudioServer(options: StudioServerOptions = {}): Promise<RunningStudioServer> {
  const requestedPort = options.port ?? DEFAULT_STUDIO_PORT;
  const defaultProjectRoot = path.resolve(options.defaultProjectRoot ?? process.cwd());
  const staticDir = path.resolve(options.staticDir ?? path.join(REPO_ROOT, "studio", "dist"));
  const bootstrapToken = options.bootstrapToken ?? randomBytes(32).toString("base64url");
  const loginTicket = randomBytes(32).toString("base64url");
  let ticketExpiresAt = 0;
  let ephemeralTestRegistryDir: string | undefined;
  let resolvedRegistryPath = options.registryPath;
  if (!resolvedRegistryPath) {
    if (process.env.VITEST) {
      ephemeralTestRegistryDir = path.join(
        os.tmpdir(),
        `mcp-repobridge-studio-reg-${randomBytes(8).toString("hex")}`
      );
      resolvedRegistryPath = path.join(ephemeralTestRegistryDir, "studio-projects.json");
    } else {
      resolvedRegistryPath = defaultStudioRegistryPath();
    }
  }
  const registry = new StudioProjectRegistry(resolvedRegistryPath);
  const notifications = new TaskNotifications(registry);

  const sessions = new Map<string, number>();
  let failedLoginCount = 0;
  let loginLockedUntil = 0;
  let boundPort = requestedPort;

  function attemptLogin(res: ServerResponse, validate: () => boolean, invalidStatus: number, invalidMessage: string): boolean {
    const now = Date.now();
    if (loginLockedUntil > now) {
      const retryAfterSeconds = Math.ceil((loginLockedUntil - now) / 1000);
      res.setHeader("Retry-After", String(retryAfterSeconds));
      sendJson(res, 429, { error: `Too many failed attempts. Retry in ${retryAfterSeconds}s.` });
      return false;
    }
    if (loginLockedUntil) {
      failedLoginCount = 0;
      loginLockedUntil = 0;
    }
    if (!validate()) {
      if (++failedLoginCount >= LOGIN_FAILURE_LIMIT) {
        loginLockedUntil = now + LOGIN_LOCKOUT_MS;
      }
      sendJson(res, invalidStatus, { error: invalidMessage });
      return false;
    }
    failedLoginCount = 0;
    return true;
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      applyBaseSecurityHeaders(res);
      if (!validateLoopbackHost(req, boundPort)) {
        sendJson(res, 403, { error: "Forbidden host. Local Setup Studio accepts only 127.0.0.1 or localhost." });
        return;
      }

      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
      const pathname = parsedUrl.pathname;

      if (pathname === "/auth" && method === "GET") {
        res.setHeader("Cache-Control", "no-store");
        const providedTicket = parsedUrl.searchParams.get("ticket") ?? "";
        const accepted = attemptLogin(
          res,
          () => ticketExpiresAt > Date.now() && secretEquals(providedTicket, loginTicket),
          403,
          "Studio sign-in link is invalid or expired. Sign in with your local access token."
        );
        if (!accepted) return;
        ticketExpiresAt = 0;
        const sessionCookieValue = createSession(sessions);
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": buildSessionCookie(sessionCookieValue, SESSION_TTL_MS),
          "Cache-Control": "no-store"
        });
        res.end();
        return;
      }

      if (pathname.startsWith("/api/")) {
        await handleApiRequest({
          req,
          res,
          method,
          pathname,
          parsedUrl,
          boundPort,
          defaultProjectRoot,
          bootstrapToken,
          runtimeEntry: options.runtimeEntry,
          trustedRelayBaseUrls: options.trustedRelayBaseUrls,
          registry,
          notifications,
          sessions,
          attemptLogin
        });
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed." });
        return;
      }

      await serveStaticAsset(res, staticDir, pathname, method === "HEAD");
    } catch (error) {
      if (!res.headersSent) {
        const message = error instanceof Error ? error.message : String(error);
        const status = error instanceof RequestBodyError ? error.status
          : error instanceof StudioHttpError ? error.statusCode : 500;
        if (status === 413) res.setHeader("Connection", "close");
        sendJson(res, status, { error: message });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Studio HTTP server did not expose a TCP port");
  }
  boundPort = address.port;
  await notifications.start();

  const url = `http://127.0.0.1:${boundPort}`;
  ticketExpiresAt = Date.now() + STUDIO_LOGIN_TICKET_TTL_MS;
  const authUrl = `${url}/auth?ticket=${encodeURIComponent(loginTicket)}`;

  return {
    port: boundPort,
    url,
    authUrl,
    bootstrapToken,
    close: async () => {
      sessions.clear();
      await notifications.stop();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      if (ephemeralTestRegistryDir) {
        await fs.rm(ephemeralTestRegistryDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  };
}

class StudioHttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

function safetyModePolicyOverrides(
  safetyMode: SafetyMode | undefined
): Pick<BridgeStartOptions, "allowExec" | "codexHandoff" | "hostMcpEnabled"> {
  if (safetyMode === "read-only-strict") {
    return { allowExec: false, codexHandoff: false, hostMcpEnabled: false };
  }
  if (safetyMode === "read-only-sandbox") {
    return { allowExec: true, codexHandoff: false };
  }
  if (safetyMode === "workspace-direct-edit") {
    return { allowExec: true, codexHandoff: false, hostMcpEnabled: false };
  }
  if (safetyMode === "sandbox-plus-handoff") {
    return { allowExec: true, codexHandoff: true };
  }
  return {};
}

async function handleApiRequest(context: {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  parsedUrl: URL;
  boundPort: number;
  defaultProjectRoot: string;
  bootstrapToken: string;
  runtimeEntry?: string;
  trustedRelayBaseUrls?: string[];
  registry: StudioProjectRegistry;
  notifications: TaskNotifications;
  sessions: Map<string, number>;
  attemptLogin: (res: ServerResponse, validate: () => boolean, invalidStatus: number, invalidMessage: string) => boolean;
}): Promise<void> {
  const {
    req,
    res,
    method,
    pathname,
    parsedUrl,
    boundPort,
    defaultProjectRoot,
    bootstrapToken,
    runtimeEntry,
    trustedRelayBaseUrls,
    registry,
    sessions
  } = context;
  const envTrustedRelayBaseUrl = getEnvTrustedRelayBaseUrl();
  const configuredTrustedRelayUrls = [
    ...(envTrustedRelayBaseUrl ? [envTrustedRelayBaseUrl] : []),
    ...(trustedRelayBaseUrls ?? [])
  ];

  res.setHeader("Cache-Control", "no-store");

  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (!validateCsrfGuards(req, boundPort)) {
      sendJson(res, 403, { error: "Cross-origin or missing anti-CSRF header rejected." });
      return;
    }
  }

  if (pathname === "/api/session" && method === "GET") {
    const authenticated = isAuthorized(req, sessions, bootstrapToken);
    sendJson(res, 200, {
      authenticated,
      defaultProjectRoot,
      platform: process.platform,
      version: "0.4.0",
      studioPort: boundPort,
      mcpDefaultPort: DEFAULT_MCP_PORT,
      ...(authenticated && configuredTrustedRelayUrls[0]
        ? { trustedRelayBaseUrl: configuredTrustedRelayUrls[0] }
        : {})
    });
    return;
  }

  if (pathname === "/api/session/login" && method === "POST") {
    const body = LoginSchema.safeParse(await readJsonRequestBody(req, MAX_STUDIO_BODY_BYTES, {}));
    const accepted = context.attemptLogin(
      res,
      () => body.success && secretEquals(body.data.token.trim(), bootstrapToken),
      401,
      "Invalid Studio access token."
    );
    if (!accepted) return;
    const sessionToken = createSession(sessions);
    res.setHeader("Set-Cookie", buildSessionCookie(sessionToken, SESSION_TTL_MS));
    sendJson(res, 200, { authenticated: true });
    return;
  }

  if (pathname === "/api/session/logout" && method === "POST") {
    const cookieToken = readCookie(req, STUDIO_COOKIE_NAME);
    if (cookieToken) {
      sessions.delete(sha256Hex(cookieToken));
    }
    res.setHeader("Set-Cookie", buildClearSessionCookie());
    sendJson(res, 200, { authenticated: false });
    return;
  }

  if (!isAuthorized(req, sessions, bootstrapToken)) {
    sendJson(res, 401, { error: "Unauthorized. Open the printed Studio link or sign in with your local access token." });
    return;
  }

  if (pathname === "/api/notifications/settings" && (method === "GET" || method === "POST")) {
    const settings = method === "GET" ? context.notifications.settings()
      : await context.notifications.setEnabled((await readApiBody(req, z.object({ enabled: z.boolean() }))).enabled);
    sendJson(res, 200, settings);
    return;
  }
  if (pathname === "/api/notifications/test" && method === "POST") {
    context.notifications.test();
    sendJson(res, 202, { accepted: true });
    return;
  }
  if (pathname === "/api/notifications/summary" && method === "GET") {
    sendJson(res, 200, context.notifications.summary());
    return;
  }

  if (pathname === "/api/environment/inspect" && method === "POST") {
    const body = await readApiBody(req, ProjectRootSchema);
    const inspection = await inspectEnvironment(body.projectRoot, { includeSecret: true });
    const snippets = generateClientSnippets(inspection.status, {
      projectRoot: inspection.projectRoot,
      maskSecret: !body.includeSecrets
    });
    sendJson(res, 200, {
      inspection: {
        ...inspection,
        directEditAvailable: supportsDirectEdit(inspection.projectRoot),
        status: statusForClient(inspection.status, Boolean(body.includeSecrets))
      },
      snippets
    });
    return;
  }

  if (pathname === "/api/handoff/agents/scan" && method === "POST") {
    const body = await readApiBody(req, ScanAgentsSchema);
    const discovered = await discoverLocalAgents({ projectRoot: body.projectRoot });
    sendJson(res, 200, discovered);
    return;
  }

  if (pathname === "/api/network/proxy/detect" && method === "GET") {
    const detected = await detectLocalSystemProxy();
    sendJson(res, 200, detected);
    return;
  }

  if (pathname === "/api/bridge/status" && method === "GET") {
    const projectRoot = parsedUrl.searchParams.get("projectRoot") || defaultProjectRoot;
    const includeSecrets = parsedUrl.searchParams.get("includeSecrets") === "1";
    const fullStatus = await getBridgeStatus({ projectRoot, includeSecret: true });
    const snippets = generateClientSnippets(fullStatus, {
      projectRoot,
      maskSecret: !includeSecrets
    });
    sendJson(res, 200, {
      status: statusForClient(fullStatus, includeSecrets),
      snippets
    });
    return;
  }

  if (pathname === "/api/bridge/start" && method === "POST") {
    const parsed = await readApiBody(req, BridgeStartRequestSchema);
    const safetyOverrides = safetyModePolicyOverrides(parsed.safetyMode);
    const approvedRelayUrls = [
      ...configuredTrustedRelayUrls,
      ...(parsed.approveRelayBaseUrl && parsed.relayBaseUrl ? [parsed.relayBaseUrl] : [])
    ];
    const startOptions: BridgeStartOptions = {
      projectRoot: parsed.projectRoot,
      runtime: runtimeEntry,
      clientPreset: parsed.clientPreset,
      safetyMode: parsed.safetyMode,
      handoffAgents: parsed.handoffAgents,
      ...safetyOverrides,
      tunnel: parsed.tunnel,
      port: parsed.port,
      publicBaseUrl: parsed.publicBaseUrl || undefined,
      relayBaseUrl: parsed.relayBaseUrl || undefined,
      ...(parsed.relayProxyUrl !== undefined ? { relayProxyUrl: parsed.relayProxyUrl } : {}),
      relayConnectorId: parsed.relayConnectorId?.trim() || undefined,
      relayAuthMode: parsed.relayAuthMode,
      relayAdminToken: parsed.relayAdminToken?.trim() || undefined,
      trustedRelayBaseUrls: approvedRelayUrls,
      allowInheritedRelayAdminToken: false,
      sessionMode: parsed.sessionMode,
      toolProfile: parsed.toolProfile,
      toolResultMode: parsed.toolResultMode,
      maxReadBytes: parsed.maxReadBytes,
      maxBatchReadBytes: parsed.maxBatchReadBytes,
      maxOutputBytes: parsed.maxOutputBytes,
      allowedOrigins: parsed.allowedOrigins,
      allowedHosts: parsed.allowedHosts,
      execMode: parsed.execMode,
      allowedCommands: parsed.allowedCommands,
      extensions: parsed.extensions,
      skillDirs: parsed.skillDirs,
      restartIfRunning: parsed.restartIfRunning,
      preserveBaseConfig: true
    };
    await restartBridge(startOptions);
    const fullStatus = await getBridgeStatus({ projectRoot: parsed.projectRoot, includeSecret: true });
    const snippets = generateClientSnippets(fullStatus, {
      projectRoot: parsed.projectRoot,
      maskSecret: false
    });
    await registry
      .upsertByRoot(
        {
          projectRoot: parsed.projectRoot,
          port: fullStatus.configSummary?.port ?? parsed.port,
          clientPreset: parsed.clientPreset,
          safetyMode: parsed.safetyMode,
          ...(parsed.handoffAgents !== undefined ? { handoffAgents: parsed.handoffAgents } : {}),
          tunnel: parsed.tunnel,
          publicBaseUrl: parsed.publicBaseUrl || undefined,
          relayBaseUrl: parsed.relayBaseUrl || undefined,
          ...(parsed.relayProxyUrl !== undefined ? { relayProxyUrl: parsed.relayProxyUrl } : {}),
          relayConnectorId: fullStatus.relayConnectorId ?? (parsed.relayConnectorId?.trim() || undefined),
          relayAuthMode: fullStatus.relayAuthMode ?? parsed.relayAuthMode,
          toolProfile: fullStatus.configSummary?.toolProfile ?? parsed.toolProfile,
          toolResultMode: fullStatus.configSummary?.toolResultMode ?? parsed.toolResultMode,
          sessionMode: fullStatus.configSummary?.sessionMode ?? parsed.sessionMode,
          maxReadBytes: fullStatus.configSummary?.maxReadBytes ?? parsed.maxReadBytes,
          maxBatchReadBytes: fullStatus.configSummary?.maxBatchReadBytes ?? parsed.maxBatchReadBytes,
          maxOutputBytes: fullStatus.configSummary?.maxOutputBytes ?? parsed.maxOutputBytes,
          allowedOrigins: fullStatus.configSummary?.allowedOrigins ?? parsed.allowedOrigins
        },
        boundPort
      )
      .catch(() => undefined);
    sendJson(res, 200, {
      status: statusForClient(fullStatus, true),
      snippets
    });
    return;
  }

  if (pathname === "/api/bridge/stop" && method === "POST") {
    const body = await readApiBody(req, ProjectRootSchema);
    const result = await stopBridge({ projectRoot: body.projectRoot });
    const fullStatus = await getBridgeStatus({ projectRoot: body.projectRoot, includeSecret: true });
    const snippets = generateClientSnippets(fullStatus, {
      projectRoot: body.projectRoot,
      maskSecret: true
    });
    sendJson(res, 200, {
      stopped: result.stopped,
      status: omitSecret(fullStatus),
      snippets
    });
    return;
  }

  if (pathname === "/api/bridge/rotate" && method === "POST") {
    const body = await readApiBody(req, RotateRequestSchema);
    const approvedRelayUrls = [
      ...configuredTrustedRelayUrls,
      ...(body.approveRelayBaseUrl && body.relayBaseUrl ? [body.relayBaseUrl] : [])
    ];
    await rotateBridge({
      projectRoot: body.projectRoot,
      runtime: runtimeEntry,
      relayBaseUrl: body.relayBaseUrl || undefined,
      ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
      relayAdminToken: body.relayAdminToken?.trim() || undefined,
      trustedRelayBaseUrls: approvedRelayUrls,
      allowInheritedRelayAdminToken: false
    });
    const fullStatus = await getBridgeStatus({ projectRoot: body.projectRoot, includeSecret: true });
    const snippets = generateClientSnippets(fullStatus, {
      projectRoot: body.projectRoot,
      maskSecret: false
    });
    sendJson(res, 200, {
      status: statusForClient(fullStatus, true),
      snippets
    });
    return;
  }

  if (pathname === "/api/relay/oauth/status" && method === "POST") {
    const body = await readApiBody(req, RelayOAuthAdminRequestSchema);
    const approvedRelayUrls = [
      ...configuredTrustedRelayUrls,
      ...(body.approveRelayBaseUrl && body.relayBaseUrl ? [body.relayBaseUrl] : [])
    ];
    const oauthStatus = await getRelayConnectorOAuthStatus({
      projectRoot: body.projectRoot,
      relayBaseUrl: body.relayBaseUrl || undefined,
      ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
      relayConnectorId: body.relayConnectorId?.trim() || undefined,
      relayAdminToken: body.relayAdminToken?.trim() || undefined,
      trustedRelayBaseUrls: approvedRelayUrls,
      allowInheritedRelayAdminToken: false
    });
    sendJson(res, 200, { oauthStatus });
    return;
  }

  if (pathname === "/api/relay/oauth/static-client" && method === "POST") {
    const body = await readApiBody(req, RelayStaticOAuthClientRequestSchema);
    const approvedRelayUrls = [
      ...configuredTrustedRelayUrls,
      ...(body.approveRelayBaseUrl && body.relayBaseUrl ? [body.relayBaseUrl] : [])
    ];
    const client = await createRelayStaticOAuthClient({
      projectRoot: body.projectRoot,
      relayBaseUrl: body.relayBaseUrl || undefined,
      ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
      relayConnectorId: body.relayConnectorId?.trim() || undefined,
      relayAdminToken: body.relayAdminToken?.trim() || undefined,
      trustedRelayBaseUrls: approvedRelayUrls,
      allowInheritedRelayAdminToken: false,
      clientName: body.clientName,
      allowVertexRedirect: body.allowVertexRedirect
    });
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 201, { client });
    return;
  }

  if (pathname === "/api/relay/oauth/static-client/delete" && method === "POST") {
    const body = await readApiBody(req, RelayOAuthAdminRequestSchema);
    const approvedRelayUrls = [
      ...configuredTrustedRelayUrls,
      ...(body.approveRelayBaseUrl && body.relayBaseUrl ? [body.relayBaseUrl] : [])
    ];
    await deleteRelayStaticOAuthClient({
      projectRoot: body.projectRoot,
      relayBaseUrl: body.relayBaseUrl || undefined,
      ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
      relayConnectorId: body.relayConnectorId?.trim() || undefined,
      relayAdminToken: body.relayAdminToken?.trim() || undefined,
      trustedRelayBaseUrls: approvedRelayUrls,
      allowInheritedRelayAdminToken: false
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/relay/oauth/revoke" && method === "POST") {
    const body = await readApiBody(req, RelayOAuthRevokeRequestSchema);
    const approvedRelayUrls = [
      ...configuredTrustedRelayUrls,
      ...(body.approveRelayBaseUrl && body.relayBaseUrl ? [body.relayBaseUrl] : [])
    ];
    await revokeRelayOAuthGrant({
      projectRoot: body.projectRoot,
      relayBaseUrl: body.relayBaseUrl || undefined,
      ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
      relayConnectorId: body.relayConnectorId?.trim() || undefined,
      relayAdminToken: body.relayAdminToken?.trim() || undefined,
      trustedRelayBaseUrls: approvedRelayUrls,
      allowInheritedRelayAdminToken: false,
      grantId: body.grantId
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/audit/tail" && method === "GET") {
    const projectRoot = parsedUrl.searchParams.get("projectRoot") || defaultProjectRoot;
    const rawLimit = Number(parsedUrl.searchParams.get("limit") ?? "150");
    const limit = Number.isFinite(rawLimit) ? rawLimit : 150;
    const entries = await readRecentAuditEntries(projectRoot, limit);
    let allowed = 0;
    let denied = 0;
    let durationTotal = 0;
    let durationCount = 0;
    for (const entry of entries) {
      if (entry.action === "allow") allowed += 1;
      else denied += 1;
      if (typeof entry.durationMs === "number") {
        durationTotal += entry.durationMs;
        durationCount += 1;
      }
    }
    sendJson(res, 200, {
      entries,
      stats: {
        total: entries.length,
        allowed,
        denied,
        avgDurationMs: durationCount > 0 ? Math.round(durationTotal / durationCount) : undefined
      }
    });
    return;
  }

  if (pathname === "/api/projects" && method === "GET") {
    const records = await registry.listOrSeed(defaultProjectRoot, boundPort);
    const enriched = await Promise.all(
      records.map(async (record) => enrichProjectRecord(record))
    );
    const suggestedNextPort = await registry.suggestNextPort(boundPort);
    sendJson(res, 200, {
      projects: enriched,
      suggestedNextPort,
      nativeFolderPickerSupported: isNativeFolderPickerSupported()
    });
    return;
  }

  if (pathname === "/api/projects" && method === "POST") {
    const body = await readApiBody(req, AddProjectSchema);
    const added = await registry.add(
      {
        name: body.name,
        projectRoot: body.projectRoot,
        port: body.port,
        clientPreset: body.clientPreset,
        safetyMode: body.safetyMode,
        ...(body.handoffAgents !== undefined ? { handoffAgents: body.handoffAgents } : {}),
        tunnel: body.tunnel,
        publicBaseUrl: body.publicBaseUrl || undefined,
        relayBaseUrl: body.relayBaseUrl || undefined,
        ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
        relayConnectorId: body.relayConnectorId?.trim() || undefined,
        relayAuthMode: body.relayAuthMode,
        toolProfile: body.toolProfile,
        toolResultMode: body.toolResultMode,
        sessionMode: body.sessionMode,
        maxReadBytes: body.maxReadBytes,
        maxBatchReadBytes: body.maxBatchReadBytes,
        maxOutputBytes: body.maxOutputBytes,
        allowedOrigins: body.allowedOrigins
      },
      boundPort
    );

    if (body.autoStart) {
      const safetyOverrides = safetyModePolicyOverrides(added.safetyMode);
      const approvedRelayUrls = [
        ...configuredTrustedRelayUrls,
        ...(body.approveRelayBaseUrl && added.relayBaseUrl ? [added.relayBaseUrl] : [])
      ];
      try {
        await restartBridge({
          projectRoot: added.projectRoot,
          runtime: runtimeEntry,
          clientPreset: added.clientPreset,
          safetyMode: added.safetyMode,
          ...(added.handoffAgents !== undefined ? { handoffAgents: added.handoffAgents } : {}),
          ...safetyOverrides,
          tunnel: added.tunnel,
          port: added.port,
          publicBaseUrl: added.publicBaseUrl,
          relayBaseUrl: added.relayBaseUrl,
          ...(added.relayProxyUrl !== undefined ? { relayProxyUrl: added.relayProxyUrl } : {}),
          relayConnectorId: added.relayConnectorId,
          relayAuthMode: added.relayAuthMode,
          relayAdminToken: body.relayAdminToken?.trim() || undefined,
          trustedRelayBaseUrls: approvedRelayUrls,
          allowInheritedRelayAdminToken: false,
          sessionMode: added.sessionMode,
          toolProfile: added.toolProfile,
          toolResultMode: added.toolResultMode,
          maxReadBytes: added.maxReadBytes,
          maxBatchReadBytes: added.maxBatchReadBytes,
          maxOutputBytes: added.maxOutputBytes,
          allowedOrigins: added.allowedOrigins,
          restartIfRunning: true,
          preserveBaseConfig: true
        });
      } catch (error) {
        // Roll back newly added entry if autoStart fails so retrying in the wizard
        // does not collide with a half-created duplicate project record.
        await registry.remove(added.id).catch(() => undefined);
        throw error;
      }
    }

    const enriched = await enrichProjectRecord(added);
    const fullStatus = await getBridgeStatus({ projectRoot: added.projectRoot, includeSecret: true });
    const snippets = generateClientSnippets(fullStatus, {
      projectRoot: added.projectRoot,
      maskSecret: !body.autoStart
    });
    sendJson(res, 201, {
      project: enriched,
      status: statusForClient(fullStatus, Boolean(body.autoStart)),
      snippets
    });
    return;
  }

  const handoff = /^\/api\/projects\/([A-Za-z0-9_-]+)\/handoff(?:\/(cancel|policy))?$/.exec(pathname);
  if (handoff && (method === "GET" || method === "POST")) {
    const project = await registry.findById(handoff[1]);
    if (!project) throw new StudioHttpError(404, "Project not found");
    const config = await readRuntimeConfigIfExists(project.projectRoot);
    if (!config?.codexHandoff.enabled || config.safetyMode !== "sandbox-plus-handoff") throw new StudioHttpError(409, "Handoff is not enabled");
    const action = handoff[2];
    if (action && method !== "POST") throw new StudioHttpError(405, "Method not allowed");
    if (method === "POST") {
      try {
        if (action === "policy") {
          await writeApprovalPolicy(config, await readApiBody(req, z.object({ autoAllowWorkspaceEdits: z.boolean() })));
        } else if (action === "cancel") {
          const { taskId } = await readApiBody(req, z.object({ taskId: z.string().max(100) }));
          await cancelCodexTask(config, taskId, "Canceled in local Studio", { onlyManagedOrQueued: true });
        } else {
          const body = await readApiBody(req, z.object({ taskId: z.string().max(100), id: z.uuid(), decision: LocalPermissionDecision }));
          await updateTaskPermission(config, body.taskId, { id: body.id, decision: body.decision });
        }
      } catch (error) {
        if (isMissingFile(error)) throw new StudioHttpError(404, "Task not found");
        if (error instanceof PolicyError) throw new StudioHttpError(409, error.message);
        throw error;
      }
    }
    const [heartbeat, policy] = await Promise.all([
      listWorkerHeartbeats(config),
      readApprovalPolicy(config)
    ]);
    const active: CodexTask[] = [], recent: CodexTask[] = [], unmanaged: CodexTask[] = [];
    for await (const task of scanCodexTasks(config)) {
      if (!task.providerId) {
        if (task.status === "queued") unmanaged.push(task);
      } else if (task.status === "queued" || task.status === "running") active.push(task);
      else recent.push(task);
    }
    const newest = (a: CodexTask, b: CodexTask) => b.createdAt.localeCompare(a.createdAt);
    // Keep the normal list bound while making every approval counted by the sidebar actionable.
    const visibleActive = active.sort(newest).filter((task, index) =>
      index < config.codexHandoff.maxTasksListed || awaitingLocalApproval(task));
    const unmanagedQueued = unmanaged.sort(newest).slice(0, config.codexHandoff.maxTasksListed).map((t) => ({
      taskId: t.id,
      title: t.title,
      createdAt: t.createdAt
    }));
    sendJson(res, 200, {
      online: heartbeat.workers.some(w => w.online && w.managed),
      policy,
      tasks: [...visibleActive, ...recent.sort(newest).slice(0, 6)].map(handoffTaskView),
      unmanagedQueued
    });
    return;
  }

  const editHistory = /^\/api\/projects\/([A-Za-z0-9_-]+)\/workspace-edits(?:\/([A-Za-z0-9_-]{1,100}))?$/.exec(pathname);
  if (editHistory && (method === "GET" || method === "POST")) {
    const project = await registry.findById(editHistory[1]);
    if (!project) throw new StudioHttpError(404, "未找到项目");
    const edits = new WorkspaceEditService(project.projectRoot);
    const changeId = editHistory[2];
    try {
      if (method === "GET") {
        sendJson(res, 200, changeId ? await edits.detail(changeId) : await edits.list());
      } else if (changeId) {
        const body = await readApiBody(req, z.object({ operationId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) }));
        sendJson(res, 200, await edits.undo(changeId, body.operationId));
      } else {
        throw new StudioHttpError(400, "缺少撤销目标");
      }
    } catch (error) {
      if (error instanceof StructuredToolError) {
        throw new StudioHttpError(error.toolCode === "EDIT_NOT_FOUND" ? 404 : 409, error.message);
      }
      throw error;
    } finally {
      await edits.close();
    }
    return;
  }

  const projectIdMatch = /^\/api\/projects\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (projectIdMatch && method === "PATCH") {
    const projectId = projectIdMatch[1];
    const body = await readApiBody(req, UpdateProjectSchema);
    const updated = await registry.update(
      projectId,
      {
        name: body.name,
        port: body.port,
        clientPreset: body.clientPreset,
        safetyMode: body.safetyMode,
        ...(body.handoffAgents !== undefined ? { handoffAgents: body.handoffAgents } : {}),
        tunnel: body.tunnel,
        publicBaseUrl: body.publicBaseUrl,
        relayBaseUrl: body.relayBaseUrl,
        ...(body.relayProxyUrl !== undefined ? { relayProxyUrl: body.relayProxyUrl } : {}),
        relayConnectorId: body.relayConnectorId,
        relayAuthMode: body.relayAuthMode,
        toolProfile: body.toolProfile,
        toolResultMode: body.toolResultMode,
        sessionMode: body.sessionMode,
        maxReadBytes: body.maxReadBytes,
        maxBatchReadBytes: body.maxBatchReadBytes,
        maxOutputBytes: body.maxOutputBytes,
        allowedOrigins: body.allowedOrigins
      },
      boundPort
    );
    sendJson(res, 200, { project: await enrichProjectRecord(updated) });
    return;
  }

  if (projectIdMatch && method === "DELETE") {
    const projectId = projectIdMatch[1];
    const stopIfRunning = parsedUrl.searchParams.get("stopIfRunning") !== "0";
    const existing = await registry.findById(projectId);
    if (!existing) {
      throw new StudioHttpError(404, `未找到项目（id: ${projectId}）。`);
    }
    if (stopIfRunning) {
      const currentStatus = await getBridgeStatus({ projectRoot: existing.projectRoot });
      if (currentStatus.running || currentStatus.legacyBridge) {
        await stopBridge({ projectRoot: existing.projectRoot }).catch(() => undefined);
      }
    }
    const removed = await registry.remove(projectId);
    sendJson(res, 200, { removed });
    return;
  }

  if (pathname === "/api/fs/pick-directory" && method === "POST") {
    const picked = await pickDirectoryNatively();
    sendJson(res, 200, picked);
    return;
  }

  if (pathname === "/api/fs/pick-file" && method === "POST") {
    const picked = await pickFileNatively();
    sendJson(res, 200, picked);
    return;
  }

  if (pathname === "/api/snippets/export" && method === "POST") {
    const body = await readApiBody(req, ExportSnippetSchema);
    const { projectRoot, stateDir } = resolveStatePaths({ projectRoot: body.projectRoot });
    const stat = await fs.stat(projectRoot).catch(() => undefined);
    if (!stat?.isDirectory()) {
      throw new StudioHttpError(400, `Project root is not a valid directory: ${projectRoot}`);
    }
    const fullStatus = await getBridgeStatus({ projectRoot, includeSecret: true });
    if (fullStatus.legacyBridge) {
      throw new StudioHttpError(409, "请先停止旧版服务，再使用当前配置启动后导出。");
    }
    if (body.target === "superassistant-stdio" && !fullStatus.configPath) {
      throw new StudioHttpError(
        400,
        "尚未生成受信任的 runtime.config.json。请先点击「启动服务」初始化项目后，再导出 stdio 配置。"
      );
    }
    if (
      body.target === "superassistant-http" &&
      (fullStatus.configSummary?.authMode === "relay-jwt" || fullStatus.relayAuthMode === "oauth")
    ) {
      throw new StudioHttpError(
        400,
        "当前项目处于 Cloudflare Worker Relay OAuth 2.1 模式，不支持静态 Bearer 的 SuperAssistant HTTP 配置。请直接使用 Gemini DevMode 接入，或切回 Bearer / 仅本机模式。"
      );
    }
    const snippets = generateClientSnippets(fullStatus, { projectRoot, maskSecret: false });
    const content = body.target === "superassistant-stdio"
      ? snippets.superAssistantStdioConfig
      : snippets.superAssistantHttpConfig;
    const realStateDir = await ensureSafeStateDir(projectRoot, stateDir);
    const filePath = await writePrivateFileAtomic(realStateDir, "mcp-superassistant.config.json", `${content}\n`);
    const proxyCommand = superAssistantProxyCommand(filePath);
    sendJson(res, 200, { filePath, proxyCommand });
    return;
  }

  if (pathname === "/api/snippets/export-multi" && method === "POST") {
    const body = await readApiBody(req, MultiExportSchema);
    const allProjects = await registry.listOrSeed(defaultProjectRoot, boundPort);
    const filterSet = body.projectIds && body.projectIds.length > 0 ? new Set(body.projectIds) : undefined;
    const entries: MultiProjectSnippetEntry[] = [];
    for (const proj of allProjects) {
      if (filterSet && !filterSet.has(proj.id)) continue;
      const status = await getBridgeStatus({ projectRoot: proj.projectRoot, includeSecret: true });
      if (!status.running || !status.token) continue;
      if (status.configSummary?.authMode === "relay-jwt" || status.relayAuthMode === "oauth") continue;
      entries.push({
        name: proj.name,
        endpointUrl: status.localMcpUrl ?? `http://127.0.0.1:${proj.port}/mcp`,
        token: status.token
      });
    }
    if (entries.length === 0) {
      throw new StudioHttpError(
        400,
        "当前没有可导出的静态 Bearer 运行中项目（OAuth 2.1 Relay 项目不适用 SuperAssistant 联合配置）。"
      );
    }
    const { configJson, serverNames } = generateMultiProjectSuperAssistantConfig(entries, { maskSecret: false });
    const { configJson: previewJson } = generateMultiProjectSuperAssistantConfig(entries, {
      maskSecret: !body.includeSecrets
    });
    const registryDir = await registry.ensureRegistryDir();
    const filePath = body.previewOnly
      ? path.join(registryDir, "mcp-superassistant.multi.json")
      : await writePrivateFileAtomic(registryDir, "mcp-superassistant.multi.json", `${configJson}\n`);
    const proxyCommand = superAssistantProxyCommand(filePath);
    sendJson(res, 200, {
      filePath,
      proxyCommand,
      serverNames,
      serverCount: serverNames.length,
      configPreview: previewJson
    });
    return;
  }

  sendJson(res, 404, { error: "API route not found." });
}

function supportsDirectEdit(root: string): boolean {
  try {
    new WorkspaceEditService(root);
    return true;
  } catch {
    return false;
  }
}

async function enrichProjectRecord(record: StudioProjectRecord) {
  const [status, recentAudit] = await Promise.all([
    getBridgeStatus({ projectRoot: record.projectRoot, includeSecret: false }),
    readRecentAuditEntries(record.projectRoot, 100).catch(() => [])
  ]);
  let allowed = 0;
  let denied = 0;
  for (const item of recentAudit) {
    if (item.action === "allow") allowed += 1;
    else denied += 1;
  }
  const activePort = status.configSummary?.port ?? record.port;
  return {
    ...record,
    port: activePort,
    status,
    auditSummary: {
      total: recentAudit.length,
      allowed,
      denied
    }
  };
}

export function isNativeFolderPickerSupported(platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32" || platform === "darwin") return true;
  if (platform === "linux") return commandExists("zenity") || commandExists("kdialog");
  return false;
}

export function normalizePickedPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return `${trimmed.slice(0, 2)}\\`;
    return trimmed.replace(/[\\/]+$/, "");
  }
  return trimmed.replace(/\/+$/, "") || "/";
}

export function buildWindowsOpenFileDialogScript(mode: "directory" | "file"): string {
  const dialogSetup =
    mode === "directory"
      ? [
          "$dlg.Title = '选择要桥接的本地项目文件夹'",
          "$dlg.Filter = '文件夹|*.__repobridge_folder__'",
          "$dlg.ValidateNames = $false",
          "$dlg.CheckFileExists = $false",
          "$dlg.CheckPathExists = $true",
          "$dlg.FileName = '选择此文件夹'"
        ]
      : [
          "$dlg.Title = '选择本地 Agent 可执行文件或 JS 入口'",
          "$dlg.Filter = 'Agent 可执行文件 (*.exe;*.js;*.mjs;*.cjs)|*.exe;*.js;*.mjs;*.cjs|所有文件 (*.*)|*.*'",
          "$dlg.CheckFileExists = $true",
          "$dlg.CheckPathExists = $true"
        ];
  const extractResult =
    mode === "directory"
      ? "$p = $dlg.FileName; if (-not (Test-Path -LiteralPath $p -PathType Container)) { $p = Split-Path -Parent $p }; $script:picked = $p"
      : "$script:picked = $dlg.FileName";

  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$asm = [System.Windows.Forms.Form].Assembly",
    "$bf = [System.Reflection.BindingFlags]'Static,Public,NonPublic'",
    "$unm = $asm.GetType('System.Windows.Forms.UnsafeNativeMethods')",
    "$snm = $asm.GetType('System.Windows.Forms.SafeNativeMethods')",
    "$getWin = if ($unm) { $unm.GetMethod('GetWindow', $bf) } else { $null }",
    "$setFg = if ($unm) { $unm.GetMethod('SetForegroundWindow', $bf) } else { $null }",
    "$setPos = if ($snm) { $snm.GetMethod('SetWindowPos', $bf) } else { $null }",
    "$hrTop = [System.Runtime.InteropServices.HandleRef]::new($null, [IntPtr]::new(-1))",
    "$wa = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None",
    "$owner.ShowInTaskbar = $false",
    "$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual",
    "$owner.Location = New-Object System.Drawing.Point(($wa.Left + [int]($wa.Width / 2)), ($wa.Top + [int]($wa.Height / 2)))",
    "$owner.Size = New-Object System.Drawing.Size(1, 1)",
    "$owner.Opacity = 0",
    "$owner.TopMost = $true",
    "$dlg = New-Object System.Windows.Forms.OpenFileDialog",
    ...dialogSetup,
    "$script:picked = ''",
    "$script:ticks = 0",
    "$script:promoted = 0",
    "$timer = New-Object System.Windows.Forms.Timer",
    "$timer.Interval = 50",
    "$timer.Add_Tick({",
    "  $script:ticks++",
    "  if ($script:ticks -gt 60 -or -not $getWin -or -not $setPos) { $timer.Stop(); return }",
    "  try {",
    "    $oh = $owner.Handle",
    "    $popup = $getWin.Invoke($null, [object[]]@([System.Runtime.InteropServices.HandleRef]::new($owner, $oh), 6))",
    "    if ($popup -is [IntPtr] -and $popup -ne [IntPtr]::Zero -and $popup -ne $oh) {",
    "      $hrPop = [System.Runtime.InteropServices.HandleRef]::new($null, $popup)",
    "      [void]$setPos.Invoke($null, [object[]]@($hrPop, $hrTop, 0, 0, 0, 0, 0x0043))",
    "      if ($setFg) { [void]$setFg.Invoke($null, [object[]]@($hrPop)) }",
    "      $script:promoted++",
    "      if ($script:promoted -ge 4) { $timer.Stop() }",
    "    }",
    "  } catch { $timer.Stop() }",
    "})",
    "$owner.Add_Shown({",
    "  $owner.Activate()",
    "  try {",
    "    $hrO = [System.Runtime.InteropServices.HandleRef]::new($owner, $owner.Handle)",
    "    if ($setPos) { [void]$setPos.Invoke($null, [object[]]@($hrO, $hrTop, 0, 0, 0, 0, 0x0043)) }",
    "    if ($setFg) { [void]$setFg.Invoke($null, [object[]]@($hrO)) }",
    "  } catch {}",
    "  $timer.Start()",
    "  try {",
    "    if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {",
    `      ${extractResult}`,
    "    }",
    "  } finally {",
    "    $timer.Stop()",
    "    $owner.Close()",
    "  }",
    "})",
    "[void]$owner.ShowDialog()",
    "if ($script:picked) { [Console]::Out.Write($script:picked) }",
    "$timer.Dispose()",
    "$dlg.Dispose()",
    "$owner.Dispose()"
  ].join("\n");
}

async function runWindowsPowerShellDialog(script: string): Promise<{ supported: boolean; path?: string; cancelled?: boolean }> {
  // Use plain -Command via execFile (never -EncodedCommand, which Windows AV/EDR commonly blocks).
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    { timeout: 120000, windowsHide: true, encoding: "utf8" }
  );
  const selected = normalizePickedPath(stdout, "win32");
  return selected ? { supported: true, path: selected } : { supported: true, cancelled: true };
}

export function isNativePickerCancelError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "linux" && typeof error === "object" && error !== null && (error as { code?: unknown }).code === 1) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /User canceled|-128|code 1\b/i.test(message);
}

async function pickDirectoryNatively(): Promise<{ supported: boolean; path?: string; cancelled?: boolean }> {
  try {
    if (process.platform === "win32") {
      // OpenFileDialog with ValidateNames=$false renders the modern Explorer picker
      // (with address bar and Quick Access) on Windows 10/11 PowerShell 5.1.
      return await runWindowsPowerShellDialog(buildWindowsOpenFileDialogScript("directory"));
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync(
        "osascript",
        ["-e", "activate", "-e", 'POSIX path of (choose folder with prompt "选择要桥接的本地项目文件夹")'],
        { timeout: 120000 }
      );
      return { supported: true, path: normalizePickedPath(stdout, "darwin") };
    }
    if (process.platform === "linux") {
      if (commandExists("zenity")) {
        const { stdout } = await execFileAsync(
          "zenity",
          ["--file-selection", "--directory", "--title=选择要桥接的本地项目文件夹"],
          { timeout: 120000 }
        );
        const selected = normalizePickedPath(stdout, "linux");
        return selected ? { supported: true, path: selected } : { supported: true, cancelled: true };
      }
      if (commandExists("kdialog")) {
        const { stdout } = await execFileAsync(
          "kdialog",
          ["--getexistingdirectory", "--title", "选择要桥接的本地项目文件夹"],
          { timeout: 120000 }
        );
        const selected = normalizePickedPath(stdout, "linux");
        return selected ? { supported: true, path: selected } : { supported: true, cancelled: true };
      }
    }
    return { supported: false };
  } catch (error) {
    if (isNativePickerCancelError(error)) {
      return { supported: true, cancelled: true };
    }
    return { supported: false };
  }
}

async function pickFileNatively(): Promise<{ supported: boolean; path?: string; cancelled?: boolean }> {
  try {
    if (process.platform === "win32") {
      return await runWindowsPowerShellDialog(buildWindowsOpenFileDialogScript("file"));
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync(
        "osascript",
        ["-e", "activate", "-e", 'POSIX path of (choose file with prompt "选择本地 Agent 可执行文件或 JS 入口")'],
        { timeout: 120000 }
      );
      return { supported: true, path: normalizePickedPath(stdout, "darwin") };
    }
    if (process.platform === "linux") {
      if (commandExists("zenity")) {
        const { stdout } = await execFileAsync(
          "zenity",
          ["--file-selection", "--title=选择本地 Agent 可执行文件或 JS 入口"],
          { timeout: 120000 }
        );
        const selected = normalizePickedPath(stdout, "linux");
        return selected ? { supported: true, path: selected } : { supported: true, cancelled: true };
      }
      if (commandExists("kdialog")) {
        const { stdout } = await execFileAsync(
          "kdialog",
          ["--getopenfilename", "--title", "选择本地 Agent 可执行文件或 JS 入口"],
          { timeout: 120000 }
        );
        const selected = normalizePickedPath(stdout, "linux");
        return selected ? { supported: true, path: selected } : { supported: true, cancelled: true };
      }
    }
    return { supported: false };
  } catch (error) {
    if (isNativePickerCancelError(error)) {
      return { supported: true, cancelled: true };
    }
    return { supported: false };
  }
}

async function serveStaticAsset(
  res: ServerResponse,
  staticDir: string,
  pathname: string,
  headOnly: boolean
): Promise<void> {
  if (!fsSync.existsSync(path.join(staticDir, "index.html"))) {
    sendJson(res, 503, {
      error: "Local Setup Studio UI is not built yet. Run `npm run build:studio` and reload."
    });
    return;
  }

  const normalizedPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = path.resolve(staticDir, normalizedPath);
  const safePrefix = staticDir.endsWith(path.sep) ? staticDir : `${staticDir}${path.sep}`;
  let targetPath = candidate;

  if (!candidate.startsWith(safePrefix) && candidate !== staticDir) {
    sendJson(res, 403, { error: "Forbidden path." });
    return;
  }

  const stat = await fs.stat(targetPath).catch(() => undefined);
  if (!stat || !stat.isFile()) {
    targetPath = path.join(staticDir, "index.html");
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  const cacheControl = targetPath.includes(`${path.sep}assets${path.sep}`)
    ? "public, max-age=31536000, immutable"
    : "no-store";

  const data = await fs.readFile(targetPath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(data.byteLength),
    "Cache-Control": cacheControl
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(data);
  }
}

function applyBaseSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
  );
}

function validateLoopbackHost(req: IncomingMessage, boundPort: number): boolean {
  const hostHeader = req.headers.host;
  const hostValue = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim().toLowerCase();
  if (!hostValue) return false;
  const allowed = new Set([
    "127.0.0.1",
    "localhost",
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`
  ]);
  return allowed.has(hostValue);
}

function validateCsrfGuards(req: IncomingMessage, boundPort: number): boolean {
  const customHeader = req.headers["x-studio-request"];
  const customValue = Array.isArray(customHeader) ? customHeader[0] : customHeader;
  if (customValue !== "1") return false;

  const secFetchSite = req.headers["sec-fetch-site"];
  const fetchSiteValue = Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite;
  if (fetchSiteValue && fetchSiteValue !== "same-origin" && fetchSiteValue !== "none") {
    return false;
  }

  const originHeader = req.headers.origin;
  if (!originHeader) return true;
  const originValue = (Array.isArray(originHeader) ? originHeader[0] : originHeader).trim().toLowerCase();
  return originValue === `http://127.0.0.1:${boundPort}` || originValue === `http://localhost:${boundPort}`;
}

function isAuthorized(req: IncomingMessage, sessions: Map<string, number>, bootstrapToken: string): boolean {
  const cookieToken = readCookie(req, STUDIO_COOKIE_NAME);
  if (cookieToken) {
    const hash = sha256Hex(cookieToken);
    const expiresAt = sessions.get(hash);
    if (expiresAt && expiresAt > Date.now()) {
      return true;
    }
    if (expiresAt) {
      sessions.delete(hash);
    }
  }
  const authorization = req.headers.authorization;
  const headerValue = Array.isArray(authorization) ? authorization[0] : authorization;
  if (headerValue?.startsWith("Bearer ")) {
    const provided = headerValue.slice("Bearer ".length);
    return secretEquals(provided, bootstrapToken);
  }
  return false;
}

function createSession(sessions: Map<string, number>): string {
  const now = Date.now();
  for (const [hash, expiresAt] of sessions.entries()) {
    if (expiresAt <= now) sessions.delete(hash);
  }
  const token = randomBytes(32).toString("base64url");
  sessions.set(sha256Hex(token), now + SESSION_TTL_MS);
  return token;
}

function buildSessionCookie(token: string, ttlMs: number): string {
  const maxAge = Math.floor(ttlMs / 1000);
  return `${STUDIO_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function buildClearSessionCookie(): string {
  return `${STUDIO_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  const cookieHeader = Array.isArray(raw) ? raw.join("; ") : raw;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    if (trimmed.slice(0, eqIndex) === name) {
      try {
        return decodeURIComponent(trimmed.slice(eqIndex + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function omitSecret<T extends { token?: string }>(status: T): Omit<T, "token"> {
  const { token: _ignored, ...rest } = status;
  return rest;
}

function statusForClient<
  T extends { token?: string; relayAuthMode?: string; configSummary?: { authMode?: string } }
>(status: T, includeSecrets: boolean): T | Omit<T, "token"> {
  const isRelayJwt =
    status.configSummary?.authMode === "relay-jwt" || status.relayAuthMode === "oauth";
  if (!includeSecrets || isRelayJwt) {
    return omitSecret(status);
  }
  return status;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Local Studio view of a managed task. Only a pending request carries its details and the original prompt.
function handoffTaskView(t: CodexTask) {
  const pending = t.permission && !t.permission.decision ? t.permission : undefined;
  const error =
    t.status === "failed" && t.result?.stderrTail?.trim()
      ? t.result.stderrTail.trim().slice(0, 500)
      : undefined;
  const preexisting = new Set(t.result?.preexistingChanges ?? []);
  const changedFiles = t.result?.changedFiles.filter((file) => !preexisting.has(file)).slice(0, 20);
  return {
    taskId: t.id, title: t.title, providerId: t.providerId, status: t.status, createdAt: t.createdAt,
    startedAt: t.worker?.startedAt, finishedAt: t.result?.finishedAt, canceling: t.status === "running" && !!t.cancellation,
    grantId: t.permissionGrant?.id, changedFiles,
    ...(error ? { error } : {}),
    prompt: pending ? t.prompt : undefined,
    permission: pending && {
      id: pending.id, title: pending.title, canTrustTask: !!pending.sessionScope, requestedAt: pending.requestedAt,
      kind: pending.kind, tool: pending.tool, locations: pending.locations, fields: pending.fields, diffs: pending.diffs
    }
  };
}

async function readApiBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await readJsonRequestBody(req, MAX_STUDIO_BODY_BYTES, {}));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? ` (${issue.path.join(".")})` : "";
    throw new StudioHttpError(400, `Invalid request${location}. ${issue?.message ?? ""}`.trim());
  }
  return parsed.data;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload, "utf8"))
  });
  res.end(payload);
}
