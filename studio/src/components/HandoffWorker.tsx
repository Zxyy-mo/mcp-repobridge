import * as React from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  FolderOpen,
  Inbox,
  RefreshCw,
  ScanSearch,
  Sparkles,
  X
} from "lucide-react";
import {
  pickFileApi,
  scanLocalAgents,
  type AgentDiscoveryResult,
  type AgentDiscoverySource,
  type AgentId,
  type AgentPaths
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { CopyButton } from "./CopyButton";
import { Alert, Badge, Button, Input, Label, StatusDot } from "./ui";

type AgentMeta = {
  id: AgentId;
  label: string;
  subtitle: string;
  placeholder: string;
  installCommand?: string;
  missingHint: string;
  permissionNote?: string;
};

const AGENTS: readonly AgentMeta[] = [
  {
    id: "agy",
    label: "Antigravity CLI",
    subtitle: "原生 ACP（--sandbox）",
    placeholder: "例如 C:\\Users\\...\\agy.exe 或 /usr/local/bin/agy",
    missingHint: "未检测到 · 请确认已安装 Antigravity CLI 并加入 PATH 或默认安装目录",
    permissionNote:
      "说明：agy acp 会继承本机 ~/.gemini/antigravity-cli/settings.json 的权限设置（如 agentMode=accept-edits、allowNonWorkspaceAccess）；若本机已放行文件编辑，改文件会直接执行而不经 Studio 审批，命令执行等受限操作仍会弹出审批。"
  },
  {
    id: "claude",
    label: "Claude Code CLI",
    subtitle: "直接复用本机 Claude Code（也兼容 ACP 适配器）",
    placeholder: "claude.exe / claude 或 cli.js 绝对路径（非 .cmd）",
    installCommand: "npm i -g @anthropic-ai/claude-code",
    missingHint: "未检测到本机 Claude Code，安装后点击「重新扫描」即可自动识别"
  },
  {
    id: "codex",
    label: "Codex CLI",
    subtitle: "直接复用本机 Codex app-server（也兼容 ACP 适配器）",
    placeholder: "codex.exe / codex.js 绝对路径（非 .cmd）",
    installCommand: "npm i -g @openai/codex",
    missingHint: "未检测到本机 Codex CLI，安装后点击「重新扫描」即可自动识别"
  }
];

const SOURCE_LABELS: Record<AgentDiscoverySource, string> = {
  path: "PATH",
  "npm-global": "npm 全局",
  "pnpm-global": "pnpm 全局",
  "vendor-default": "默认安装目录"
};

function isWindowsShimPath(value: string): boolean {
  return /\.(?:cmd|bat|ps1)$/i.test(value.trim());
}

function samePath(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function HandoffWorker({
  projectRoot,
  paths,
  nativePickerSupported = false,
  onChange,
  onOpenApprovals
}: {
  projectRoot: string;
  paths: AgentPaths;
  nativePickerSupported?: boolean;
  onChange: (paths: AgentPaths) => void;
  onOpenApprovals?: () => void;
}) {
  const [scanResult, setScanResult] = React.useState<AgentDiscoveryResult | null>(null);
  const [scanning, setScanning] = React.useState(false);
  const [pickingAgent, setPickingAgent] = React.useState<AgentId | null>(null);
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [lastActionNote, setLastActionNote] = React.useState<string | null>(null);

  const mountedRef = React.useRef(true);
  const seqRef = React.useRef(0);
  const pathsRef = React.useRef(paths);
  pathsRef.current = paths;
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  const runScan = React.useCallback(
    async (autoFillEmpty: boolean) => {
      const seq = ++seqRef.current;
      setScanning(true);
      setScanError(null);
      if (autoFillEmpty) setLastActionNote(null);

      try {
        const result = await scanLocalAgents(projectRoot);
        if (!mountedRef.current || seq !== seqRef.current) return;
        setScanResult(result);

        const foundIds = AGENTS.map((item) => item.id).filter((id) => result.agents[id]?.found);
        if (autoFillEmpty) {
          const current = pathsRef.current;
          const next: AgentPaths = { ...current };
          let filledCount = 0;
          for (const id of foundIds) {
            const candidate = result.agents[id]?.path;
            if (candidate && !current[id]?.trim()) {
              next[id] = candidate;
              filledCount += 1;
            }
          }
          if (filledCount > 0) {
            onChangeRef.current(next);
            setLastActionNote(
              `扫描完成：检测到 ${foundIds.length} 个本地 Agent，已自动填入 ${filledCount} 个空白项，核对后保存并重启即可生效。`
            );
          } else if (foundIds.length > 0) {
            setLastActionNote(`扫描完成：检测到 ${foundIds.length} 个本地 Agent，当前已配置项未改动。`);
          } else {
            setLastActionNote("扫描完成：暂未在 PATH 或全局 npm/pnpm 目录发现可用的 ACP Agent。");
          }
        }
      } catch (error) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setScanError(error instanceof Error ? error.message : "扫描本机 Agent 失败");
      } finally {
        if (mountedRef.current && seq === seqRef.current) {
          setScanning(false);
        }
      }
    },
    [projectRoot]
  );

  // Silent discovery on mount / project switch so available local agents are surfaced immediately without dirtying the form.
  React.useEffect(() => {
    setScanResult(null);
    setScanError(null);
    setLastActionNote(null);
    void runScan(false);
  }, [runScan]);

  function setAgentPath(id: AgentId, value: string) {
    const next: AgentPaths = { ...paths };
    if (value) next[id] = value;
    else delete next[id];
    onChange(next);
  }

  async function handlePickAgentFile(id: AgentId) {
    setPickingAgent(id);
    setScanError(null);
    try {
      const res = await pickFileApi();
      if (!mountedRef.current) return;
      if (res.path) {
        setAgentPath(id, res.path);
      } else if (!res.supported) {
        setScanError("当前环境不支持系统文件选择器，请手动粘贴绝对路径或使用「重新扫描」。");
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setScanError(error instanceof Error ? error.message : "选择文件失败");
    } finally {
      if (mountedRef.current) setPickingAgent(null);
    }
  }

  function applyAllDiscovered(overwriteExisting: boolean) {
    if (!scanResult) return;
    const next: AgentPaths = { ...paths };
    let changed = 0;
    for (const { id } of AGENTS) {
      const discovered = scanResult.agents[id]?.path;
      if (!discovered) continue;
      if (!paths[id]?.trim() || (overwriteExisting && !samePath(paths[id], discovered))) {
        next[id] = discovered;
        changed += 1;
      }
    }
    if (changed > 0) {
      onChange(next);
      setLastActionNote(`已填充 ${changed} 个扫描到的受信任路径，请核对后保存并重启生效。`);
    }
  }

  const configuredCount = AGENTS.filter((item) => Boolean(paths[item.id]?.trim())).length;
  const fillableEmptyCount = scanResult
    ? AGENTS.filter((item) => !paths[item.id]?.trim() && scanResult.agents[item.id]?.found).length
    : 0;
  const foundTotalCount = scanResult
    ? AGENTS.filter((item) => scanResult.agents[item.id]?.found).length
    : 0;

  return (
    <div className="mt-4 overflow-hidden rounded-[10px] border border-border bg-card">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border bg-muted/35 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-card text-foreground/80 shadow-xs"
          >
            <Bot className="size-3.5" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold tracking-tight text-foreground">本地 Agent Worker</h3>
              <Badge variant={configuredCount > 0 ? "success" : "outline"} className="tabular-nums">
                <StatusDot tone={configuredCount > 0 ? "success" : "neutral"} />
                {configuredCount > 0 ? `已启用 ${configuredCount} / ${AGENTS.length}` : "未配置"}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              直接复用本机已安装的 Antigravity / Claude Code / Codex（自动绕开 <code className="font-mono">.cmd</code> 垫片，无需额外装 1 GB 适配器），保存并启动后生效；审批统一在「任务审批」标签页处理。
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {fillableEmptyCount > 0 && (
            <Button
              type="button"
              variant="default"
              size="xs"
              disabled={scanning}
              onClick={() => applyAllDiscovered(false)}
            >
              <Sparkles className="size-3" aria-hidden="true" />
              <span>一键填入 ({fillableEmptyCount})</span>
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={scanning}
            onClick={() => void runScan(true)}
          >
            {scanning ? (
              <RefreshCw className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <ScanSearch className="size-3" aria-hidden="true" />
            )}
            <span>{scanning ? "扫描中…" : scanResult ? "重新扫描" : "自动扫描"}</span>
          </Button>
          {onOpenApprovals && (
            <Button type="button" variant="outline" size="xs" onClick={onOpenApprovals}>
              <Inbox className="size-3" aria-hidden="true" />
              <span>任务审批</span>
            </Button>
          )}
        </div>
      </div>

      {/* Scan feedback or error */}
      {scanError && (
        <div className="border-b border-border px-4 py-2.5">
          <Alert variant="destructive" className="py-2 text-xs">
            {scanError}
          </Alert>
        </div>
      )}

      {!scanError && (lastActionNote || (scanResult && foundTotalCount > 0 && fillableEmptyCount > 0)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-4 py-2 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1.5">
            <CheckCircle2 className="size-3.5 shrink-0 text-status-success" aria-hidden="true" />
            <span className="min-w-0">
              {lastActionNote ??
                `本机检测到 ${foundTotalCount} 个可用 Agent，点击「一键填入」或单项填入即可快速配置。`}
            </span>
          </div>
        </div>
      )}

      {/* Agent rows */}
      <div className="divide-y divide-border">
        {AGENTS.map((agent) => {
          const value = paths[agent.id] ?? "";
          const trimmed = value.trim();
          const discovered = scanResult?.agents[agent.id];
          const shimWarning = Boolean(trimmed) && isWindowsShimPath(trimmed);
          const matchesDiscovered = Boolean(discovered?.path) && samePath(trimmed, discovered?.path);
          const differsFromDiscovered = Boolean(trimmed && discovered?.path) && !matchesDiscovered;
          const extraCandidates = (discovered?.candidates ?? []).filter(
            (candidate) => !samePath(candidate, trimmed) && !samePath(candidate, discovered?.path)
          );

          const dotTone = shimWarning
            ? "warning"
            : trimmed
              ? "success"
              : "neutral";

          return (
            <div key={agent.id} className="space-y-2 px-4 py-3.5 transition-colors hover:bg-hover/35">
              {/* Row title + status */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <StatusDot tone={dotTone} />
                  <Label htmlFor={`agent-${agent.id}`} className="mb-0 cursor-pointer text-xs font-semibold text-foreground">
                    {agent.label}
                  </Label>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {agent.id}
                  </code>
                  <span className="hidden text-[11px] text-muted-foreground sm:inline">{agent.subtitle}</span>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {shimWarning ? (
                    <Badge variant="warning">不支持 .cmd</Badge>
                  ) : matchesDiscovered ? (
                    <Badge variant="success">
                      {discovered?.protocol && discovered.protocol !== "acp" ? "原生复用" : "已就绪"}
                      {discovered?.source ? ` · ${SOURCE_LABELS[discovered.source]}` : ""}
                    </Badge>
                  ) : trimmed ? (
                    <Badge variant="info">已手动配置</Badge>
                  ) : discovered?.found && discovered.path ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => setAgentPath(agent.id, discovered.path!)}
                    >
                      <Sparkles className="size-3" aria-hidden="true" />
                      <span>
                        填入{discovered.source ? ` (${SOURCE_LABELS[discovered.source]})` : ""}
                      </span>
                    </Button>
                  ) : scanResult ? (
                    <Badge variant="outline">未检测到</Badge>
                  ) : (
                    <Badge variant="outline">留空不启用</Badge>
                  )}
                </div>
              </div>

              {/* Input with inline clear + optional native file picker */}
              <div className="flex items-center gap-2">
                <div className="relative flex min-w-0 flex-1 items-center">
                  <Input
                    id={`agent-${agent.id}`}
                    value={value}
                    placeholder={agent.placeholder}
                    className={cn(
                      "h-8 font-mono text-xs",
                      trimmed && "pr-8",
                      shimWarning && "border-status-warning focus-visible:ring-status-warning"
                    )}
                    onChange={(e) => setAgentPath(agent.id, e.target.value)}
                  />
                  {trimmed && (
                    <button
                      type="button"
                      aria-label={`清空 ${agent.label}`}
                      title="清空路径"
                      onClick={() => setAgentPath(agent.id, "")}
                      className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-hover hover:text-foreground cursor-pointer"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {nativePickerSupported && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={pickingAgent !== null}
                    onClick={() => void handlePickAgentFile(agent.id)}
                    className="h-8 shrink-0 px-2.5"
                    title="从系统文件管理器选择可执行文件"
                  >
                    <FolderOpen className="size-3.5" aria-hidden="true" />
                    <span>{pickingAgent === agent.id ? "选择中..." : "浏览"}</span>
                  </Button>
                )}
              </div>

              {/* Contextual guidance / suggestions */}
              {shimWarning && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-status-warning">
                  <span className="flex items-center gap-1.5">
                    <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                    不支持 .cmd / .bat 包装脚本，请使用真实 .exe 或 dist/index.js 入口。
                  </span>
                  {discovered?.path && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setAgentPath(agent.id, discovered.path!)}
                    >
                      改为扫描路径
                    </Button>
                  )}
                </div>
              )}

              {!shimWarning && differsFromDiscovered && discovered?.path && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  <span className="min-w-0 truncate">
                    扫描发现：
                    <code className="ml-1 font-mono text-foreground">{discovered.path}</code>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setAgentPath(agent.id, discovered.path!)}
                  >
                    替换为扫描路径
                  </Button>
                </div>
              )}

              {!trimmed && discovered?.found && discovered.path && (
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span className="shrink-0">本机已发现：</span>
                  <code className="min-w-0 truncate font-mono text-foreground/85">{discovered.path}</code>
                </div>
              )}

              {extraCandidates.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span>其他候选：</span>
                  {extraCandidates.map((candidate) => (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => setAgentPath(agent.id, candidate)}
                      className="max-w-full truncate rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground/80 transition-colors hover:bg-hover cursor-pointer"
                      title={candidate}
                    >
                      {candidate}
                    </button>
                  ))}
                </div>
              )}

              {agent.permissionNote && (trimmed || discovered?.found) && (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {agent.permissionNote}
                </p>
              )}

              {!trimmed && scanResult && !discovered?.found && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>{agent.missingHint}</span>
                  {agent.installCommand && (
                    <div className="flex items-center gap-1.5">
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/85">
                        {agent.installCommand}
                      </code>
                      <CopyButton value={agent.installCommand} label="复制" size="xs" />
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
