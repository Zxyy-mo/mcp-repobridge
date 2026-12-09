import * as React from "react";
import {
  Check,
  ChevronDown,
  Cloud,
  Eye,
  EyeOff,
  FileOutput,
  KeyRound,
  Play,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Wrench
} from "lucide-react";
import {
  createRelayStaticOAuthClientApi,
  deleteRelayStaticOAuthClientApi,
  fetchRelayOAuthStatusApi,
  revokeRelayOAuthGrantApi,
  type BridgeStatusSnapshot,
  type ClientSnippetsBundle,
  type RelayOAuthStatus,
  type RelayStaticOAuthClientCreated,
  type StudioProject
} from "@/lib/api";
import { OAUTH_MANAGED_TOKEN_SENTINEL, READ_ONLY_TOOL_SET, UNSTARTED_TOKEN_SENTINEL, normalizeUrlOrigin, tunnelShortLabel } from "@/lib/presets";
import { cn } from "@/lib/utils";
import { CopyButton } from "./CopyButton";
import { Alert, Button, CodeBlock, Input, Label, SegmentedControl, StatusDot, type SegmentedOption } from "./ui";

type SuperAssistantTransport = "http" | "stdio";

const TRANSPORT_OPTIONS: ReadonlyArray<SegmentedOption<SuperAssistantTransport>> = [
  { value: "http", label: "HTTP（推荐）" },
  { value: "stdio", label: "stdio" }
];

