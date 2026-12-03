import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { ConfigSchema, SafetyModeSchema, type RuntimeConfig } from "../config/config.js";
import { formatNetworkError, proxyAwareFetch } from "../net/envProxy.js";
import { defaultSandboxContainerName } from "../sandbox/dockerArgs.js";
import { registeredToolNamesForConfig } from "../server/mcpServer.js";
import { readAuditLogTail, readLastFileLines } from "../tools/auditLogTail.js";
import { ensureSafeDirectory, openRegularFile, readBoundedFile } from "../utils/safeFile.js";
import { projectServiceStatePath } from "../utils/serviceState.js";
import { CLIENT_PRESET_SETTINGS } from "./clientPresetSettings.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_MCP_PORT = 8765;
export const DEFAULT_TOKEN_ENV = "SECURE_MCP_TOKEN";
export const DEFAULT_RELAY_ADMIN_TOKEN_ENV = "RELAY_ADMIN_TOKEN";
export const DEFAULT_RELAY_PAIRING_SECRET_ENV = "SECURE_MCP_RELAY_PAIRING_SECRET";
export const DEFAULT_RELAY_BASE_URL_ENV = "RELAY_BASE_URL";

const ClientPresetSchema = z.enum([
  "gemini-superassistant",
  "gemini-devmode",
  "local-cli",
  "chatgpt"
]);

const RelayAuthModeSchema = z.enum(["bearer", "oauth"]);

const RelayConnectorStateSchema = z.object({
  connectorId: z.string().min(1).max(256),
  relayBaseUrl: z.string().url(),
  pairingSecret: z.string().min(1).max(2048),
  pairingSecretEnv: z.string().min(1).max(128).default(DEFAULT_RELAY_PAIRING_SECRET_ENV),
  adminTokenEnv: z.string().min(1).max(128).default(DEFAULT_RELAY_ADMIN_TOKEN_ENV),
  authMode: RelayAuthModeSchema.default("bearer"),
  authGeneration: z.string().min(1).max(128).optional(),
  createdAt: z.string().optional(),
  rotatedAt: z.string().optional()
});

const StoppedProcessRecordSchema = z.object({
  kind: z.enum(["tunnel", "runtime"]),
  pid: z.number().int().positive(),
  stopped: z.boolean(),
  exited: z.boolean(),
  skippedReason: z.string().optional()
});

const TunnelStateSchema = z.object({
  mode: z.string().min(1).max(64),
  pid: z.number().int().positive().optional(),
  publicBaseUrl: z.string().optional(),
  publicMcpUrl: z.string().optional(),
  connectorId: z.string().optional(),
  relayBaseUrl: z.string().optional(),
  relayAuthMode: RelayAuthModeSchema.optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional()
});

const BridgeStateSchema = z.object({
  startedAt: z.string(),
  stoppedAt: z.string().optional(),
  stopped: z.array(StoppedProcessRecordSchema).optional(),
  projectRoot: z.string().min(1),
  configPath: z.string().min(1),
  tokenEnv: z.string().min(1),
  token: z.string().min(1),
  localMcpUrl: z.string().min(1),
  publicMcpUrl: z.string().min(1),
  clientPreset: ClientPresetSchema.optional(),
  safetyMode: SafetyModeSchema.optional(),
  codexHandoffEnabled: z.boolean().default(false),
  extensionsEnabled: z.boolean().default(false),
  hostMcpEnabled: z.boolean().default(false),
  codexWorkerCommand: z.string().optional(),
  runtime: z.object({
    pid: z.number().int().positive(),
    entry: z.string().optional(),
    stdout: z.string(),
    stderr: z.string()
  }),
  tunnel: TunnelStateSchema
});

const projectLifecycleLocks = new Map<string, Promise<void>>();

export type ClientPreset =
  | "gemini-superassistant"
  | "gemini-devmode"
  | "local-cli"
  | "chatgpt";

export type SafetyMode =
  | "read-only-sandbox"
  | "read-only-strict"
  | "sandbox-plus-handoff";

export type TunnelMode = "none" | "local" | "external" | "cloudflare" | "worker-relay";
export type RelayAuthMode = "bearer" | "oauth";

export type BridgeStartOptions = {
  projectRoot?: string;
  stateDir?: string;
  config?: string;
  runtime?: string;
  port?: number | string;
  host?: string;
  token?: string;
  tokenEnv?: string;
  tunnel?: TunnelMode | string;
  publicBaseUrl?: string;
  clientPreset?: ClientPreset;
  safetyMode?: SafetyMode;
  sessionMode?: RuntimeConfig["server"]["sessionMode"];
  toolProfile?: RuntimeConfig["server"]["toolProfile"];
  toolResultMode?: RuntimeConfig["server"]["toolResultMode"];
  allowedOrigins?: string | string[];
  allowedHosts?: string | string[];
  maxSessions?: number | string;
  sessionTtlMs?: number | string;
  containerPath?: string;
  mountMode?: string;
  maxReadBytes?: number | string;
  maxHashBytes?: number | string;
  maxBatchReadBytes?: number | string;
  maxBatchReadItems?: number | string;
  maxDirectoryEntries?: number | string;
  containerName?: string;
  image?: string;
  sandboxStartMode?: "manual" | "on-demand";
  network?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number | string;
  user?: string;
  readOnlyRootfs?: boolean | string;
  tmpfs?: string | string[];
  timeoutMs?: number | string;
  maxOutputBytes?: number | string;
  maxSnapshotFiles?: number | string;
  maxSnapshotBytes?: number | string;
  sandboxTaskPath?: string;
  commandYieldMs?: number | string;
  maxTaskLogBytes?: number | string;
  taskCancelGraceMs?: number | string;
  allowExec?: boolean | string;
  execMode?: "denylist" | "allowlist";
  allowedCommands?: string | string[];
  denyNetworkCommands?: boolean | string;
  denyDockerInsideContainer?: boolean | string;
  denySecretsRead?: boolean | string;
  auditEnabled?: boolean | string;
  auditPath?: string;
  extensions?: boolean | string;
  enableExtensions?: boolean | string;
  hostMcp?: boolean | string;
  hostMcpEnabled?: boolean | string;
  skillDirs?: string | string[];
  extensionsConfig?: string;
  extensionConfigValue?: Partial<RuntimeConfig["extensions"]>;
  maxSkills?: number | string;
  maxSkillBytes?: number | string;
  extensionDiscoveryTtlMs?: number | string;
  mcpConnectTimeoutMs?: number | string;
  mcpCallTimeoutMs?: number | string;
  extensionMaxResultBytes?: number | string;
  maxToolsPerMcpServer?: number | string;
  maxConcurrentMcpProcesses?: number | string;
  extensionSafeEnvKeys?: string | string[];
  codexHandoff?: boolean | string;
  enableCodexHandoff?: boolean | string;
  codexQueuePath?: string;
  codexMaxPromptBytes?: number | string;
  codexMaxResultBytes?: number | string;
  codexMaxTasksListed?: number | string;
  codexTaskTimeoutMs?: number | string;
  codexWorkerPollIntervalMs?: number | string;
  codexWorkerHeartbeatIntervalMs?: number | string;
  codexWorkerHeartbeatTtlMs?: number | string;
  codexCancellationPollIntervalMs?: number | string;
  codexCancellationGraceMs?: number | string;
  codexFailOnContextDrift?: boolean | string;
  codexCommand?: string;
  codexArgs?: string | string[];
  codexAllowedEnvKeys?: string | string[];
  codexAllowedEnvPrefixes?: string | string[];
  relayBaseUrl?: string;
  relayConnectorId?: string;
  relayAuthMode?: RelayAuthMode;
  relayLabel?: string;
  relayAdminTokenEnv?: string;
  relayAdminToken?: string;
  relayPairingSecretEnv?: string;
  relayLocalMcpUrl?: string;
  relayReconnectMinDelayMs?: number | string;
  relayReconnectMaxDelayMs?: number | string;
  relayHeadTimeoutMs?: number | string;
  relayHeartbeatIntervalMs?: number | string;
  relayHeartbeatTimeoutMs?: number | string;
  trustedRelayBaseUrls?: string[];
  allowInheritedRelayAdminToken?: boolean;
  restartIfRunning?: boolean;
  preserveBaseConfig?: boolean;
  baseConfig?: RuntimeConfig;
};

export type RelayConnectorState = {
  connectorId: string;
  relayBaseUrl: string;
  pairingSecret: string;
  pairingSecretEnv: string;
  adminTokenEnv: string;
  authMode: RelayAuthMode;
  authGeneration?: string;
  createdAt?: string;
  rotatedAt?: string;
};

type RelayStartupPlan = {
  connector: RelayConnectorState;
  commit?: () => Promise<RelayConnectorState>;
};

export type TunnelState = {
  mode: string;
  pid?: number;
  publicBaseUrl?: string;
  publicMcpUrl?: string;
  connectorId?: string;
  relayBaseUrl?: string;
  relayAuthMode?: RelayAuthMode;
  stdout?: string;
  stderr?: string;
};

export type StoppedProcessRecord = {
  kind: "tunnel" | "runtime";
  pid: number;
  stopped: boolean;
  exited: boolean;
  skippedReason?: string;
};

export type BridgeState = {
  startedAt: string;
  stoppedAt?: string;
  stopped?: StoppedProcessRecord[];
  projectRoot: string;
  configPath: string;
  tokenEnv: string;
  token: string;
  localMcpUrl: string;
  publicMcpUrl: string;
  clientPreset?: ClientPreset;
  safetyMode?: SafetyMode;
  codexHandoffEnabled: boolean;
  extensionsEnabled: boolean;
  hostMcpEnabled: boolean;
  codexWorkerCommand?: string;
  runtime: {
    pid: number;
    entry?: string;
    stdout: string;
    stderr: string;
  };
  tunnel: TunnelState;
};

export type BridgeConfigSummary = {
  port: number;
  host: string;
  authMode: RuntimeConfig["server"]["authMode"];
  sessionMode: RuntimeConfig["server"]["sessionMode"];
  toolProfile: RuntimeConfig["server"]["toolProfile"];
  toolResultMode: RuntimeConfig["server"]["toolResultMode"];
  allowedOrigins: string[];
  allowedHosts: string[];
  allowExec: boolean;
  execMode: RuntimeConfig["policy"]["execMode"];
  maxReadBytes: number;
  maxBatchReadBytes: number;
  maxOutputBytes: number;
  codexHandoffEnabled: boolean;
  extensionsEnabled: boolean;
  hostMcpEnabled: boolean;
  relayEnabled: boolean;
  relayAuthMode?: RelayAuthMode;
  relayBaseUrl?: string;
  relayConnectorId?: string;
};

export type BridgeStatusSnapshot = {
  running: boolean;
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

export type AuditLogEntry = {
  timestamp: string;
  tool: string;
  action: string;
  summary?: Record<string, unknown>;
  resultSummary?: Record<string, unknown>;
  durationMs?: number;
  exitCode?: number | null;
  stdoutBytes?: number;
  stderrBytes?: number;
};

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(MODULE_DIR, "..", "..");

function childEnv(options: BridgeStartOptions, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of [DEFAULT_RELAY_ADMIN_TOKEN_ENV, options.relayAdminTokenEnv]) {
    if (name) delete env[name];
  }
  return env;
}

export function resolveStatePaths(options: Pick<BridgeStartOptions, "projectRoot" | "stateDir" | "config">): {
  projectRoot: string;
  stateDir: string;
  statePath: string;
  configPath: string;
  relayStatePath: string;
} {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const stateDir = path.resolve(options.stateDir ?? projectServiceStatePath(projectRoot));
  const statePath = path.join(stateDir, "bridge-state.json");
  const configPath = path.resolve(options.config ?? path.join(stateDir, "runtime.config.json"));
  const relayStatePath = path.join(stateDir, "relay-state.json");
  return { projectRoot, stateDir, statePath, configPath, relayStatePath };
}

export function applyPresetDefaults(options: BridgeStartOptions): BridgeStartOptions {
  const merged: BridgeStartOptions = { ...options };
  const clientPreset = options.clientPreset;
  const safetyMode = options.safetyMode;

  if (clientPreset) {
    const settings = CLIENT_PRESET_SETTINGS[clientPreset];
    merged.toolProfile ??= settings.toolProfile;
    merged.toolResultMode ??= settings.toolResultMode;
    merged.sessionMode ??= settings.sessionMode;
    merged.maxReadBytes ??= settings.maxReadBytes;
    merged.maxBatchReadBytes ??= settings.maxBatchReadBytes;
    merged.maxOutputBytes ??= settings.maxOutputBytes;
  }
  if (clientPreset === "gemini-superassistant" || clientPreset === "local-cli") {
    merged.tunnel ??= "none";
  } else if (clientPreset === "gemini-devmode" && merged.tunnel === "worker-relay") {
    merged.relayAuthMode ??= "oauth";
  }

  if (safetyMode === "read-only-strict") {
    merged.allowExec ??= false;
    merged.codexHandoff ??= false;
  } else if (safetyMode === "read-only-sandbox") {
    merged.allowExec ??= true;
    merged.codexHandoff ??= false;
  } else if (safetyMode === "sandbox-plus-handoff") {
    merged.allowExec ??= true;
    merged.codexHandoff ??= true;
  }

  return merged;
}

