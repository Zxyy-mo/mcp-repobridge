import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXTENSION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const DEFAULT_CODEX_ARGS = ["exec", "-c", 'approval_policy="never"', "--sandbox", "workspace-write", "--json", "-"];
const LEGACY_DEFAULT_CODEX_ARGS = ["exec", "--sandbox", "workspace-write", "--ask-for-approval", "never", "--json", "-"];

export const SafetyModeSchema = z.enum(["read-only-sandbox", "read-only-strict", "sandbox-plus-handoff", "workspace-direct-edit"]);
export const AgentIdSchema = z.enum(["agy", "claude", "codex"]);
export type AgentId = z.infer<typeof AgentIdSchema>;
export const AgentPathsSchema = z.partialRecord(AgentIdSchema, z.string().max(4096).refine(
  (value) => path.isAbsolute(value), "Agent executable must be an absolute local path"
));
export type AgentPaths = z.infer<typeof AgentPathsSchema>;

const ExtensionsSchema = z.object({
  enabled: z.boolean().default(false),
  hostMcpEnabled: z.boolean().default(false),
  skillDirs: z.array(z.string().min(1)).max(100).default([]),
  maxSkills: z.number().int().positive().max(1000).default(100),
  maxSkillBytes: z.number().int().positive().default(131072),
  discoveryTtlMs: z.number().int().positive().default(300000),
  connectTimeoutMs: z.number().int().positive().default(10000),
  callTimeoutMs: z.number().int().positive().default(60000),
  maxResultBytes: z.number().int().positive().default(262144),
  maxToolsPerServer: z.number().int().positive().max(1000).default(100),
  maxConcurrentMcpProcesses: z.number().int().positive().max(64).default(4),
  safeEnvKeys: z.array(z.string().regex(ENV_NAME_PATTERN)).default([
    "PATH",
    "HOME",
    "USER",
    "USERNAME",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP"
  ]),
  mcpServers: z.array(z.object({
    name: z.string().regex(EXTENSION_NAME_PATTERN),
    description: z.string().max(500).optional(),
    enabled: z.boolean().default(true),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    allowedTools: z.array(z.string().min(1).max(300).refine((name) => name !== "*", {
      message: "Wildcard MCP tool access is not supported; list each trusted tool explicitly"
    })).min(1).refine((names) => new Set(names).size === names.length, {
      message: "MCP allowedTools entries must be unique"
    }),
    envFromHost: z.record(
      z.string().regex(ENV_NAME_PATTERN),
      z.string().regex(ENV_NAME_PATTERN)
    ).default({})
  })).max(100).default([])
}).default({
  enabled: false,
  hostMcpEnabled: false,
  skillDirs: [],
  maxSkills: 100,
  maxSkillBytes: 131072,
  discoveryTtlMs: 300000,
  connectTimeoutMs: 10000,
  callTimeoutMs: 60000,
  maxResultBytes: 262144,
  maxToolsPerServer: 100,
  maxConcurrentMcpProcesses: 4,
  safeEnvKeys: ["PATH", "HOME", "USER", "USERNAME", "LANG", "LC_ALL", "TERM", "TMPDIR", "TEMP", "TMP"],
  mcpServers: []
});

export const RelayJwtConfigSchema = z.object({
  jwksUrl: z.string().url(),
  expectedIssuer: z.string().url(),
  expectedAudience: z.string().url(),
  expectedConnectorId: z.string().min(1).max(128),
  expectedAuthGeneration: z.string().min(1).max(128).optional(),
  requiredScope: z.string().min(1).max(128).default("mcp"),
  jwksCacheTtlMs: z.number().int().positive().max(3_600_000).default(300_000),
  clockSkewSec: z.number().int().min(0).max(300).default(30),
  resourceMetadataUrl: z.string().url().optional()
});