function validateHttpEndpoint(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function ConnectTab({
  project,
  status,
  snippets,
  revealSecrets,
  busyAction,
  exportedInfo,
  relayBaseUrl,
  relayProxyUrl,
  relayConnectorId,
  relayUrlApproved,
  onStart,
  onToggleSecrets,
  onExportConfig,
  onGoConfig
}: {
  project: StudioProject;
  status: BridgeStatusSnapshot | null;
  snippets: ClientSnippetsBundle | null;
  revealSecrets: boolean;
  busyAction: "start" | "stop" | "rotate" | "export" | null;
  exportedInfo: { filePath: string; proxyCommand: string } | null;
  relayBaseUrl: string;
  relayProxyUrl: string;
  relayConnectorId: string;
  relayUrlApproved: boolean;
  onStart: () => void;
  onToggleSecrets: () => void;
  onExportConfig: (target: "superassistant-http" | "superassistant-stdio") => void;
  onGoConfig: () => void;
}) {
  const isRunning = Boolean(status?.running);
  const exposedTools = status?.toolNames ?? [];
  const isSuperAssistantMode = project.clientPreset === "gemini-superassistant";
  const isOAuthRelayMode = Boolean(
    snippets?.authMode === "relay-jwt" ||
    status?.configSummary?.authMode === "relay-jwt" ||
    status?.relayAuthMode === "oauth" ||
    (project.tunnel === "worker-relay" && project.relayAuthMode === "oauth")
  );
  const [saTransport, setSaTransport] = React.useState<SuperAssistantTransport>("http");
  const [oauthAdminToken, setOauthAdminToken] = React.useState("");
  const [oauthStatus, setOauthStatus] = React.useState<RelayOAuthStatus | null>(null);
  const [createdStaticClient, setCreatedStaticClient] = React.useState<RelayStaticOAuthClientCreated | null>(null);
  const [oauthBusy, setOauthBusy] = React.useState<"status" | "create" | "delete" | "revoke" | null>(null);
  const [oauthError, setOauthError] = React.useState<string | null>(null);
  const [oauthNotice, setOauthNotice] = React.useState<string | null>(null);

  React.useEffect(() => {
    setOauthAdminToken("");
    setOauthStatus(null);
    setCreatedStaticClient(null);
    setOauthError(null);
    setOauthNotice(null);
  }, [project.id]);

  const approvedRelayOrigin = normalizeUrlOrigin(relayBaseUrl);
  const statusRelayOrigin = status?.relayBaseUrl ? normalizeUrlOrigin(status.relayBaseUrl) : null;
  // Never substitute project-owned status.relayBaseUrl under formValues.relayUrlApproved.
  // Approval and credential submission must stay bound to the exact same normalized origin.
  const effectiveRelayBaseUrl = approvedRelayOrigin ?? "";
  const effectiveConnectorId =
    relayConnectorId.trim() ||
    (status?.relayConnectorId && approvedRelayOrigin && statusRelayOrigin === approvedRelayOrigin
      ? status.relayConnectorId
      : "");
  const hasRelayOriginMismatch = Boolean(
    status?.relayBaseUrl && (!approvedRelayOrigin || statusRelayOrigin !== approvedRelayOrigin)
  );

  async function runOAuthAdminAction<T>(
    kind: "status" | "create" | "delete" | "revoke",
    fn: () => Promise<T>
  ): Promise<T | undefined> {
    setOauthError(null);
    setOauthNotice(null);
    if (!effectiveRelayBaseUrl) {
      setOauthError("请先在「模式配置」填写合法的纯源站 Cloudflare Worker Base URL（不含路径、查询参数或片段）。");
      return undefined;
    }
    if (!relayUrlApproved) {
      setOauthError("请先在「模式配置」勾选确认 Cloudflare Worker 源属于你本人。");
      return undefined;
    }
    if (!oauthAdminToken.trim()) {
      setOauthError("请输入 RELAY_ADMIN_TOKEN（仅本次请求使用，绝不落盘）。");
      return undefined;
    }
    setOauthBusy(kind);
    try {
      return await fn();
    } catch (error) {
      setOauthError(error instanceof Error ? error.message : "Worker Relay OAuth 操作失败");
      return undefined;
    } finally {
      setOauthBusy(null);
    }
  }

  async function handleFetchOAuthStatus() {
    const res = await runOAuthAdminAction("status", () =>
      fetchRelayOAuthStatusApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved
      })
    );
    if (res) {
      setOauthStatus(res.oauthStatus);
      setOauthNotice(`已同步当前 Connector（${res.oauthStatus.connectorId}）的 OAuth 2.1 状态。`);
    }
  }

  async function handleCreateStaticClient() {
    const res = await runOAuthAdminAction("create", () =>
      createRelayStaticOAuthClientApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved,
        clientName: `Gemini (${project.name})`
      })
    );
    if (res) {
      setCreatedStaticClient(res.client);
      setOauthNotice("已生成静态 OAuth Client ID 与 Secret（Secret 仅展示这一次，可填入 Gemini 的 Additional settings）。");
      const refreshed = await fetchRelayOAuthStatusApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved
      }).catch(() => undefined);
      if (refreshed) setOauthStatus(refreshed.oauthStatus);
    }
  }

  async function handleDeleteStaticClient() {
    const res = await runOAuthAdminAction("delete", () =>
      deleteRelayStaticOAuthClientApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved
      })
    );
    if (res) {
      setCreatedStaticClient(null);
      setOauthNotice("已删除静态 OAuth Client 并吊销其全部授权会话。");
      const refreshed = await fetchRelayOAuthStatusApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved
      }).catch(() => undefined);
      if (refreshed) setOauthStatus(refreshed.oauthStatus);
    }
  }

  async function handleRevokeGrant(grantId?: string) {
    const res = await runOAuthAdminAction("revoke", () =>
      revokeRelayOAuthGrantApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved,
        grantId
      })
    );
    if (res) {
      setOauthNotice(grantId ? `已立即吊销授权会话 ${grantId}。` : "已立即吊销该项目全部 OAuth 授权会话。");
      const refreshed = await fetchRelayOAuthStatusApi({
        projectRoot: project.projectRoot,
        relayBaseUrl: effectiveRelayBaseUrl,
        relayProxyUrl: relayProxyUrl.trim() || undefined,
        relayConnectorId: effectiveConnectorId || undefined,
        relayAdminToken: oauthAdminToken.trim(),
        approveRelayBaseUrl: relayUrlApproved
      }).catch(() => undefined);
      if (refreshed) setOauthStatus(refreshed.oauthStatus);
    }
  }

  const endpointUrl = snippets?.remoteHttpEndpoint ?? `http://127.0.0.1:${project.port}/mcp`;
  const safeEndpointUrl = validateHttpEndpoint(endpointUrl);
  const hasGeneratedToken = Boolean(
    !isOAuthRelayMode &&
    snippets &&
    snippets.bearerToken &&
    snippets.bearerToken !== UNSTARTED_TOKEN_SENTINEL &&
    snippets.bearerToken !== OAUTH_MANAGED_TOKEN_SENTINEL
  );
  const hasUsableCredential = Boolean(hasGeneratedToken && isRunning && revealSecrets);
  const hasRuntimeConfig = Boolean(status?.configPath);
  const activeSessionMode = status?.configSummary?.sessionMode ?? project.sessionMode;
  const isStatefulMode = activeSessionMode === "stateful";
  const canExportHttp = hasGeneratedToken && isRunning;
  const exportDisabled =
    busyAction !== null ||
    (saTransport === "http" && !canExportHttp) ||
    (saTransport === "stdio" && !hasRuntimeConfig);

  const curlTokenValue = hasUsableCredential ? snippets!.bearerToken : "<REPLACE_WITH_BEARER_TOKEN>";
  const authHeaderArg = posixShellQuote(`Authorization: Bearer ${curlTokenValue}`);
  const curlTemplateNotice = !hasUsableCredential
    ? "# 模板命令：请先启动服务并点击上方「显示明文」获取可用 Bearer Token 后再运行。\n"
    : "";
  const safeDiscoveryUrl = snippets?.oauthProtectedResourceUrl
    ? validateHttpEndpoint(snippets.oauthProtectedResourceUrl)
    : null;
  const curlVerifyCmd = !safeEndpointUrl
    ? "# 当前 MCP 端点 URL 格式无效（仅支持 http:// 或 https://），请先在「模式配置」检查公网地址。"
    : isOAuthRelayMode
      ? [
          "# 1) 检查 RFC 9728 受保护资源发现文档（应返回 HTTP 200 与 per-connector issuer）：",
          ...(safeDiscoveryUrl
            ? [`curl --globoff -sS ${posixShellQuote(safeDiscoveryUrl)}`, ""]
            : []),
          "# 2) 检查未认证请求是否返回 HTTP 401 与 WWW-Authenticate resource_metadata：",
          `curl --globoff -sS -i -X POST ${posixShellQuote(safeEndpointUrl)} \\`,
          "  -H 'Content-Type: application/json' \\",
          "  -H 'Accept: application/json, text/event-stream' \\",
          `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`
        ].join("\n")
      : isStatefulMode
      ? [
          `${curlTemplateNotice}# 当前项目为 stateful 会话模式：需先调用 initialize 获取 Mcp-Session-Id 响应头，`,
          "# 后续 tools/list 请求需在请求头携带 -H 'Mcp-Session-Id: <返回的会话ID>'。",
          `curl --globoff -sS -i -X POST ${posixShellQuote(safeEndpointUrl)} \\`,
          "  -H 'Content-Type: application/json' \\",
          "  -H 'Accept: application/json, text/event-stream' \\",
          `  -H ${authHeaderArg} \\`,
          `  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"studio-check","version":"1.0.0"}}}'`
        ].join("\n")
      : [
          ...(curlTemplateNotice ? [curlTemplateNotice.trimEnd()] : []),
          `curl --globoff -sS -X POST ${posixShellQuote(safeEndpointUrl)} \\`,
          "  -H 'Content-Type: application/json' \\",
          "  -H 'Accept: application/json, text/event-stream' \\",
          `  -H ${authHeaderArg} \\`,
          `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`
        ].join("\n");

  return (
    <ol className="mx-auto max-w-3xl" aria-label="快速接入步骤">
      {/* Step 1: Service Status & Endpoint */}
      <Step
        num={1}
        done={isRunning}
        title="服务端点"
        description={`网络方式：${tunnelShortLabel(status?.tunnelMode ?? project.tunnel)}${isOAuthRelayMode ? " · OAuth 2.1 + PKCE" : ""}`}
        action={
          <Button variant="ghost" size="sm" onClick={onGoConfig}>
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            调整模式
          </Button>
        }
      >
        <div className="flex h-10 items-center gap-3 rounded-md border border-border bg-card pl-3 pr-1.5">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs">
            <StatusDot
              tone={isRunning ? "success" : "neutral"}
              className={isRunning ? "ring-[3px] ring-status-success/20" : undefined}
            />
            <span className={isRunning ? "text-foreground" : "text-muted-foreground"}>
              {isRunning ? "运行中" : "尚未启动"}
            </span>
            {isRunning && status?.runtimePid !== undefined && (
              <span className="hidden font-mono text-[11px] tabular-nums text-muted-foreground sm:inline">
                PID {status.runtimePid}
              </span>
            )}
          </span>
          <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={endpointUrl}>
            {endpointUrl}
          </code>
          <CopyButton
            value={endpointUrl}
            label="复制"
            size="xs"
            className="shrink-0 [&_button]:border-transparent [&_button]:bg-transparent [&_button]:shadow-none"
          />
        </div>

        {isRunning && status?.tunnelMode === "worker-relay" && status.relayAttached === false && (
          <Alert variant="warning">
            本地 MCP 服务已运行，但 Relay Runner 尚未附着到 Cloudflare Worker
            {status.relayLastError ? `（${status.relayLastError}）` : ""}。若曾在 Relay Console 切换模式或轮换密钥，请在「模式配置」填写{" "}
            <code className="font-mono">RELAY_ADMIN_TOKEN</code> 后重新启动以同步。
          </Alert>
        )}

        {exposedTools.length > 0 && (
          <details className="studio-disclosure">
            <summary className="inline-flex select-none items-center gap-1.5 rounded text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <ChevronDown className="disclosure-chevron size-3.5" aria-hidden="true" />
              <Wrench className="size-3.5" aria-hidden="true" />
              <span>已暴露 {exposedTools.length} 个 MCP 工具（绿点为纯只读，无宿主机写权限）</span>
            </summary>
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {exposedTools.map((toolName) => (
                <li
                  key={toolName}
                  className="inline-flex items-center gap-1.5 rounded-[5px] border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]"
                >
                  <StatusDot tone={READ_ONLY_TOOL_SET.has(toolName) ? "success" : "warning"} />
                  {toolName}
                </li>
              ))}
            </ul>
          </details>
        )}
      </Step>

      {/* Step 2: Client Connection Setup */}
      <Step
        num={2}
        done={Boolean(exportedInfo)}
        title={
          isSuperAssistantMode
            ? "导出配置并启动本地代理（MCP-SuperAssistant）"
            : isOAuthRelayMode
              ? "在 Gemini Connected Apps / DevMode 中完成 OAuth 2.1 绑定"
              : "复制远端 MCP 接入凭证"
        }
        description={
          isSuperAssistantMode
            ? "MCP-SuperAssistant 为独立第三方开源扩展（MIT），RepoBridge 仅提供标准 MCP 端点与兼容配置，不捆绑其代码。"
            : isOAuthRelayMode
              ? "当前项目使用按 Connector 隔离的 Cloudflare Worker OAuth 2.1（支持 DCR 自动注册与手动 Client ID/Secret 兜底），无需粘贴静态 Bearer Token。"
              : "将下方 URL 与 Bearer Token 填入你的远端 MCP 客户端即可直连。"
        }
        action={
          !isOAuthRelayMode ? (
            <Button variant="ghost" size="sm" aria-pressed={revealSecrets} onClick={onToggleSecrets}>
              {revealSecrets ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
              {revealSecrets ? "隐藏密钥" : "显示明文"}
            </Button>
          ) : undefined
        }
      >
        {!isRunning && (
          <Alert variant="warning" className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="min-w-0 flex-1">
              {isOAuthRelayMode ? (
                <>
                  本地桥接与 Relay Runner 当前处于<strong>已停止</strong>状态。启动后即可由 Worker 边缘将 Gemini 的已鉴权工具调用安全转发到本机。
                </>
              ) : hasGeneratedToken ? (
                <>
                  当前服务处于<strong>已停止</strong>状态（下方为上次运行的配置预览）。启动后会生成本次新的 Bearer Token，再导出配置文件。
                </>
              ) : (
                <>服务尚未启动。启动后会为该项目生成独立的 Bearer Token，即可一键写入配置文件。</>
              )}
            </span>
            <Button size="xs" className="shrink-0" onClick={onStart} disabled={busyAction !== null}>
              <Play className="size-3" aria-hidden="true" />
              {busyAction === "start" ? "启动中..." : "启动服务"}
            </Button>
          </Alert>
        )}

        {isSuperAssistantMode && snippets ? (
          <>
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl
                  ariaLabel="MCP-SuperAssistant 传输方式"
                  value={saTransport}
                  onChange={setSaTransport}
                  options={TRANSPORT_OPTIONS}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={exportDisabled}
                  onClick={() =>
                    onExportConfig(saTransport === "http" ? "superassistant-http" : "superassistant-stdio")
                  }
                >
                  <FileOutput className="size-3.5" aria-hidden="true" />
                  一键写入配置文件
                </Button>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {saTransport === "http"
                  ? "Streamable HTTP · 由 Studio 实时托管，停止服务或轮换密钥会立即生效。"
                  : "stdio · 由 mcp-superassistant-proxy 拉起独立子进程运行。"}
              </p>
            </div>

            {saTransport === "http" && isRunning && !hasGeneratedToken && (
              <Alert variant="warning">
                尚未生成该项目的独立 Bearer Token，请在「模式配置」保存并重启服务后再一键写入配置文件。
              </Alert>
            )}

            {saTransport === "stdio" && !hasRuntimeConfig && (
              <Alert variant="warning">
                尚未生成受信任的 <code className="font-mono">runtime.config.json</code>。请先启动一次服务初始化项目，再导出 stdio 配置。
              </Alert>
            )}

            {saTransport === "stdio" && hasRuntimeConfig && (
              <Alert variant="warning">
                stdio 模式由 <code className="font-mono">mcp-superassistant-proxy</code> 自行拉起独立进程；
                你在 Studio 点击“停止服务”或切换安全模式不会关闭已运行的 stdio 进程，修改后需手动重启 proxy。
              </Alert>
            )}

            {exportedInfo && (
              <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-status-success">
                <Check className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  已写入 <code className="font-mono">{exportedInfo.filePath}</code>（权限 0600）
                </span>
              </p>
            )}

            {saTransport === "stdio" && !hasRuntimeConfig ? null : (
              <>
                <CodeBlock
                  title={
                    saTransport === "http"
                      ? "2A · mcp-superassistant.config.json（Streamable HTTP · 推荐）"
                      : "2A · mcp-superassistant.config.json（stdio 独立进程）"
                  }
                  code={
                    saTransport === "http"
                      ? snippets.superAssistantHttpConfig
                      : snippets.superAssistantStdioConfig
                  }
                />

                <CodeBlock
                  title="2B · 在终端运行本地代理（启动后监听 http://localhost:3006/mcp）"
                  code={exportedInfo?.proxyCommand ?? snippets.superAssistantProxyCommand}
                />
              </>
            )}
          </>
        ) : snippets && isOAuthRelayMode ? (
          <>
            <Alert variant="info">
              <div className="flex items-start gap-2">
                <Cloud className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <div className="space-y-1">
                  <div>
                    <strong>Gemini Connected Apps / DevMode 绑定步骤：</strong>
                  </div>
                  <ol className="list-decimal space-y-1 pl-4 text-xs leading-relaxed">
                    <li>
                      打开 <code className="font-mono">gemini.google.com/devmode</code>（或{" "}
                      <code className="font-mono">Settings → Connected Apps → Add a custom app</code>）。
                    </li>
                    <li>
                      在 <strong>MCP Server URL</strong> 中粘贴下方地址；<strong>Additional settings 默认留空</strong>
                      （Worker 会自动通过 RFC 9728 / 8414 / 7591 完成动态客户端注册）。
                    </li>
                    <li>
                      点击 <strong>Next</strong>，确认授权页域名是你自己的 Worker，再输入 Relay 授权密码{" "}
                      （<code className="font-mono">RELAY_ADMIN_PASSWORD</code>）并同意。仅未设置独立密码的旧部署才使用管理员 Token。
                    </li>
                  </ol>
                </div>
              </div>
            </Alert>

            <CodeBlock title="MCP Server URL（粘贴到 Gemini 弹窗）" code={snippets.remoteHttpEndpoint} />

            <details className="studio-disclosure rounded-md border border-border">
              <summary className="flex select-none items-center gap-2 rounded-md px-3.5 py-2.5 text-xs font-medium hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <ChevronDown className="disclosure-chevron size-4 text-muted-foreground" aria-hidden="true" />
                <KeyRound className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span>可选：手动 OAuth Client ID / Secret（对应 Additional settings）与授权会话管理</span>
              </summary>
              <div className="space-y-3 border-t border-border p-3.5">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  仅当 Gemini 自动注册失败、或你希望在 Gemini 弹窗展开 <strong>Additional settings</strong>{" "}
                  手动填入固定 Client ID / Secret，或需要立即吊销已授权会话时使用。
                </p>

                <div className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
                  管理请求目标源（仅来自「模式配置」已确认地址）：
                  <code className="ml-1 font-mono text-foreground">
                    {effectiveRelayBaseUrl || "未配置或格式无效"}
                  </code>
                  {effectiveConnectorId && (
                    <span className="ml-2">
                      · Connector：<code className="font-mono text-foreground">{effectiveConnectorId}</code>
                    </span>
                  )}
                </div>

                {hasRelayOriginMismatch && (
                  <Alert variant="warning">
                    当前项目状态文件记录的 Relay 地址（<code className="font-mono">{status?.relayBaseUrl}</code>）与「模式配置」中已确认的 Worker 源不一致。管理凭证仅会发送至你在「模式配置」显式确认的源，不会自动信任项目目录状态文件。
                  </Alert>
                )}

                <div className="flex flex-wrap items-end gap-2">
                  <div className="min-w-[220px] flex-1 space-y-1.5">
                    <Label htmlFor="oauth-admin-token">RELAY_ADMIN_TOKEN（仅本次管理调用，不落盘）</Label>
                    <Input
                      id="oauth-admin-token"
                      type="password"
                      autoComplete="off"
                      value={oauthAdminToken}
                      onChange={(e) => setOauthAdminToken(e.target.value)}
                      placeholder="输入你的 Worker RELAY_ADMIN_TOKEN"
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={oauthBusy !== null}
                    onClick={() => void handleFetchOAuthStatus()}
                  >
                    <RefreshCw className={cn("size-3.5", oauthBusy === "status" && "animate-spin")} aria-hidden="true" />
                    查询状态
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={oauthBusy !== null}
                    onClick={() => void handleCreateStaticClient()}
                  >
                    <KeyRound className="size-3.5" aria-hidden="true" />
                    {oauthBusy === "create" ? "生成中..." : "生成静态 Client"}
                  </Button>
                </div>

                {oauthError && (
                  <Alert variant="destructive" role="alert">
                    {oauthError}
                  </Alert>
                )}
                {oauthNotice && <Alert variant="success">{oauthNotice}</Alert>}

                {createdStaticClient && (
                  <div className="space-y-2 rounded-md border border-border bg-secondary/40 p-3">
                    <div className="text-xs font-medium text-foreground">
                      已生成静态 OAuth 凭证（Secret 仅展示本次，请立即粘贴到 Gemini 的 Additional settings）
                    </div>
                    <CodeBlock title="OAuth Client ID" code={createdStaticClient.clientId} />
                    <CodeBlock title="OAuth Client Secret（仅显示一次）" code={createdStaticClient.clientSecret} />
                  </div>
                )}

                {oauthStatus && (
                  <div className="space-y-2.5 rounded-md border border-border bg-card p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="text-muted-foreground">静态 Client：</span>
                        {oauthStatus.staticClient ? (
                          <code className="font-mono text-foreground">{oauthStatus.staticClient.clientId}</code>
                        ) : (
                          <span className="text-muted-foreground">未创建（使用自动 DCR）</span>
                        )}
                      </div>
                      {oauthStatus.staticClient && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={oauthBusy !== null}
                          onClick={() => void handleDeleteStaticClient()}
                        >
                          <Trash2 className="size-3" aria-hidden="true" />
                          删除静态 Client
                        </Button>
                      )}
                    </div>

                    <div className="border-t border-border pt-2.5">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          已授权会话（{oauthStatus.grants.length}）
                        </span>
                        {oauthStatus.grants.length > 0 && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={oauthBusy !== null}
                            onClick={() => void handleRevokeGrant(undefined)}
                          >
                            <ShieldAlert className="size-3" aria-hidden="true" />
                            全部吊销
                          </Button>
                        )}
                      </div>
                      {oauthStatus.grants.length === 0 ? (
                        <p className="text-muted-foreground">当前没有活跃的 OAuth 授权会话。</p>
                      ) : (
                        <ul className="space-y-1.5">
                          {oauthStatus.grants.map((grant) => (
                            <li
                              key={grant.grantId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-secondary/30 px-2.5 py-1.5"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium text-foreground">
                                  {grant.clientName || grant.clientId}
                                </div>
                                <div className="truncate font-mono text-[11px] text-muted-foreground">
                                  scope: {grant.scope} · 最近使用: {new Date(grant.lastUsedAt).toLocaleString()}
                                </div>
                              </div>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={oauthBusy !== null}
                                onClick={() => void handleRevokeGrant(grant.grantId)}
                              >
                                吊销
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </details>
          </>
        ) : snippets ? (
          <>
            {project.clientPreset === "gemini-devmode" && (
              <Alert variant="info">
                <div className="flex items-start gap-2">
                  <Cloud className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>
                    <strong>提示：</strong>
                    当前项目未启用 Cloudflare Worker Relay OAuth 2.1 模式。如需接入消费级{" "}
                    <code className="font-mono">gemini.google.com/devmode</code>，请在「模式配置」选择{" "}
                    <strong>Cloudflare Worker Relay + OAuth 2.1</strong>。
                  </span>
                </div>
              </Alert>
            )}
            <CodeBlock title="MCP Server URL" code={snippets.remoteHttpEndpoint} />
            <CodeBlock title="Authorization Header" code={`Bearer ${snippets.bearerToken}`} />
          </>
        ) : null}
      </Step>

      <Step
        num={3}
        done={false}
        title={isSuperAssistantMode ? "在 Chrome 扩展中连接并开始对话" : "快速自检连通性"}
        description="连上后每次调用都会实时进入「安全审计」标签页，可逐条查看参数与拦截细则。"
      >
        {isSuperAssistantMode && snippets && (
          <>
            <ol className="list-decimal space-y-2 pl-4 text-xs leading-relaxed text-foreground marker:text-muted-foreground">
              <li>
                打开 <code className="font-mono">gemini.google.com</code>，在 Chrome 扩展 <strong>MCP-SuperAssistant</strong> 选{" "}
                <strong>Streamable HTTP</strong>，地址填 <code className="font-mono font-semibold">http://localhost:3006/mcp</code>。
              </li>
              <li>
                在扩展右侧 <strong>Tools</strong> 列表中，建议取消勾选自带的 <code className="font-mono">browser_*</code>，只保留底部{" "}
                <code className="font-mono font-semibold">mcp-repobridge</code> 工具（更省上下文且更安全）。
              </li>
              <li>
                如需全自动执行（不用每次手动点 <code className="font-mono">Run</code>），点击 Gemini 输入框左下角{" "}
                <strong>MCP 按钮</strong>开启 <strong>Auto Execute / Auto Insert / Auto Submit</strong>（注意：扩展里工具名会带{" "}
                <code className="font-mono">mcp-repobridge.</code> 前缀）。
              </li>
            </ol>

            <div className="rounded-md border border-border bg-secondary/50 p-3">
              <div className="mb-2 text-[11px] font-medium text-muted-foreground">建议仅允许以下只读工具自动执行：</div>
              <ul className="flex flex-wrap gap-1.5">
                {snippets.superAssistantReadOnlyAllowlist.map((toolName) => (
                  <li
                    key={toolName}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]"
                  >
                    <Check className="size-3 shrink-0 text-status-success" aria-hidden="true" />
                    mcp-repobridge.{toolName}
                  </li>
                ))}
              </ul>
            </div>
          </>
        )}

        <details className="studio-disclosure">
          <summary className="inline-flex select-none items-center gap-1.5 rounded text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronDown className="disclosure-chevron size-3.5" aria-hidden="true" />
            <Terminal className="size-3.5" aria-hidden="true" />
            <span>终端一键自检命令（1 秒验证 MCP 服务）</span>
          </summary>
          <div className="mt-2">
            <CodeBlock
              title={
                isOAuthRelayMode
                  ? "curl 验证 OAuth 2.1 发现文档与 401 WWW-Authenticate"
                  : isStatefulMode
                    ? hasUsableCredential
                      ? "curl initialize 验证（stateful 会话模式）"
                      : "curl initialize 验证模板（需先启动并显示明文）"
                    : hasUsableCredential
                      ? "curl tools/list 验证"
                      : "curl tools/list 验证模板（需先启动并显示明文）"
              }
              code={curlVerifyCmd}
            />
          </div>
        </details>
      </Step>
    </ol>
  );
}

function Step({
  num,
  done,
  title,
  description,
  action,
  children
}: {
  num: number;
  done: boolean;
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <li className="group relative pb-10 pl-10 last:pb-0">
      <span
        aria-hidden="true"
        className="absolute bottom-1.5 left-3 top-[30px] w-px -translate-x-1/2 bg-border group-last:hidden"
      />
      <StepCircle num={num} done={done} />
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold leading-6 tracking-tight text-foreground">{title}</h2>
          {description && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>}
        </div>
        {action && <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
      </div>
      <div className="mt-3 space-y-3">{children}</div>
    </li>
  );
}

function StepCircle({ num, done }: { num: number; done: boolean }) {
  return (
    <span
      className={cn(
        "absolute left-0 top-0 inline-flex size-6 items-center justify-center rounded-full border bg-background font-mono text-[11px] font-semibold",
        done ? "border-status-success/50 text-status-success" : "border-border text-muted-foreground"
      )}
    >
      <span aria-hidden="true" className="inline-flex">{done ? <Check className="size-3.5" /> : num}</span>
      <span className="sr-only">{done ? `步骤 ${num} 已完成` : `步骤 ${num}`}</span>
    </span>
  );
}