export function buildRuntimeConfig(
  projectRoot: string,
  port: number,
  tokenEnv: string,
  rawOptions: BridgeStartOptions & { extensionConfig?: Partial<RuntimeConfig["extensions"]> },
  relayConnector?: RelayConnectorState
): RuntimeConfig {
  const base = rawOptions.baseConfig;
  const options = base ? rawOptions : applyPresetDefaults(rawOptions);
  if (options.mountMode && options.mountMode !== "ro") {
    throw new Error("--mount-mode rw is no longer supported; the sandbox always uses a filtered ephemeral workspace copy");
  }
  const host = options.host ?? base?.server.host ?? "127.0.0.1";
  const extensionDefaults = {
    enabled: options.extensions !== undefined || options.enableExtensions !== undefined
      ? parseBool(options.extensions, false) || parseBool(options.enableExtensions, false)
      : (base?.extensions.enabled ?? false),
    hostMcpEnabled: options.hostMcp !== undefined || options.hostMcpEnabled !== undefined
      ? parseBool(options.hostMcp, false) || parseBool(options.hostMcpEnabled, false)
      : (base?.extensions.hostMcpEnabled ?? false),
    skillDirs: splitList(options.skillDirs) ?? base?.extensions.skillDirs ?? [],
    maxSkills: Number(options.maxSkills ?? base?.extensions.maxSkills ?? 100),
    maxSkillBytes: Number(options.maxSkillBytes ?? base?.extensions.maxSkillBytes ?? 131072),
    discoveryTtlMs: Number(options.extensionDiscoveryTtlMs ?? base?.extensions.discoveryTtlMs ?? 300000),
    connectTimeoutMs: Number(options.mcpConnectTimeoutMs ?? base?.extensions.connectTimeoutMs ?? 10000),
    callTimeoutMs: Number(options.mcpCallTimeoutMs ?? base?.extensions.callTimeoutMs ?? 60000),
    maxResultBytes: Number(options.extensionMaxResultBytes ?? base?.extensions.maxResultBytes ?? 262144),
    maxToolsPerServer: Number(options.maxToolsPerMcpServer ?? base?.extensions.maxToolsPerServer ?? 100),
    maxConcurrentMcpProcesses: Number(options.maxConcurrentMcpProcesses ?? base?.extensions.maxConcurrentMcpProcesses ?? 4),
    safeEnvKeys: splitList(options.extensionSafeEnvKeys) ?? base?.extensions.safeEnvKeys ?? [
      "PATH", "HOME", "USER", "USERNAME", "LANG", "LC_ALL", "TERM", "TMPDIR", "TEMP", "TMP"
    ],
    mcpServers: base?.extensions.mcpServers ?? []
  };

  const relayAuthMode: RelayAuthMode = relayConnector?.authMode ?? "bearer";
  const useRelayJwt = Boolean(relayConnector && relayAuthMode === "oauth");
  const normalizedRelayBase = relayConnector?.relayBaseUrl.replace(/\/+$/, "");
  const encodedConnectorId = relayConnector ? encodeURIComponent(relayConnector.connectorId) : "";
  const relayJwtConfig =
    useRelayJwt && normalizedRelayBase && relayConnector
      ? {
          jwksUrl: `${normalizedRelayBase}/.well-known/jwks.json`,
          expectedIssuer: `${normalizedRelayBase}/oauth/c/${encodedConnectorId}`,
          expectedAudience: `${normalizedRelayBase}/mcp/${encodedConnectorId}`,
          expectedConnectorId: relayConnector.connectorId,
          ...(relayConnector.authGeneration ? { expectedAuthGeneration: relayConnector.authGeneration } : {}),
          requiredScope: "mcp",
          jwksCacheTtlMs: 300_000,
          clockSkewSec: 30,
          resourceMetadataUrl: `${normalizedRelayBase}/.well-known/oauth-protected-resource/mcp/${encodedConnectorId}`
        }
      : undefined;

  const candidate = {
    safetyMode: options.safetyMode ?? base?.safetyMode,
    server: {
      host,
      port,
      transport: "streamable-http" as const,
      authMode: (useRelayJwt ? "relay-jwt" : "static-bearer") as "static-bearer" | "relay-jwt",
      authTokenEnv: tokenEnv,
      ...(relayJwtConfig ? { relayJwt: relayJwtConfig } : {}),
      allowedOrigins: splitList(options.allowedOrigins) ?? base?.server.allowedOrigins ?? [
        "https://chatgpt.com",
        "https://chat.openai.com",
        "https://gemini.google.com"
      ],
      allowedHosts: splitList(options.allowedHosts) ?? mergeAllowedHosts(base?.server.allowedHosts, options, host),
      sessionMode: options.sessionMode ?? base?.server.sessionMode ?? "auto",
      toolProfile: options.toolProfile ?? base?.server.toolProfile ?? "full",
      toolResultMode: options.toolResultMode ?? base?.server.toolResultMode ?? "text-and-structured",
      maxSessions: Number(options.maxSessions ?? base?.server.maxSessions ?? 100),
      sessionTtlMs: Number(options.sessionTtlMs ?? base?.server.sessionTtlMs ?? 1800000)
    },
    workspace: {
      root: projectRoot,
      containerPath: options.containerPath ?? base?.workspace.containerPath ?? "/workspace",
      defaultMountMode: "ro" as const,
      maxReadBytes: Number(options.maxReadBytes ?? base?.workspace.maxReadBytes ?? 1048576),
      maxHashBytes: Number(options.maxHashBytes ?? base?.workspace.maxHashBytes ?? 16777216),
      maxBatchReadBytes: Number(options.maxBatchReadBytes ?? base?.workspace.maxBatchReadBytes ?? 4194304),
      maxBatchReadItems: Number(options.maxBatchReadItems ?? base?.workspace.maxBatchReadItems ?? 20),
      maxDirectoryEntries: Number(options.maxDirectoryEntries ?? base?.workspace.maxDirectoryEntries ?? 1000)
    },
    sandbox: {
      containerName: options.containerName ?? base?.sandbox.containerName ?? defaultSandboxContainerName(projectRoot),
      image: options.image ?? base?.sandbox.image ?? "secure-mcp-sandbox:latest",
      startMode: options.sandboxStartMode ?? base?.sandbox.startMode ?? "on-demand",
      network: options.network ?? base?.sandbox.network ?? "none",
      memory: options.memory ?? base?.sandbox.memory ?? "2g",
      cpus: options.cpus ?? base?.sandbox.cpus ?? "2",
      pidsLimit: Number(options.pidsLimit ?? base?.sandbox.pidsLimit ?? 256),
      user: options.user ?? base?.sandbox.user ?? "1000:1000",
      readOnlyRootfs: parseBool(options.readOnlyRootfs, base?.sandbox.readOnlyRootfs ?? true),
      tmpfs: splitList(options.tmpfs) ?? base?.sandbox.tmpfs ?? ["/tmp:rw,nosuid,nodev,size=512m"],
      timeoutMs: Number(options.timeoutMs ?? base?.sandbox.timeoutMs ?? 30000),
      maxOutputBytes: Number(options.maxOutputBytes ?? base?.sandbox.maxOutputBytes ?? 200000),
      maxSnapshotFiles: options.maxSnapshotFiles === undefined ? base?.sandbox.maxSnapshotFiles : Number(options.maxSnapshotFiles),
      maxSnapshotBytes: options.maxSnapshotBytes === undefined ? base?.sandbox.maxSnapshotBytes : Number(options.maxSnapshotBytes),
      taskPath: options.sandboxTaskPath ?? base?.sandbox.taskPath ?? ".secure-mcp/sandbox-tasks",
      commandYieldMs: Number(options.commandYieldMs ?? base?.sandbox.commandYieldMs ?? 8000),
      maxTaskLogBytes: Number(options.maxTaskLogBytes ?? base?.sandbox.maxTaskLogBytes ?? 1048576),
      taskCancelGraceMs: Number(options.taskCancelGraceMs ?? base?.sandbox.taskCancelGraceMs ?? 2000)
    },
    policy: {
      allowExec: parseBool(options.allowExec, base?.policy.allowExec ?? true),
      execMode: options.execMode ?? base?.policy.execMode ?? "denylist",
      allowedCommands: splitList(options.allowedCommands) ?? base?.policy.allowedCommands,
      denyNetworkCommands: parseBool(options.denyNetworkCommands, base?.policy.denyNetworkCommands ?? true),
      denyDockerInsideContainer: parseBool(options.denyDockerInsideContainer, base?.policy.denyDockerInsideContainer ?? true),
      denySecretsRead: parseBool(options.denySecretsRead, base?.policy.denySecretsRead ?? true)
    },
    audit: {
      enabled: parseBool(options.auditEnabled, base?.audit.enabled ?? true),
      path: options.auditPath ?? base?.audit.path
    },
    extensions: {
      ...extensionDefaults,
      ...(rawOptions.extensionConfig ?? {})
    },
    codexHandoff: {
      enabled: options.codexHandoff !== undefined || options.enableCodexHandoff !== undefined
        ? parseBool(options.codexHandoff, false) || parseBool(options.enableCodexHandoff, false)
        : (base?.codexHandoff.enabled ?? false),
      queuePath: options.codexQueuePath ?? base?.codexHandoff.queuePath,
      maxPromptBytes: Number(options.codexMaxPromptBytes ?? base?.codexHandoff.maxPromptBytes ?? 24000),
      maxResultBytes: Number(options.codexMaxResultBytes ?? base?.codexHandoff.maxResultBytes ?? 200000),
      maxTasksListed: Number(options.codexMaxTasksListed ?? base?.codexHandoff.maxTasksListed ?? 50),
      taskTimeoutMs: Number(options.codexTaskTimeoutMs ?? base?.codexHandoff.taskTimeoutMs ?? 1800000),
      workerPollIntervalMs: Number(options.codexWorkerPollIntervalMs ?? base?.codexHandoff.workerPollIntervalMs ?? 5000),
      workerHeartbeatIntervalMs: Number(options.codexWorkerHeartbeatIntervalMs ?? base?.codexHandoff.workerHeartbeatIntervalMs ?? 5000),
      workerHeartbeatTtlMs: Number(options.codexWorkerHeartbeatTtlMs ?? base?.codexHandoff.workerHeartbeatTtlMs ?? 15000),
      cancellationPollIntervalMs: Number(options.codexCancellationPollIntervalMs ?? base?.codexHandoff.cancellationPollIntervalMs ?? 1000),
      cancellationGraceMs: Number(options.codexCancellationGraceMs ?? base?.codexHandoff.cancellationGraceMs ?? 2000),
      failOnContextDrift: parseBool(options.codexFailOnContextDrift, base?.codexHandoff.failOnContextDrift ?? true),
      codexCommand: options.codexCommand ?? base?.codexHandoff.codexCommand ?? "codex",
      codexArgs: splitList(options.codexArgs) ?? base?.codexHandoff.codexArgs ?? [
        "exec",
        "--sandbox",
        "workspace-write",
        "--ask-for-approval",
        "never",
        "--json",
        "-"
      ],
      allowedEnvKeys: splitList(options.codexAllowedEnvKeys) ?? base?.codexHandoff.allowedEnvKeys ?? [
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
        "CODEX_HOME"
      ],
      allowedEnvPrefixes: splitList(options.codexAllowedEnvPrefixes) ?? base?.codexHandoff.allowedEnvPrefixes ?? ["CODEX_"]
    },
    relay: {
      enabled: Boolean(relayConnector),
      authMode: relayAuthMode,
      connectorId: relayConnector?.connectorId,
      relayBaseUrl: relayConnector?.relayBaseUrl,
      pairingSecretEnv: relayConnector?.pairingSecretEnv ?? options.relayPairingSecretEnv ?? base?.relay.pairingSecretEnv ?? DEFAULT_RELAY_PAIRING_SECRET_ENV,
      localAuthHeaderEnv: tokenEnv,
      localMcpUrl: options.relayLocalMcpUrl ?? base?.relay.localMcpUrl,
      reconnectMinDelayMs: Number(options.relayReconnectMinDelayMs ?? base?.relay.reconnectMinDelayMs ?? 1000),
      reconnectMaxDelayMs: Number(options.relayReconnectMaxDelayMs ?? base?.relay.reconnectMaxDelayMs ?? 30000),
      headTimeoutMs: Number(options.relayHeadTimeoutMs ?? base?.relay.headTimeoutMs ?? 60000),
      heartbeatIntervalMs: Number(options.relayHeartbeatIntervalMs ?? base?.relay.heartbeatIntervalMs ?? 25000),
      heartbeatTimeoutMs: Number(options.relayHeartbeatTimeoutMs ?? base?.relay.heartbeatTimeoutMs ?? 75000)
    }
  };

  return ConfigSchema.parse(candidate);
}

async function resolveLockKey(stateDir: string): Promise<string> {
  try {
    return await fs.realpath(stateDir);
  } catch {
    try {
      const parentReal = await fs.realpath(path.dirname(stateDir));
      return path.join(parentReal, path.basename(stateDir));
    } catch {
      return path.resolve(stateDir);
    }
  }
}

async function resolveCrossProcessLockDir(): Promise<string> {
  const explicit = process.env.MCP_REPOBRIDGE_LOCK_DIR?.trim();
  const candidates = explicit
    ? [explicit]
    : process.env.VITEST
      ? [path.join(os.tmpdir(), "mcp-repobridge-vitest-locks")]
      : [
          path.join(os.homedir(), ".mcp-repobridge", "locks"),
          path.join(os.tmpdir(), "mcp-repobridge-locks")
        ];

  let lastError: unknown;
  for (const dir of candidates) {
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await fs.chmod(dir, 0o700).catch(() => undefined);
      }
      return dir;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to initialize cross-process lock directory.");
}

