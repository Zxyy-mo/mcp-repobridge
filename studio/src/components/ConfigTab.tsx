import * as React from "react";
import {
  CheckCircle2,
  ChevronDown,
  FolderGit2,
  Globe,
  Play,
  Trash2,
  X,
  XCircle
} from "lucide-react";
import {
  detectLocalProxyApi,
  type AgentPaths,
  type BridgeStatusSnapshot,
  type ClientPreset,
  type EnvironmentInspection,
  type RelayAuthMode,
  type SafetyMode,
  type SessionMode,
  type StudioProject,
  type ToolProfile,
  type ToolResultMode,
  type TunnelMode
} from "@/lib/api";
import { CLIENT_PRESETS, SAFETY_MODES, TUNNEL_MODES, normalizeUrlOrigin } from "@/lib/presets";
import { WorkspaceEditHistory } from "./WorkspaceEditHistory";
import { HandoffWorker } from "./HandoffWorker";
import { cn } from "@/lib/utils";
import { Alert, Badge, Button, Input, Label, Select, StatusDot, type BadgeVariant } from "./ui";

export type ConfigFormValues = {
  handoffAgents: AgentPaths;
  name: string;
  clientPreset: ClientPreset;
  safetyMode: SafetyMode;
  tunnel: TunnelMode;
  port: string;
  toolProfile: ToolProfile;
  toolResultMode: ToolResultMode;
  sessionMode: SessionMode;
  maxReadBytes: string;
  maxBatchReadBytes: string;
  maxOutputBytes: string;
  publicBaseUrl: string;
  relayBaseUrl: string;
  relayProxyUrl: string;
  relayConnectorId: string;
  relayAuthMode: RelayAuthMode;
  relayAdminToken: string;
  relayUrlApproved: boolean;
  allowedOriginsText: string;
};