export const ConfigSchema = z.object({
  safetyMode: SafetyModeSchema.optional(),
  server: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(8765),
    transport: z.enum(["stdio", "streamable-http"]).default("stdio"),
    authMode: z.enum(["static-bearer", "relay-jwt"]).default("static-bearer"),
    authTokenEnv: z.string().default("SECURE_MCP_TOKEN"),
    relayJwt: RelayJwtConfigSchema.optional(),
    allowedOrigins: z.array(z.string()).default([
      "https://chatgpt.com",
      "https://chat.openai.com",
      "https://gemini.google.com"
    ]),
    allowedHosts: z.array(z.string()).default([
      "127.0.0.1",
      "localhost",
      "*.trycloudflare.com"
    ]),
    sessionMode: z.enum(["stateful", "auto", "stateless"]).default("auto"),
    toolProfile: z.enum(["full", "compact"]).default("full"),
    toolResultMode: z.enum(["summary-only", "text-and-structured"]).default("text-and-structured"),
    maxSessions: z.number().int().positive().default(100),
    sessionTtlMs: z.number().int().positive().default(1800000)
  }),
  workspace: z.object({
    root: z.string(),
    directEditIdentity: z.tuple([z.string().regex(/^\d+$/), z.string().regex(/^\d+$/)]).optional(),
    containerPath: z.string().default("/workspace"),
    defaultMountMode: z.enum(["ro", "rw"]).default("ro"),
    maxReadBytes: z.number().int().positive().default(1048576),
    maxHashBytes: z.number().int().positive().default(16777216),
    maxBatchReadBytes: z.number().int().positive().default(4194304),
    maxBatchReadItems: z.number().int().positive().max(100).default(20),
    maxDirectoryEntries: z.number().int().positive().default(1000)
  }),
  sandbox: z.object({
    containerName: z.string(),
    image: z.string(),
    startMode: z.enum(["manual", "on-demand"]).default("on-demand"),
    network: z.string().default("none"),
    memory: z.string().default("2g"),
    cpus: z.string().default("2"),
    pidsLimit: z.number().int().positive().default(256),
    user: z.string().default("1000:1000"),
    readOnlyRootfs: z.boolean().default(true),
    tmpfs: z.array(z.string()).default(["/tmp:rw,nosuid,nodev,size=512m"]),
    timeoutMs: z.number().int().positive().default(30000),
    maxOutputBytes: z.number().int().positive().default(200000),
    maxSnapshotFiles: z.number().int().positive().default(50_000),
    maxSnapshotBytes: z.number().int().positive().default(1024 ** 3),
    taskPath: z.string().default(".secure-mcp/sandbox-tasks"),
    commandYieldMs: z.number().int().positive().default(8000),
    maxTaskLogBytes: z.number().int().positive().default(1048576),
    taskCancelGraceMs: z.number().int().positive().default(2000)
  }),
  policy: z.object({
    allowExec: z.boolean().default(true),
    execMode: z.enum(["denylist", "allowlist"]).default("denylist"),
    allowedCommands: z.array(z.string()).optional(),
    denyNetworkCommands: z.boolean().default(true),
    denyDockerInsideContainer: z.boolean().default(true),
    denySecretsRead: z.boolean().default(true)
  }),
  audit: z.object({
    enabled: z.boolean().default(true),
    path: z.string().optional()
  }).default({ enabled: true }),
  extensions: ExtensionsSchema,
  codexHandoff: z.object({
    enabled: z.boolean().default(false),
    agents: AgentPathsSchema.optional(),
    queuePath: z.string().min(1).optional(),
    maxPromptBytes: z.number().int().positive().default(24000),
    maxResultBytes: z.number().int().positive().default(200000),
    maxTasksListed: z.number().int().positive().default(50),
    taskTimeoutMs: z.number().int().positive().default(1800000),
    workerPollIntervalMs: z.number().int().positive().default(5000),
    workerHeartbeatIntervalMs: z.number().int().positive().default(5000),
    workerHeartbeatTtlMs: z.number().int().positive().default(15000),
    cancellationPollIntervalMs: z.number().int().positive().default(1000),
    cancellationGraceMs: z.number().int().positive().default(2000),
    failOnContextDrift: z.boolean().default(true),
    codexCommand: z.string().min(1).default("codex"),
    codexArgs: z.array(z.string()).default(() => [...DEFAULT_CODEX_ARGS]),
    allowedEnvKeys: z.array(z.string()).default([
      "PATH",
      "HOME",
      "USER",
      "USERNAME",
      "LANG",
      "LC_ALL",
      "TERM",
      "TMPDIR",
      "TEMP",
      "TMP",
      "SHELL",
      "CODEX_HOME",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy"
    ]),
    allowedEnvPrefixes: z.array(z.string()).default(["CODEX_"])
  }).transform((handoff) => {
    const { codexCommand, codexArgs } = handoff;
    const isLegacyDefault = codexCommand === "codex" && codexArgs.length === LEGACY_DEFAULT_CODEX_ARGS.length &&
      codexArgs.every((arg, index) => arg === LEGACY_DEFAULT_CODEX_ARGS[index]);
    return isLegacyDefault ? { ...handoff, codexArgs: [...DEFAULT_CODEX_ARGS] } : handoff;
  }).default(() => ({
    enabled: false,
    maxPromptBytes: 24000,
    maxResultBytes: 200000,
    maxTasksListed: 50,
    taskTimeoutMs: 1800000,
    workerPollIntervalMs: 5000,
    workerHeartbeatIntervalMs: 5000,
    workerHeartbeatTtlMs: 15000,
    cancellationPollIntervalMs: 1000,
    cancellationGraceMs: 2000,
    failOnContextDrift: true,
    codexCommand: "codex",
    codexArgs: [...DEFAULT_CODEX_ARGS],
    allowedEnvKeys: [
      "PATH",
      "HOME",
      "USER",
      "USERNAME",
      "LANG",
      "LC_ALL",
      "TERM",
      "TMPDIR",
      "TEMP",
      "TMP",
      "SHELL",
      "CODEX_HOME",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy"
    ],
    allowedEnvPrefixes: ["CODEX_"]
  })),
  relay: z.object({
    enabled: z.boolean().default(false),
    authMode: z.enum(["bearer", "oauth"]).default("bearer"),
    connectorId: z.string().min(1).optional(),
    relayBaseUrl: z.string().min(1).optional(),
    proxyUrl: z.string().min(1).max(1024).optional(),
    pairingSecretEnv: z.string().default("SECURE_MCP_RELAY_PAIRING_SECRET"),
    localAuthHeaderEnv: z.string().regex(ENV_NAME_PATTERN).default("SECURE_MCP_TOKEN"),
    localMcpUrl: z.string().min(1).optional(),
    reconnectMinDelayMs: z.number().int().positive().default(1000),
    reconnectMaxDelayMs: z.number().int().positive().default(30000),
    headTimeoutMs: z.number().int().positive().default(60000),
    heartbeatIntervalMs: z.number().int().positive().default(25000),
    heartbeatTimeoutMs: z.number().int().positive().default(75000)
  }).refine((relay) => relay.heartbeatIntervalMs < relay.heartbeatTimeoutMs, {
    message: "relay.heartbeatIntervalMs must be smaller than relay.heartbeatTimeoutMs",
    path: ["heartbeatIntervalMs"]
  }).default({
    enabled: false,
    authMode: "bearer",
    pairingSecretEnv: "SECURE_MCP_RELAY_PAIRING_SECRET",
    localAuthHeaderEnv: "SECURE_MCP_TOKEN",
    reconnectMinDelayMs: 1000,
    reconnectMaxDelayMs: 30000,
    headTimeoutMs: 60000,
    heartbeatIntervalMs: 25000,
    heartbeatTimeoutMs: 75000
  })
}).superRefine((config, ctx) => {
  if (config.server.authMode === "relay-jwt" && !config.server.relayJwt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["server", "relayJwt"],
      message: "server.relayJwt is required when server.authMode is relay-jwt"
    });
  }
}).transform(enforceSafetyMode);