async function acquireCrossProcessLock(lockKey: string, timeoutMs = 15000): Promise<() => Promise<void>> {
  const lockDir = await resolveCrossProcessLockDir();
  const hash = createHash("sha256").update(lockKey).digest("hex").slice(0, 24);
  const lockFile = path.join(lockDir, `${hash}.lock`);
  const nonce = randomBytes(8).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, nonce, createdAt: Date.now(), lockKey });
  const deadline = Date.now() + timeoutMs;
  const noFollowFlag = fsSync.constants.O_NOFOLLOW ?? 0;

  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(
        lockFile,
        fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | noFollowFlag,
        0o600
      );
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      return async () => {
        try {
          const current = await fs.readFile(lockFile, "utf8");
          if (current.includes(`"nonce":"${nonce}"`)) {
            await fs.unlink(lockFile).catch(() => undefined);
          }
        } catch {
          // Already removed.
        }
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") {
        throw error;
      }
      // Check if existing lock belongs to a dead or stale process before retrying.
      let shouldReclaim = false;
      try {
        const raw = await fs.readFile(lockFile, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
        const holderPid = typeof parsed.pid === "number" ? parsed.pid : undefined;
        const createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : 0;
        const ageMs = Date.now() - createdAt;
        if ((holderPid && !isProcessRunning(holderPid)) || ageMs > 60_000) {
          shouldReclaim = true;
        }
      } catch {
        const stat = await fs.lstat(lockFile).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > 5_000) {
          shouldReclaim = true;
        }
      }
      if (shouldReclaim) {
        await fs.unlink(lockFile).catch(() => undefined);
        continue;
      }
      await sleep(50);
    }
  }
  throw new Error(`Timed out waiting for project lifecycle lock (${lockKey}).`);
}

async function withProjectLock<T>(stateDir: string, task: () => Promise<T>): Promise<T> {
  const lockKey = await resolveLockKey(stateDir);
  const previous = projectLifecycleLocks.get(lockKey) ?? Promise.resolve();
  let releaseCurrent: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current, () => current);
  projectLifecycleLocks.set(lockKey, chained);

  await previous.catch(() => undefined);
  let releaseFileLock: (() => Promise<void>) | undefined;
  try {
    releaseFileLock = await acquireCrossProcessLock(lockKey);
    return await task();
  } finally {
    if (releaseFileLock) {
      await releaseFileLock().catch(() => undefined);
    }
    releaseCurrent();
    if (projectLifecycleLocks.get(lockKey) === chained) {
      projectLifecycleLocks.delete(lockKey);
    }
  }
}

function isPathInside(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export async function ensureSafeStateDir(projectRoot: string, stateDir: string): Promise<string> {
  const externalDir = await resolveExternalStatePath(projectRoot, stateDir);
  await ensureSafeDirectory(externalDir, { privateOwner: true });
  await assertPrivateStateDirectory(externalDir);
  return externalDir;
}

async function resolveExternalStatePath(projectRoot: string, target: string): Promise<string> {
  const realRoot = await fs.realpath(projectRoot);
  if (!(await fs.stat(realRoot)).isDirectory()) throw new Error(`Invalid project directory: ${projectRoot}`);
  const resolved = path.resolve(target);
  // macOS exposes /var and /tmp through system-managed aliases.
  const canonical = process.platform === "darwin" && /^\/(tmp|var)(\/|$)/.test(resolved)
    ? `/private${resolved}`
    : resolved;
  if (isPathInside(path.resolve(projectRoot), resolved) || isPathInside(realRoot, canonical)) {
    throw new Error("Bridge state and generated runtime configuration must be outside the project workspace.");
  }
  return canonical;
}

async function assertPrivateStateDirectory(dir: string): Promise<void> {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) {
    throw new Error(`Refusing to use an unsafe Bridge state directory: ${dir}`);
  }
  // Existing operator directories may be readable to others; prevent writes
  // through any symlinked ancestor even when the leaf itself is private.
  if (await fs.realpath(dir) !== dir) throw new Error(`Refusing to use a symlinked Bridge state directory: ${dir}`);
}

export async function writePrivateFileAtomic(
  realStateDir: string,
  fileName: string,
  content: string
): Promise<string> {
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error(`Invalid state filename: ${fileName}`);
  }
  const targetPath = path.join(realStateDir, fileName);
  const targetStat = await fs.lstat(targetPath).catch(() => undefined);
  if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
    throw new Error(`Refusing to overwrite symlink or non-regular file: ${targetPath}`);
  }
  const tempPath = path.join(realStateDir, `.${fileName}.${randomBytes(8).toString("hex")}.tmp`);
  const handle = await fs.open(
    tempPath,
    fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL,
    0o600
  );
  try {
    await handle.writeFile(content, "utf8");
    if (process.platform !== "win32") {
      await handle.chmod(0o600).catch(() => undefined);
    }
    await handle.close();
    const preRenameStat = await fs.lstat(targetPath).catch(() => undefined);
    if (preRenameStat && (preRenameStat.isSymbolicLink() || !preRenameStat.isFile())) {
      throw new Error(`Refusing to overwrite symlink or non-regular file: ${targetPath}`);
    }
    await fs.rename(tempPath, targetPath);
    return targetPath;
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function resolveExistingSafeStateDir(projectRoot: string, stateDir: string): Promise<string | undefined> {
  try {
    const externalDir = await resolveExternalStatePath(projectRoot, stateDir);
    await assertPrivateStateDirectory(externalDir);
    return externalDir;
  } catch {
    return undefined;
  }
}

export async function readRuntimeConfigIfExists(
  projectRootInput: string,
  stateDirInput?: string
): Promise<RuntimeConfig | undefined> {
  const { projectRoot, stateDir } = resolveStatePaths({ projectRoot: projectRootInput, stateDir: stateDirInput });
  const safeStateDir = await resolveExistingSafeStateDir(projectRoot, stateDir);
  if (!safeStateDir) return undefined;
  const state = await readBridgeStateIfExists(path.join(safeStateDir, "bridge-state.json"));
  return (await readManagedConfig(projectRoot, safeStateDir, state))?.config;
}

async function readBridgeStateIfExists(statePath: string): Promise<BridgeState | undefined> {
  const raw = await readRegularJsonIfExists(statePath);
  if (!raw) return undefined;
  const parsed = BridgeStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

async function readRelayStateIfExists(relayStatePath: string): Promise<RelayConnectorState | undefined> {
  const raw = await readRegularJsonIfExists(relayStatePath);
  if (!raw) return undefined;
  const parsed = RelayConnectorStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

async function managedConfigPath(projectRoot: string, stateDir: string, explicit?: string): Promise<string> {
  return resolveExternalStatePath(projectRoot, explicit ?? path.join(stateDir, "runtime.config.json"));
}

async function readManagedConfig(
  projectRoot: string,
  stateDir: string,
  state: BridgeState | undefined,
  explicit?: string
): Promise<{ configPath: string; config: RuntimeConfig } | undefined> {
  if (!state) return;
  try {
    const configPath = await managedConfigPath(projectRoot, stateDir, state.configPath);
    if (explicit && configPath !== await managedConfigPath(projectRoot, stateDir, explicit)) return;
    await assertPrivateStateDirectory(path.dirname(configPath));
    const config = await readParsedConfigIfExists(configPath);
    const realRoot = await fs.realpath(projectRoot);
    if (!config || await fs.realpath(config.workspace.root) !== realRoot ||
      await fs.realpath(state.projectRoot) !== realRoot) return;
    return { configPath, config };
  } catch {
    return undefined;
  }
}

type ProcessOwnership = {
  projectRoot: string;
  stateDir: string;
  explicitConfigPath?: string;
};

async function assertNotSymlinkOrNonRegularIfExists(filePath: string): Promise<void> {
  const stat = await fs.lstat(filePath).catch(() => undefined);
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error(`Refusing to use symlinked or non-regular log file: ${filePath}`);
  }
}

async function assertPortAvailable(host: string, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(`Port ${port} on ${host} is already in use.`));
      } else {
        reject(new Error(`Cannot bind ${host}:${port}: ${err.message}`));
      }
    });
    probe.listen(port, host, () => {
      probe.close(() => resolve());
    });
  });
}

