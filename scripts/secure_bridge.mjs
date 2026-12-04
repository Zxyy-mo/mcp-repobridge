#!/usr/bin/env node
import fsSync from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

async function loadController() {
  const controllerPath = path.join(REPO_ROOT, "dist", "control", "bridgeController.js");
  if (!fsSync.existsSync(controllerPath)) {
    throw new Error(`Compiled controller not found: ${controllerPath}. Run npm run build first.`);
  }
  return import(pathToFileURL(controllerPath).href);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const { action, options } = parseArgs(rawArgs);

  if (action === "ui" || action === "studio") {
    await runStudioCli(rawArgs[0] === "--" ? rawArgs.slice(2) : rawArgs.slice(1));
    return;
  }

  switch (action) {
    case "start": {
      const { startBridge } = await loadController();
      const trustedRelayBaseUrls = options.relayBaseUrl ? [options.relayBaseUrl] : undefined;
      const state = await startBridge({ ...options, trustedRelayBaseUrls });
      writeJson(state);
      break;
    }
    case "stop": {
      const { stopBridge } = await loadController();
      const result = await stopBridge(options);
      writeJson(result);
      break;
    }
    case "status": {
      const { getBridgeStatus } = await loadController();
      const snapshot = await getBridgeStatus({ ...options, includeSecret: false });
      writeJson(snapshot);
      break;
    }
    case "rotate": {
      const { rotateBridge } = await loadController();
      const trustedRelayBaseUrls = options.relayBaseUrl ? [options.relayBaseUrl] : undefined;
      const state = await rotateBridge({ ...options, trustedRelayBaseUrls });
      writeJson(state);
      break;
    }
    default:
      printUsage();
      process.exit(action ? 1 : 0);
  }
}

async function runStudioCli(forwardedArgs) {
  const studioEntry = path.join(REPO_ROOT, "dist", "cli", "studioServer.js");
  if (!fsSync.existsSync(studioEntry)) {
    throw new Error(`Compiled studio entry not found: ${studioEntry}. Run npm run build first.`);
  }
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [studioEntry, ...forwardedArgs], {
      stdio: "inherit"
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0 || code === null) resolve();
      else process.exit(code);
    });
  });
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

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printUsage() {
  process.stdout.write(`Usage:
  node scripts/secure_bridge.mjs ui [--project-root <path>] [--port 8766] [--no-open]
  node scripts/secure_bridge.mjs start --project-root <path> [--port 8765] [--tunnel none|external|cloudflare|worker-relay]
  node scripts/secure_bridge.mjs status --project-root <path>
  node scripts/secure_bridge.mjs stop --project-root <path>
  node scripts/secure_bridge.mjs rotate --project-root <path>

Client presets & compatibility options:
  --client-preset gemini-superassistant|gemini-devmode|local-cli|chatgpt
  --safety-mode read-only-sandbox|read-only-strict|sandbox-plus-handoff|workspace-direct-edit
  --tool-profile full|compact
  --tool-result-mode text-and-structured|summary-only
  --session-mode auto|stateful|stateless

Tunnel options:
  --tunnel external --public-base-url https://your-host.example.com
  --tunnel cloudflare
  --tunnel worker-relay --relay-base-url https://your-relay.workers.dev [--relay-connector-id <id>] [--relay-auth-mode bearer|oauth]

Worker relay (stable URL across restarts, see docs/13-worker-relay.md):
  Deploy relay/ once (wrangler secret put RELAY_ADMIN_TOKEN; npm run deploy --prefix relay).
  export RELAY_ADMIN_TOKEN=<same value>
  node scripts/secure_bridge.mjs start --project-root <path> \\
    --tunnel worker-relay --relay-base-url https://your-relay.workers.dev

Codex handoff:
  --codex-handoff true
  npm run --silent codex-worker -- --config <managed-runtime-config-path>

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
