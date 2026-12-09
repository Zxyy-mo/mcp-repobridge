import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { AgentIdSchema, enforceSafetyMode, type RuntimeConfig } from "../config/config.js";
import { proxyAwareFetch, proxyEnvOverride } from "../net/envProxy.js";
import { StructuredToolError } from "../policy/errors.js";
import { resolveAuditLogPath } from "../audit/auditLog.js";
import { secretEquals } from "../utils/secretEquals.js";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  auditLogTailTool,
  codexTaskCancelTool,
  codexTaskCreateTool,
  codexTaskListTool,
  codexTaskStatusTool,
  codexTaskTailTool,
  execContainerTool,
  extensionDiscoverTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  mcpCallTool,
  projectTaskListTool,
  projectTaskRunTool,
  readFileTool,
  readFilesTool,
  sandboxStartTool,
  sandboxStatusTool,
  sandboxStopTool,
  sandboxTaskCancelTool,
  sandboxTaskStatusTool,
  sandboxTaskTailTool,
  skillReadTool,
  workspaceBootstrapTool,
  workspaceInfoTool
} from "../tools/index.js";
import { LOCAL_RELAY_AUTH_HEADER } from "../relay/runnerClient.js";
import { createRelayJwtVerifier, type RelayJwtVerifier } from "./jwtVerifier.js";
import { persistSandboxSchema, WorkspaceEditService, workspaceEditSchema } from "../workspaceEdit/service.js";
import { safeToolCall } from "./toolEnvelope.js";
import { readJsonRequestBody, RequestBodyError } from "./requestBody.js";

export const BASE_REGISTERED_TOOL_NAMES = [
  "read_file",
  "read_files",
  "list_directory",
  "grep_files",
  "find_files",
  "project_task_list",
  "project_task_run",
  "exec_container",
  "sandbox_status",
  "sandbox_start",
  "sandbox_stop",
  "sandbox_task_status",
  "sandbox_task_tail",
  "sandbox_task_cancel",
  "workspace_bootstrap",
  "workspace_info",
  "audit_log_tail"
] as const;

export const COMPACT_BASE_TOOL_NAMES = [
  "read_file",
  "read_files",
  "list_directory",
  "grep_files",
  "find_files",
  "exec_container",
  "sandbox_task_status",
  "sandbox_task_tail",
  "workspace_info"
] as const;

export const CODEX_HANDOFF_TOOL_NAMES = [
  "codex_task_create",
  "codex_task_list",
  "codex_task_status",
  "codex_task_tail",
  "codex_task_cancel"
] as const;

export const EXTENSION_TOOL_NAMES = [
  "extension_discover",
  "skill_read"
] as const;

export const HOST_MCP_TOOL_NAMES = ["mcp_call"] as const;

export const REGISTERED_TOOL_NAMES = BASE_REGISTERED_TOOL_NAMES;

const COMPACT_BASE_TOOL_SET = new Set<string>(COMPACT_BASE_TOOL_NAMES);
const EXEC_AND_SANDBOX_MUTATION_TOOLS = new Set<string>([
  "exec_container",
  "project_task_run",
  "sandbox_start",
  "sandbox_stop",
  "sandbox_task_status",
  "sandbox_task_tail",
  "sandbox_task_cancel"
]);

function shouldRegisterBaseTool(config: RuntimeConfig, toolName: (typeof BASE_REGISTERED_TOOL_NAMES)[number]): boolean {
  if (!config.policy.allowExec && EXEC_AND_SANDBOX_MUTATION_TOOLS.has(toolName)) {
    return false;
  }
  if (toolName === "audit_log_tail" && !resolveAuditLogPath(config)) return false;
  if (config.server.toolProfile === "full") {
    return true;
  }
  return COMPACT_BASE_TOOL_SET.has(toolName) || (config.safetyMode === "workspace-direct-edit" && toolName === "sandbox_task_cancel");
}