async function preflightStartOptions(
  rawOptions: BridgeStartOptions,
  realStateDir: string,
  currentRunningPort?: number
): Promise<RelayStartupPlan | undefined> {
  const options = rawOptions.baseConfig ? rawOptions : applyPresetDefaults(rawOptions);
  const { projectRoot } = resolveStatePaths(options);

  const port = Number(options.port ?? DEFAULT_MCP_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(options.port)}`);
  }

  const tunnelMode = (options.tunnel ?? "none") as TunnelMode;
  if (!["none", "local", "external", "cloudflare", "worker-relay"].includes(tunnelMode)) {
    throw new Error(`Unsupported tunnel mode: ${tunnelMode}`);
  }
  if (tunnelMode === "external" && !options.publicBaseUrl) {
    throw new Error("--public-base-url is required with --tunnel external");
  }
  if (tunnelMode === "cloudflare" && !commandExists("cloudflared")) {
    throw new Error("cloudflared not found in PATH. Install it or use --tunnel external.");
  }

  const runtimeEntry = path.resolve(options.runtime ?? path.join(REPO_ROOT, "dist", "index.js"));
  if (!fsSync.existsSync(runtimeEntry)) {
    throw new Error(`Runtime entry not found: ${runtimeEntry}. Run npm run build first.`);
  }
  if (tunnelMode === "worker-relay") {
    const runnerEntry = path.resolve(REPO_ROOT, "dist", "cli", "relayRunner.js");
    if (!fsSync.existsSync(runnerEntry)) {
      throw new Error(`Relay runner entry not found: ${runnerEntry}. Run npm run build first.`);
    }
  }

  await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "runtime.out.log"));
  await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "runtime.err.log"));
  if (tunnelMode === "cloudflare") {
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "cloudflared.out.log"));
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "cloudflared.err.log"));
  } else if (tunnelMode === "worker-relay") {
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "relay-runner.out.log"));
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "relay-runner.err.log"));
  }

  const host = options.host ?? options.baseConfig?.server.host ?? "127.0.0.1";
  if (port > 0 && port !== currentRunningPort) {
    await assertPortAvailable(host, port);
  }

  const extensionConfig = options.extensionsConfig
    ? await loadExtensionConfig(path.resolve(options.extensionsConfig))
    : options.extensionConfigValue;
  const configPath = await managedConfigPath(projectRoot, realStateDir, options.config);
  await ensureSafeStateDir(projectRoot, path.dirname(configPath));
  await assertNotSymlinkOrNonRegularIfExists(configPath);
  const tokenEnv = options.tokenEnv ?? DEFAULT_TOKEN_ENV;

  // Validate full runtime config schema BEFORE mutating remote Worker Relay state
  // (e.g., provisioning connectors, switching authMode, or revoking grants).
  let dryRunRelayConnector: RelayConnectorState | undefined;
  if (tunnelMode === "worker-relay") {
    if (!options.relayBaseUrl) {
      throw new Error("--relay-base-url is required with --tunnel worker-relay");
    }
    const target = normalizeRelayBaseUrl(options.relayBaseUrl);
    const existingRelay = await readRelayStateIfExists(path.join(realStateDir, "relay-state.json"));
    const desiredAuthMode: RelayAuthMode =
      options.relayAuthMode ?? (options.clientPreset === "gemini-devmode" ? "oauth" : existingRelay?.authMode ?? "bearer");
    dryRunRelayConnector = {
      connectorId: options.relayConnectorId ?? existingRelay?.connectorId ?? "preflight-placeholder",
      relayBaseUrl: target.normalizedUrl,
      pairingSecret: existingRelay?.pairingSecret ?? "preflight-placeholder",
      pairingSecretEnv: options.relayPairingSecretEnv ?? existingRelay?.pairingSecretEnv ?? DEFAULT_RELAY_PAIRING_SECRET_ENV,
      adminTokenEnv: options.relayAdminTokenEnv ?? existingRelay?.adminTokenEnv ?? DEFAULT_RELAY_ADMIN_TOKEN_ENV,
      authMode: desiredAuthMode,
      authGeneration: existingRelay?.authGeneration ?? "preflight-gen"
    };
  }
  buildRuntimeConfig(projectRoot, port, tokenEnv, { ...options, extensionConfig }, dryRunRelayConnector);

  if (tunnelMode === "worker-relay") {
    const relayPlan = await prepareRelayConnector(options, realStateDir);
    buildRuntimeConfig(projectRoot, port, tokenEnv, { ...options, extensionConfig }, relayPlan.connector);
    return relayPlan;
  }
}

export async function startBridge(rawOptions: BridgeStartOptions): Promise<BridgeState> {
  const { stateDir } = resolveStatePaths(rawOptions);
  return withProjectLock(stateDir, () => startBridgeUnlocked(rawOptions));
}

export async function restartBridge(rawOptions: BridgeStartOptions): Promise<BridgeState> {
  const { projectRoot, stateDir } = resolveStatePaths(rawOptions);
  return withProjectLock(stateDir, async () => {
    const safeExistingDir = await resolveExistingSafeStateDir(projectRoot, stateDir);
    const explicitConfigPath = rawOptions.config ? path.resolve(rawOptions.config) : undefined;
    const existingState = safeExistingDir
      ? await readBridgeStateIfExists(path.join(safeExistingDir, "bridge-state.json"))
      : undefined;
    const existingConfig = safeExistingDir
      ? (await readManagedConfig(projectRoot, safeExistingDir, existingState, explicitConfigPath))?.config
      : undefined;
    const ownership: ProcessOwnership | undefined = safeExistingDir
      ? { projectRoot, stateDir: safeExistingDir, explicitConfigPath }
      : undefined;
    const isRunning = existingState && ownership
      ? await isManagedRuntimeRunning(existingState, ownership)
      : false;

    if (isRunning && !rawOptions.restartIfRunning) {
      throw new Error(`secure-mcp-runtime already running with pid ${existingState!.runtime.pid}`);
    }
    if (isRunning && !existingConfig) {
      throw new Error(
        "Cannot safely restart running bridge because its existing runtime.config.json is missing or invalid. Stop the bridge first."
      );
    }

    // Only preserve existing runtime.config.json when an operator-launched bridge
    // is already verified running for this project — never inherit untrusted
    // repo-supplied config (e.g., hostMcpEnabled/mcpServers) on first launch.
    const baseConfig = rawOptions.baseConfig ?? (rawOptions.preserveBaseConfig && isRunning ? existingConfig : undefined);
    const presetChanged = rawOptions.clientPreset !== undefined && rawOptions.clientPreset !== existingState?.clientPreset;
    const mergedOptions: BridgeStartOptions = baseConfig
      ? {
        ...(presetChanged ? applyPresetDefaults(rawOptions) : rawOptions),
        baseConfig,
        config: rawOptions.config ?? existingState?.configPath,
        clientPreset: rawOptions.clientPreset ?? existingState?.clientPreset,
        safetyMode: rawOptions.safetyMode ?? existingState?.safetyMode ?? baseConfig.safetyMode
      }
      : rawOptions;

    const realStateDir = await ensureSafeStateDir(projectRoot, stateDir);

    // Validate replacement prerequisites & target port BEFORE stopping the running bridge.
    const previousRelay = isRunning && existingState?.tunnel.mode === "worker-relay"
      ? await readRelayStateIfExists(path.join(realStateDir, "relay-state.json"))
      : undefined;
    const relayPlan = await preflightStartOptions(
      mergedOptions,
      realStateDir,
      isRunning ? existingConfig?.server.port : undefined
    );

    const previous = isRunning && existingState && ownership ? { state: existingState, ownership } : undefined;
    if (previous) {
      await stopRequiredProcess(previous.state.runtime.pid, "previous Bridge runtime");
    }
    let remoteCommitted = false;
    let previousTunnelStopped = false;
    try {
      return await startBridgeUnlocked(mergedOptions, {
        relayPlan,
        onRelayCommit: () => { remoteCommitted = true; },
        beforeStartingTunnel: async () => {
          if (previous && await isManagedTunnelRunning(previous.state, previous.ownership)) {
            await stopRequiredProcess(previous.state.tunnel.pid!, "previous Bridge tunnel");
            previousTunnelStopped = true;
          }
        }
      });
    } catch (startError) {
      if (previous && existingState && existingConfig && !remoteCommitted) {
        try {
          const reuseTunnel = !previousTunnelStopped &&
            await isManagedTunnelRunning(previous.state, previous.ownership) ? existingState.tunnel : undefined;
          await startBridgeUnlocked({
            baseConfig: existingConfig,
            projectRoot,
            stateDir: rawOptions.stateDir,
            config: existingState.configPath,
            port: existingConfig.server.port,
            host: existingConfig.server.host,
            token: existingState.token,
            tokenEnv: existingState.tokenEnv,
            tunnel: existingState.tunnel.mode as TunnelMode,
            publicBaseUrl: existingState.tunnel.publicBaseUrl,
            relayBaseUrl: existingState.tunnel.relayBaseUrl,
            relayConnectorId: existingState.tunnel.connectorId,
            relayAuthMode: existingState.tunnel.relayAuthMode ?? existingConfig.relay.authMode,
            relayAdminToken: rawOptions.relayAdminToken,
            relayAdminTokenEnv: rawOptions.relayAdminTokenEnv,
            trustedRelayBaseUrls: rawOptions.trustedRelayBaseUrls,
            allowInheritedRelayAdminToken: rawOptions.allowInheritedRelayAdminToken,
            clientPreset: existingState.clientPreset,
            safetyMode: existingState.safetyMode,
            runtime: existingState.runtime.entry
          }, {
            ...(previousRelay ? { relayPlan: { connector: previousRelay } } : {}),
            reuseTunnel
          });
        } catch (rollbackError) {
          const primaryMessage = startError instanceof Error ? startError.message : String(startError);
          const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(`${primaryMessage} (Rollback to previous bridge also failed: ${rollbackMessage})`);
        }
      }
      throw startError;
    }
  });
}

async function stopRequiredProcess(pid: number, description: string): Promise<void> {
  if (!isProcessRunning(pid)) return;
  if (!stopProcess(pid) || !await waitForExit(pid, 3000)) {
    throw new Error(`Could not stop ${description} (PID ${pid}).`);
  }
}

async function startBridgeUnlocked(
  rawOptions: BridgeStartOptions,
  startup: {
    relayPlan?: RelayStartupPlan;
    onRelayCommit?: () => void;
    beforeStartingTunnel?: () => Promise<void>;
    reuseTunnel?: TunnelState;
  } = {}
): Promise<BridgeState> {
  const options = rawOptions.baseConfig ? rawOptions : applyPresetDefaults(rawOptions);
  const { projectRoot, stateDir } = resolveStatePaths(options);

  const realStateDir = await ensureSafeStateDir(projectRoot, stateDir);
  const statePath = path.join(realStateDir, "bridge-state.json");
  const configPath = await managedConfigPath(projectRoot, realStateDir, options.config);
  const configDir = await ensureSafeStateDir(projectRoot, path.dirname(configPath));

  const existing = await readBridgeStateIfExists(statePath);
  const ownership: ProcessOwnership = { projectRoot, stateDir: realStateDir, explicitConfigPath: options.config };
  if (existing && (await isManagedRuntimeRunning(existing, ownership))) {
    throw new Error(`secure-mcp-runtime already running with pid ${existing.runtime.pid}`);
  }

  const port = Number(options.port ?? DEFAULT_MCP_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(options.port)}`);
  }

  const tokenEnv = options.tokenEnv ?? DEFAULT_TOKEN_ENV;
  const token = options.token ?? randomBytes(32).toString("base64url");
  const tunnelMode = (options.tunnel ?? "none") as TunnelMode;
  if (tunnelMode === "cloudflare" && !commandExists("cloudflared")) {
    throw new Error("cloudflared not found in PATH. Install it or use --tunnel external.");
  }
  const runtimeEntry = path.resolve(options.runtime ?? path.join(REPO_ROOT, "dist", "index.js"));
  if (!fsSync.existsSync(runtimeEntry)) {
    throw new Error(`Runtime entry not found: ${runtimeEntry}. Run npm run build first.`);
  }

  const relayPlan = tunnelMode === "worker-relay"
    ? startup.relayPlan ?? await preflightStartOptions(options, realStateDir)
    : undefined;
  let relayConnector = relayPlan?.connector;

  const extensionConfig = options.extensionsConfig
    ? await loadExtensionConfig(path.resolve(options.extensionsConfig))
    : options.extensionConfigValue;
  const config = buildRuntimeConfig(projectRoot, port, tokenEnv, { ...options, extensionConfig }, relayConnector);
  const serializedConfig = JSON.stringify(config, null, 2);
  await writePrivateFileAtomic(configDir, path.basename(configPath), serializedConfig);

  const outPath = path.join(realStateDir, "runtime.out.log");
  const errPath = path.join(realStateDir, "runtime.err.log");
  const runtime = spawnDetachedWithLogs(
    process.execPath,
    [runtimeEntry, `--config=${configPath}`],
    {
      cwd: projectRoot,
      env: childEnv(options, { [tokenEnv]: token })
    },
    outPath,
    errPath,
    true
  );

  let tunnel: TunnelState;
  let localMcpUrl: string;
  try {
    const listening = new URL(await waitForRuntimeReady(runtime));
    if (!runtime.pid || !isProcessRunning(runtime.pid)) throw new Error("Bridge runtime exited during startup.");
    if (port !== 0 && Number(listening.port) !== port) throw new Error("Bridge runtime bound an unexpected port.");
    localMcpUrl = `http://127.0.0.1:${listening.port}/mcp`;
    if (port === 0) {
      config.server.port = Number(listening.port);
      await writePrivateFileAtomic(configDir, path.basename(configPath), JSON.stringify(config, null, 2));
    }
    if (relayPlan?.commit) {
      relayConnector = await relayPlan.commit();
      startup.onRelayCommit?.();
      await writePrivateFileAtomic(realStateDir, "relay-state.json", JSON.stringify(relayConnector, null, 2));
    }
    await startup.beforeStartingTunnel?.();
    tunnel = startup.reuseTunnel ?? await startTunnel(options, localMcpUrl, realStateDir, {
      projectRoot,
      configPath,
      relayConnector,
      tokenEnv,
      token
    });
  } catch (error) {
    if (runtime.pid && isProcessRunning(runtime.pid)) {
      stopProcess(runtime.pid);
      await waitForExit(runtime.pid, 3000);
    }
    const tail = await tailTextIfExists(errPath, 20);
    throw new Error(`${error instanceof Error ? error.message : String(error)}${tail ? `\n${tail}` : ""}`, { cause: error });
  }

  runtime.unref();
  const publicMcpUrl = tunnel.publicMcpUrl
    ?? (tunnel.publicBaseUrl ? `${tunnel.publicBaseUrl.replace(/\/+$/, "")}/mcp` : localMcpUrl);
  const state: BridgeState = {
    startedAt: new Date().toISOString(),
    projectRoot,
    configPath,
    tokenEnv,
    token,
    localMcpUrl,
    publicMcpUrl,
    clientPreset: options.clientPreset,
    safetyMode: options.safetyMode,
    codexHandoffEnabled: config.codexHandoff.enabled,
    extensionsEnabled: config.extensions.enabled,
    hostMcpEnabled: config.extensions.hostMcpEnabled,
    codexWorkerCommand: config.codexHandoff.enabled
      ? `npm run --silent codex-worker -- --config ${configPath}`
      : undefined,
    runtime: {
      pid: runtime.pid,
      entry: runtimeEntry,
      stdout: outPath,
      stderr: errPath
    },
    tunnel
  };
  await writePrivateFileAtomic(realStateDir, "bridge-state.json", JSON.stringify(state, null, 2));
  return state;
}

async function waitForRuntimeReady(runtime: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("Timed out waiting for Bridge runtime health readiness.")), 5000);
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null) => finish(new Error(`Bridge runtime exited during startup (code ${code}).`));
    const onMessage = (message: unknown) => {
      const ready = message as { type?: unknown; url?: unknown } | null;
      if (ready?.type === "mcp-runtime-ready" && typeof ready.url === "string") finish(undefined, ready.url);
    };
    function finish(error?: Error, url?: string): void {
      clearTimeout(timeout);
      runtime.off("message", onMessage);
      runtime.off("exit", onExit);
      runtime.off("error", onError);
      if (runtime.connected) runtime.disconnect();
      if (error) reject(error);
      else if (url) resolve(url);
    }
    runtime.on("message", onMessage);
    runtime.once("exit", onExit);
    runtime.once("error", onError);
  });
}

export async function stopBridge(
  options: Pick<BridgeStartOptions, "projectRoot" | "stateDir" | "config">
): Promise<{ stopped: StoppedProcessRecord[] }> {
  const { stateDir } = resolveStatePaths(options);
  return withProjectLock(stateDir, () => stopBridgeUnlocked(options));
}

async function stopBridgeUnlocked(
  options: Pick<BridgeStartOptions, "projectRoot" | "stateDir" | "config">
): Promise<{ stopped: StoppedProcessRecord[] }> {
  const { projectRoot, stateDir } = resolveStatePaths(options);
  const realStateDir = await resolveExistingSafeStateDir(projectRoot, stateDir);
  if (!realStateDir) {
    throw new Error("No bridge state found.");
  }
  const statePath = path.join(realStateDir, "bridge-state.json");
  const state = await readBridgeStateIfExists(statePath);
  if (!state) {
    throw new Error("No bridge state found.");
  }
  const ownership: ProcessOwnership = {
    projectRoot,
    stateDir: realStateDir,
    explicitConfigPath: options.config ? path.resolve(options.config) : undefined
  };
  const stopped: StoppedProcessRecord[] = [];
  if (state.tunnel?.pid) {
    if (await isManagedTunnelRunning(state, ownership)) {
      const signaled = stopProcess(state.tunnel.pid);
      stopped.push({
        kind: "tunnel",
        pid: state.tunnel.pid,
        stopped: signaled,
        exited: signaled ? await waitForExit(state.tunnel.pid, 3000) : true
      });
    } else if (isProcessRunning(state.tunnel.pid)) {
      stopped.push({
        kind: "tunnel",
        pid: state.tunnel.pid,
        stopped: false,
        exited: false,
        skippedReason: "unverified-process"
      });
    } else {
      stopped.push({
        kind: "tunnel",
        pid: state.tunnel.pid,
        stopped: false,
        exited: true
      });
    }
  }
  if (state.runtime?.pid) {
    if (await isManagedRuntimeRunning(state, ownership)) {
      const signaled = stopProcess(state.runtime.pid);
      stopped.push({
        kind: "runtime",
        pid: state.runtime.pid,
        stopped: signaled,
        exited: signaled ? await waitForExit(state.runtime.pid, 3000) : true
      });
    } else if (isProcessRunning(state.runtime.pid)) {
      stopped.push({
        kind: "runtime",
        pid: state.runtime.pid,
        stopped: false,
        exited: false,
        skippedReason: "unverified-process"
      });
    } else {
      stopped.push({
        kind: "runtime",
        pid: state.runtime.pid,
        stopped: false,
        exited: true
      });
    }
  }
  state.stoppedAt = new Date().toISOString();
  state.stopped = stopped;
  await writePrivateFileAtomic(realStateDir, "bridge-state.json", JSON.stringify(state, null, 2));
  return { stopped };
}

