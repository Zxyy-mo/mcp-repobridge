import path from "node:path";
import { REPO_ROOT, type BridgeStatusSnapshot } from "./bridgeController.js";

export type ClientSnippetsBundle = {
  authMode: "static-bearer" | "relay-jwt";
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

const READ_ONLY_AUTO_EXECUTE_TOOLS = [
  "read_file",
  "read_files",
  "list_directory",
  "grep_files",
  "find_files",
  "project_task_list",
  "sandbox_status",
  "sandbox_task_status",
  "sandbox_task_tail",
  "workspace_bootstrap",
  "workspace_info",
  "audit_log_tail"
] as const;

export function shellQuotePath(filePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `"${filePath.replace(/"/g, '""').replace(/%/g, "%%")}"`;
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

export function superAssistantProxyCommand(configFile = "./mcp-superassistant.config.json"): string {
  return `npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ${shellQuotePath(configFile)} --outputTransport streamableHttp`;
}

export function generateClientSnippets(
  status: BridgeStatusSnapshot,
  options: { projectRoot: string; maskSecret?: boolean; repoRoot?: string }
): ClientSnippetsBundle {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const runtimeEntry = path.join(repoRoot, "dist", "index.js");
  const configPath = status.configPath;
  const authMode: "static-bearer" | "relay-jwt" =
    status.configSummary?.authMode === "relay-jwt" || status.relayAuthMode === "oauth"
      ? "relay-jwt"
      : "static-bearer";
  const remoteHttpEndpoint = status.publicMcpUrl ?? status.localMcpUrl ?? "http://127.0.0.1:8765/mcp";
  const rawToken =
    authMode === "relay-jwt"
      ? "<OAUTH_2_1_MANAGED_BY_RELAY>"
      : (status.token ?? "<START_BRIDGE_TO_GENERATE_TOKEN>");
  const bearerToken =
    authMode === "relay-jwt"
      ? rawToken
      : options.maskSecret && status.token
        ? maskToken(status.token)
        : rawToken;
  const oauthProtectedResourceUrl =
    authMode === "relay-jwt" && status.relayBaseUrl && status.relayConnectorId
      ? `${status.relayBaseUrl.replace(/\/+$/, "")}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(status.relayConnectorId)}`
      : undefined;
  const activeToolSet = new Set(status.toolNames ?? READ_ONLY_AUTO_EXECUTE_TOOLS);
  const superAssistantReadOnlyAllowlist = READ_ONLY_AUTO_EXECUTE_TOOLS.filter((name) => activeToolSet.has(name));

  const superAssistantStdioConfig = configPath ? JSON.stringify(
    {
      mcpServers: {
        "mcp-repobridge": {
          command: "node",
          args: [runtimeEntry, `--config=${configPath}`, "--transport=stdio"]
        }
      }
    },
    null,
    2
  ) : "";

  const superAssistantHttpConfig = JSON.stringify(
    {
      mcpServers: {
        "mcp-repobridge": {
          type: "streamable-http",
          url: remoteHttpEndpoint,
          headers: {
            Authorization: `Bearer ${bearerToken}`
          }
        }
      }
    },
    null,
    2
  );

  const antigravityMcpConfig = JSON.stringify(
    {
      mcpServers: {
        "mcp-repobridge": {
          serverUrl: remoteHttpEndpoint,
          headers: {
            Authorization: `Bearer ${bearerToken}`
          }
        }
      }
    },
    null,
    2
  );

  const geminiCliSettingsConfig = JSON.stringify(
    {
      mcpServers: {
        "mcp-repobridge": {
          httpUrl: remoteHttpEndpoint,
          headers: {
            Authorization: `Bearer ${bearerToken}`
          }
        }
      }
    },
    null,
    2
  );

  const stdioCommandPreview = configPath
    ? `node ${shellQuotePath(runtimeEntry)} --config=${shellQuotePath(configPath)} --transport=stdio`
    : "";

  return {
    authMode,
    superAssistantStdioConfig,
    superAssistantHttpConfig,
    superAssistantProxyCommand: superAssistantProxyCommand(),
    superAssistantReadOnlyAllowlist,
    antigravityMcpConfig,
    geminiCliSettingsConfig,
    remoteHttpEndpoint,
    bearerToken,
    stdioCommandPreview,
    ...(oauthProtectedResourceUrl ? { oauthProtectedResourceUrl } : {})
  };
}

function maskToken(token: string): string {
  if (token.length <= 10) return "••••••••";
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

export type MultiProjectSnippetEntry = {
  name: string;
  endpointUrl: string;
  token: string;
};

export function toSafeServerKey(name: string, used: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "repo";
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

export function generateMultiProjectSuperAssistantConfig(
  entries: MultiProjectSnippetEntry[],
  options: { maskSecret?: boolean } = {}
): { configJson: string; serverNames: string[] } {
  const usedKeys = new Set<string>();
  const mcpServers: Record<string, unknown> = {};
  const serverNames: string[] = [];
  for (const entry of entries) {
    const key = toSafeServerKey(entry.name, usedKeys);
    serverNames.push(key);
    const tokenValue = options.maskSecret ? maskToken(entry.token) : entry.token;
    mcpServers[key] = {
      type: "streamable-http",
      url: entry.endpointUrl,
      headers: {
        Authorization: `Bearer ${tokenValue}`
      }
    };
  }
  return {
    configJson: JSON.stringify({ mcpServers }, null, 2),
    serverNames
  };
}