export function registeredToolNamesForConfig(input: RuntimeConfig): string[] {
  const config = enforceSafetyMode(input);
  const baseTools = BASE_REGISTERED_TOOL_NAMES.filter((toolName) => shouldRegisterBaseTool(config, toolName));
  return [
    ...baseTools,
    ...(config.safetyMode === "workspace-direct-edit" ? ["workspace_edit"] : []),
    ...(config.extensions.enabled ? EXTENSION_TOOL_NAMES : []),
    ...(config.extensions.enabled && config.extensions.hostMcpEnabled ? HOST_MCP_TOOL_NAMES : []),
    ...(config.codexHandoff.enabled ? CODEX_HANDOFF_TOOL_NAMES : []),
    ...(managedAgents(config).length ? ["agent_task_create"] : [])
  ];
}

function managedAgents(config: RuntimeConfig) {
  return config.safetyMode === "sandbox-plus-handoff" && config.codexHandoff.enabled
    ? AgentIdSchema.options.filter(id => config.codexHandoff.agents?.[id]) : [];
}

const commandPublicationCheck = new AsyncLocalStorage<(() => Promise<void>) | undefined>();

const MAX_HTTP_BODY_BYTES = 1024 * 1024;

export type RunningHttpMcpServer = {
  url: string;
  close(): Promise<void>;
};

type HttpMcpSession = {
  transport: StreamableHTTPServerTransport;
  createdAt: number;
  lastSeenAt: number;
  ownerGrantId?: string;
};

export async function createMcpServer(config: RuntimeConfig): Promise<void | RunningHttpMcpServer> {
  if (config.server.transport === "stdio") {
    const edits = config.safetyMode === "workspace-direct-edit" ? new WorkspaceEditService(config.workspace.root, config.workspace.directEditIdentity) : undefined;
    await edits?.recover();
    const server = createRegisteredMcpServer(config, edits);
    await server.connect(new StdioServerTransport());
    return;
  }
  return startHttpMcpServer(config);
}

export function createRegisteredMcpServer(config: RuntimeConfig, edits?: WorkspaceEditService): McpServer {
  const server = new McpServer(
    {
      name: "mcp-repobridge",
      version: "0.4.0"
    },
    {
      instructions: [
        ...(config.safetyMode === "workspace-direct-edit"
          ? ["Use workspace_edit with read_file SHA-256 versions to apply changes to this project. Commands run in an isolated Docker copy of the latest files. Files saved through workspace_edit are visible on the host immediately."]
          : ["Expose read-only workspace file tools and Docker-only command execution."]),
        "Commands never execute in a host shell.",
        "When explicitly enabled, extension tools may read configured Skill instructions or call allowlisted tools on trusted, statically configured host MCP servers.",
        "When enabled, Codex handoff tools may queue local Codex work but do not execute it inside the MCP request."
      ].join(" ")
    }
  );

  registerSecureTools(server, config, edits);
  return server;
}