export async function getBridgeStatus(
  options: Pick<BridgeStartOptions, "projectRoot" | "stateDir" | "config"> & { includeSecret?: boolean }
): Promise<BridgeStatusSnapshot> {
  const { projectRoot, stateDir } = resolveStatePaths(options);
  const safeStateDir = await resolveExistingSafeStateDir(projectRoot, stateDir);
  if (!safeStateDir) {
    return { running: false };
  }
  const explicitConfigPath = options.config ? path.resolve(options.config) : undefined;
  const statePath = path.join(safeStateDir, "bridge-state.json");
  const state = await readBridgeStateIfExists(statePath);
  const managedConfig = await readManagedConfig(projectRoot, safeStateDir, state, explicitConfigPath);
  const candidateConfigPath = managedConfig?.configPath;
  const loadedConfig = managedConfig?.config;
  if (!state) {
    return {
      running: false,
      configPath: loadedConfig ? candidateConfigPath : undefined,
      toolNames: loadedConfig ? registeredToolNamesForConfig(loadedConfig) : undefined,
      configSummary: loadedConfig ? summarizeConfig(loadedConfig) : undefined
    };
  }
  const ownership: ProcessOwnership = {
    projectRoot,
    stateDir: safeStateDir,
    explicitConfigPath
  };
  const verifiedOwnership = await verifyStateOwnership(state, ownership);
  if (!verifiedOwnership.ok) {
    return {
      running: false,
      configPath: loadedConfig ? candidateConfigPath : undefined,
      toolNames: loadedConfig ? registeredToolNamesForConfig(loadedConfig) : undefined,
      configSummary: loadedConfig ? summarizeConfig(loadedConfig) : undefined
    };
  }
  const [running, tunnelRunning] = await Promise.all([
    isManagedRuntimeRunning(state, ownership),
    isManagedTunnelRunning(state, ownership)
  ]);
  const relayAttachment =
    state.tunnel?.mode === "worker-relay" && tunnelRunning
      ? await inspectRelayRunnerAttachment(safeStateDir, state.tunnel.connectorId)
      : undefined;
  return {
    running,
    runtimePid: state.runtime?.pid,
    tunnelRunning,
    tunnelPid: state.tunnel?.pid,
    tunnelMode: state.tunnel?.mode,
    relayConnectorId: state.tunnel?.connectorId,
    relayBaseUrl: state.tunnel?.relayBaseUrl,
    relayAuthMode: state.tunnel?.relayAuthMode ?? loadedConfig?.relay.authMode,
    ...(relayAttachment
      ? {
          relayAttached: relayAttachment.attached,
          ...(relayAttachment.lastError ? { relayLastError: relayAttachment.lastError } : {})
        }
      : {}),
    localMcpUrl: state.localMcpUrl,
    publicMcpUrl: state.publicMcpUrl,
    configPath: loadedConfig ? candidateConfigPath : undefined,
    clientPreset: state.clientPreset,
    safetyMode: state.safetyMode,
    codexHandoffEnabled: state.codexHandoffEnabled,
    extensionsEnabled: state.extensionsEnabled,
    hostMcpEnabled: state.hostMcpEnabled,
    codexWorkerCommand: state.codexWorkerCommand,
    projectRoot: state.projectRoot,
    startedAt: state.startedAt,
    stoppedAt: state.stoppedAt,
    toolNames: loadedConfig ? registeredToolNamesForConfig(loadedConfig) : undefined,
    configSummary: loadedConfig ? summarizeConfig(loadedConfig) : undefined,
    ...(options.includeSecret ? { token: state.token } : {})
  };
}

export async function rotateBridge(options: BridgeStartOptions): Promise<BridgeState> {
  const { stateDir } = resolveStatePaths(options);
  return withProjectLock(stateDir, () => rotateBridgeUnlocked(options));
}

async function rotateBridgeUnlocked(options: BridgeStartOptions): Promise<BridgeState> {
  const { projectRoot, stateDir } = resolveStatePaths(options);
  const realStateDir = await resolveExistingSafeStateDir(projectRoot, stateDir);
  if (!realStateDir) {
    throw new Error("Cannot rotate bridge: no valid bridge state directory found.");
  }
  const statePath = path.join(realStateDir, "bridge-state.json");
  const state = await readBridgeStateIfExists(statePath);
  if (!state) {
    throw new Error("Cannot rotate bridge: missing or invalid bridge-state.json.");
  }

  const managedConfig = await readManagedConfig(projectRoot, realStateDir, state, options.config);
  if (!managedConfig) {
    throw new Error(
      "Cannot safely rotate bridge: existing runtime.config.json is missing or invalid. Stop the bridge and start with an explicit configuration."
    );
  }
  const { config: existingRuntimeConfig, configPath } = managedConfig;

  const targetProjectRoot = path.resolve(options.projectRoot ?? state.projectRoot);
  const ownership: ProcessOwnership = {
    projectRoot: targetProjectRoot,
    stateDir: realStateDir,
    explicitConfigPath: configPath
  };
  const targetPort = Number(options.port ?? existingRuntimeConfig.server.port ?? portFromUrl(state.localMcpUrl));
  if (!Number.isInteger(targetPort) || targetPort < 0 || targetPort > 65535) {
    throw new Error(`Invalid port: ${String(options.port ?? targetPort)}`);
  }
  const targetHost = options.host ?? existingRuntimeConfig.server.host ?? "127.0.0.1";
  const runtimeCurrentlyRunning = await isManagedRuntimeRunning(state, ownership);
  if (targetPort > 0 && (!runtimeCurrentlyRunning || targetPort !== existingRuntimeConfig.server.port)) {
    await assertPortAvailable(targetHost, targetPort);
  }

  // Validate replacement binaries, log paths, and config BEFORE rotating remote
  // relay credentials or stopping the currently running bridge.
  const runtimeEntry = path.resolve(options.runtime ?? path.join(REPO_ROOT, "dist", "index.js"));
  if (!fsSync.existsSync(runtimeEntry)) {
    throw new Error(`Runtime entry not found: ${runtimeEntry}. Run npm run build first.`);
  }
  await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "runtime.out.log"));
  await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "runtime.err.log"));
  if (state.tunnel.mode === "worker-relay") {
    const runnerEntry = path.resolve(REPO_ROOT, "dist", "cli", "relayRunner.js");
    if (!fsSync.existsSync(runnerEntry)) {
      throw new Error(`Relay runner entry not found: ${runnerEntry}. Run npm run build first.`);
    }
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "relay-runner.out.log"));
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "relay-runner.err.log"));
  } else if (state.tunnel.mode === "cloudflare") {
    if (!commandExists("cloudflared")) {
      throw new Error("cloudflared not found in PATH. Install it or use --tunnel external.");
    }
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "cloudflared.out.log"));
    await assertNotSymlinkOrNonRegularIfExists(path.join(realStateDir, "cloudflared.err.log"));
  }

  const extensionConfig = options.extensionsConfig
    ? await loadExtensionConfig(path.resolve(options.extensionsConfig))
    : existingRuntimeConfig.extensions;
  const existingRelayState =
    state.tunnel.mode === "worker-relay"
      ? await readRelayStateIfExists(path.join(realStateDir, "relay-state.json"))
      : undefined;
  const rotateStartOptions: BridgeStartOptions = {
    baseConfig: existingRuntimeConfig,
    tunnel: state.tunnel.mode,
    publicBaseUrl: state.tunnel.publicBaseUrl,
    relayBaseUrl: existingRelayState?.relayBaseUrl ?? state.tunnel.relayBaseUrl,
    relayConnectorId: existingRelayState?.connectorId ?? state.tunnel.connectorId,
    relayAuthMode:
      existingRelayState?.authMode ?? state.tunnel.relayAuthMode ?? existingRuntimeConfig.relay.authMode,
    clientPreset: state.clientPreset,
    safetyMode: state.safetyMode,
    ...options,
    config: configPath,
    runtime: options.runtime,
    extensionConfigValue: options.extensionsConfig ? undefined : existingRuntimeConfig.extensions,
    token: randomBytes(32).toString("base64url"),
    projectRoot: targetProjectRoot,
    port: targetPort
  };
  buildRuntimeConfig(
    targetProjectRoot,
    targetPort,
    rotateStartOptions.tokenEnv ?? existingRuntimeConfig.server.authTokenEnv ?? DEFAULT_TOKEN_ENV,
    { ...rotateStartOptions, extensionConfig },
    existingRelayState
  );

  // Validate and rotate the Worker Relay pairing secret BEFORE stopping the
  // currently running bridge, requiring operator approval of the relay endpoint.
  let rotatedRelayConnector: RelayConnectorState | undefined;
  if (state.tunnel.mode === "worker-relay") {
    rotatedRelayConnector = await rotateRelayPairingSecret(
      { ...options, projectRoot: targetProjectRoot },
      realStateDir
    );
  }

  if (runtimeCurrentlyRunning) {
    await stopBridgeUnlocked({
      projectRoot: targetProjectRoot,
      stateDir: options.stateDir,
      config: configPath
    });
  }

  // Always use the installed runtime entry or explicit operator override —
  // never execute a runtime path loaded from project-owned bridge-state.json.
  return startBridgeUnlocked(
    {
      ...rotateStartOptions,
      relayBaseUrl: rotatedRelayConnector?.relayBaseUrl ?? rotateStartOptions.relayBaseUrl,
      relayConnectorId: rotatedRelayConnector?.connectorId ?? rotateStartOptions.relayConnectorId,
      relayAuthMode: rotatedRelayConnector?.authMode ?? rotateStartOptions.relayAuthMode
    },
    rotatedRelayConnector ? { relayPlan: { connector: rotatedRelayConnector } } : undefined
  );
}

export async function inspectEnvironment(
  projectRootInput: string,
  options: { includeSecret?: boolean } = {}
): Promise<EnvironmentInspection> {
  const projectRoot = path.resolve(projectRootInput);
  const { stateDir } = resolveStatePaths({ projectRoot });
  const stat = await fs.stat(projectRoot).catch(() => undefined);
  const exists = Boolean(stat);
  const isDirectory = Boolean(stat?.isDirectory());
  const safeStateDir = isDirectory ? await resolveExistingSafeStateDir(projectRoot, stateDir) : undefined;

  const [gitInfo, dockerStatus, relayState, status] = await Promise.all([
    isDirectory
      ? inspectGitRepo(projectRoot)
      : Promise.resolve<{ isGitRepo: boolean; branch?: string; dirtyCount?: number }>({ isGitRepo: false }),
    inspectDockerAvailability(),
    safeStateDir ? readRelayStateIfExists(path.join(safeStateDir, "relay-state.json")) : Promise.resolve(undefined),
    isDirectory
      ? getBridgeStatus({ projectRoot, includeSecret: options.includeSecret })
      : Promise.resolve({ running: false } as BridgeStatusSnapshot)
  ]);

  const runtimeEntry = path.join(REPO_ROOT, "dist", "index.js");
  const configExists = await readRuntimeConfigIfExists(projectRoot, stateDir) !== undefined;
  return {
    projectRoot,
    exists,
    isDirectory,
    isGitRepo: gitInfo.isGitRepo,
    gitBranch: gitInfo.branch,
    gitDirtyCount: gitInfo.dirtyCount,
    dockerInstalled: dockerStatus.installed,
    dockerRunning: dockerStatus.running,
    cloudflaredInstalled: commandExists("cloudflared"),
    runtimeBuilt: fsSync.existsSync(runtimeEntry),
    hasExistingConfig: configExists,
    hasRelayState: Boolean(relayState?.connectorId && relayState?.relayBaseUrl),
    savedRelayBaseUrl: relayState?.relayBaseUrl,
    savedRelayConnectorId: relayState?.connectorId,
    savedRelayAuthMode: relayState?.authMode,
    status
  };
}

export async function readRecentAuditEntries(projectRootInput: string, limit = 50): Promise<AuditLogEntry[]> {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const config = await readRuntimeConfigIfExists(projectRootInput);
  if (!config?.audit.enabled) return [];
  let records: unknown[];
  try {
    ({ records } = await readAuditLogTail(config, boundedLimit));
  } catch {
    return [];
  }
  const entries: AuditLogEntry[] = [];
  for (const record of records.reverse()) {
    if (!record || typeof record !== "object") continue;
    const parsed = record as Partial<AuditLogEntry>;
    if (typeof parsed.timestamp !== "string" || typeof parsed.tool !== "string" || typeof parsed.action !== "string") continue;
    entries.push({
      timestamp: parsed.timestamp,
      tool: parsed.tool,
      action: parsed.action,
      summary: parsed.summary,
      resultSummary: parsed.resultSummary,
      durationMs: typeof parsed.durationMs === "number" ? parsed.durationMs : undefined,
      exitCode: parsed.exitCode,
      stdoutBytes: parsed.stdoutBytes,
      stderrBytes: parsed.stderrBytes
    });
  }
  return entries;
}

