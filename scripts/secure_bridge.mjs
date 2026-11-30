#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const DEFAULT_PORT = 8765;
const DEFAULT_TOKEN_ENV = "SECURE_MCP_TOKEN";
const DEFAULT_RELAY_ADMIN_TOKEN_ENV = "RELAY_ADMIN_TOKEN";
const DEFAULT_RELAY_PAIRING_SECRET_ENV = "SECURE_MCP_RELAY_PAIRING_SECRET";

// The relay admin token can rotate and revoke every connector on the Worker.
// Neither the MCP runtime nor the relay runner needs it, so it is never
// passed down to them even when it is exported in the calling shell.
function childEnv(options, extra) {
  const env = { ...process.env, ...extra };
  for (const name of [DEFAULT_RELAY_ADMIN_TOKEN_ENV, options.relayAdminTokenEnv]) {
    if (name) delete env[name];
  }
  return env;
}
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

async function main() {
  const { action, options } = parseArgs(process.argv.slice(2));
  switch (action) {
    case "start":
      await start(options);
      break;
    case "stop":
      await stop(options);
      break;
    case "status":
      await status(options);
      break;
    case "rotate":
      await rotate(options);
      break;
    default:
      printUsage();
      process.exit(action ? 1 : 0);
  }
}

async function start(options) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const stateDir = path.resolve(options.stateDir ?? path.join(projectRoot, ".secure-mcp"));
  const statePath = path.join(stateDir, "bridge-state.json");
  const existing = await readJsonIfExists(statePath);
  if (existing?.runtime?.pid && isProcessRunning(existing.runtime.pid)) {
    throw new Error(`secure-mcp-runtime already running with pid ${existing.runtime.pid}`);
  }

  const port = Number(options.port ?? DEFAULT_PORT);
  const tokenEnv = options.tokenEnv ?? DEFAULT_TOKEN_ENV;
  const token = options.token ?? randomBytes(32).toString("base64url");
  const tunnelMode = options.tunnel ?? "none";
  if (tunnelMode === "cloudflare" && !commandExists("cloudflared")) {
    throw new Error("cloudflared not found in PATH. Install it or use --tunnel external.");
  }
  const runtimeEntry = path.resolve(options.runtime ?? path.join(REPO_ROOT, "dist", "index.js"));
  if (!fsSync.existsSync(runtimeEntry)) {
    throw new Error(`Runtime entry not found: ${runtimeEntry}. Run npm run build first.`);
  }

  await fs.mkdir(stateDir, { recursive: true });

  // For worker-relay this must happen before runtimeConfig() below, because
  // the resolved connectorId/relayBaseUrl/pairingSecretEnv are written into
  // the same runtime.config.json that dist/cli/relayRunner.js reads.
  let relayConnector;
  if (tunnelMode === "worker-relay") {
    relayConnector = await provisionOrLoadConnector(options, stateDir);
  }

  const configPath = path.resolve(options.config ?? path.join(stateDir, "runtime.config.json"));
  const extensionConfig = options.extensionsConfig
    ? await loadExtensionConfig(path.resolve(options.extensionsConfig))
    : options.extensionConfigValue;
  const config = runtimeConfig(projectRoot, port, tokenEnv, { ...options, extensionConfig }, relayConnector);
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  const outPath = path.join(stateDir, "runtime.out.log");
  const errPath = path.join(stateDir, "runtime.err.log");
  const runtime = spawn(process.execPath, [runtimeEntry, `--config=${configPath}`], {
    cwd: projectRoot,
    env: childEnv(options, { [tokenEnv]: token }),
    detached: true,
    stdio: ["ignore", fsSync.openSync(outPath, "a"), fsSync.openSync(errPath, "a")]
  });
  let tunnel;
  try {
    runtime.unref();
    await sleep(750);
    if (!isProcessRunning(runtime.pid)) {
      const tail = await tailTextIfExists(errPath, 20);
      const detail = tail ? `\n${tail}` : "";
      throw new Error(`secure-mcp-runtime exited during startup. See ${errPath}${detail}`);
    }

    const localMcpUrl = `http://127.0.0.1:${port}/mcp`;
    tunnel = await startTunnel(options, localMcpUrl, stateDir, { projectRoot, configPath, relayConnector });
  } catch (error) {
    if (runtime.pid && isProcessRunning(runtime.pid)) {
      stopProcess(runtime.pid);
      await waitForExit(runtime.pid, 3000);
    }
    throw error;
  }
  const localMcpUrl = `http://127.0.0.1:${port}/mcp`;
  const publicMcpUrl = tunnel.publicMcpUrl
    ?? (tunnel.publicBaseUrl ? `${tunnel.publicBaseUrl.replace(/\/+$/, "")}/mcp` : localMcpUrl);
  const state = {
    startedAt: new Date().toISOString(),
    projectRoot,
    configPath,
    tokenEnv,
    token,
    localMcpUrl,
    publicMcpUrl,
    codexHandoffEnabled: config.codexHandoff.enabled,
    extensionsEnabled: config.extensions.enabled,
    hostMcpEnabled: config.extensions.hostMcpEnabled,
    codexWorkerCommand: config.codexHandoff.enabled
      ? `npm run --silent codex-worker -- --config ${configPath}`
      : undefined,
    runtime: {
      pid: runtime.pid,
      stdout: outPath,
      stderr: errPath
    },
    tunnel
  };
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
  writeJson(state);
}

