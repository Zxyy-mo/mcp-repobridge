import { CLIENT_PRESET_SETTINGS } from "../../../src/control/clientPresetSettings";
import type { BridgeConfigSummary, ClientPreset, ClientSnippetsBundle, RelayAuthMode, SafetyMode, TunnelMode } from "./api";

export { CLIENT_PRESET_SETTINGS };

export type ClientPresetOption = {
  id: ClientPreset;
  title: string;
  shortLabel: string;
  badge: string;
  badgeVariant: "success" | "info" | "outline";
  description: string;
  recommendedTunnel: TunnelMode;
  recommendedRelayAuthMode: RelayAuthMode;
};

export const CLIENT_PRESETS: ClientPresetOption[] = [
  {
    id: "gemini-superassistant",
    title: "Gemini Web / AI Studio（经 MCP-SuperAssistant）",
    shortLabel: "Gemini · 扩展",
    badge: "需 Chrome 扩展 · 零公网 · 模拟调用",
    badgeVariant: "success",
    description:
      "适合未开通 devmode 或坚持零公网暴露；兼容独立第三方开源扩展 MCP-SuperAssistant (MIT)，自动启用精简 6~9 工具与 64KB 预算。",
    recommendedTunnel: "none",
    recommendedRelayAuthMode: "bearer"
  },
  {
    id: "gemini-devmode",
    title: "Gemini 官方 DevMode / Connected Apps",
    shortLabel: "Gemini · DevMode",
    badge: "免扩展 · 原生 FC · OAuth 2.1",
    badgeVariant: "info",
    description:
      "适合已开通 gemini.google.com/devmode 的个人账号；搭配 Cloudflare Worker Relay 自动开启按项目隔离的 OAuth 2.1 (PKCE + DCR / 手动 Client) 与本地公钥验签。",
    recommendedTunnel: "worker-relay",
    recommendedRelayAuthMode: "oauth"
  },
  {
    id: "chatgpt",
    title: "ChatGPT / 通用 Streamable HTTP MCP",
    shortLabel: "ChatGPT / 远端",
    badge: "免扩展 · 原生 FC · 通用远端",
    badgeVariant: "outline",
    description:
      "兼容 ChatGPT 或其他支持 Bearer Token 的远端 Streamable HTTP 客户端，配合 Quick Tunnel 或 Cloudflare Worker Relay 固定 URL 使用。",
    recommendedTunnel: "worker-relay",
    recommendedRelayAuthMode: "bearer"
  }
];

export function presetSettingsToForm(settings: Pick<BridgeConfigSummary,
  "toolProfile" | "toolResultMode" | "sessionMode" | "maxReadBytes" | "maxBatchReadBytes" | "maxOutputBytes"
>) {
  return {
    toolProfile: settings.toolProfile,
    toolResultMode: settings.toolResultMode,
    sessionMode: settings.sessionMode,
    maxReadBytes: String(settings.maxReadBytes),
    maxBatchReadBytes: String(settings.maxBatchReadBytes),
    maxOutputBytes: String(settings.maxOutputBytes)
  };
}

export function presetFormPatch(currentPreset: ClientPreset, nextPreset: ClientPreset) {
  if (currentPreset === nextPreset) return undefined;
  const option = CLIENT_PRESETS.find((item) => item.id === nextPreset);
  if (!option) return undefined;
  return {
    clientPreset: nextPreset,
    tunnel: option.recommendedTunnel,
    relayAuthMode: option.recommendedRelayAuthMode,
    ...presetSettingsToForm(CLIENT_PRESET_SETTINGS[nextPreset])
  };
}

export const SAFETY_MODES: Array<{
  id: SafetyMode;
  title: string;
  shortLabel: string;
  badge: string;
  badgeVariant: "success" | "info" | "warning";
  description: string;
}> = [
  {
    id: "read-only-strict",
    title: "极致只读（禁用全部命令执行 · 新手推荐）",
    shortLabel: "极致只读",
    badge: "最高隔离 · 零 Docker",
    badgeVariant: "success",
    description: "关闭 Docker 沙箱、Handoff 和宿主 MCP。开放工作区只读检索和已启用的文档型 Skills。"
  },
  {
    id: "read-only-sandbox",
    title: "安全只读 + Docker 沙箱验证",
    shortLabel: "只读 + 沙箱",
    badge: "高安全 · 无网副本",
    badgeVariant: "success",
    description: "宿主机零写权限，命令仅在过滤掉敏感文件的一次性 Docker 无网副本中运行，超时 8 秒自动转异步任务。"
  },
  {
    id: "sandbox-plus-handoff",
    title: "只读沙箱 + 本地 Agent Handoff 队列",
    shortLabel: "沙箱 + Handoff",
    badge: "异步派发",
    badgeVariant: "info",
    description: "网页端调研完后可把改动任务写入异步队列，交由本地 Codex / CLI Worker 在带漂移检测的环境下实现。"
  },
  {
    id: "workspace-direct-edit",
    title: "工作区直改（云端模型）",
    shortLabel: "工作区直改",
    badge: "直接写入",
    badgeVariant: "warning",
    description: "允许此项目已授权的 MCP 客户端直接创建、修改、移动和删除项目文件。改动保存到本机，无需逐次确认。"
  }
];

