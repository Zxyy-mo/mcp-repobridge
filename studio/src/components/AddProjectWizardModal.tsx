import * as React from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  FolderOpen,
  Globe,
  Play,
  RefreshCw,
  Save,
  X,
  XCircle
} from "lucide-react";
import {
  addProjectApi,
  detectLocalProxyApi,
  inspectProject,
  pickDirectoryApi,
  scanLocalAgents,
  type AgentDiscoveryResult,
  type AgentId,
  type AgentPaths,
  type ClientPreset,
  type EnvironmentInspection,
  type RelayAuthMode,
  type SafetyMode,
  type StudioProject,
  type TunnelMode
} from "@/lib/api";
import {
  CLIENT_PRESETS,
  CLIENT_PRESET_SETTINGS,
  SAFETY_MODES,
  TUNNEL_MODES,
  normalizeUrlOrigin,
  presetShortLabel,
  safetyShortLabel,
  tunnelShortLabel
} from "@/lib/presets";
import { cn } from "@/lib/utils";
import { Alert, Badge, Button, Input, Label, ModalDialog, Select } from "./ui";

const STEP_LABELS = ["选择目录", "接入客户端", "权限安全", "网络与启动"] as const;
const WIZARD_AGENTS: ReadonlyArray<{ id: AgentId; label: string }> = [
  { id: "agy", label: "Antigravity CLI" },
  { id: "claude", label: "Claude Code CLI" },
  { id: "codex", label: "Codex CLI" }
];