export function ConfigTab({
  project,
  values,
  inspection,
  status,
  inspecting,
  busyAction,
  dirty,
  nativePickerSupported,
  onChange,
  onPresetChange,
  onInspect,
  onApplyAndStart,
  onOpenApprovals,
  onRemoveProject
}: {
  project: StudioProject;
  values: ConfigFormValues;
  inspection: EnvironmentInspection | null;
  status: BridgeStatusSnapshot | null;
  inspecting: boolean;
  busyAction: "start" | "stop" | "rotate" | "export" | null;
  dirty: boolean;
  nativePickerSupported?: boolean;
  onChange: (patch: Partial<ConfigFormValues>) => void;
  onPresetChange: (preset: ClientPreset) => void;
  onInspect: () => void;
  onApplyAndStart: (event: React.FormEvent<HTMLFormElement>) => void;
  onOpenApprovals?: () => void;
  onRemoveProject: () => void;
}) {
  const isRunning = Boolean(status?.running);
  const [detectingProxy, setDetectingProxy] = React.useState(false);
  const [proxyDetectHint, setProxyDetectHint] = React.useState<{ ok: boolean; text: string } | null>(null);

  React.useEffect(() => {
    setProxyDetectHint(null);
  }, [project.id]);

  async function handleDetectSystemProxy() {
    setDetectingProxy(true);
    setProxyDetectHint(null);
    try {
      const res = await detectLocalProxyApi();
      if (res.detected && res.proxyUrl) {
        onChange({ relayProxyUrl: res.proxyUrl });
        const sourceLabel = res.source === "env" ? "环境变量" : "本机系统代理";
        setProxyDetectHint({ ok: true, text: `已填入${sourceLabel} ${res.proxyUrl}（保存并启动后生效）` });
      } else {
        setProxyDetectHint({ ok: false, text: "未检测到已启用的系统代理；如需代理请手动输入地址，否则留空沿用环境变量（未配置时直连）。" });
      }
    } catch (error) {
      setProxyDetectHint({
        ok: false,
        text: error instanceof Error ? `检测失败：${error.message}` : "检测系统代理失败"
      });
    } finally {
      setDetectingProxy(false);
    }
  }
  const saveStatusText = dirty
    ? "有未保存的更改"
    : isRunning
      ? "当前配置已生效，服务运行中"
      : "服务未启动，保存后将立即启动";

  return (
    <form onSubmit={onApplyAndStart} className="flex flex-col lg:min-h-0 lg:flex-1" noValidate>
      <div className="scroll-area lg:min-h-0 lg:flex-1 lg:overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto max-w-3xl px-5 py-6 lg:px-8 lg:py-8">
      {/* 1. Directory & Environment */}
      <ConfigSection
        title="1 · 项目目录与本机环境"
        description={
          <>
            所有文件工具被严格限制在此目录内，默认拦截 <code className="font-mono">.env / .ssh / .aws / .secure-mcp</code>。
          </>
        }
        action={
          <Button variant="outline" size="sm" onClick={onInspect} disabled={inspecting}>
            <FolderGit2 className="size-3.5" aria-hidden="true" />
            {inspecting ? "检测中..." : "重新检测"}
          </Button>
        }
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="cfg-project-name">显示名称</Label>
            <Input
              id="cfg-project-name"
              name="cfgProjectName"
              value={values.name}
              onChange={(e) => onChange({ name: e.target.value })}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="cfg-project-root">项目根目录（创建后固定，换目录请在左侧新增项目）</Label>
            <Input
              id="cfg-project-root"
              name="cfgProjectRoot"
              value={project.projectRoot}
              disabled
              className="font-mono text-xs"
            />
          </div>
        </div>

        {inspection && (
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <EnvPill ok={inspection.isDirectory} label="目录状态" detail={inspection.isDirectory ? "已就绪" : "不存在"} />
            <EnvPill
              ok={inspection.isGitRepo}
              label="Git 分支"
              detail={inspection.isGitRepo ? inspection.gitBranch ?? "HEAD" : "非 Git 目录"}
            />
            <EnvPill
              ok={inspection.dockerRunning}
              label="Docker 沙箱"
              detail={inspection.dockerRunning ? "运行中" : inspection.dockerInstalled ? "未启动" : "未安装"}
            />
            <EnvPill
              ok={inspection.cloudflaredInstalled}
              label="cloudflared"
              detail={inspection.cloudflaredInstalled ? "已安装" : "未安装"}
            />
          </div>
        )}
      </ConfigSection>

      {/* 2. Client Preset */}
      <ConfigSection title="2 · 接入客户端模式" description="切换卡片会自动匹配推荐的工具精简度、文本返回与网络方式。">
        <fieldset className="relative space-y-2">
          <legend className="sr-only">接入客户端模式</legend>
          {CLIENT_PRESETS.map((preset) => (
            <OptionCard
              key={preset.id}
              name="cfgClientPreset"
              value={preset.id}
              checked={values.clientPreset === preset.id}
              onSelect={() => onPresetChange(preset.id)}
              title={preset.title}
              badge={{ label: preset.badge, variant: preset.badgeVariant }}
              description={preset.description}
            />
          ))}
        </fieldset>
      </ConfigSection>

      {/* 3. Safety & Permissions */}
      <ConfigSection
        title="3 · 权限与安全边界"
        description={
          <>
            保存并重启会自动保留通过配置文件设定的命令白名单（<code className="font-mono">execMode=allowlist</code>）。
          </>
        }
      >
        <fieldset className="relative space-y-2">
          <legend className="sr-only">权限与安全边界</legend>
          {SAFETY_MODES.map((mode) => (
            <OptionCard
              key={mode.id}
              name="cfgSafetyMode"
              value={mode.id}
              checked={values.safetyMode === mode.id}
              onSelect={() => onChange({ safetyMode: mode.id })}
              title={mode.title}
              badge={{ label: mode.badge, variant: mode.badgeVariant }}
              description={mode.description}
            />
          ))}
          {values.safetyMode === "workspace-direct-edit" && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p className="break-all">可写目录 <code>{project.projectRoot}</code></p>
              {inspection?.directEditAvailable === false && (
                <p>当前目录无法启用直改。请使用 macOS 或 Linux、可用的 Python 3，且项目目录需独立于运行中的 RepoBridge 安装。</p>
              )}
            </div>
          )}
        </fieldset>
        {values.safetyMode === "sandbox-plus-handoff" && (
          <HandoffWorker
            key={project.id}
            projectRoot={project.projectRoot}
            paths={values.handoffAgents}
            nativePickerSupported={nativePickerSupported}
            onOpenApprovals={isRunning && status?.safetyMode === "sandbox-plus-handoff" ? onOpenApprovals : undefined}
            onChange={(handoffAgents) => onChange({ handoffAgents })}
          />
        )}
        {inspection?.directEditAvailable !== false && <WorkspaceEditHistory key={project.id} projectId={project.id} />}
      </ConfigSection>

      {/* 4. Network & Advanced */}
      <ConfigSection
        title="4 · 网络外接方式与高级参数"
        description="仅本机搭配扩展使用选“仅本机”；连云端原生远端 MCP 时选择隧道或 Worker Relay。"
      >
        <div className="space-y-4">
          <fieldset className="relative grid grid-cols-1 gap-2 sm:grid-cols-2">
            <legend className="sr-only">网络外接方式</legend>
            {TUNNEL_MODES.map((item) => (
              <OptionCard
                key={item.id}
                name="cfgTunnel"
                value={item.id}
                checked={values.tunnel === item.id}
                onSelect={() => onChange({ tunnel: item.id })}
                title={item.title}
                description={item.description}
              />
            ))}
          </fieldset>

          {values.tunnel === "cloudflare" && inspection && !inspection.cloudflaredInstalled && (
            <Alert variant="warning">
              当前环境未检测到 <code className="font-mono">cloudflared</code>，请先安装（如{" "}
              <code className="font-mono">brew install cloudflared</code>）或改用“仅本机 / Worker Relay”。
            </Alert>
          )}

          {values.tunnel === "external" && (
            <div className="space-y-1.5">
              <Label htmlFor="cfg-public-url">公网反向代理 Base URL</Label>
              <Input
                id="cfg-public-url"
                name="cfgPublicBaseUrl"
                type="url"
                value={values.publicBaseUrl}
                onChange={(e) => onChange({ publicBaseUrl: e.target.value })}
                placeholder="https://mcp.your-domain.example"
              />
            </div>
          )}

          {values.tunnel === "worker-relay" && (
            <div className="grid grid-cols-1 gap-3 rounded-md border border-border bg-secondary/40 p-3.5 sm:grid-cols-2">
              {inspection?.savedRelayBaseUrl &&
                inspection.savedRelayBaseUrl.replace(/\/+$/, "") !== values.relayBaseUrl.trim().replace(/\/+$/, "") && (
                  <Alert variant="warning" className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      检测到项目曾保存 Relay 地址 <code className="font-mono">{inspection.savedRelayBaseUrl}</code>
                      {inspection.savedRelayConnectorId ? `（connector: ${inspection.savedRelayConnectorId}）` : ""}
                      ，请确认属于你自己后再采用。
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        onChange({
                          relayBaseUrl: inspection.savedRelayBaseUrl ?? "",
                          relayConnectorId: inspection.savedRelayConnectorId ?? "",
                          ...(inspection.savedRelayAuthMode ? { relayAuthMode: inspection.savedRelayAuthMode } : {}),
                          relayUrlApproved: true
                        })
                      }
                    >
                      确认并填入
                    </Button>
                  </Alert>
                )}
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="cfg-relay-url">Cloudflare Worker Base URL</Label>
                <Input
                  id="cfg-relay-url"
                  name="cfgRelayBaseUrl"
                  type="url"
                  value={values.relayBaseUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    const prevOrigin = normalizeUrlOrigin(values.relayBaseUrl);
                    const nextOrigin = normalizeUrlOrigin(nextUrl);
                    const originChanged = prevOrigin !== nextOrigin || !nextOrigin;
                    onChange({
                      relayBaseUrl: nextUrl,
                      ...(originChanged ? { relayAdminToken: "", relayUrlApproved: false } : {})
                    });
                  }}
                  placeholder="https://mcp-repobridge-relay.your-name.workers.dev"
                />
                {values.relayBaseUrl.trim() && (
                  <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <input
                      id="cfg-relay-approve"
                      name="cfgRelayUrlApproved"
                      type="checkbox"
                      checked={values.relayUrlApproved}
                      onChange={(e) => onChange({ relayUrlApproved: e.target.checked })}
                      className="size-3.5 rounded"
                    />
                    <span>
                      我确认此 Worker 源（
                      <code className="font-mono text-foreground">
                        {normalizeUrlOrigin(values.relayBaseUrl) ?? "URL 无效"}
                      </code>
                      ）属于我本人并允许向其发送管理员配对凭证
                    </span>
                  </label>
                )}
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="cfg-relay-auth-mode">Relay 鉴权模式（按 Connector 独立隔离）</Label>
                <Select
                  id="cfg-relay-auth-mode"
                  name="cfgRelayAuthMode"
                  value={values.relayAuthMode}
                  onChange={(e) => onChange({ relayAuthMode: e.target.value as RelayAuthMode })}
                >
                  <option value="oauth">OAuth 2.1 + PKCE（Gemini 官方 DevMode / Connected Apps 推荐）</option>
                  <option value="bearer">静态 Bearer Token（ChatGPT / 远程 CLI 通用模式）</option>
                </Select>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {values.relayAuthMode === "oauth"
                    ? "边缘 Worker 负责 OAuth 2.1（DCR 与手动 Client ID/Secret 均支持）并签发 ES256 短时 JWT；本机同时校验 JWKS 公钥与中继传输证明，无需暴露静态 Bearer。"
                    : "Worker 仅作透明加密传输通道，直接把客户端携带的静态 Authorization: Bearer 转发至本机校验。"}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-relay-conn">Connector ID（可选）</Label>
                <Input
                  id="cfg-relay-conn"
                  name="cfgRelayConnectorId"
                  value={values.relayConnectorId}
                  onChange={(e) => onChange({ relayConnectorId: e.target.value })}
                  placeholder="留空自动生成或复用已有"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-relay-token">
                  RELAY_ADMIN_TOKEN{inspection?.hasRelayState ? "（已配对可留空）" : "（首次配对必填）"}
                </Label>
                <Input
                  id="cfg-relay-token"
                  name="cfgRelayAdminToken"
                  type="password"
                  autoComplete="off"
                  value={values.relayAdminToken}
                  onChange={(e) => onChange({ relayAdminToken: e.target.value })}
                  placeholder="仅用于向你确认的 Worker 申请配对，不落盘"
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="cfg-relay-proxy">出站代理（可选，留空沿用环境变量）</Label>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={detectingProxy}
                    onClick={() => void handleDetectSystemProxy()}
                  >
                    <Globe className="size-3" aria-hidden="true" />
                    {detectingProxy ? "检测中..." : "检测系统代理"}
                  </Button>
                </div>
                <div className="relative">
                  <Input
                    id="cfg-relay-proxy"
                    name="cfgRelayProxyUrl"
                    value={values.relayProxyUrl}
                    onChange={(e) => {
                      onChange({ relayProxyUrl: e.target.value });
                      if (proxyDetectHint) setProxyDetectHint(null);
                    }}
                    placeholder="留空沿用环境变量（未配置时直连）；若直连 workers.dev 超时，填如 http://127.0.0.1:7890 或 http://127.0.0.1:7897"
                    className={values.relayProxyUrl ? "pr-8 font-mono text-xs" : "font-mono text-xs"}
                  />
                  {values.relayProxyUrl && (
                    <button
                      type="button"
                      aria-label="清空出站代理"
                      title="清空（恢复直连）"
                      onClick={() => {
                        onChange({ relayProxyUrl: "" });
                        setProxyDetectHint(null);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-hover hover:text-foreground"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {proxyDetectHint ? (
                  <p className={cn("text-[11px] leading-relaxed", proxyDetectHint.ok ? "text-status-success" : "text-muted-foreground")}>
                    {proxyDetectHint.text}
                  </p>
                ) : (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    用于本机连接 Cloudflare Worker（配对、WebSocket 隧道、OAuth 公钥拉取），并自动透传给本地托管 Agent（Claude / Codex / agy）；本机 127.0.0.1 流量始终直连。网络可直连时请留空。
                  </p>
                )}
              </div>
            </div>
          )}

          <details className="studio-disclosure rounded-md border border-border">
            <summary className="flex select-none items-center gap-2 rounded-md px-3.5 py-2.5 text-xs font-medium hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <ChevronDown className="disclosure-chevron size-4 text-muted-foreground" aria-hidden="true" />
              <span>高级参数（独立端口 / 工具档位 / 会话模式 / 文本预算 / Allowed Origins）</span>
            </summary>
            <div className="grid grid-cols-1 gap-3 border-t border-border p-3.5 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="cfg-port">本机 MCP 监听端口</Label>
                <Input
                  id="cfg-port"
                  name="cfgPort"
                  inputMode="numeric"
                  value={values.port}
                  onChange={(e) => onChange({ port: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-max-read">单次读取上限（字节）</Label>
                <Input
                  id="cfg-max-read"
                  name="cfgMaxReadBytes"
                  inputMode="numeric"
                  value={values.maxReadBytes}
                  onChange={(e) => onChange({ maxReadBytes: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-max-batch-read">批量读取上限（字节）</Label>
                <Input
                  id="cfg-max-batch-read"
                  name="cfgMaxBatchReadBytes"
                  inputMode="numeric"
                  value={values.maxBatchReadBytes}
                  onChange={(e) => onChange({ maxBatchReadBytes: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-max-output">沙箱命令输出上限（字节）</Label>
                <Input
                  id="cfg-max-output"
                  name="cfgMaxOutputBytes"
                  inputMode="numeric"
                  value={values.maxOutputBytes}
                  onChange={(e) => onChange({ maxOutputBytes: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-tool-profile">工具暴露档位</Label>
                <Select
                  id="cfg-tool-profile"
                  name="cfgToolProfile"
                  value={values.toolProfile}
                  onChange={(e) => onChange({ toolProfile: e.target.value as ToolProfile })}
                >
                  <option value="compact">compact（精简 6~9 工具，适合浏览器扩展）</option>
                  <option value="full">full（完整 17 基础工具，适合原生远端 MCP）</option>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-result-mode">工具返回格式</Label>
                <Select
                  id="cfg-result-mode"
                  name="cfgToolResultMode"
                  value={values.toolResultMode}
                  onChange={(e) => onChange({ toolResultMode: e.target.value as ToolResultMode })}
                >
                  <option value="text-and-structured">text-and-structured（推荐：兼容全部客户端）</option>
                  <option value="summary-only">summary-only（仅结构化客户端旧模式）</option>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-session-mode">Streamable HTTP 会话模式</Label>
                <Select
                  id="cfg-session-mode"
                  name="cfgSessionMode"
                  value={values.sessionMode}
                  onChange={(e) => onChange({ sessionMode: e.target.value as SessionMode })}
                >
                  <option value="auto">auto（推荐：同时兼容 Stateful 与 Stateless）</option>
                  <option value="stateful">stateful（严格要求 mcp-session-id）</option>
                  <option value="stateless">stateless（纯无状态 POST）</option>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cfg-origins">允许的 Origin（逗号分隔）</Label>
                <Input
                  id="cfg-origins"
                  name="cfgAllowedOrigins"
                  value={values.allowedOriginsText}
                  onChange={(e) => onChange({ allowedOriginsText: e.target.value })}
                />
              </div>
            </div>
          </details>
        </div>
      </ConfigSection>

      {/* 5. Remove Project */}
      <ConfigSection
        title="5 · 从工作台移除项目"
        description="仅停止该项目的本地桥接服务（及托管 Agent Worker）并从 Studio 侧边栏移除记录，绝不会删除你硬盘里的任何源代码。"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-destructive/25 bg-card px-4 py-3">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-xs font-medium text-foreground">移除「{project.name}」</div>
            <p className="truncate font-mono text-[11px] text-muted-foreground" title={project.projectRoot}>
              {project.projectRoot}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyAction !== null}
            onClick={onRemoveProject}
            className="shrink-0 border-destructive/35 text-destructive hover:bg-destructive hover:text-destructive-foreground"
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            从工作台移除
          </Button>
        </div>
      </ConfigSection>
        </div>
      </div>

      <div className="shrink-0 border-t border-border bg-background px-5 py-3 max-lg:sticky max-lg:bottom-0 max-lg:z-10 lg:px-8">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
          <div role="status" className="flex min-w-0 items-center gap-2 text-xs">
            <StatusDot tone={dirty ? "warning" : isRunning ? "success" : "neutral"} />
            <span className={cn("truncate", dirty ? "font-medium text-foreground" : "text-muted-foreground")}>
              {saveStatusText}
            </span>
          </div>
          <Button type="submit" size="sm" disabled={busyAction !== null || status?.legacyBridge} className="shrink-0">
            <Play className="size-3.5" aria-hidden="true" />
            {busyAction === "start"
              ? "正在应用..."
              : isRunning
                ? "保存配置并重启"
                : "保存并启动服务"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function ConfigSection({
  title,
  description,
  action,
  children
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="border-b border-border py-6 first:pt-0 last:border-b-0 last:pb-2">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">{title}</h2>
          {description && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function OptionCard({
  name,
  value,
  checked,
  onSelect,
  title,
  badge,
  description
}: {
  name: string;
  value: string;
  checked: boolean;
  onSelect: () => void;
  title: string;
  badge?: { label: string; variant: BadgeVariant };
  description: string;
}) {
  return (
    <label
      className={cn(
        "relative flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors",
        "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background",
        checked ? "border-foreground/30 bg-selected" : "border-border hover:bg-hover"
      )}
    >
      <input type="radio" name={name} value={value} checked={checked} onChange={onSelect} className="sr-only" />
      <span
        aria-hidden="true"
        className={cn(
          "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border",
          checked ? "border-foreground" : "border-input"
        )}
      >
        {checked && <span className="size-1.5 rounded-full bg-foreground" />}
      </span>
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-foreground">{title}</span>
          {badge && <Badge variant={badge.variant}>{badge.label}</Badge>}
        </span>
        <span className="block text-xs leading-relaxed text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

function EnvPill({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <div className="flex items-center gap-2 rounded-md bg-secondary/60 px-2.5 py-2">
      {ok ? (
        <CheckCircle2 className="size-4 shrink-0 text-status-success" aria-hidden="true" />
      ) : (
        <XCircle className="size-4 shrink-0 text-status-warning" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <div className="text-[11px] text-muted-foreground leading-none">{label}</div>
        <div className="mt-1 truncate text-xs font-medium" title={detail}>
          {detail}
        </div>
      </div>
    </div>
  );
}