export async function startHttpMcpServer(input: RuntimeConfig): Promise<RunningHttpMcpServer> {
  const config = enforceSafetyMode(input);
  const trustedToken = process.env[config.server.authTokenEnv];
  if (!trustedToken) {
    throw new Error(`Missing bearer token environment variable: ${config.server.authTokenEnv}`);
  }
  const relayFetch: typeof fetch = config.relay.proxyUrl
    ? (input, init) => proxyAwareFetch(input, init, proxyEnvOverride(config.relay.proxyUrl))
    : proxyAwareFetch;
  const relayJwtVerifier =
    config.server.authMode === "relay-jwt" && config.server.relayJwt
      ? createRelayJwtVerifier(config.server.relayJwt, { fetchFn: relayFetch })
      : undefined;
  const edits = config.safetyMode === "workspace-direct-edit" ? new WorkspaceEditService(config.workspace.root, config.workspace.directEditIdentity) : undefined;
  await edits?.recover();
  const sessions = new Map<string, HttpMcpSession>();
  const httpServer = http.createServer(async (req, res) => {
    try {
      const requestPathname = parseRequestPathname(req.url);
      if (requestPathname !== "/mcp") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (!validateHost(req, config.server.allowedHosts)) {
        sendJson(res, 403, { error: "Forbidden host" });
        return;
      }
      if (!validateOrigin(req, config.server.allowedOrigins)) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }
      applyCorsHeaders(req, res, config.server.allowedOrigins);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      const authOutcome = await authenticateHttpRequest(req, config, trustedToken, relayJwtVerifier);
      if (!authOutcome.ok) {
        sendAuthError(res, authOutcome);
        return;
      }
      await pruneExpiredSessions(sessions, config.server.sessionTtlMs);

      const parsedBody = req.method === "POST" ? await readJsonRequestBody(req, MAX_HTTP_BODY_BYTES) : undefined;
      const sessionId = req.headers["mcp-session-id"];
      const sessionIdValue = Array.isArray(sessionId) ? sessionId[0] : sessionId;
      const initializeRequest = req.method === "POST" && isInitializeRequest(parsedBody);
      const sessionMode = config.server.sessionMode;

      if (sessionMode === "stateless") {
        if (req.method !== "POST") {
          sendMethodNotAllowed(res, "POST, OPTIONS", "Method not allowed in stateless session mode");
          return;
        }
        await commandPublicationCheck.run(authOutcome.confirmPublication, () =>
          handleStatelessMcpRequest(config, req, res, parsedBody, edits));
        return;
      }

      let transport: StreamableHTTPServerTransport | undefined;

      if (sessionIdValue) {
        const session = sessions.get(sessionIdValue);
        if (!session) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
        if (session.ownerGrantId !== undefined && session.ownerGrantId !== authOutcome.grantId) {
          sendJsonRpcError(res, 403, -32000, "MCP session belongs to a different authorization grant");
          return;
        }
        session.lastSeenAt = Date.now();
        transport = session.transport;
      } else if (initializeRequest) {
        if (sessions.size >= config.server.maxSessions) {
          sendJsonRpcError(res, 429, -32000, "MCP session limit reached");
          return;
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (transport) {
              sessions.set(newSessionId, {
                transport,
                createdAt: Date.now(),
                lastSeenAt: Date.now(),
                ownerGrantId: authOutcome.grantId
              });
            }
          }
        });
        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId) sessions.delete(closedSessionId);
        };
        await createRegisteredMcpServer(config, edits).connect(transport);
      } else if (sessionMode === "auto" && req.method === "POST") {
        await commandPublicationCheck.run(authOutcome.confirmPublication, () =>
          handleStatelessMcpRequest(config, req, res, parsedBody, edits));
        return;
      } else if (sessionMode === "auto" && req.method === "GET") {
        sendMethodNotAllowed(res, "POST, OPTIONS", "Standalone SSE GET stream requires an active MCP session");
        return;
      } else {
        sendJsonRpcError(res, 400, -32000, "No valid MCP session");
        return;
      }

      const readyTransport = transport;
      await commandPublicationCheck.run(authOutcome.confirmPublication, () =>
        readyTransport.handleRequest(req, res, parsedBody));
    } catch (error) {
      if (!res.headersSent) {
        if (error instanceof RequestBodyError) {
          if (error.status === 413) res.setHeader("Connection", "close");
          sendJsonRpcError(res, error.status, error.status === 400 ? -32700 : -32000, error.message);
        } else {
          sendJsonRpcError(res, 500, -32603, error instanceof Error ? error.message : String(error));
        }
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.server.port, config.server.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  return {
    url: `http://${config.server.host}:${addressPort(httpServer)}/mcp`,
    close: async () => {
      await edits?.close();
      for (const session of sessions.values()) {
        await session.transport.close();
      }
      sessions.clear();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        // All MCP sessions and any write service are already closed. Lingering HTTP
        // keep-alive connections should not hold the runtime open during shutdown.
        httpServer.closeAllConnections();
      });
    }
  };
}