async function stop(options) {
  const state = await requireState(options);
  const stopped = [];
  if (state.tunnel?.pid) {
    const signaled = stopProcess(state.tunnel.pid);
    stopped.push({ kind: "tunnel", pid: state.tunnel.pid, stopped: signaled, exited: signaled ? await waitForExit(state.tunnel.pid, 3000) : true });
  }
  if (state.runtime?.pid) {
    const signaled = stopProcess(state.runtime.pid);
    stopped.push({ kind: "runtime", pid: state.runtime.pid, stopped: signaled, exited: signaled ? await waitForExit(state.runtime.pid, 3000) : true });
  }
  state.stoppedAt = new Date().toISOString();
  state.stopped = stopped;
  await fs.writeFile(state.__statePath, JSON.stringify(stripInternal(state), null, 2), { mode: 0o600 });
  writeJson({ stopped });
}

async function status(options) {
  const state = await readState(options);
  if (!state) {
    writeJson({ running: false });
    return;
  }
  writeJson({
    running: Boolean(state.runtime?.pid && isProcessRunning(state.runtime.pid)),
    runtimePid: state.runtime?.pid,
    tunnelRunning: Boolean(state.tunnel?.pid && isProcessRunning(state.tunnel.pid)),
    tunnelPid: state.tunnel?.pid,
    tunnelMode: state.tunnel?.mode,
    relayConnectorId: state.tunnel?.connectorId,
    relayBaseUrl: state.tunnel?.relayBaseUrl,
    localMcpUrl: state.localMcpUrl,
    publicMcpUrl: state.publicMcpUrl,
    codexHandoffEnabled: state.codexHandoffEnabled,
    extensionsEnabled: state.extensionsEnabled,
    hostMcpEnabled: state.hostMcpEnabled,
    codexWorkerCommand: state.codexWorkerCommand,
    projectRoot: state.projectRoot,
    startedAt: state.startedAt,
    stoppedAt: state.stoppedAt
  });
}

async function rotate(options) {
  const state = await readState(options);
  const existingRuntimeConfig = state?.configPath
    ? await readJsonIfExists(state.configPath)
    : undefined;
  if (state?.runtime?.pid && isProcessRunning(state.runtime.pid)) {
    await stop(options);
  }
  if (state?.tunnel?.mode === "worker-relay") {
    await rotateRelayPairingSecret({ ...options, projectRoot: options.projectRoot ?? state.projectRoot });
  }
  await start({
    ...options,
    extensionConfigValue: options.extensionsConfig ? undefined : existingRuntimeConfig?.extensions,
    token: randomBytes(32).toString("base64url"),
    projectRoot: options.projectRoot ?? state?.projectRoot,
    port: options.port ?? portFromUrl(state?.localMcpUrl)
  });
}