export function AddProjectWizardModal({
  open,
  suggestedPort,
  nativePickerSupported,
  platform,
  trustedRelayBaseUrl,
  onClose,
  onCreated
}: {
  open: boolean;
  suggestedPort: number;
  nativePickerSupported: boolean;
  platform?: string;
  trustedRelayBaseUrl?: string;
  onClose: () => void;
  onCreated: (project: StudioProject, autoStarted: boolean) => void;
}) {
  const isWindows = platform === "win32" || (platform === undefined && typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent));
  const [step, setStep] = React.useState(0);
  const [projectRoot, setProjectRoot] = React.useState("");
  const [name, setName] = React.useState("");
  const [port, setPort] = React.useState(String(suggestedPort));
  const [clientPreset, setClientPreset] = React.useState<ClientPreset>("gemini-superassistant");
  const [safetyMode, setSafetyMode] = React.useState<SafetyMode>("read-only-strict");
  const [handoffAgents, setHandoffAgents] = React.useState<AgentPaths>({});
  const [agentScan, setAgentScan] = React.useState<AgentDiscoveryResult | null>(null);
  const [agentScanAttempted, setAgentScanAttempted] = React.useState(false);
  const [scanningAgents, setScanningAgents] = React.useState(false);
  const [agentScanError, setAgentScanError] = React.useState<string | null>(null);
  const [tunnel, setTunnel] = React.useState<TunnelMode>("none");
  const [publicBaseUrl, setPublicBaseUrl] = React.useState("");
  const [relayBaseUrl, setRelayBaseUrl] = React.useState(trustedRelayBaseUrl ?? "");
  const [relayProxyUrl, setRelayProxyUrl] = React.useState("");
  const [detectingProxy, setDetectingProxy] = React.useState(false);
  const [proxyDetectHint, setProxyDetectHint] = React.useState<string | null>(null);
  const [relayConnectorId, setRelayConnectorId] = React.useState("");
  const [relayAuthMode, setRelayAuthMode] = React.useState<RelayAuthMode>("bearer");
  const [relayAdminToken, setRelayAdminToken] = React.useState("");
  const [relayUrlApproved, setRelayUrlApproved] = React.useState(Boolean(trustedRelayBaseUrl));

  const [inspection, setInspection] = React.useState<EnvironmentInspection | null>(null);
  const [pickingDir, setPickingDir] = React.useState(false);
  const [inspecting, setInspecting] = React.useState(false);
  const [submitting, setSubmitting] = React.useState<"save" | "start" | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const openGenRef = React.useRef(0);
  const inspectSeqRef = React.useRef(0);
  const agentScanSeqRef = React.useRef(0);
  const projectRootRef = React.useRef(projectRoot);
  projectRootRef.current = projectRoot;

  React.useEffect(() => {
    openGenRef.current += 1;
    inspectSeqRef.current += 1;
    agentScanSeqRef.current += 1;
    setInspecting(false);
    setPickingDir(false);
    setScanningAgents(false);
    setSubmitting(null);
    setRelayAdminToken("");
    setError(null);
    if (open) {
      setStep(0);
      setProjectRoot("");
      setName("");
      setPort(String(suggestedPort));
      setClientPreset("gemini-superassistant");
      setSafetyMode("read-only-strict");
      setHandoffAgents({});
      setAgentScan(null);
      setAgentScanAttempted(false);
      setAgentScanError(null);
      setTunnel("none");
      setPublicBaseUrl("");
      setRelayBaseUrl(trustedRelayBaseUrl ?? "");
      setRelayProxyUrl("");
      setProxyDetectHint(null);
      setRelayConnectorId("");
      setRelayAuthMode("bearer");
      setRelayUrlApproved(Boolean(trustedRelayBaseUrl));
      setInspection(null);
    } else {
      setInspection(null);
    }
  }, [open, suggestedPort, trustedRelayBaseUrl]);

  function handleDismiss() {
    if (submitting !== null) return;
    openGenRef.current += 1;
    inspectSeqRef.current += 1;
    setRelayAdminToken("");
    onClose();
  }

  async function runQuickInspect(targetPath: string) {
    const cleaned = targetPath.trim();
    if (!cleaned) return;
    const gen = openGenRef.current;
    const seq = ++inspectSeqRef.current;
    setInspecting(true);
    setError(null);
    try {
      const result = await inspectProject(cleaned, false);
      if (gen !== openGenRef.current || seq !== inspectSeqRef.current || projectRootRef.current.trim() !== cleaned) {
        return;
      }
      setInspection(result.inspection);
      setName((prev) => {
        if (prev.trim()) return prev;
        const parts = cleaned.replace(/[\\/]+$/, "").split(/[\\/]/);
        return parts[parts.length - 1] || "";
      });
      if (!result.inspection.isDirectory) {
        setError("该路径不存在或不是文件夹，请检查路径后重试。");
      }
    } catch (err) {
      if (gen !== openGenRef.current || seq !== inspectSeqRef.current) return;
      setError(err instanceof Error ? err.message : "目录检测失败");
    } finally {
      if (gen === openGenRef.current && seq === inspectSeqRef.current) {
        setInspecting(false);
      }
    }
  }

  async function handlePickFolder() {
    const gen = openGenRef.current;
    setPickingDir(true);
    setError(null);
    try {
      const res = await pickDirectoryApi();
      if (gen !== openGenRef.current) return;
      if (res.path) {
        setProjectRoot(res.path);
        projectRootRef.current = res.path;
        setAgentScan(null);
        setAgentScanAttempted(false);
        setHandoffAgents({});
        const parts = res.path.replace(/[\\/]+$/, "").split(/[\\/]/);
        setName(parts[parts.length - 1] || "");
        await runQuickInspect(res.path);
      } else if (!res.supported) {
        setError("当前环境不支持系统目录弹窗，请直接粘贴项目根目录的绝对路径。");
      }
    } catch (err) {
      if (gen !== openGenRef.current) return;
      setError(err instanceof Error ? err.message : "选择目录失败");
    } finally {
      if (gen === openGenRef.current) {
        setPickingDir(false);
      }
    }
  }

  function handleSelectPreset(next: ClientPreset) {
    setClientPreset(next);
    const meta = CLIENT_PRESETS.find((item) => item.id === next);
    if (meta) {
      setTunnel(meta.recommendedTunnel);
      setRelayAuthMode(meta.recommendedRelayAuthMode);
    }
  }

  const runWizardAgentScan = React.useCallback(async () => {
    const gen = openGenRef.current;
    const seq = ++agentScanSeqRef.current;
    setAgentScanAttempted(true);
    setScanningAgents(true);
    setAgentScanError(null);
    try {
      const result = await scanLocalAgents(projectRootRef.current.trim() || undefined);
      if (gen !== openGenRef.current || seq !== agentScanSeqRef.current) return;
      setAgentScan(result);
    } catch (err) {
      if (gen !== openGenRef.current || seq !== agentScanSeqRef.current) return;
      setAgentScanError(err instanceof Error ? err.message : "扫描本机 Agent 失败");
    } finally {
      if (gen === openGenRef.current && seq === agentScanSeqRef.current) {
        setScanningAgents(false);
      }
    }
  }, []);

  React.useEffect(() => {
    if (open && step === 2 && safetyMode === "sandbox-plus-handoff" && !agentScanAttempted && !scanningAgents) {
      void runWizardAgentScan();
    }
  }, [open, step, safetyMode, agentScanAttempted, scanningAgents, runWizardAgentScan]);

  function toggleWizardAgent(id: AgentId, detectedPath: string | undefined, checked: boolean) {
    setHandoffAgents((prev) => {
      const next: AgentPaths = { ...prev };
      if (checked && detectedPath) next[id] = detectedPath;
      else delete next[id];
      return next;
    });
  }

  function selectAllDetectedWizardAgents() {
    if (!agentScan) return;
    const next: AgentPaths = { ...handoffAgents };
    for (const { id } of WIZARD_AGENTS) {
      const candidate = agentScan.agents[id]?.path;
      if (agentScan.agents[id]?.found && candidate) {
        next[id] = candidate;
      }
    }
    setHandoffAgents(next);
  }

  async function handleNextStep() {
    setError(null);
    if (step === 0) {
      const cleaned = projectRoot.trim();
      if (!cleaned) {
        setError("请先选择或输入本地项目目录路径。");
        return;
      }
      if (!inspection || inspection.projectRoot !== cleaned) {
        const gen = openGenRef.current;
        const seq = ++inspectSeqRef.current;
        setInspecting(true);
        try {
          const result = await inspectProject(cleaned, false);
          if (gen !== openGenRef.current || seq !== inspectSeqRef.current || projectRootRef.current.trim() !== cleaned) {
            return;
          }
          setInspection(result.inspection);
          if (!result.inspection.isDirectory) {
            setError("该路径不存在或不是文件夹，请检查后再继续。");
            return;
          }
          setName((prev) => {
            if (prev.trim()) return prev;
            const parts = cleaned.replace(/[\\/]+$/, "").split(/[\\/]/);
            return parts[parts.length - 1] || "";
          });
        } catch (err) {
          if (gen !== openGenRef.current || seq !== inspectSeqRef.current) return;
          setError(err instanceof Error ? err.message : "目录检测失败");
          return;
        } finally {
          if (gen === openGenRef.current && seq === inspectSeqRef.current) {
            setInspecting(false);
          }
        }
      } else if (!inspection.isDirectory) {
        setError("该路径不存在或不是文件夹，请检查后再继续。");
        return;
      }
    }
    setStep((prev) => Math.min(3, prev + 1));
  }

  async function handleCreate(autoStart: boolean) {
    setError(null);
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("监听端口必须是 1~65535 之间的整数。");
      return;
    }
    if (tunnel === "external" && !publicBaseUrl.trim()) {
      setError("使用外部反向代理时必须填写公网 Base URL。");
      return;
    }
    if (tunnel === "worker-relay") {
      if (!relayBaseUrl.trim() || !normalizeUrlOrigin(relayBaseUrl)) {
        setError("使用 Cloudflare Worker Relay 时必须填写合法的 Worker Base URL。");
        return;
      }
      if (!relayUrlApproved) {
        setError("请先勾选确认 Cloudflare Worker 源属于你本人后再继续。");
        return;
      }
    }

    const gen = openGenRef.current;
    setSubmitting(autoStart ? "start" : "save");
    try {
      const result = await addProjectApi({
        name: name.trim() || undefined,
        projectRoot: projectRoot.trim(),
        port: parsedPort,
        clientPreset,
        safetyMode,
        handoffAgents: safetyMode === "sandbox-plus-handoff" ? handoffAgents : undefined,
        tunnel,
        publicBaseUrl: tunnel === "external" ? publicBaseUrl.trim() : undefined,
        relayBaseUrl: tunnel === "worker-relay" ? relayBaseUrl.trim() : undefined,
        relayProxyUrl: tunnel === "worker-relay" ? relayProxyUrl.trim() || undefined : undefined,
        relayConnectorId: tunnel === "worker-relay" ? relayConnectorId.trim() || undefined : undefined,
        relayAuthMode: tunnel === "worker-relay" ? relayAuthMode : undefined,
        relayAdminToken: tunnel === "worker-relay" ? relayAdminToken.trim() || undefined : undefined,
        approveRelayBaseUrl: tunnel === "worker-relay" ? relayUrlApproved : undefined,
        ...CLIENT_PRESET_SETTINGS[clientPreset],
        autoStart
      });
      if (gen !== openGenRef.current) return;
      setRelayAdminToken("");
      onCreated(result.project, autoStart);
      onClose();
    } catch (err) {
      if (gen !== openGenRef.current) return;
      setError(err instanceof Error ? err.message : "创建项目失败");
    } finally {
      if (gen === openGenRef.current) {
        setSubmitting(null);
      }
    }
  }

  return (
    <ModalDialog
      open={open}
      onClose={handleDismiss}
      preventDismiss={submitting !== null}
      title="添加本地映射项目"
      description="4 步完成隔离配置，系统会自动分配互不冲突的本机端口。"
      footer={
        <>
          <div>
            {step > 0 ? (
              <Button variant="ghost" size="sm" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={submitting !== null}>
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                上一步
              </Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={handleDismiss} disabled={submitting !== null}>
                取消
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {step < 3 ? (
              <Button size="sm" onClick={() => void handleNextStep()} disabled={inspecting}>
                {inspecting ? "检测目录中..." : "下一步"}
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCreate(false)}
                  disabled={submitting !== null}
                >
                  <Save className="size-3.5" aria-hidden="true" />
                  {submitting === "save" ? "保存中..." : "仅保存项目"}
                </Button>
                <Button
                  size="sm"
                  onClick={() => void handleCreate(true)}
                  disabled={submitting !== null}
                >
                  <Play className="size-3.5" aria-hidden="true" />
                  {submitting === "start" ? "正在启动..." : "创建并立即启动"}
                </Button>
              </>
            )}
          </div>
        </>
      }
    >
      {/* Stepper */}
      <ol className="mb-5 grid grid-cols-4 gap-2" aria-label="配置步骤">
        {STEP_LABELS.map((label, idx) => {
          const active = idx === step;
          const done = idx < step;
          return (
            <li
              key={label}
              className={cn(
                "flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors",
                active
                  ? "border-primary bg-primary/[0.06] font-semibold text-foreground"
                  : done
                    ? "border-border bg-secondary/50 text-foreground"
                    : "border-border/60 text-muted-foreground"
              )}
            >
              <span
                className={cn(
                  "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px]",
                  active
                    ? "bg-primary text-primary-foreground"
                    : done
                      ? "bg-status-success text-background"
                      : "bg-secondary text-muted-foreground"
                )}
              >
                {done ? <Check className="size-2.5" aria-hidden="true" /> : idx + 1}
              </span>
              <span className="truncate">{label}</span>
            </li>
          );
        })}
      </ol>

      {error && (
        <Alert variant="destructive" role="alert" className="mb-4">
          {error}
        </Alert>
      )}

      {/* Step 1: Project Directory */}
      {step === 0 && (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="wizard-project-root">项目根目录绝对路径</Label>
            <div className="flex gap-2">
              <Input
                id="wizard-project-root"
                value={projectRoot}
                autoFocus
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={isWindows ? "C:\\Users\\you\\projects\\my-app" : "/Users/you/projects/my-app"}
                onChange={(e) => {
                  setProjectRoot(e.target.value);
                  setInspection(null);
                  setAgentScan(null);
                  setAgentScanAttempted(false);
                  setHandoffAgents({});
                  if (error) setError(null);
                }}
                onBlur={() => {
                  if (projectRoot.trim()) void runQuickInspect(projectRoot);
                }}
              />
              {nativePickerSupported && (
                <Button
                  variant="outline"
                  onClick={() => void handlePickFolder()}
                  disabled={pickingDir}
                  className="shrink-0"
                >
                  <FolderOpen className="size-4" aria-hidden="true" />
                  {pickingDir ? "选择中..." : "选择文件夹"}
                </Button>
              )}
            </div>
            <p className="text-[11px] text-muted-foreground">
              文件工具被严格限制在该目录内，自动阻断 <code className="font-mono">.env</code> / <code className="font-mono">.ssh</code> / <code className="font-mono">.secure-mcp</code>。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="wizard-project-name">项目显示名（侧边栏标识）</Label>
              <Input
                id="wizard-project-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="自动取文件夹名"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wizard-project-port">分配的独立端口（自动避开冲突）</Label>
              <Input
                id="wizard-project-port"
                inputMode="numeric"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </div>
          </div>

          {inspection && (
            <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-4">
              <MiniEnvPill ok={inspection.isDirectory} label="目录" value={inspection.isDirectory ? "已就绪" : "不存在"} />
              <MiniEnvPill
                ok={inspection.isGitRepo}
                label="Git"
                value={inspection.isGitRepo ? inspection.gitBranch ?? "HEAD" : "非 Git"}
              />
              <MiniEnvPill
                ok={inspection.dockerRunning}
                label="Docker"
                value={inspection.dockerRunning ? "运行中" : inspection.dockerInstalled ? "未启动" : "未安装"}
              />
              <MiniEnvPill
                ok={inspection.cloudflaredInstalled}
                label="cloudflared"
                value={inspection.cloudflaredInstalled ? "已安装" : "未安装"}
              />
            </div>
          )}
        </div>
      )}

      {/* Step 2: Client Preset */}
      {step === 1 && (
        <fieldset className="relative space-y-2.5">
          <legend className="text-xs text-muted-foreground mb-2">
            决定本次想用哪款网页大模型来读这个项目，系统会自动匹配最佳工具数量与返回格式：
          </legend>
          {CLIENT_PRESETS.map((preset) => {
            const selected = clientPreset === preset.id;
            return (
              <label
                key={preset.id}
                className={cn(
                  "relative flex cursor-pointer flex-col gap-1.5 rounded-md border p-3.5 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                  selected
                    ? "border-foreground/30 bg-selected"
                    : "border-border hover:bg-hover"
                )}
              >
                <input
                  type="radio"
                  name="wizardClientPreset"
                  className="sr-only"
                  checked={selected}
                  onChange={() => handleSelectPreset(preset.id)}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{preset.title}</span>
                  <Badge variant={preset.badgeVariant}>{preset.badge}</Badge>
                </div>
                <span className="text-xs text-muted-foreground leading-relaxed">{preset.description}</span>
              </label>
            );
          })}
        </fieldset>
      )}

      {/* Step 3: Safety Mode */}
      {step === 2 && (
        <fieldset className="relative space-y-2.5">
          <legend className="text-xs text-muted-foreground mb-2">
            选择授权给此项目 MCP 客户端的权限
          </legend>
          {SAFETY_MODES.map((mode) => {
            const selected = safetyMode === mode.id;
            return (
              <label
                key={mode.id}
                className={cn(
                  "relative flex cursor-pointer flex-col gap-1.5 rounded-md border p-3.5 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                  selected
                    ? "border-foreground/30 bg-selected"
                    : "border-border hover:bg-hover"
                )}
              >
                <input
                  type="radio"
                  name="wizardSafetyMode"
                  className="sr-only"
                  checked={selected}
                  onChange={() => setSafetyMode(mode.id)}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{mode.title}</span>
                  <Badge variant={mode.badgeVariant}>{mode.badge}</Badge>
                </div>
                <span className="text-xs text-muted-foreground leading-relaxed">{mode.description}</span>
              </label>
            );
          })}
          {safetyMode === "sandbox-plus-handoff" && (
            <div className="mt-3 space-y-2.5 rounded-md border border-border bg-secondary/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Bot className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span>本地 Agent Worker（可选，勾选后启动项目时自动拉起托管 Worker）</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {agentScan && WIZARD_AGENTS.some(({ id }) => agentScan.agents[id]?.found) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={selectAllDetectedWizardAgents}
                    >
                      全选已检测到
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={scanningAgents}
                    onClick={() => void runWizardAgentScan()}
                  >
                    <RefreshCw className={cn("size-3", scanningAgents && "animate-spin")} aria-hidden="true" />
                    {scanningAgents ? "扫描中..." : "重新扫描"}
                  </Button>
                </div>
              </div>
              {agentScanError && (
                <p className="text-[11px] text-destructive">{agentScanError}</p>
              )}
              <div className="space-y-1.5">
                {WIZARD_AGENTS.map(({ id, label }) => {
                  const found = agentScan?.agents[id]?.found ?? false;
                  const detectedPath = agentScan?.agents[id]?.path;
                  const checked = Boolean(handoffAgents[id]);
                  return (
                    <label
                      key={id}
                      className={cn(
                        "flex items-start gap-2.5 rounded-md border px-2.5 py-2 text-xs transition-colors",
                        found
                          ? checked
                            ? "cursor-pointer border-foreground/30 bg-background"
                            : "cursor-pointer border-border bg-background/60 hover:bg-hover"
                          : "cursor-not-allowed border-border/60 bg-background/30 opacity-70"
                      )}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 size-3.5 rounded"
                        disabled={!found || !detectedPath}
                        checked={checked}
                        onChange={(e) => toggleWizardAgent(id, detectedPath, e.target.checked)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{label}</span>
                          <Badge variant={found ? "success" : "outline"}>
                            {scanningAgents && !agentScan ? "检测中" : found ? "已检测到" : "未检测到"}
                          </Badge>
                        </span>
                        <span
                          className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground"
                          title={detectedPath ?? "未检测到"}
                        >
                          {detectedPath ?? "创建后可在「模式配置」中手动选择可执行文件路径"}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {Object.keys(handoffAgents).length === 0 && (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  未勾选任何本地 Agent 时不会自动启动托管 Worker（仍可稍后在「模式配置」里启用并重启）。
                </p>
              )}
            </div>
          )}
          {safetyMode === "workspace-direct-edit" && (
            <div className="space-y-1 text-xs text-muted-foreground">
              <p className="break-all">可写目录 <code>{inspection?.projectRoot ?? projectRoot}</code></p>
              {inspection?.directEditAvailable === false && (
                <p>当前目录无法启用直改。请确认本机有 Python 3，且项目目录独立于运行中的 RepoBridge 安装。</p>
              )}
            </div>
          )}
        </fieldset>
      )}

      {/* Step 4: Network & Summary */}
      {step === 3 && (
        <div className="space-y-4">
          <fieldset className="relative grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <legend className="sr-only">网络外接方式</legend>
            {TUNNEL_MODES.map((item) => {
              const selected = tunnel === item.id;
              return (
                <label
                  key={item.id}
                  className={cn(
                    "relative flex cursor-pointer flex-col gap-1 rounded-md border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                    selected
                      ? "border-foreground/30 bg-selected"
                      : "border-border hover:bg-hover"
                  )}
                >
                  <input
                    type="radio"
                    name="wizardTunnel"
                    className="sr-only"
                    checked={selected}
                    onChange={() => setTunnel(item.id)}
                  />
                  <span className="text-sm font-medium">{item.title}</span>
                  <span className="text-xs text-muted-foreground leading-relaxed">{item.description}</span>
                </label>
              );
            })}
          </fieldset>

          {tunnel === "external" && (
            <div className="space-y-1.5">
              <Label htmlFor="wizard-public-url">外部反向代理 Base URL</Label>
              <Input
                id="wizard-public-url"
                type="url"
                value={publicBaseUrl}
                onChange={(e) => setPublicBaseUrl(e.target.value)}
                placeholder="https://mcp.your-domain.example"
              />
            </div>
          )}

          {tunnel === "worker-relay" && (
            <div className="grid grid-cols-1 gap-3 rounded-md border border-border bg-secondary/40 p-3.5 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="wizard-relay-url">Cloudflare Worker Base URL</Label>
                <Input
                  id="wizard-relay-url"
                  name="wizardRelayBaseUrl"
                  type="url"
                  value={relayBaseUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    const prevOrigin = normalizeUrlOrigin(relayBaseUrl);
                    const nextOrigin = normalizeUrlOrigin(nextUrl);
                    setRelayBaseUrl(nextUrl);
                    if (prevOrigin !== nextOrigin || !nextOrigin) {
                      setRelayAdminToken("");
                      setRelayUrlApproved(false);
                    }
                  }}
                  placeholder="https://mcp-repobridge-relay.your-name.workers.dev"
                />
                {relayBaseUrl.trim() && (
                  <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <input
                      id="wizard-relay-approve"
                      name="wizardRelayUrlApproved"
                      type="checkbox"
                      checked={relayUrlApproved}
                      onChange={(e) => setRelayUrlApproved(e.target.checked)}
                      className="size-3.5 rounded"
                    />
                    <span>
                      我确认此 Worker 源（
                      <code className="font-mono text-foreground">
                        {normalizeUrlOrigin(relayBaseUrl) ?? "URL 无效"}
                      </code>
                      ）属于我本人并允许向其发送管理员配对凭证
                    </span>
                  </label>
                )}
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="wizard-relay-auth-mode">Relay 鉴权模式（按项目独立）</Label>
                <Select
                  id="wizard-relay-auth-mode"
                  value={relayAuthMode}
                  onChange={(e) => setRelayAuthMode(e.target.value as RelayAuthMode)}
                >
                  <option value="oauth">OAuth 2.1 + PKCE（Gemini 官方 DevMode 推荐）</option>
                  <option value="bearer">静态 Bearer Token（ChatGPT / 通用远端 MCP）</option>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wizard-relay-conn">Connector ID（可选）</Label>
                <Input
                  id="wizard-relay-conn"
                  value={relayConnectorId}
                  onChange={(e) => setRelayConnectorId(e.target.value)}
                  placeholder="留空自动生成"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wizard-relay-token">RELAY_ADMIN_TOKEN</Label>
                <Input
                  id="wizard-relay-token"
                  type="password"
                  value={relayAdminToken}
                  onChange={(e) => setRelayAdminToken(e.target.value)}
                  placeholder="仅用于首次配对，不落盘"
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="wizard-relay-proxy">出站代理（可选，留空沿用环境变量）</Label>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={detectingProxy}
                    onClick={async () => {
                      setDetectingProxy(true);
                      setProxyDetectHint(null);
                      try {
                        const res = await detectLocalProxyApi();
                        if (res.detected && res.proxyUrl) {
                          setRelayProxyUrl(res.proxyUrl);
                          setProxyDetectHint(`已填入 ${res.proxyUrl}`);
                        } else {
                          setProxyDetectHint("未检测到已启用的系统代理，可手动输入或留空沿用环境变量。");
                        }
                      } catch {
                        setProxyDetectHint("检测系统代理失败，请手动输入或留空沿用环境变量。");
                      } finally {
                        setDetectingProxy(false);
                      }
                    }}
                  >
                    <Globe className="size-3" aria-hidden="true" />
                    {detectingProxy ? "检测中..." : "检测系统代理"}
                  </Button>
                </div>
                <div className="relative">
                  <Input
                    id="wizard-relay-proxy"
                    value={relayProxyUrl}
                    onChange={(e) => {
                      setRelayProxyUrl(e.target.value);
                      if (proxyDetectHint) setProxyDetectHint(null);
                    }}
                    placeholder="留空沿用环境变量（未配置时直连）；需要代理时填如 http://127.0.0.1:7890 或 http://127.0.0.1:7897"
                    className={relayProxyUrl ? "pr-8 font-mono text-xs" : "font-mono text-xs"}
                  />
                  {relayProxyUrl && (
                    <button
                      type="button"
                      aria-label="清空出站代理"
                      onClick={() => {
                        setRelayProxyUrl("");
                        setProxyDetectHint(null);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-hover hover:text-foreground"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {proxyDetectHint && (
                  <p className="text-[11px] text-muted-foreground">{proxyDetectHint}</p>
                )}
              </div>
            </div>
          )}

          {/* Confirmation Summary */}
          <div className="rounded-md border border-border bg-secondary/40 p-3.5 text-xs space-y-1.5">
            <div className="font-semibold text-foreground">配置摘要</div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-muted-foreground">
              <span>项目名：<strong className="text-foreground">{name || "自动"}</strong></span>
              <span>端口：<strong className="font-mono text-foreground">127.0.0.1:{port}</strong></span>
              <span>客户端：<strong className="text-foreground">{presetShortLabel(clientPreset)}</strong></span>
              <span>安全模式：<strong className="text-foreground">{safetyShortLabel(safetyMode)}</strong></span>
              <span>网络方式：<strong className="text-foreground">{tunnelShortLabel(tunnel)}</strong></span>
              {safetyMode === "sandbox-plus-handoff" && (
                <span className="col-span-2">
                  托管 Agent：
                  <strong className="text-foreground">
                    {WIZARD_AGENTS.filter(({ id }) => Boolean(handoffAgents[id])).map(({ label }) => label).join("、") ||
                      "未勾选（可稍后在模式配置启用）"}
                  </strong>
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </ModalDialog>
  );
}

function MiniEnvPill({ ok, label, value }: { ok: boolean; label: string; value: string }) {
  return (
    <div className="flex items-center gap-1.5 rounded-md bg-secondary/60 px-2.5 py-1.5">
      {ok ? (
        <CheckCircle2 className="size-3.5 shrink-0 text-status-success" aria-hidden="true" />
      ) : (
        <XCircle className="size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <div className="text-[10px] text-muted-foreground leading-none">{label}</div>
        <div className="mt-0.5 truncate text-xs font-medium" title={value}>
          {value}
        </div>
      </div>
    </div>
  );
}
