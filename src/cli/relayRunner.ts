#!/usr/bin/env node
import { loadConfig } from "../config/config.js";
import { runRelayRunner } from "../relay/runnerClient.js";

type CliOptions = {
  config?: string;
};

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options.config) {
    printUsage();
    process.exit(1);
  }

  const config = await loadConfig(options.config);
  if (!config.relay.enabled) {
    throw new Error(
      "relay.enabled is false in the runtime config. Start the bridge with --tunnel worker-relay to enable it."
    );
  }
  if (!config.relay.connectorId || !config.relay.relayBaseUrl) {
    throw new Error("relay.connectorId and relay.relayBaseUrl must both be set in the runtime config.");
  }
  const pairingSecret = process.env[config.relay.pairingSecretEnv];
  if (!pairingSecret) {
    throw new Error(`Missing pairing secret environment variable: ${config.relay.pairingSecretEnv}`);
  }
  const requiresLocalRelaySecret =
    config.server.authMode === "relay-jwt" || config.relay.authMode === "oauth";
  const localRelaySecret = process.env[config.relay.localAuthHeaderEnv]?.trim() || undefined;
  if (requiresLocalRelaySecret && !localRelaySecret) {
    throw new Error(
      `Missing local relay auth secret environment variable: ${config.relay.localAuthHeaderEnv}`
    );
  }
  const localMcpUrl = config.relay.localMcpUrl ?? `http://${config.server.host}:${config.server.port}/mcp`;

  const controller = new AbortController();
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    controller.abort();
    // Best-effort graceful shutdown (closes the relay WebSocket cleanly).
    // If anything (a lingering socket, an in-flight fetch) keeps the event
    // loop alive past this grace period, exit anyway so process managers
    // and `secure_bridge.mjs stop`'s wait-for-exit do not hang.
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await runRelayRunner({
    connectorId: config.relay.connectorId,
    relayBaseUrl: config.relay.relayBaseUrl,
    ...(config.relay.proxyUrl ? { proxyUrl: config.relay.proxyUrl } : {}),
    pairingSecret,
    localMcpUrl,
    ...(localRelaySecret ? { localRelaySecret } : {}),
    reconnectMinDelayMs: config.relay.reconnectMinDelayMs,
    reconnectMaxDelayMs: config.relay.reconnectMaxDelayMs,
    headTimeoutMs: config.relay.headTimeoutMs,
    heartbeatIntervalMs: config.relay.heartbeatIntervalMs,
    heartbeatTimeoutMs: config.relay.heartbeatTimeoutMs,
    signal: controller.signal,
    log: (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)
  });
}

function parseArgs(args: string[]): CliOptions {
  if (args[0] === "--") {
    args = args.slice(1);
  }
  const options: CliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const { key, value, consumedNext } = readOption(arg, args[index + 1]);
    if (consumedNext) index += 1;
    if (key === "config") {
      options.config = value;
    } else {
      throw new Error(`Unknown option: --${key}`);
    }
  }
  return options;
}

function readOption(arg: string, next: string | undefined): { key: string; value: string; consumedNext: boolean } {
  if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
  const equalsIndex = arg.indexOf("=");
  if (equalsIndex >= 0) {
    return { key: arg.slice(2, equalsIndex), value: arg.slice(equalsIndex + 1), consumedNext: false };
  }
  if (!next || next.startsWith("--")) throw new Error(`Missing value for ${arg}`);
  return { key: arg.slice(2), value: next, consumedNext: true };
}

function printUsage(): void {
  process.stdout.write(`Usage:
  node dist/cli/relayRunner.js --config <runtime.config.json>

Connects to the Worker relay configured under "relay" in runtime.config.json
and forwards proxied MCP requests to this machine's local MCP HTTP server.
Requires the pairing secret in the environment variable named by
relay.pairingSecretEnv (default SECURE_MCP_RELAY_PAIRING_SECRET).
`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