async function handleStatelessMcpRequest(
  config: RuntimeConfig,
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody: unknown,
  edits?: WorkspaceEditService
): Promise<void> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });
  const server = createRegisteredMcpServer(config, edits);
  res.once("close", () => {
    void transport.close().catch(() => undefined);
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}

export function registerSecureTools(server: McpServer, input: RuntimeConfig, providedEdits?: WorkspaceEditService): void {
  const config = enforceSafetyMode(input);
  const registeredTools = new Set(registeredToolNamesForConfig(config));
  const toolOptions = {
    resultMode: config.server.toolResultMode,
    registeredTools
  };
  const edits = providedEdits ?? (config.safetyMode === "workspace-direct-edit" ? new WorkspaceEditService(config.workspace.root, config.workspace.directEditIdentity) : undefined);
  const invokeTool = (tool: string, call: () => Promise<unknown>) => safeToolCall(tool, () => {
    edits?.assertOpen();
    return call();
  }, toolOptions);

  if (edits) {
    server.registerTool("workspace_edit", {
      title: "Apply workspace edits",
      description: "Immediately apply a batch of local file edits. Use relative paths and read_file SHA-256 revisions. Reuse operationId when retrying the same request. Each oldText must match exactly once.",
      inputSchema: workspaceEditSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    }, async (edit) => invokeTool("workspace_edit", () => edits.edit(config, edit)));
  }
  const registerBase = (name: (typeof BASE_REGISTERED_TOOL_NAMES)[number], registerFn: () => void): void => {
    if (registeredTools.has(name)) {
      registerFn();
    }
  };

  registerBase("read_file", () => server.registerTool(
    "read_file",
    {
      title: "Read file",
      description: "Read a byte range from a text file inside the configured workspace.",
      inputSchema: {
        path: z.string().min(1),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().positive().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("read_file", () => readFileTool(config, input))
  ));

  registerBase("read_files", () => server.registerTool(
    "read_files",
    {
      title: "Read files",
      description: "Read bounded ranges from multiple workspace files under one total result budget.",
      inputSchema: {
        items: z.array(z.object({
          path: z.string().min(1),
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().positive().optional()
        })).min(1).max(config.workspace.maxBatchReadItems),
        maxTotalBytes: z.number().int().positive().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("read_files", () => readFilesTool(config, input))
  ));

  registerBase("list_directory", () => server.registerTool(
    "list_directory",
    {
      title: "List directory",
      description: "List entries in a workspace directory with a configured result cap.",
      inputSchema: {
        path: z.string().min(1),
        limit: z.number().int().positive().optional(),
        cursor: z.string().max(4096).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("list_directory", () => listDirectoryTool(config, input))
  ));

  registerBase("grep_files", () => server.registerTool(
    "grep_files",
    {
      title: "Grep files",
      description: "Search text files inside the configured workspace using a JavaScript regular expression.",
      inputSchema: {
        pattern: z.string().min(1),
        path: z.string().min(1).optional(),
        include: z.array(z.string().min(1)).optional(),
        exclude: z.array(z.string().min(1)).optional(),
        maxMatches: z.number().int().positive().optional(),
        cursor: z.string().max(4096).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("grep_files", () => grepFilesTool(config, input))
  ));

  registerBase("find_files", () => server.registerTool(
    "find_files",
    {
      title: "Find files",
      description: "Find workspace files and directories with a safe glob pattern.",
      inputSchema: {
        pattern: z.string().min(1),
        path: z.string().min(1).optional(),
        maxResults: z.number().int().positive().optional(),
        cursor: z.string().max(4096).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("find_files", () => findFilesTool(config, input))
  ));

  registerBase("project_task_list", () => server.registerTool(
    "project_task_list",
    {
      title: "Project tasks",
      description: "Discover bounded test, build, lint, and custom tasks from fixed project manifest files.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => invokeTool("project_task_list", () => projectTaskListTool(config))
  ));

  registerBase("project_task_run", () => server.registerTool(
    "project_task_run",
    {
      title: "Run project task",
      description: "Resolve a discovered project task server-side and run it through policy in an isolated Docker task container.",
      inputSchema: {
        name: z.string().min(1).max(200),
        timeoutMs: z.number().int().positive().optional(),
        yieldMs: z.number().int().positive().optional(),
        ...(edits ? persistSandboxSchema : {})
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (input) => invokeTool("project_task_run", () => projectTaskRunTool(config, input, edits, commandPublicationCheck.getStore()))
  ));

  registerBase("exec_container", () => server.registerTool(
    "exec_container",
    {
      title: "Execute in Docker sandbox",
      description: edits
        ? "Run a command against a fresh workspace snapshot. Supply persistPaths and operationId to save selected files or directories from a successful command."
        : "Run a command in an isolated Docker task container with the configured sandbox workspace.",
      inputSchema: {
        command: z.string().min(1),
        workdir: z.string().min(1).optional(),
        timeoutMs: z.number().int().positive().optional(),
        yieldMs: z.number().int().positive().optional(),
        ...(edits ? persistSandboxSchema : {})
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (input) => invokeTool("exec_container", () => execContainerTool(config, input, edits, commandPublicationCheck.getStore()))
  ));

  registerBase("sandbox_task_status", () => server.registerTool(
    "sandbox_task_status",
    {
      title: "Sandbox task status",
      description: "Read the durable status and result metadata for a sandbox command task.",
      inputSchema: { taskId: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("sandbox_task_status", () => sandboxTaskStatusTool(config, input))
  ));

  registerBase("sandbox_task_tail", () => server.registerTool(
    "sandbox_task_tail",
    {
      title: "Sandbox task output",
      description: "Read bounded stdout and stderr ranges from a durable sandbox command task.",
      inputSchema: {
        taskId: z.string().min(1),
        stdoutOffset: z.number().int().min(0).optional(),
        stderrOffset: z.number().int().min(0).optional(),
        maxBytes: z.number().int().positive().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("sandbox_task_tail", () => sandboxTaskTailTool(config, input))
  ));

  registerBase("sandbox_task_cancel", () => server.registerTool(
    "sandbox_task_cancel",
    {
      title: "Cancel sandbox task",
      description: "Request termination of one running Docker sandbox task and its subprocesses.",
      inputSchema: {
        taskId: z.string().min(1),
        reason: z.string().min(1).optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => invokeTool("sandbox_task_cancel", () => sandboxTaskCancelTool(config, input))
  ));

  registerBase("sandbox_status", () => server.registerTool(
    "sandbox_status",
    {
      title: "Sandbox status",
      description: "Inspect whether the fixed configured Docker sandbox container is running.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => invokeTool("sandbox_status", () => sandboxStatusTool(config))
  ));

  registerBase("sandbox_start", () => server.registerTool(
    "sandbox_start",
    {
      title: "Start sandbox",
      description: "Start the fixed configured Docker sandbox container using trusted runtime config.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => invokeTool("sandbox_start", () => sandboxStartTool(config))
  ));

  registerBase("sandbox_stop", () => server.registerTool(
    "sandbox_stop",
    {
      title: "Stop sandbox",
      description: "Stop and remove the fixed configured Docker sandbox container.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => invokeTool("sandbox_stop", () => sandboxStopTool(config))
  ));

  registerBase("workspace_bootstrap", () => server.registerTool(
    "workspace_bootstrap",
    {
      title: "Workspace bootstrap",
      description: "Return one actionable readiness snapshot for the workspace, sandbox, project, and optional Codex worker.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => invokeTool("workspace_bootstrap", () => workspaceBootstrapTool(config))
  ));

  registerBase("workspace_info", () => server.registerTool(
    "workspace_info",
    {
      title: "Workspace info",
      description: "Return non-secret runtime configuration details for the configured workspace and sandbox.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async () => invokeTool("workspace_info", () => workspaceInfoTool(config))
  ));

  if (config.extensions.enabled) {
    server.registerTool(
      "extension_discover",
      {
        title: "Discover configured extensions",
        description: "List or describe configured document Skills and trusted local MCP servers. Describing an MCP server starts only its fixed configured command to obtain allowlisted tool schemas.",
        inputSchema: {
          kind: z.enum(["skill", "mcp"]),
          name: z.string().min(1).max(200).optional(),
          query: z.string().min(1).max(500).optional()
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        }
      },
      async (input) => invokeTool("extension_discover", () => extensionDiscoverTool(config, input))
    );

    server.registerTool(
      "skill_read",
      {
        title: "Read configured Skill",
        description: "Read bounded Markdown instructions from a configured Skill revision. This tool never executes Skill code.",
        inputSchema: {
          name: z.string().min(1).max(200),
          revision: z.string().min(1).max(200),
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().positive().optional()
        },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      async (input) => invokeTool("skill_read", () => skillReadTool(config, input))
    );

    if (config.extensions.hostMcpEnabled) {
      server.registerTool(
        "mcp_call",
        {
          title: "Call configured local MCP tool",
          description: "Call one allowlisted tool on a trusted, statically configured stdio MCP server after explicit discovery. The client cannot supply the host command, arguments, working directory, or environment.",
          inputSchema: {
            server: z.string().min(1).max(200),
            tool: z.string().min(1).max(300),
            arguments: z.record(z.string(), z.unknown()).optional(),
            discoveryId: z.string().min(1).max(100),
            discoveryRevision: z.string().min(1).max(100)
          },
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true
          }
        },
        async (input) => invokeTool("mcp_call", () => mcpCallTool(config, input))
      );
    }
  }

  registerBase("audit_log_tail", () => server.registerTool(
    "audit_log_tail",
    {
      title: "Audit log tail",
      description: "Return the most recent sanitized audit records from the fixed configured audit log.",
      inputSchema: {
        lines: z.number().int().positive().max(200).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (input) => invokeTool("audit_log_tail", () => auditLogTailTool(config, input))
  ));

  if (config.codexHandoff.enabled) {
    const providers = managedAgents(config);
    const taskInput = {
      title: z.string().min(1).max(300), prompt: z.string().min(1),
      acceptanceCriteria: z.array(z.string().min(1)).max(20).optional(),
      relevantFiles: z.array(z.string().min(1)).max(50).optional(),
      priority: z.enum(["low", "normal", "high"]).optional(),
      idempotencyKey: z.string().min(1).max(200).optional()
    };
    if (providers.length) server.registerTool("agent_task_create", {
      title: "Queue local agent task",
      description: `Queue a task for a Studio-managed local agent (${providers.join(", ")}) with local approval in Studio. Prefer this tool over codex_task_create. Follow it with codex_task_status, codex_task_tail and codex_task_cancel.`,
      inputSchema: { ...taskInput, providerId: z.enum(providers) },
      annotations: { readOnlyHint: false, openWorldHint: true }
    }, async input => invokeTool("agent_task_create", () => codexTaskCreateTool(config, input)));
    const codexCreateDescription = providers.includes("codex")
      ? "Queue a task for Codex. Automatically routes to the Studio-managed codex worker (with Studio approval); use agent_task_create to choose among configured local agents."
      : providers.length > 0
        ? `Queue a task for the legacy manual CLI codex-worker (requires running npm run codex-worker manually). Studio-managed agents (${providers.join(", ")}) do NOT claim tasks from this tool; use agent_task_create instead.`
        : "Queue a structured task for a local Codex worker to execute outside this MCP request.";
    server.registerTool(
      "codex_task_create",
      {
        title: "Create Codex task",
        description: codexCreateDescription,
        inputSchema: taskInput,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (input) => invokeTool("codex_task_create", () => codexTaskCreateTool(config, input))
    );

    server.registerTool(
      "codex_task_list",
      {
        title: "List Codex tasks",
        description: "List queued and completed Codex handoff tasks.",
        inputSchema: {
          status: z.enum(["queued", "running", "succeeded", "failed", "canceled"]).optional(),
          limit: z.number().int().positive().optional()
        },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      async (input) => invokeTool("codex_task_list", () => codexTaskListTool(config, input))
    );

    server.registerTool(
      "codex_task_status",
      {
        title: "Codex task status",
        description: "Return the current status and result metadata for one Codex handoff task.",
        inputSchema: {
          taskId: z.string().min(1),
          includePrompt: z.boolean().optional()
        },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      async (input) => invokeTool("codex_task_status", () => codexTaskStatusTool(config, input))
    );

    server.registerTool(
      "codex_task_tail",
      {
        title: "Codex task log tail",
        description: "Return the tail of the local worker log for one Codex handoff task.",
        inputSchema: {
          taskId: z.string().min(1),
          offset: z.number().int().min(0).optional(),
          bytes: z.number().int().positive().optional()
        },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      async (input) => invokeTool("codex_task_tail", () => codexTaskTailTool(config, input))
    );

    server.registerTool(
      "codex_task_cancel",
      {
        title: "Cancel Codex task",
        description: "Cancel a queued task or request cooperative cancellation from a running local Codex worker.",
        inputSchema: {
          taskId: z.string().min(1),
          reason: z.string().min(1).optional()
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (input) => invokeTool("codex_task_cancel", () => codexTaskCancelTool(config, input))
    );
  }
}

function validateHost(req: IncomingMessage, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) return true;
  const host = req.headers.host;
  const hostValue = Array.isArray(host) ? host[0] : host;
  if (!hostValue) return false;
  const normalizedHost = normalizeHostName(hostValue);
  return allowedHosts.some((allowedHost) => hostMatches(allowedHost, normalizedHost));
}

function hostMatches(allowedHost: string, actualHost: string): boolean {
  const normalizedAllowed = normalizeHostName(allowedHost);
  if (normalizedAllowed === "*") return true;
  if (normalizedAllowed.startsWith("*.")) {
    const suffix = normalizedAllowed.slice(1);
    return actualHost.endsWith(suffix) && actualHost.length > suffix.length;
  }
  return actualHost === normalizedAllowed;
}

function normalizeHostName(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized.startsWith("[")) {
    const end = normalized.indexOf("]");
    return end >= 0 ? normalized.slice(1, end) : normalized;
  }
  return normalized.replace(/:\d+$/, "");
}

async function pruneExpiredSessions(sessions: Map<string, HttpMcpSession>, sessionTtlMs: number): Promise<void> {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.lastSeenAt <= sessionTtlMs) continue;
    sessions.delete(sessionId);
    try {
      await session.transport.close();
    } catch {
      // Session cleanup is best-effort; the map entry is already gone.
    }
  }
}

function validateOrigin(req: IncomingMessage, allowedOrigins: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const originValue = Array.isArray(origin) ? origin[0] : origin;
  return allowedOrigins.includes(originValue);
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, allowedOrigins: string[]): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const originValue = Array.isArray(origin) ? origin[0] : origin;
  if (!allowedOrigins.includes(originValue)) return;
  res.setHeader("Access-Control-Allow-Origin", originValue);
  res.setHeader("Vary", "Origin");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id"
  );
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, www-authenticate");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
}

type HttpAuthResult =
  | { ok: true; grantId?: string; confirmPublication?: () => Promise<void> }
  | { ok: false; status: 401 | 403; error: string; wwwAuthenticate?: string };

async function authenticateHttpRequest(
  req: IncomingMessage,
  config: RuntimeConfig,
  trustedToken: string,
  relayJwtVerifier?: RelayJwtVerifier
): Promise<HttpAuthResult> {
  if (config.server.authMode !== "relay-jwt") {
    if (!validateBearerToken(req, trustedToken)) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }
    return { ok: true };
  }

  // Require the local relay transport header so direct callers to 127.0.0.1
  // cannot bypass edge revocation checks inside the RelayConnector DO.
  if (!validateHeaderSecret(req.headers[LOCAL_RELAY_AUTH_HEADER], trustedToken)) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const relayJwt = config.server.relayJwt;
  const resourceMetadataUrl = relayJwt?.resourceMetadataUrl;
  const requiredScope = relayJwt?.requiredScope ?? "mcp";
  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
      wwwAuthenticate: buildBearerChallenge({ resourceMetadataUrl })
    };
  }
  if (!relayJwtVerifier) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  const verified = await relayJwtVerifier.verify(bearerToken);
  if (!verified.ok) {
    if (verified.code === "insufficient_scope") {
      return {
        ok: false,
        status: 403,
        error: "Insufficient scope",
        wwwAuthenticate: buildBearerChallenge({
          resourceMetadataUrl,
          error: "insufficient_scope",
          scope: requiredScope
        })
      };
    }
    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
      wwwAuthenticate: buildBearerChallenge({
        resourceMetadataUrl,
        error: "invalid_token"
      })
    };
  }
  return {
    ok: true,
    grantId: verified.claims.gid,
    confirmPublication: config.safetyMode === "workspace-direct-edit" && relayJwt
      ? () => confirmRelayPublication(relayJwt.expectedAudience, bearerToken, verified.claims.exp, config.relay.proxyUrl)
      : undefined
  };
}

async function confirmRelayPublication(audience: string, token: string, expiresAt: number, proxyUrl?: string): Promise<void> {
  const url = new URL(audience);
  if (url.protocol === "https:" && Date.now() < expiresAt * 1000) {
    const confirmed = await proxyAwareFetch(url, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(5000)
    }, proxyEnvOverride(proxyUrl)).then((response) => response.status === 204 && response.headers.get("X-RepoBridge-Grant-Active") === "1",
      () => false);
    if (confirmed && Date.now() < expiresAt * 1000) return;
  }
  throw new StructuredToolError({
    code: "EDIT_GRANT_UNAVAILABLE", category: "permission",
    message: "The Relay could not confirm an active authorization for saving command output."
  });
}

function buildBearerChallenge(options: {
  resourceMetadataUrl?: string;
  error?: "invalid_token" | "insufficient_scope";
  scope?: string;
}): string {
  const parts: string[] = ['realm="mcp"'];
  if (options.resourceMetadataUrl) {
    parts.push(`resource_metadata="${options.resourceMetadataUrl.replace(/"/g, "")}"`);
  }
  if (options.error) {
    parts.push(`error="${options.error}"`);
  }
  if (options.scope) {
    parts.push(`scope="${options.scope.replace(/"/g, "")}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

function extractBearerToken(req: IncomingMessage): string | null {
  const authorization = req.headers.authorization;
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!value) return null;
  const match = /^Bearer\s+(.+)$/i.exec(value);
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

function validateHeaderSecret(header: string | string[] | undefined, trustedToken: string): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return false;
  return secretEquals(value, trustedToken);
}

function validateBearerToken(req: IncomingMessage, trustedToken: string): boolean {
  const providedToken = extractBearerToken(req);
  if (!providedToken) return false;
  return secretEquals(providedToken, trustedToken);
}

function parseRequestPathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return "";
  }
}

function sendAuthError(res: ServerResponse, outcome: Extract<HttpAuthResult, { ok: false }>): void {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cache-control": "no-store"
  };
  if (outcome.wwwAuthenticate) {
    headers["www-authenticate"] = outcome.wwwAuthenticate;
  }
  res.writeHead(outcome.status, headers);
  res.end(JSON.stringify({ error: outcome.error }));
}

function sendMethodNotAllowed(res: ServerResponse, allow: string, message: string): void {
  res.writeHead(405, {
    "content-type": "application/json",
    allow
  });
  res.end(JSON.stringify({ error: message }));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendJsonRpcError(res: ServerResponse, httpStatus: number, code: number, message: string): void {
  sendJson(res, httpStatus, {
    jsonrpc: "2.0",
    error: { code, message },
    id: null
  });
}

function addressPort(server: http.Server): number {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("HTTP server did not expose a TCP port");
  }
  return address.port;
}