function summarizeConfig(config: RuntimeConfig): BridgeConfigSummary {
  return {
    port: config.server.port,
    host: config.server.host,
    authMode: config.server.authMode,
    sessionMode: config.server.sessionMode,
    toolProfile: config.server.toolProfile,
    toolResultMode: config.server.toolResultMode,
    allowedOrigins: config.server.allowedOrigins,
    allowedHosts: config.server.allowedHosts,
    allowExec: config.policy.allowExec,
    execMode: config.policy.execMode,
    maxReadBytes: config.workspace.maxReadBytes,
    maxBatchReadBytes: config.workspace.maxBatchReadBytes,
    maxOutputBytes: config.sandbox.maxOutputBytes,
    codexHandoffEnabled: config.codexHandoff.enabled,
    extensionsEnabled: config.extensions.enabled,
    hostMcpEnabled: config.extensions.hostMcpEnabled,
    relayEnabled: config.relay.enabled,
    relayAuthMode: config.relay.enabled ? config.relay.authMode : undefined,
    relayBaseUrl: config.relay.relayBaseUrl,
    relayConnectorId: config.relay.connectorId
  };
}

async function inspectGitRepo(projectRoot: string): Promise<{ isGitRepo: boolean; branch?: string; dirtyCount?: number }> {
  // Pure filesystem metadata inspection: never spawn `git` inside an untrusted
  // repository because git commands can trigger repo-configured filters/hooks.
  try {
    const gitPath = path.join(projectRoot, ".git");
    const gitStat = await fs.lstat(gitPath);
    if (gitStat.isSymbolicLink()) {
      return { isGitRepo: false };
    }
    let gitDir: string | undefined;
    if (gitStat.isDirectory()) {
      gitDir = gitPath;
    } else if (gitStat.isFile()) {
      const content = (await fs.readFile(gitPath, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (!match) return { isGitRepo: false };
      const resolved = path.resolve(projectRoot, match[1].trim());
      const resolvedStat = await fs.lstat(resolved).catch(() => undefined);
      if (resolvedStat && !resolvedStat.isSymbolicLink() && resolvedStat.isDirectory()) {
        gitDir = resolved;
      }
    }
    if (!gitDir) return { isGitRepo: false };

    const headPath = path.join(gitDir, "HEAD");
    const headStat = await fs.lstat(headPath);
    if (headStat.isSymbolicLink() || !headStat.isFile()) {
      return { isGitRepo: true, branch: "HEAD" };
    }
    const headText = (await fs.readFile(headPath, "utf8")).trim();
    const refMatch = /^ref:\s*refs\/heads\/([A-Za-z0-9._/-]+)$/.exec(headText);
    if (refMatch && !refMatch[1].split("/").includes("..")) {
      return { isGitRepo: true, branch: refMatch[1] };
    }
    const otherRefMatch = /^ref:\s*(refs\/[A-Za-z0-9._/-]+)$/.exec(headText);
    if (otherRefMatch && !otherRefMatch[1].split("/").includes("..")) {
      return { isGitRepo: true, branch: otherRefMatch[1] };
    }
    if (/^[a-f0-9]{40,64}$/i.test(headText)) {
      return { isGitRepo: true, branch: `detached@${headText.slice(0, 7)}` };
    }
    return { isGitRepo: true, branch: "HEAD" };
  } catch {
    return { isGitRepo: false };
  }
}

async function inspectDockerAvailability(): Promise<{ installed: boolean; running: boolean }> {
  const installed = commandExists("docker");
  if (!installed) {
    return { installed: false, running: false };
  }
  try {
    await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 2500 });
    return { installed: true, running: true };
  } catch {
    return { installed: true, running: false };
  }
}

async function startTunnel(
  options: BridgeStartOptions,
  localMcpUrl: string,
  stateDir: string,
  context: {
    projectRoot: string;
    configPath: string;
    relayConnector?: RelayConnectorState;
    tokenEnv: string;
    token: string;
  }
): Promise<TunnelState> {
  const tunnelMode = options.tunnel ?? "none";
  if (tunnelMode === "none" || tunnelMode === "local") {
    return { mode: tunnelMode };
  }
  if (tunnelMode === "external") {
    if (!options.publicBaseUrl) {
      throw new Error("--public-base-url is required with --tunnel external");
    }
    return { mode: "external", publicBaseUrl: options.publicBaseUrl };
  }
  if (tunnelMode === "worker-relay") {
    if (!context.relayConnector) {
      throw new Error("Missing provisioned relay connector state.");
    }
    return startWorkerRelayRunner(
      options,
      context.relayConnector,
      context.projectRoot,
      context.configPath,
      stateDir,
      context.tokenEnv,
      context.token
    );
  }
  if (tunnelMode !== "cloudflare") {
    throw new Error(`Unsupported tunnel mode: ${tunnelMode}`);
  }
  if (!commandExists("cloudflared")) {
    throw new Error("cloudflared not found in PATH. Install it or use --tunnel external.");
  }

  const outPath = path.join(stateDir, "cloudflared.out.log");
  const errPath = path.join(stateDir, "cloudflared.err.log");
  const startOffsets = await Promise.all([getFileSizeOrZero(outPath), getFileSizeOrZero(errPath)]);
  const child = spawnDetachedWithLogs("cloudflared", ["tunnel", "--url", localMcpUrl], {}, outPath, errPath);
  child.unref();

  const publicBaseUrl = await waitForCloudflareUrl([outPath, errPath], startOffsets, 30000);
  return {
    mode: "cloudflare",
    pid: child.pid,
    publicBaseUrl,
    stdout: outPath,
    stderr: errPath
  };
}

async function waitForCloudflareUrl(
  logPaths: string[],
  startOffsets: number[],
  timeoutMs: number
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const pattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
  while (Date.now() < deadline) {
    for (let index = 0; index < logPaths.length; index += 1) {
      const text = await readTextFromOffsetIfExists(logPaths[index], startOffsets[index] ?? 0);
      const match = text.match(pattern);
      if (match) return match[0];
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for cloudflared URL. See ${logPaths.join(" and ")}`);
}

async function inspectRelayRunnerAttachment(
  realStateDir: string,
  connectorId?: string
): Promise<{ attached: boolean; lastError?: string }> {
  const logPath = path.join(realStateDir, "relay-runner.out.log");
  const stat = await fs.lstat(logPath).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return { attached: false };
  }
  const { rawLines, exists } = await readLastFileLines(logPath, 30);
  if (!exists || rawLines.length === 0) {
    return { attached: false };
  }
  const acceptedMarker = connectorId ? `Relay accepted connector "${connectorId}".` : 'Relay accepted connector "';
  for (let index = rawLines.length - 1; index >= 0; index -= 1) {
    const line = rawLines[index];
    if (line.includes(acceptedMarker)) {
      return { attached: true };
    }
    const endedMatch = /Relay connection ended:\s*(.+)$/.exec(line);
    if (endedMatch) {
      return { attached: false, lastError: endedMatch[1].trim() };
    }
  }
  return { attached: false };
}

async function waitForRelayRunnerStartup(
  pid: number | undefined,
  outPath: string,
  errPath: string,
  startOffsets: [number, number],
  connectorId: string,
  timeoutMs: number
): Promise<void> {
  const acceptedMarker = `Relay accepted connector "${connectorId}".`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pid || !isProcessRunning(pid)) {
      const errTail = await tailTextIfExists(errPath, 20);
      const outTail = await tailTextIfExists(outPath, 20);
      const detail = [errTail, outTail].filter(Boolean).join("\n");
      throw new Error(`Relay runner exited during startup. See ${errPath}${detail ? `\n${detail}` : ""}`);
    }
    const outText = await readTextFromOffsetIfExists(outPath, startOffsets[0]);
    if (outText.includes(acceptedMarker)) {
      return;
    }
    const fatalHttpMatch = /Unexpected server response:\s*(401|403|404)\b/.exec(outText);
    const fatalCloseMatch = /relay closed the connection \(code (4001|4002|4003)\)(?::\s*([^\r\n]+))?/.exec(outText);
    if (fatalHttpMatch || fatalCloseMatch) {
      stopProcess(pid);
      await waitForExit(pid, 2000);
      const reason = fatalHttpMatch
        ? `HTTP ${fatalHttpMatch[1]}`
        : `close code ${fatalCloseMatch![1]}${fatalCloseMatch![2] ? ` (${fatalCloseMatch![2].trim()})` : ""}`;
      throw new Error(
        `Relay runner was rejected by Worker (${reason}). ` +
        `The connector's pairing secret or auth mode may have been changed or revoked in Relay Console. ` +
        `Provide RELAY_ADMIN_TOKEN to re-sync or rotate credentials.`
      );
    }
    await sleep(100);
  }
  if (!pid || !isProcessRunning(pid)) {
    const errTail = await tailTextIfExists(errPath, 20);
    throw new Error(`Relay runner exited during startup. See ${errPath}${errTail ? `\n${errTail}` : ""}`);
  }
}

async function startWorkerRelayRunner(
  options: BridgeStartOptions,
  relayConnector: RelayConnectorState,
  projectRoot: string,
  configPath: string,
  stateDir: string,
  tokenEnv: string,
  token: string
): Promise<TunnelState> {
  const runnerEntry = path.resolve(REPO_ROOT, "dist", "cli", "relayRunner.js");
  if (!fsSync.existsSync(runnerEntry)) {
    throw new Error(`Relay runner entry not found: ${runnerEntry}. Run npm run build first.`);
  }
  const outPath = path.join(stateDir, "relay-runner.out.log");
  const errPath = path.join(stateDir, "relay-runner.err.log");
  const startOffsets = (await Promise.all([getFileSizeOrZero(outPath), getFileSizeOrZero(errPath)])) as [number, number];
  const runnerExtraEnv: Record<string, string> = {
    [relayConnector.pairingSecretEnv]: relayConnector.pairingSecret
  };
  if (relayConnector.authMode === "oauth") {
    runnerExtraEnv[tokenEnv] = token;
  }
  const child = spawnDetachedWithLogs(
    process.execPath,
    [runnerEntry, `--config=${configPath}`],
    {
      cwd: projectRoot,
      env: childEnv(options, runnerExtraEnv)
    },
    outPath,
    errPath
  );
  child.unref();
  await waitForRelayRunnerStartup(child.pid, outPath, errPath, startOffsets, relayConnector.connectorId, 5000);
  const publicMcpUrl = `${relayConnector.relayBaseUrl.replace(/\/+$/, "")}/mcp/${encodeURIComponent(relayConnector.connectorId)}`;
  return {
    mode: "worker-relay",
    pid: child.pid,
    connectorId: relayConnector.connectorId,
    relayBaseUrl: relayConnector.relayBaseUrl,
    relayAuthMode: relayConnector.authMode,
    publicMcpUrl,
    stdout: outPath,
    stderr: errPath
  };
}

export function normalizeRelayBaseUrl(rawUrl: string): { normalizedUrl: string; origin: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid relay base URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Relay base URL must not contain embedded credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`Relay base URL must use https:// (received ${parsed.protocol}).`);
  }
  if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("Relay base URL must be an origin without a path, query string, or fragment.");
  }
  return { normalizedUrl: parsed.origin, origin: parsed.origin };
}

export function getEnvTrustedRelayBaseUrl(): string | undefined {
  const raw = process.env[DEFAULT_RELAY_BASE_URL_ENV]?.trim();
  if (!raw) return undefined;
  try {
    return normalizeRelayBaseUrl(raw).normalizedUrl;
  } catch {
    return undefined;
  }
}

function resolveRelayAdminCredential(
  target: { normalizedUrl: string; origin: string },
  options: BridgeStartOptions,
  adminTokenEnv: string
): string {
  const approvedOrigins = new Set<string>();
  const envTrustedUrl = getEnvTrustedRelayBaseUrl();
  const envTrustedOrigin = envTrustedUrl ? new URL(envTrustedUrl).origin : undefined;
  if (envTrustedOrigin) {
    approvedOrigins.add(envTrustedOrigin);
  }
  for (const candidate of options.trustedRelayBaseUrls ?? []) {
    try {
      approvedOrigins.add(normalizeRelayBaseUrl(candidate).origin);
    } catch {
      // Ignore malformed candidate URLs.
    }
  }

  if (!approvedOrigins.has(target.origin)) {
    throw new Error(
      `Refusing to send relay admin credentials to unapproved relay endpoint (${target.origin}). ` +
      `Explicitly confirm the Relay Base URL (or pass --relay-base-url / set ${DEFAULT_RELAY_BASE_URL_ENV}) to approve this endpoint.`
    );
  }

  const explicitToken = options.relayAdminToken?.trim();
  if (explicitToken) {
    return explicitToken;
  }

  const inheritedToken = process.env[adminTokenEnv]?.trim();
  if (!inheritedToken) {
    throw new Error(
      `Missing relay admin token (${adminTokenEnv}). Provide it via environment variable or Studio form before managing Worker Relay connectors.`
    );
  }
  if (options.allowInheritedRelayAdminToken === false && envTrustedOrigin !== target.origin) {
    throw new Error(
      `Refusing to send inherited ${adminTokenEnv} to ${target.origin} because ${DEFAULT_RELAY_BASE_URL_ENV} does not match this endpoint. ` +
      `Set ${DEFAULT_RELAY_BASE_URL_ENV}=${target.normalizedUrl} or enter the admin token explicitly in Studio.`
    );
  }
  return inheritedToken;
}

