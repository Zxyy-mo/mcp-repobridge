import { loadConfig, type RuntimeConfig } from "./config/config.js";
import { createMcpServer } from "./server/mcpServer.js";

async function main() {
  const args = process.argv.slice(2);
  const configPath = parseFlagValue(args, "config") ?? "examples/config.example.json";
  const transportOverride = parseTransportOverride(parseFlagValue(args, "transport"));
  const loadedConfig = await loadConfig(configPath);
  const config: RuntimeConfig = transportOverride
    ? {
      ...loadedConfig,
      server: {
        ...loadedConfig.server,
        transport: transportOverride
      }
    }
    : loadedConfig;
  const running = await createMcpServer(config);
  if (running) {
    if (config.safetyMode === "workspace-direct-edit") {
      const stop = () => void running.close().then(() => process.exit(0), () => process.exit(1));
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    }
    console.error(`mcp-repobridge listening on ${running.url}`);
    process.send?.({ type: "mcp-runtime-ready", url: running.url });
  }
}

function parseFlagValue(args: string[], flagName: string): string | undefined {
  const prefix = `--${flagName}=`;
  const equalsArg = args.find((arg) => arg.startsWith(prefix));
  if (equalsArg) return equalsArg.slice(prefix.length);
  const flagIndex = args.indexOf(`--${flagName}`);
  if (flagIndex >= 0 && args[flagIndex + 1]) return args[flagIndex + 1];
  return undefined;
}

function parseTransportOverride(value: string | undefined): RuntimeConfig["server"]["transport"] | undefined {
  if (!value) return undefined;
  if (value === "stdio" || value === "streamable-http") return value;
  throw new Error(`Unsupported --transport value: ${value}. Expected "stdio" or "streamable-http".`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