export const TUNNEL_MODES: Array<{
  id: TunnelMode;
  title: string;
  shortLabel: string;
  description: string;
}> = [
  {
    id: "none",
    title: "仅本机 127.0.0.1",
    shortLabel: "仅本机",
    description: "零公网暴露，搭配第三方 Chrome 扩展 MCP-SuperAssistant 在本机中转使用。"
  },
  {
    id: "cloudflare",
    title: "Cloudflare Quick Tunnel",
    shortLabel: "Quick Tunnel",
    description: "自动生成临时 HTTPS 域名（需本机安装 cloudflared），适合快速测试 DevMode。"
  },
  {
    id: "worker-relay",
    title: "Cloudflare Worker Relay",
    shortLabel: "Worker Relay",
    description: "固定多项目公网 URL、本机零入站端口，重启不换地址（需已部署 relay/ Worker）。"
  },
  {
    id: "external",
    title: "外部自建反向代理",
    shortLabel: "外部反代",
    description: "使用你自己的 Nginx / Caddy / Tailscale Funnel 公网域名。"
  }
];

export const READ_ONLY_TOOL_SET = new Set([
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
  "audit_log_tail",
  "extension_discover",
  "skill_read",
  "codex_task_list",
  "codex_task_status",
  "codex_task_tail"
]);

export function presetShortLabel(preset: ClientPreset | undefined): string {
  if (preset === "local-cli") return "本地 CLI";
  return CLIENT_PRESETS.find((item) => item.id === preset)?.shortLabel ?? "Gemini · 扩展";
}

export function safetyShortLabel(mode: SafetyMode | undefined): string {
  return SAFETY_MODES.find((item) => item.id === mode)?.shortLabel ?? "极致只读";
}

export function tunnelShortLabel(mode: string | undefined): string {
  return TUNNEL_MODES.find((item) => item.id === mode)?.shortLabel ?? (mode || "仅本机");
}

export const UNSTARTED_TOKEN_SENTINEL = "<START_BRIDGE_TO_GENERATE_TOKEN>";
export const OAUTH_MANAGED_TOKEN_SENTINEL = "<OAUTH_2_1_MANAGED_BY_RELAY>";

export function normalizeUrlOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) return null;
    if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function maskTokenString(token: string): string {
  if (!token || token === UNSTARTED_TOKEN_SENTINEL || token === OAUTH_MANAGED_TOKEN_SENTINEL) return token;
  if (token.length <= 12) return "••••••••";
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

export function maskJsonAuthHeadersSynchronously(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const redactHeaders = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) redactHeaders(item);
        return;
      }
      const record = node as Record<string, unknown>;
      for (const [key, val] of Object.entries(record)) {
        if (key.toLowerCase() === "authorization" && typeof val === "string") {
          const bearerMatch = /^Bearer\s+(.+)$/i.exec(val);
          if (bearerMatch) {
            record[key] = `Bearer ${maskTokenString(bearerMatch[1])}`;
          }
        } else {
          redactHeaders(val);
        }
      }
    };
    redactHeaders(parsed);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return rawJson.replace(/Bearer\s+([^\s"'\\]+)/gi, (_match, rawToken: string) => `Bearer ${maskTokenString(rawToken)}`);
  }
}

export function maskSnippetsSynchronously(bundle: ClientSnippetsBundle): ClientSnippetsBundle {
  return {
    ...bundle,
    superAssistantHttpConfig: maskJsonAuthHeadersSynchronously(bundle.superAssistantHttpConfig),
    antigravityMcpConfig: maskJsonAuthHeadersSynchronously(bundle.antigravityMcpConfig),
    geminiCliSettingsConfig: maskJsonAuthHeadersSynchronously(bundle.geminiCliSettingsConfig),
    bearerToken: maskTokenString(bundle.bearerToken)
  };
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