function canResolveInheritedRelayAdminCredential(
  target: { normalizedUrl: string; origin: string },
  options: BridgeStartOptions,
  adminTokenEnv: string
): boolean {
  const inheritedToken = process.env[adminTokenEnv]?.trim();
  if (!inheritedToken) return false;
  const envTrustedUrl = getEnvTrustedRelayBaseUrl();
  const envTrustedOrigin = envTrustedUrl ? new URL(envTrustedUrl).origin : undefined;
  if (options.allowInheritedRelayAdminToken === false && envTrustedOrigin !== target.origin) {
    return false;
  }
  if (envTrustedOrigin === target.origin) return true;
  for (const candidate of options.trustedRelayBaseUrls ?? []) {
    try {
      if (normalizeRelayBaseUrl(candidate).origin === target.origin) {
        return true;
      }
    } catch {
      // Ignore malformed candidate URLs.
    }
  }
  return false;
}

async function prepareRelayConnector(options: BridgeStartOptions, realStateDir: string): Promise<RelayStartupPlan> {
  const rawRelayBaseUrl = options.relayBaseUrl;
  if (!rawRelayBaseUrl) {
    throw new Error("--relay-base-url is required with --tunnel worker-relay");
  }
  const target = normalizeRelayBaseUrl(rawRelayBaseUrl);
  const pairingSecretEnv = options.relayPairingSecretEnv ?? DEFAULT_RELAY_PAIRING_SECRET_ENV;
  const adminTokenEnv = options.relayAdminTokenEnv ?? DEFAULT_RELAY_ADMIN_TOKEN_ENV;
  const relayStatePath = path.join(realStateDir, "relay-state.json");
  const existing = await readRelayStateIfExists(relayStatePath);
  const wantConnectorId = options.relayConnectorId;
  const desiredAuthMode: RelayAuthMode =
    options.relayAuthMode ?? (options.clientPreset === "gemini-devmode" ? "oauth" : existing?.authMode ?? "bearer");

  if (
    existing?.connectorId &&
    existing?.pairingSecret &&
    existing.relayBaseUrl.replace(/\/+$/, "") === target.normalizedUrl &&
    (!wantConnectorId || wantConnectorId === existing.connectorId)
  ) {
    const needsAuthSync =
      existing.authMode !== desiredAuthMode ||
      (desiredAuthMode === "oauth" && !existing.authGeneration);
    const hasExplicitAdminToken = Boolean(options.relayAdminToken?.trim());
    const shouldCheckRemote =
      needsAuthSync ||
      hasExplicitAdminToken ||
      canResolveInheritedRelayAdminCredential(target, options, adminTokenEnv);

    if (!shouldCheckRemote) {
      return { connector: { ...existing, relayBaseUrl: target.normalizedUrl, pairingSecretEnv, adminTokenEnv } };
    }

    const adminToken = resolveRelayAdminCredential(target, options, adminTokenEnv);
    const remoteStatus = await callRelayAdmin(
      target.normalizedUrl,
      adminToken,
      "GET",
      `/admin/connectors/${encodeURIComponent(existing.connectorId)}`
    );

    if (remoteStatus.provisioned === false) {
      // Connector was deleted remotely (e.g. from Relay Console); re-provision below.
    } else {
      const remoteAuthMode: RelayAuthMode = remoteStatus.authMode === "oauth" ? "oauth" : "bearer";
      const remoteAuthGeneration =
        typeof remoteStatus.authGeneration === "string" ? remoteStatus.authGeneration : existing.authGeneration;
      const remoteRotatedAt = typeof remoteStatus.rotatedAt === "string" ? remoteStatus.rotatedAt : undefined;
      const remoteCreatedAt =
        typeof remoteStatus.createdAt === "string" ? remoteStatus.createdAt : existing.createdAt;

      if (remoteAuthMode !== desiredAuthMode) {
        if (remoteStatus.supportsPlannedAuthModeChange !== true) {
          throw new Error("Upgrade the Relay Worker before switching connector authentication mode.");
        }
        const connector: RelayConnectorState = {
          ...existing,
          relayBaseUrl: target.normalizedUrl,
          pairingSecretEnv,
          adminTokenEnv,
          authMode: desiredAuthMode,
          authGeneration: randomUUID(),
          createdAt: remoteCreatedAt
        };
        return {
          connector,
          commit: async () => {
            const updated = await callRelayAdmin(
              target.normalizedUrl,
              adminToken,
              "PATCH",
              `/admin/connectors/${encodeURIComponent(existing.connectorId)}`,
              {
                authMode: desiredAuthMode,
                expectedAuthGeneration: remoteStatus.authGeneration ?? null,
                nextAuthGeneration: connector.authGeneration
              }
            );
            if (updated.authMode !== connector.authMode || updated.authGeneration !== connector.authGeneration ||
              typeof updated.pairingSecret !== "string" || !updated.pairingSecret) {
              throw new Error("Relay returned unexpected credentials after changing authentication mode.");
            }
            return {
              ...connector,
              pairingSecret: updated.pairingSecret,
              rotatedAt: typeof updated.rotatedAt === "string" ? updated.rotatedAt : undefined
            };
          }
        };
      }

      if (remoteRotatedAt && remoteRotatedAt !== existing.rotatedAt) {
        // Pairing secret was rotated or mode-toggled remotely; rotate to re-establish synced credentials.
        const rotated = await callRelayAdmin(
          target.normalizedUrl,
          adminToken,
          "POST",
          `/admin/connectors/${encodeURIComponent(existing.connectorId)}/rotate`
        );
        const synced: RelayConnectorState = {
          ...existing,
          relayBaseUrl: target.normalizedUrl,
          pairingSecret: String(rotated.pairingSecret ?? ""),
          pairingSecretEnv,
          adminTokenEnv,
          authMode: rotated.authMode === "oauth" ? "oauth" : remoteAuthMode,
          authGeneration:
            typeof rotated.authGeneration === "string" ? rotated.authGeneration : remoteAuthGeneration,
          createdAt: remoteCreatedAt,
          rotatedAt: typeof rotated.rotatedAt === "string" ? rotated.rotatedAt : remoteRotatedAt
        };
        await writePrivateFileAtomic(realStateDir, "relay-state.json", JSON.stringify(synced, null, 2));
        return { connector: synced };
      }

      const synced: RelayConnectorState = {
        ...existing,
        relayBaseUrl: target.normalizedUrl,
        pairingSecretEnv,
        adminTokenEnv,
        authMode: remoteAuthMode,
        authGeneration: remoteAuthGeneration,
        createdAt: remoteCreatedAt,
        rotatedAt: remoteRotatedAt ?? existing.rotatedAt
      };
      if (
        synced.authMode !== existing.authMode ||
        synced.authGeneration !== existing.authGeneration ||
        synced.createdAt !== existing.createdAt ||
        synced.rotatedAt !== existing.rotatedAt
      ) {
        await writePrivateFileAtomic(realStateDir, "relay-state.json", JSON.stringify(synced, null, 2));
      }
      return { connector: synced };
    }
  }

  const adminToken = resolveRelayAdminCredential(target, options, adminTokenEnv);
  const sameRelayExistingId =
    existing?.connectorId && existing.relayBaseUrl.replace(/\/+$/, "") === target.normalizedUrl
      ? existing.connectorId
      : undefined;
  const connectorId = wantConnectorId ?? sameRelayExistingId ?? randomBytes(9).toString("base64url");
  const provisionBody: Record<string, unknown> = { authMode: desiredAuthMode };
  if (options.relayLabel) provisionBody.label = options.relayLabel;
  const provisioned = await callRelayAdmin(
    target.normalizedUrl,
    adminToken,
    "POST",
    `/admin/connectors/${encodeURIComponent(connectorId)}`,
    provisionBody
  );
  const relayState: RelayConnectorState = {
    connectorId,
    relayBaseUrl: target.normalizedUrl,
    pairingSecret: String(provisioned.pairingSecret ?? ""),
    pairingSecretEnv,
    adminTokenEnv,
    authMode: provisioned.authMode === "oauth" ? "oauth" : desiredAuthMode,
    authGeneration: typeof provisioned.authGeneration === "string" ? provisioned.authGeneration : undefined,
    createdAt: typeof provisioned.createdAt === "string" ? provisioned.createdAt : undefined
  };
  await writePrivateFileAtomic(realStateDir, "relay-state.json", JSON.stringify(relayState, null, 2));
  return { connector: relayState };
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

async function resolveRelayAdminContextForProject(
  options: Pick<
    BridgeStartOptions,
    | "projectRoot"
    | "stateDir"
    | "relayBaseUrl"
    | "relayConnectorId"
    | "relayAdminToken"
    | "relayAdminTokenEnv"
    | "trustedRelayBaseUrls"
    | "allowInheritedRelayAdminToken"
  >
): Promise<{ connectorId: string; relayBaseUrl: string; adminToken: string }> {
  const { projectRoot, stateDir } = resolveStatePaths(options);
  const safeStateDir = await resolveExistingSafeStateDir(projectRoot, stateDir);
  const savedRelay = safeStateDir
    ? await readRelayStateIfExists(path.join(safeStateDir, "relay-state.json"))
    : undefined;
  const rawBaseUrl = options.relayBaseUrl?.trim() || savedRelay?.relayBaseUrl;
  if (!rawBaseUrl) {
    throw new Error("Project has not been paired with a Worker Relay connector yet. Start the service first.");
  }
  const target = normalizeRelayBaseUrl(rawBaseUrl);
  let savedRelayOrigin: string | undefined;
  if (savedRelay?.relayBaseUrl) {
    try {
      savedRelayOrigin = normalizeRelayBaseUrl(savedRelay.relayBaseUrl).origin;
    } catch {
      savedRelayOrigin = undefined;
    }
  }
  const connectorId =
    options.relayConnectorId?.trim() ||
    (savedRelayOrigin === target.origin ? savedRelay?.connectorId : undefined);
  if (!connectorId) {
    throw new Error("Project has not been paired with a Worker Relay connector for this origin yet. Start the service first.");
  }
  const adminTokenEnv = options.relayAdminTokenEnv ?? savedRelay?.adminTokenEnv ?? DEFAULT_RELAY_ADMIN_TOKEN_ENV;
  const adminToken = resolveRelayAdminCredential(target, options, adminTokenEnv);
  return { connectorId, relayBaseUrl: target.normalizedUrl, adminToken };
}

function toIsoTimestamp(value: unknown, fallback?: string): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    return value;
  }
  return fallback ?? new Date().toISOString();
}

export async function getRelayConnectorOAuthStatus(
  options: Pick<
    BridgeStartOptions,
    | "projectRoot"
    | "stateDir"
    | "relayBaseUrl"
    | "relayConnectorId"
    | "relayAdminToken"
    | "relayAdminTokenEnv"
    | "trustedRelayBaseUrls"
    | "allowInheritedRelayAdminToken"
  >
): Promise<RelayOAuthStatus> {
  const { connectorId, relayBaseUrl, adminToken } = await resolveRelayAdminContextForProject(options);
  const data = await callRelayAdmin(
    relayBaseUrl,
    adminToken,
    "GET",
    `/admin/connectors/${encodeURIComponent(connectorId)}/oauth`
  );
  const rawStatic =
    data.staticClient && typeof data.staticClient === "object"
      ? (data.staticClient as Record<string, unknown>)
      : null;
  const rawGrants = Array.isArray(data.grants) ? (data.grants as Array<Record<string, unknown>>) : [];
  return {
    connectorId,
    relayBaseUrl,
    authMode: data.authMode === "oauth" ? "oauth" : "bearer",
    authGeneration: typeof data.authGeneration === "string" ? data.authGeneration : null,
    staticClient: rawStatic
      ? {
          clientId: String(rawStatic.clientId ?? ""),
          clientName: typeof rawStatic.clientName === "string" ? rawStatic.clientName : null,
          createdAt: toIsoTimestamp(rawStatic.createdAt)
        }
      : null,
    grants: rawGrants.map((grant) => ({
      grantId: String(grant.grantId ?? ""),
      clientId: String(grant.clientId ?? ""),
      clientName: typeof grant.clientName === "string" ? grant.clientName : null,
      scope: typeof grant.scope === "string" ? grant.scope : "mcp",
      createdAt: toIsoTimestamp(grant.createdAt),
      lastUsedAt: toIsoTimestamp(grant.lastUsedAt),
      expiresAt: toIsoTimestamp(grant.expiresAt)
    }))
  };
}

export async function createRelayStaticOAuthClient(
  options: Pick<
    BridgeStartOptions,
    | "projectRoot"
    | "stateDir"
    | "relayBaseUrl"
    | "relayConnectorId"
    | "relayAdminToken"
    | "relayAdminTokenEnv"
    | "trustedRelayBaseUrls"
    | "allowInheritedRelayAdminToken"
  > & { clientName?: string; allowVertexRedirect?: boolean }
): Promise<RelayStaticOAuthClientCreated> {
  const { connectorId, relayBaseUrl, adminToken } = await resolveRelayAdminContextForProject(options);
  const body: Record<string, unknown> = {};
  if (options.clientName?.trim()) body.clientName = options.clientName.trim();
  if (options.allowVertexRedirect) body.allowVertexRedirect = true;
  const created = await callRelayAdmin(
    relayBaseUrl,
    adminToken,
    "POST",
    `/admin/connectors/${encodeURIComponent(connectorId)}/oauth-client`,
    body
  );
  return {
    connectorId,
    relayBaseUrl,
    clientId: String(created.clientId ?? ""),
    clientSecret: String(created.clientSecret ?? ""),
    clientName: typeof created.clientName === "string" ? created.clientName : null,
    createdAt: toIsoTimestamp(created.createdAt)
  };
}