export type RuntimeConfig = z.infer<typeof ConfigSchema>;

// Also used at server entry points that accept typed configs directly.
export function enforceSafetyMode<T extends {
  safetyMode?: z.infer<typeof SafetyModeSchema>;
  policy: { allowExec: boolean };
  codexHandoff: { enabled: boolean };
  extensions: { hostMcpEnabled: boolean };
  audit: { enabled: boolean };
  sandbox?: { network: string; user: string; readOnlyRootfs: boolean; tmpfs: string[] };
}>(config: T): T {
  if (config.safetyMode === "workspace-direct-edit") {
    return {
      ...config,
      policy: { ...config.policy, denySecretsRead: true },
      ...(config.sandbox ? { sandbox: {
        ...config.sandbox,
        network: "none",
        user: "1000:1000",
        readOnlyRootfs: true,
        tmpfs: ["/tmp:rw,nosuid,nodev,size=512m"]
      } } : {}),
      codexHandoff: { ...config.codexHandoff, enabled: false },
      extensions: { ...config.extensions, hostMcpEnabled: false },
      audit: { ...config.audit, enabled: true }
    };
  }
  if (config.safetyMode !== "read-only-strict") return config;
  return {
    ...config,
    policy: { ...config.policy, allowExec: false },
    codexHandoff: { ...config.codexHandoff, enabled: false },
    extensions: { ...config.extensions, hostMcpEnabled: false },
    audit: { ...config.audit, enabled: false }
  };
}

export async function loadConfig(configPath: string): Promise<RuntimeConfig> {
  const raw = await fs.readFile(configPath, "utf8");
  const parsed = ConfigSchema.parse(JSON.parse(raw));
  if (parsed.workspace.defaultMountMode === "rw") {
    throw new Error("workspace.defaultMountMode=rw is no longer supported; the sandbox uses a filtered ephemeral copy");
  }
  const root = path.resolve(parsed.workspace.root);
  if (!path.isAbsolute(root)) {
    throw new Error("workspace.root must be absolute after resolution");
  }
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) {
    throw new Error("workspace.root must be a directory");
  }
  const rootReal = await fs.realpath(root);
  if (parsed.safetyMode === "workspace-direct-edit") {
    const relative = path.relative(rootReal, await fs.realpath(configPath));
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      throw new Error("Direct editing requires trusted runtime configuration outside the writable workspace");
    }
  }
  const extensionNames = parsed.extensions.mcpServers.map((server) => server.name);
  if (new Set(extensionNames).size !== extensionNames.length) {
    throw new Error("extensions.mcpServers names must be unique");
  }
  return {
    ...parsed,
    workspace: {
      ...parsed.workspace,
      root: rootReal
    }
  };
}