async function startTunnel(options, localMcpUrl, stateDir, context) {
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
    return startWorkerRelayRunner(options, context.relayConnector, context.projectRoot, context.configPath, stateDir);
  }
  if (tunnelMode !== "cloudflare") {
    throw new Error(`Unsupported tunnel mode: ${tunnelMode}`);
  }
  if (!commandExists("cloudflared")) {
    throw new Error("cloudflared not found in PATH. Install it or use --tunnel external.");
  }

  const outPath = path.join(stateDir, "cloudflared.out.log");
  const errPath = path.join(stateDir, "cloudflared.err.log");
  const child = spawn("cloudflared", ["tunnel", "--url", localMcpUrl], {
    detached: true,
    stdio: ["ignore", fsSync.openSync(outPath, "a"), fsSync.openSync(errPath, "a")]
  });
  child.unref();

  const publicBaseUrl = await waitForCloudflareUrl([outPath, errPath], 30000);
  return {
    mode: "cloudflare",
    pid: child.pid,
    publicBaseUrl,
    stdout: outPath,
    stderr: errPath
  };
}

async function waitForCloudflareUrl(logPaths, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const pattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
  while (Date.now() < deadline) {
    for (const logPath of logPaths) {
      const text = await readTextIfExists(logPath);
      const match = text.match(pattern);
      if (match) return match[0];
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for cloudflared URL. See ${logPaths.join(" and ")}`);
}

// --- Worker relay (optional tunnel mode) -----------------------------------
//
// See docs/13-worker-relay.md. Three distinct secrets are involved and never
// mixed: the MCP bearer token (unchanged, existing behavior), the relay
// admin token (deploy-time secret for the Worker, read from
// options.relayAdminTokenEnv, never written to any state file), and the
// per-connector pairing secret (generated by the Worker, persisted here in
// relay-state.json so re-running `start` in the same project directory
// reuses the same connector id and secret instead of provisioning a new one
// every time).

function startWorkerRelayRunner(options, relayConnector, projectRoot, configPath, stateDir) {
  const runnerEntry = path.resolve(REPO_ROOT, "dist", "cli", "relayRunner.js");
  if (!fsSync.existsSync(runnerEntry)) {
    throw new Error(`Relay runner entry not found: ${runnerEntry}. Run npm run build first.`);
  }
  const outPath = path.join(stateDir, "relay-runner.out.log");
  const errPath = path.join(stateDir, "relay-runner.err.log");
  const child = spawn(process.execPath, [runnerEntry, `--config=${configPath}`], {
    cwd: projectRoot,
    env: childEnv(options, { [relayConnector.pairingSecretEnv]: relayConnector.pairingSecret }),
    detached: true,
    stdio: ["ignore", fsSync.openSync(outPath, "a"), fsSync.openSync(errPath, "a")]
  });
  child.unref();
  const publicMcpUrl = `${relayConnector.relayBaseUrl.replace(/\/+$/, "")}/mcp/${encodeURIComponent(relayConnector.connectorId)}`;
  return {
    mode: "worker-relay",
    pid: child.pid,
    connectorId: relayConnector.connectorId,
    relayBaseUrl: relayConnector.relayBaseUrl,
    publicMcpUrl,
    stdout: outPath,
    stderr: errPath
  };
}

async function provisionOrLoadConnector(options, stateDir) {
  const relayBaseUrl = options.relayBaseUrl;
  if (!relayBaseUrl) {
    throw new Error("--relay-base-url is required with --tunnel worker-relay");
  }
  const pairingSecretEnv = options.relayPairingSecretEnv ?? DEFAULT_RELAY_PAIRING_SECRET_ENV;
  const adminTokenEnv = options.relayAdminTokenEnv ?? DEFAULT_RELAY_ADMIN_TOKEN_ENV;
  const relayStatePath = path.join(stateDir, "relay-state.json");
  const existing = await readJsonIfExists(relayStatePath);
  const wantConnectorId = options.relayConnectorId;

  if (
    existing?.connectorId &&
    existing?.pairingSecret &&
    existing?.relayBaseUrl === relayBaseUrl &&
    (!wantConnectorId || wantConnectorId === existing.connectorId)
  ) {
    return { ...existing, pairingSecretEnv, adminTokenEnv };
  }

  const adminToken = process.env[adminTokenEnv];
  if (!adminToken) {
    throw new Error(
      `Missing relay admin token environment variable: ${adminTokenEnv}. Set it to the value chosen with ` +
      `"wrangler secret put RELAY_ADMIN_TOKEN" when the relay/ Worker was deployed, then re-run this command.`
    );
  }
  const connectorId = wantConnectorId ?? randomBytes(9).toString("base64url");
  const provisioned = await callRelayAdmin(
    relayBaseUrl,
    adminToken,
    "POST",
    `/admin/connectors/${encodeURIComponent(connectorId)}`,
    options.relayLabel ? { label: options.relayLabel } : undefined
  );
  const relayState = {
    connectorId,
    relayBaseUrl,
    pairingSecret: provisioned.pairingSecret,
    pairingSecretEnv,
    adminTokenEnv,
    createdAt: provisioned.createdAt
  };
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(relayStatePath, JSON.stringify(relayState, null, 2), { mode: 0o600 });
  return relayState;
}

async function rotateRelayPairingSecret(options) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const stateDir = path.resolve(options.stateDir ?? path.join(projectRoot, ".secure-mcp"));
  const relayStatePath = path.join(stateDir, "relay-state.json");
  const relayState = await readJsonIfExists(relayStatePath);
  if (!relayState?.connectorId || !relayState?.relayBaseUrl) return;

  const adminTokenEnv = options.relayAdminTokenEnv ?? relayState.adminTokenEnv ?? DEFAULT_RELAY_ADMIN_TOKEN_ENV;
  const adminToken = process.env[adminTokenEnv];
  if (!adminToken) {
    throw new Error(`Missing relay admin token environment variable: ${adminTokenEnv}`);
  }
  const rotated = await callRelayAdmin(
    relayState.relayBaseUrl,
    adminToken,
    "POST",
    `/admin/connectors/${encodeURIComponent(relayState.connectorId)}/rotate`
  );
  const updated = { ...relayState, adminTokenEnv, pairingSecret: rotated.pairingSecret, rotatedAt: rotated.rotatedAt };
  await fs.writeFile(relayStatePath, JSON.stringify(updated, null, 2), { mode: 0o600 });
}

async function callRelayAdmin(relayBaseUrl, adminToken, method, pathSuffix, body) {
  const url = `${relayBaseUrl.replace(/\/+$/, "")}${pathSuffix}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${adminToken}`,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message = parsed?.error ?? text ?? `HTTP ${response.status}`;
    throw new Error(`Relay admin request failed (${response.status} ${method} ${pathSuffix}): ${message}`);
  }
  return parsed ?? {};
}

function runtimeConfig(projectRoot, port, tokenEnv, options, relayConnector) {
  if (options.mountMode && options.mountMode !== "ro") {
    throw new Error("--mount-mode rw is no longer supported; the sandbox always uses a filtered ephemeral workspace copy");
  }
  const extensionDefaults = {
    enabled: options.extensions === "true" || options.enableExtensions === "true",
    hostMcpEnabled: options.hostMcp === "true" || options.hostMcpEnabled === "true",
    skillDirs: splitList(options.skillDirs) ?? [],
    maxSkills: Number(options.maxSkills ?? 100),
    maxSkillBytes: Number(options.maxSkillBytes ?? 131072),
    discoveryTtlMs: Number(options.extensionDiscoveryTtlMs ?? 300000),
    connectTimeoutMs: Number(options.mcpConnectTimeoutMs ?? 10000),
    callTimeoutMs: Number(options.mcpCallTimeoutMs ?? 60000),
    maxResultBytes: Number(options.extensionMaxResultBytes ?? 262144),
    maxToolsPerServer: Number(options.maxToolsPerMcpServer ?? 100),
    maxConcurrentMcpProcesses: Number(options.maxConcurrentMcpProcesses ?? 4),
    safeEnvKeys: splitList(options.extensionSafeEnvKeys) ?? [
      "PATH", "HOME", "USER", "USERNAME", "LANG", "LC_ALL", "TERM", "TMPDIR", "TEMP", "TMP"
    ],
    mcpServers: []
  };
  return {
    server: {
      host: options.host ?? "127.0.0.1",
      port,
      transport: "streamable-http",
      authTokenEnv: tokenEnv,
      allowedOrigins: splitList(options.allowedOrigins) ?? ["https://chatgpt.com", "https://chat.openai.com"],
      allowedHosts: splitList(options.allowedHosts) ?? defaultAllowedHosts(options, options.host ?? "127.0.0.1"),
      maxSessions: Number(options.maxSessions ?? 100),
      sessionTtlMs: Number(options.sessionTtlMs ?? 1800000)
    },
    workspace: {
      root: projectRoot,
      containerPath: options.containerPath ?? "/workspace",
      defaultMountMode: "ro",
      maxReadBytes: Number(options.maxReadBytes ?? 1048576),
      maxHashBytes: Number(options.maxHashBytes ?? 16777216),
      maxBatchReadBytes: Number(options.maxBatchReadBytes ?? 4194304),
      maxBatchReadItems: Number(options.maxBatchReadItems ?? 20),
      maxDirectoryEntries: Number(options.maxDirectoryEntries ?? 1000)
    },
    sandbox: {
      containerName: options.containerName ?? "secure-mcp-sandbox",
      image: options.image ?? "secure-mcp-sandbox:latest",
      startMode: options.sandboxStartMode ?? "on-demand",
      network: options.network ?? "none",
      memory: options.memory ?? "2g",
      cpus: options.cpus ?? "2",
      pidsLimit: Number(options.pidsLimit ?? 256),
      user: options.user ?? "1000:1000",
      readOnlyRootfs: options.readOnlyRootfs !== "false",
      tmpfs: splitList(options.tmpfs) ?? ["/tmp:rw,nosuid,nodev,size=512m"],
      timeoutMs: Number(options.timeoutMs ?? 30000),
      maxOutputBytes: Number(options.maxOutputBytes ?? 200000),
      taskPath: options.sandboxTaskPath ?? ".secure-mcp/sandbox-tasks",
      commandYieldMs: Number(options.commandYieldMs ?? 8000),
      maxTaskLogBytes: Number(options.maxTaskLogBytes ?? 1048576),
      taskCancelGraceMs: Number(options.taskCancelGraceMs ?? 2000)
    },
    policy: {
      allowExec: options.allowExec !== "false",
      execMode: options.execMode ?? "denylist",
      allowedCommands: splitList(options.allowedCommands),
      denyNetworkCommands: options.denyNetworkCommands !== "false",
      denyDockerInsideContainer: options.denyDockerInsideContainer !== "false",
      denySecretsRead: options.denySecretsRead !== "false"
    },
    audit: {
      enabled: options.auditEnabled !== "false",
      path: options.auditPath ?? ".secure-mcp/audit.log"
    },
    extensions: {
      ...extensionDefaults,
      ...(options.extensionConfig ?? {})
    },
    codexHandoff: {
      enabled: options.codexHandoff === "true" || options.enableCodexHandoff === "true",
      queuePath: options.codexQueuePath ?? ".secure-mcp/codex-tasks",
      maxPromptBytes: Number(options.codexMaxPromptBytes ?? 24000),
      maxResultBytes: Number(options.codexMaxResultBytes ?? 200000),
      maxTasksListed: Number(options.codexMaxTasksListed ?? 50),
      taskTimeoutMs: Number(options.codexTaskTimeoutMs ?? 1800000),
      workerPollIntervalMs: Number(options.codexWorkerPollIntervalMs ?? 5000),
      workerHeartbeatIntervalMs: Number(options.codexWorkerHeartbeatIntervalMs ?? 5000),
      workerHeartbeatTtlMs: Number(options.codexWorkerHeartbeatTtlMs ?? 15000),
      cancellationPollIntervalMs: Number(options.codexCancellationPollIntervalMs ?? 1000),
      cancellationGraceMs: Number(options.codexCancellationGraceMs ?? 2000),
      failOnContextDrift: options.codexFailOnContextDrift !== "false",
      codexCommand: options.codexCommand ?? "codex",
      codexArgs: splitList(options.codexArgs) ?? [
        "exec",
        "--sandbox",
        "workspace-write",
        "--ask-for-approval",
        "never",
        "--json",
        "-"
      ],
      allowedEnvKeys: splitList(options.codexAllowedEnvKeys) ?? [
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
      allowedEnvPrefixes: splitList(options.codexAllowedEnvPrefixes) ?? ["CODEX_"]
    },
    relay: {
      enabled: Boolean(relayConnector),
      connectorId: relayConnector?.connectorId,
      relayBaseUrl: relayConnector?.relayBaseUrl,
      pairingSecretEnv: relayConnector?.pairingSecretEnv ?? options.relayPairingSecretEnv ?? DEFAULT_RELAY_PAIRING_SECRET_ENV,
      localMcpUrl: options.relayLocalMcpUrl,
      reconnectMinDelayMs: Number(options.relayReconnectMinDelayMs ?? 1000),
      reconnectMaxDelayMs: Number(options.relayReconnectMaxDelayMs ?? 30000),
      headTimeoutMs: Number(options.relayHeadTimeoutMs ?? 60000),
      heartbeatIntervalMs: Number(options.relayHeartbeatIntervalMs ?? 25000),
      heartbeatTimeoutMs: Number(options.relayHeartbeatTimeoutMs ?? 75000)
    }
  };
}

async function loadExtensionConfig(configPath) {
  const parsed = JSON.parse(await fs.readFile(configPath, "utf8"));
  const value = parsed?.extensions ?? parsed;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("--extensions-config must contain a JSON object or an { extensions: ... } object");
  }
  return value;
}

function defaultAllowedHosts(options, host) {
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

function normalizeHostName(value) {
  if (!value) return "";
  const text = String(value).trim().toLowerCase();
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    return end >= 0 ? text.slice(1, end) : text;
  }
  return text.replace(/:\d+$/, "");
}

async function requireState(options) {
  const state = await readState(options);
  if (!state) throw new Error("No bridge state found.");
  return state;
}

async function readState(options) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const stateDir = path.resolve(options.stateDir ?? path.join(projectRoot, ".secure-mcp"));
  const statePath = path.join(stateDir, "bridge-state.json");
  const state = await readJsonIfExists(statePath);
  if (!state) return undefined;
  return { ...state, __statePath: statePath };
}

function parseArgs(args) {
  if (args[0] === "--") {
    args = args.slice(1);
  }
  const action = args[0];
  const options = {};
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex >= 0) {
      options[toCamel(arg.slice(2, equalsIndex))] = arg.slice(equalsIndex + 1);
      continue;
    }
    const key = toCamel(arg.slice(2));
    const next = args[index + 1];
    if (!next || next.startsWith("--")) {
      options[key] = "true";
      continue;
    }
    options[key] = next;
    index += 1;
  }
  return { action, options };
}

function toCamel(value) {
  return value.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

function splitList(value) {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  return String(value).split(",").map((entry) => entry.trim()).filter(Boolean);
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readTextIfExists(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

async function tailTextIfExists(filePath, maxLines) {
  const text = await readTextIfExists(filePath);
  if (!text.trim()) return "";
  return text.trimEnd().split(/\r?\n/).slice(-maxLines).join("\n");
}

function isProcessRunning(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopProcess(pid) {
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

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) return true;
    await sleep(100);
  }
  return !isProcessRunning(pid);
}

function commandExists(command) {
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

function portFromUrl(url) {
  if (!url) return DEFAULT_PORT;
  return new URL(url).port || DEFAULT_PORT;
}

function stripInternal(state) {
  const { __statePath, ...publicState } = state;
  return publicState;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(stripInternal(value), null, 2)}\n`);
}

function printUsage() {
  process.stdout.write(`Usage:
  node scripts/secure_bridge.mjs start --project-root <path> [--port 8765] [--tunnel none|external|cloudflare|worker-relay]
  node scripts/secure_bridge.mjs status --project-root <path>
  node scripts/secure_bridge.mjs stop --project-root <path>
  node scripts/secure_bridge.mjs rotate --project-root <path>

Tunnel options:
  --tunnel external --public-base-url https://your-host.example.com
  --tunnel cloudflare
  --tunnel worker-relay --relay-base-url https://your-relay.workers.dev [--relay-connector-id <id>]

Worker relay (stable URL across restarts, see docs/13-worker-relay.md):
  Deploy relay/ once (wrangler secret put RELAY_ADMIN_TOKEN; npm run deploy --prefix relay).
  export RELAY_ADMIN_TOKEN=<same value>
  node scripts/secure_bridge.mjs start --project-root <path> \\
    --tunnel worker-relay --relay-base-url https://your-relay.workers.dev
  "start" also spawns dist/cli/relayRunner.js for you (like it does cloudflared);
  run it by hand only if the runner needs to live on a different host than the
  runtime (node dist/cli/relayRunner.js --config <path>/.secure-mcp/runtime.config.json).

Codex handoff:
  --codex-handoff true
  npm run --silent codex-worker -- --config <project>/.secure-mcp/runtime.config.json

Extension gateway:
  --extensions true --skill-dirs /trusted/skills
  --extensions-config /trusted/extensions.json
  Host MCP execution remains disabled unless hostMcpEnabled=true in trusted config.
`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