export async function deleteRelayStaticOAuthClient(
  options: Pick<
    BridgeStartOptions,
    | "projectRoot"
    | "stateDir"
    | "relayBaseUrl"
    | "relayConnectorId"
    | "relayAdminToken"
    | "relayAdminTokenEnv"
    | "trustedRelayBaseUrls"
    | "allowInheritedRelayAdminToken"
  >
): Promise<void> {
  const { connectorId, relayBaseUrl, adminToken } = await resolveRelayAdminContextForProject(options);
  await callRelayAdmin(
    relayBaseUrl,
    adminToken,
    "DELETE",
    `/admin/connectors/${encodeURIComponent(connectorId)}/oauth-client`
  );
}

export async function revokeRelayOAuthGrant(
  options: Pick<
    BridgeStartOptions,
    | "projectRoot"
    | "stateDir"
    | "relayBaseUrl"
    | "relayConnectorId"
    | "relayAdminToken"
    | "relayAdminTokenEnv"
    | "trustedRelayBaseUrls"
    | "allowInheritedRelayAdminToken"
  > & { grantId?: string }
): Promise<void> {
  const { connectorId, relayBaseUrl, adminToken } = await resolveRelayAdminContextForProject(options);
  const suffix = options.grantId?.trim()
    ? `/admin/connectors/${encodeURIComponent(connectorId)}/oauth-grants/${encodeURIComponent(options.grantId.trim())}`
    : `/admin/connectors/${encodeURIComponent(connectorId)}/oauth-grants`;
  await callRelayAdmin(relayBaseUrl, adminToken, "DELETE", suffix);
}

async function rotateRelayPairingSecret(
  options: BridgeStartOptions,
  realStateDir: string
): Promise<RelayConnectorState | undefined> {
  const relayStatePath = path.join(realStateDir, "relay-state.json");
  const relayState = await readRelayStateIfExists(relayStatePath);
  if (!relayState?.connectorId || !relayState?.relayBaseUrl) {
    throw new Error("Cannot rotate Worker Relay credentials: missing or invalid relay-state.json.");
  }

  const target = normalizeRelayBaseUrl(relayState.relayBaseUrl);
  const adminTokenEnv = options.relayAdminTokenEnv ?? relayState.adminTokenEnv ?? DEFAULT_RELAY_ADMIN_TOKEN_ENV;
  const adminToken = resolveRelayAdminCredential(target, options, adminTokenEnv);

  const rotated = await callRelayAdmin(
    target.normalizedUrl,
    adminToken,
    "POST",
    `/admin/connectors/${encodeURIComponent(relayState.connectorId)}/rotate`
  );
  const updated: RelayConnectorState = {
    ...relayState,
    relayBaseUrl: target.normalizedUrl,
    adminTokenEnv,
    pairingSecret: String(rotated.pairingSecret ?? ""),
    authMode:
      rotated.authMode === "oauth"
        ? "oauth"
        : rotated.authMode === "bearer"
          ? "bearer"
          : relayState.authMode,
    authGeneration:
      typeof rotated.authGeneration === "string" ? rotated.authGeneration : relayState.authGeneration,
    rotatedAt: typeof rotated.rotatedAt === "string" ? rotated.rotatedAt : undefined
  };
  await writePrivateFileAtomic(realStateDir, "relay-state.json", JSON.stringify(updated, null, 2));
  return updated;
}

async function callRelayAdmin(
  relayBaseUrl: string,
  adminToken: string,
  method: string,
  pathSuffix: string,
  body?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { origin } = normalizeRelayBaseUrl(relayBaseUrl);
  if (!pathSuffix.startsWith("/admin/")) {
    throw new Error(`Refusing to send relay admin credentials to non-admin path: ${pathSuffix}`);
  }
  const url = new URL(pathSuffix, origin).toString();
  let response: Response;
  try {
    response = await proxyAwareFetch(url, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (error) {
    throw new Error(`Relay admin request failed (${method} ${pathSuffix}): ${formatNetworkError(error)}`);
  }
  const text = await response.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message = typeof parsed?.error === "string" ? parsed.error : (text || `HTTP ${response.status}`);
    throw new Error(`Relay admin request failed (${response.status} ${method} ${pathSuffix}): ${message}`);
  }
  return parsed ?? {};
}

async function loadExtensionConfig(configPath: string): Promise<Partial<RuntimeConfig["extensions"]>> {
  const parsed = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
  const value = (parsed?.extensions ?? parsed) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("--extensions-config must contain a JSON object or an { extensions: ... } object");
  }
  return value as Partial<RuntimeConfig["extensions"]>;
}

function defaultAllowedHosts(options: BridgeStartOptions, host: string): string[] {
  const hosts = new Set(["127.0.0.1", "localhost", "*.trycloudflare.com"]);
  const normalizedHost = normalizeHostName(host);
  if (normalizedHost && normalizedHost !== "0.0.0.0" && normalizedHost !== "::") {
    hosts.add(normalizedHost);
  }
  if (options.publicBaseUrl) {
    hosts.add(new URL(options.publicBaseUrl).hostname.toLowerCase());
  }
  return [...hosts];
}

function mergeAllowedHosts(
  baseHosts: string[] | undefined,
  options: BridgeStartOptions,
  host: string
): string[] {
  if (!baseHosts) {
    return defaultAllowedHosts(options, host);
  }
  const hosts = new Set(baseHosts);
  if (options.publicBaseUrl) {
    hosts.add(new URL(options.publicBaseUrl).hostname.toLowerCase());
  }
  return [...hosts];
}

function normalizeHostName(value: string): string {
  const text = value.trim().toLowerCase();
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    return end >= 0 ? text.slice(1, end) : text;
  }
  return text.replace(/:\d+$/, "");
}

function parseBool(value: boolean | string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value === "boolean") return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return defaultValue;
}

function splitList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value.map((entry) => entry.trim()).filter(Boolean);
  return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

async function readRegularJsonIfExists(filePath: string): Promise<unknown> {
  try {
    const handle = await openRegularFile(filePath, { singleLink: true, privateOwner: true });
    try {
      const stat = await handle.stat();
      const maxBytes = 4 * 1024 * 1024;
      if (stat.size > maxBytes) return;
      const bytes = await readBoundedFile(handle, stat.size + 1);
      if (bytes.length !== stat.size) return;
      return JSON.parse(bytes.toString("utf8")) as unknown;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function readParsedConfigIfExists(filePath: string): Promise<RuntimeConfig | undefined> {
  const parsed = await readRegularJsonIfExists(filePath);
  if (!parsed) return undefined;
  const validated = ConfigSchema.safeParse(parsed);
  return validated.success ? validated.data : undefined;
}

async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function tailTextIfExists(filePath: string, maxLines: number): Promise<string> {
  const text = await readTextIfExists(filePath);
  if (!text.trim()) return "";
  return text.trimEnd().split(/\r?\n/).slice(-maxLines).join("\n");
}

function openRegularAppendLog(logPath: string): number {
  const noFollowFlag = fsSync.constants.O_NOFOLLOW ?? 0;
  if (noFollowFlag === 0) {
    try {
      const existing = fsSync.lstatSync(logPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing to open symlinked or non-regular log file: ${logPath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  const flags =
    fsSync.constants.O_WRONLY |
    fsSync.constants.O_CREAT |
    fsSync.constants.O_APPEND |
    noFollowFlag;
  let fd: number;
  try {
    fd = fsSync.openSync(logPath, flags, 0o600);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ELOOP") {
      throw new Error(`Refusing to open symlinked log file: ${logPath}`);
    }
    throw error;
  }
  try {
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to open non-regular log file: ${logPath}`);
    }
    if (process.platform !== "win32") {
      try {
        fsSync.fchmodSync(fd, 0o600);
      } catch {
        // Ignore filesystems that reject fchmod.
      }
    }
    return fd;
  } catch (error) {
    closeFdQuietly(fd);
    throw error;
  }
}

function spawnDetachedWithLogs(
  command: string,
  args: string[],
  options: Omit<SpawnOptions, "detached" | "stdio">,
  outPath: string,
  errPath: string,
  ipc = false
): ChildProcess {
  const outFd = openRegularAppendLog(outPath);
  let errFd: number | undefined;
  try {
    errFd = openRegularAppendLog(errPath);
    return spawn(command, args, {
      ...options,
      detached: true,
      stdio: ipc ? ["ignore", outFd, errFd, "ipc"] : ["ignore", outFd, errFd]
    });
  } finally {
    closeFdQuietly(outFd);
    if (errFd !== undefined) closeFdQuietly(errFd);
  }
}

function closeFdQuietly(fd: number): void {
  try {
    fsSync.closeSync(fd);
  } catch {
    // Descriptor may already be closed.
  }
}

async function getFileSizeOrZero(filePath: string): Promise<number> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return 0;
    return stat.size;
  } catch {
    return 0;
  }
}

async function readTextFromOffsetIfExists(filePath: string, offset: number): Promise<string> {
  let handle: fs.FileHandle;
  const noFollowFlag = fsSync.constants.O_NOFOLLOW ?? 0;
  try {
    handle = await fs.open(filePath, fsSync.constants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return "";
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return "";
    const { size } = stat;
    const safeOffset = offset <= size ? offset : 0;
    const remaining = size - safeOffset;
    if (remaining <= 0) return "";
    const buffer = Buffer.alloc(remaining);
    await handle.read(buffer, 0, remaining, safeOffset);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

function matchesConfigFlag(commandLine: string, candidatePath: string): boolean {
  for (const prefix of [`--config=${candidatePath}`, `--config ${candidatePath}`]) {
    let index = commandLine.indexOf(prefix);
    while (index !== -1) {
      const afterChar = commandLine[index + prefix.length];
      if (afterChar === undefined || /\s/.test(afterChar)) {
        return true;
      }
      index = commandLine.indexOf(prefix, index + 1);
    }
  }
  return false;
}

async function verifyStateOwnership(
  state: BridgeState,
  ownership: ProcessOwnership
): Promise<{ ok: boolean; rawConfigPath: string; canonicalConfigPath: string }> {
  const [canonicalExpectedRoot, canonicalStateRoot, canonicalStateConfig] =
    await Promise.all([
      canonicalizePath(ownership.projectRoot),
      canonicalizePath(state.projectRoot),
      canonicalizePath(state.configPath)
    ]);
  const result = { ok: false, rawConfigPath: state.configPath, canonicalConfigPath: canonicalStateConfig };
  if (canonicalStateRoot !== canonicalExpectedRoot) return result;
  try {
    const expected = await managedConfigPath(ownership.projectRoot, ownership.stateDir, ownership.explicitConfigPath ?? state.configPath);
    if (expected !== canonicalStateConfig || expected !== state.configPath) return result;
    await assertPrivateStateDirectory(path.dirname(expected));
    return { ...result, ok: true };
  } catch {
    return result;
  }
}

async function inspectProcessCommand(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CommandLine`],
        { timeout: 2000 }
      );
      const line = stdout.trim();
      return line || undefined;
    }
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "args="], { timeout: 2000 });
    const line = stdout.trim();
    return line || undefined;
  } catch {
    return undefined;
  }
}

async function isManagedRuntimeRunning(state: BridgeState, ownership: ProcessOwnership): Promise<boolean> {
  const pid = state.runtime?.pid;
  if (!pid || !isProcessRunning(pid)) return false;
  const verified = await verifyStateOwnership(state, ownership);
  if (!verified.ok) return false;
  const commandLine = await inspectProcessCommand(pid);
  if (!commandLine) return false;
  const normalizedConfig = path.resolve(verified.rawConfigPath);
  const configMatches =
    matchesConfigFlag(commandLine, normalizedConfig) ||
    matchesConfigFlag(commandLine, verified.canonicalConfigPath);
  return commandLine.includes("index.js") && configMatches;
}

async function isManagedTunnelRunning(state: BridgeState, ownership: ProcessOwnership): Promise<boolean> {
  const pid = state.tunnel?.pid;
  if (!pid || !isProcessRunning(pid)) return false;
  const verified = await verifyStateOwnership(state, ownership);
  if (!verified.ok) return false;
  const commandLine = await inspectProcessCommand(pid);
  if (!commandLine) return false;
  if (state.tunnel.mode === "cloudflare") {
    return (
      commandLine.includes("cloudflared") &&
      commandLine.includes("tunnel") &&
      commandLine.includes(state.localMcpUrl)
    );
  }
  if (state.tunnel.mode === "worker-relay") {
    const normalizedConfig = path.resolve(verified.rawConfigPath);
    const configMatches =
      matchesConfigFlag(commandLine, normalizedConfig) ||
      matchesConfigFlag(commandLine, verified.canonicalConfigPath);
    return commandLine.includes("relayRunner.js") && configMatches;
  }
  return false;
}

function isProcessRunning(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopProcess(pid: number | undefined): boolean {
  if (!pid || !isProcessRunning(pid)) return false;
  try {
    if (process.platform === "win32") {
      process.kill(pid, "SIGTERM");
    } else {
      process.kill(-pid, "SIGTERM");
    }
    return true;
  } catch {
    try {
      process.kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) return true;
    await sleep(100);
  }
  return !isProcessRunning(pid);
}

export function commandExists(command: string): boolean {
  const pathValue = process.env.PATH ?? "";
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const directory of pathValue.split(path.delimiter)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`);
      if (fsSync.existsSync(candidate)) return true;
    }
  }
  return false;
}

function portFromUrl(url: string | undefined): number {
  if (!url) return DEFAULT_MCP_PORT;
  const parsedPort = new URL(url).port;
  return parsedPort ? Number(parsedPort) : DEFAULT_MCP_PORT;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
