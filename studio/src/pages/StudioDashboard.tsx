import * as React from "react";
import {
  BellRing,
  FolderPlus,
  Inbox,
  KeyRound,
  Play,
  RefreshCw,
  Rocket,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Trash2,
  X
} from "lucide-react";
import {
  StudioApiError,
  exportSuperAssistantConfig,
  fetchAuditTail,
  inspectProject,
  listProjectsApi,
  logoutStudio,
  removeProjectApi,
  rotateBridgeApi,
  startBridgeApi,
  stopBridgeApi,
  updateProjectApi,
  type AuditLogEntry,
  type AuditStats,
  type BridgeStatusSnapshot,
  type ClientPreset,
  type ClientSnippetsBundle,
  type EnvironmentInspection,
  type SessionInfo,
  type StudioProject
} from "@/lib/api";
import {
  CLIENT_PRESET_SETTINGS,
  maskSnippetsSynchronously,
  normalizeUrlOrigin,
  presetFormPatch,
  presetSettingsToForm,
  presetShortLabel,
  safetyShortLabel
} from "@/lib/presets";
import { useColorScheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useApprovalAlerts, useHandoff } from "@/lib/handoff";
import { AddProjectWizardModal } from "@/components/AddProjectWizardModal";
import { ApprovalCenter, kindMeta, providerLabel } from "@/components/ApprovalCenter";
import { AuditTab } from "@/components/AuditTab";
import { ConfigTab, type ConfigFormValues } from "@/components/ConfigTab";
import { ConnectTab } from "@/components/ConnectTab";
import { MultiExportModal } from "@/components/MultiExportModal";
import { ProjectSidebar } from "@/components/ProjectSidebar";
import { Alert, Badge, Button, ModalDialog, PanelErrorBoundary, StatusDot } from "@/components/ui";

type WorkspaceTab = "connect" | "approvals" | "config" | "audit";

type NoticeVariant = "success" | "destructive" | "warning" | "info";
type Notice = { variant: NoticeVariant; text: string };
type ToastNotice = Notice & { id: number };

const TOAST_DURATION_MS = 4200;
const MAX_VISIBLE_TOASTS = 3;

const WORKSPACE_TABS: ReadonlyArray<{ id: WorkspaceTab; label: string; icon: React.ReactNode }> = [
  { id: "connect", label: "快速接入", icon: <Rocket className="size-3.5" aria-hidden="true" /> },
  { id: "approvals", label: "任务审批", icon: <Inbox className="size-3.5" aria-hidden="true" /> },
  { id: "config", label: "模式配置", icon: <SlidersHorizontal className="size-3.5" aria-hidden="true" /> },
  { id: "audit", label: "安全审计", icon: <ShieldCheck className="size-3.5" aria-hidden="true" /> }
];

function formFromProject(project: StudioProject, trustedRelayBaseUrl?: string): ConfigFormValues {
  const preset = project.clientPreset;
  const initialRelay = project.relayBaseUrl ?? trustedRelayBaseUrl ?? "";
  const defaultRelayAuthMode =
    project.relayAuthMode ?? (preset === "gemini-devmode" ? "oauth" : "bearer");
  return {
    name: project.name,
    handoffAgents: project.handoffAgents ?? {},
    clientPreset: preset,
    safetyMode: project.safetyMode,
    tunnel: project.tunnel,
    port: String(project.port),
    ...presetSettingsToForm({
      ...project,
      maxBatchReadBytes: project.maxBatchReadBytes ?? CLIENT_PRESET_SETTINGS[preset].maxBatchReadBytes,
      maxOutputBytes: project.maxOutputBytes ?? CLIENT_PRESET_SETTINGS[preset].maxOutputBytes
    }),
    publicBaseUrl: project.publicBaseUrl ?? "",
    relayBaseUrl: initialRelay,
    relayProxyUrl: project.relayProxyUrl ?? "",
    relayConnectorId: project.relayConnectorId ?? "",
    relayAuthMode: defaultRelayAuthMode,
    relayAdminToken: "",
    relayUrlApproved: Boolean(initialRelay),
    allowedOriginsText: project.allowedOrigins.join(", ")
  };
}

export function StudioDashboard({
  session,
  onSignedOut
}: {
  session: SessionInfo;
  onSignedOut: () => void;
}) {
  const { resolved: resolvedTheme, toggle: toggleTheme } = useColorScheme();

  const [projects, setProjects] = React.useState<StudioProject[]>([]);
  const [suggestedNextPort, setSuggestedNextPort] = React.useState(session.mcpDefaultPort);
  const [nativePickerSupported, setNativePickerSupported] = React.useState(false);
  const [selectedProjectId, setSelectedProjectId] = React.useState<string | null>(null);
  const [loadingProjects, setLoadingProjects] = React.useState(true);
  const [projectsLoadError, setProjectsLoadError] = React.useState<string | null>(null);

  const [activeTab, setActiveTab] = React.useState<WorkspaceTab>("connect");
  const [addWizardOpen, setAddWizardOpen] = React.useState(false);
  const [multiExportOpen, setMultiExportOpen] = React.useState(false);
  const [projectToRemove, setProjectToRemove] = React.useState<StudioProject | null>(null);
  const [removingProject, setRemovingProject] = React.useState(false);

  const [inspection, setInspection] = React.useState<EnvironmentInspection | null>(null);
  const [status, setStatus] = React.useState<BridgeStatusSnapshot | null>(null);
  const [snippets, setSnippets] = React.useState<ClientSnippetsBundle | null>(null);
  const [loadedProjectId, setLoadedProjectId] = React.useState<string | null>(null);
  const [auditEntries, setAuditEntries] = React.useState<AuditLogEntry[]>([]);
  const [auditStats, setAuditStats] = React.useState<AuditStats | undefined>(undefined);
  const [exportedInfo, setExportedInfo] = React.useState<{ filePath: string; proxyCommand: string } | null>(null);
  const [revealSecrets, setRevealSecrets] = React.useState(false);
  const [liveAuditPolling, setLiveAuditPolling] = React.useState(false);
  const [acknowledgedDeniedCount, setAcknowledgedDeniedCount] = React.useState<number | null>(null);

  const [formValues, setFormValues] = React.useState<ConfigFormValues | null>(null);
  const [formBaseline, setFormBaseline] = React.useState<ConfigFormValues | null>(null);
  const [inspecting, setInspecting] = React.useState(false);
  const [loadingAudit, setLoadingAudit] = React.useState(false);
  const [busyAction, setBusyAction] = React.useState<"start" | "stop" | "rotate" | "export" | null>(null);
  const [banner, setBanner] = React.useState<Notice | null>(null);
  const [toasts, setToasts] = React.useState<ToastNotice[]>([]);

  const inspectSeqRef = React.useRef(0);
  const auditSeqRef = React.useRef(0);
  const auditInFlightRef = React.useRef(false);
  const visitGenRef = React.useRef(0);
  const revealGenRef = React.useRef(0);
  const toastSeqRef = React.useRef(0);
  const toastTimersRef = React.useRef(new Map<number, number>());
  const tabRefs = React.useRef<Record<WorkspaceTab, HTMLButtonElement | null>>({
    connect: null,
    approvals: null,
    config: null,
    audit: null
  });

  const selectedProject = React.useMemo(
    () => projects.find((item) => item.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  const isProjectReady = Boolean(
    selectedProject && loadedProjectId === selectedProject.id && formValues !== null
  );
  const auditDisabled = (status?.safetyMode ?? selectedProject?.safetyMode) === "read-only-strict";
  const handoffConfigured = (status?.safetyMode ?? selectedProject?.safetyMode) === "sandbox-plus-handoff";
  const handoff = useHandoff(
    selectedProject?.id ?? null,
    Boolean(isProjectReady && status?.running && status?.safetyMode === "sandbox-plus-handoff")
  );
  const pendingApprovals = React.useMemo(
    () => (handoff.state?.tasks ?? []).filter((task) => task.permission),
    [handoff.state]
  );
  const approvalNotifications = useApprovalAlerts(
    React.useMemo(
      () =>
        pendingApprovals.map((task) => ({
          key: task.permission!.id,
          projectId: selectedProjectId ?? "",
          body: providerLabel(task.providerId) + " 等待批准" + kindMeta(task.permission!.kind).label
        })),
      [pendingApprovals, selectedProjectId]
    ),
    (id) => { setSelectedProjectId(id); setActiveTab("approvals"); }
  );

  const dismissToast = React.useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushNotice = React.useCallback(
    (variant: NoticeVariant, text: string) => {
      if (variant === "warning" || variant === "destructive") {
        setBanner({ variant, text });
        return;
      }
      const id = ++toastSeqRef.current;
      setToasts((prev) => [...prev, { id, variant, text }].slice(-MAX_VISIBLE_TOASTS));
      toastTimersRef.current.set(
        id,
        window.setTimeout(() => dismissToast(id), TOAST_DURATION_MS)
      );
    },
    [dismissToast]
  );

  React.useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const refreshProjects = React.useCallback(
    async (options?: { selectId?: string }): Promise<StudioProject[]> => {
      try {
        const res = await listProjectsApi();
        setProjectsLoadError(null);
        setProjects(res.projects);
        setSuggestedNextPort(res.suggestedNextPort);
        setNativePickerSupported(res.nativeFolderPickerSupported);
        setSelectedProjectId((current) => {
          if (options?.selectId && res.projects.some((item) => item.id === options.selectId)) {
            return options.selectId;
          }
          if (current && res.projects.some((item) => item.id === current)) return current;
          return res.projects[0]?.id ?? null;
        });
        return res.projects;
      } catch (error) {
        if (error instanceof StudioApiError && error.status === 401) {
          onSignedOut();
          return [];
        }
        const message = error instanceof Error ? error.message : "加载项目列表失败";
        setProjectsLoadError(message);
        pushNotice("destructive", message);
        return [];
      } finally {
        setLoadingProjects(false);
      }
    },
    [onSignedOut, pushNotice]
  );

  const loadProjectContext = React.useCallback(
    async (project: StudioProject, includeSecrets: boolean, hydrateForm: boolean) => {
      const visitGen = visitGenRef.current;
      const revealGen = revealGenRef.current;
      const seq = ++inspectSeqRef.current;
      const auditSeq = ++auditSeqRef.current;
      setInspecting(true);
      try {
        const [inspected, auditRes] = await Promise.all([
          inspectProject(project.projectRoot, includeSecrets),
          fetchAuditTail(project.projectRoot, 150)
        ]);
        if (visitGen !== visitGenRef.current || seq !== inspectSeqRef.current) return;
        const allowPlaintext = includeSecrets && revealGen === revealGenRef.current;

        const nextStatus = allowPlaintext
          ? inspected.inspection.status
          : { ...inspected.inspection.status, token: undefined };
        const nextInspection = allowPlaintext
          ? inspected.inspection
          : { ...inspected.inspection, status: nextStatus };
        const nextSnippets = allowPlaintext
          ? inspected.snippets
          : maskSnippetsSynchronously(inspected.snippets);

        setInspection(nextInspection);
        setStatus(nextStatus);
        setSnippets(nextSnippets);
        setRevealSecrets(allowPlaintext);
        if (auditSeq === auditSeqRef.current) {
          setAuditEntries(auditRes.entries);
          setAuditStats(auditRes.stats);
        }

        if (hydrateForm) {
          let baseForm = formFromProject(project, session.trustedRelayBaseUrl);
          const cfg = inspected.inspection.status.configSummary;
          if (cfg) {
            baseForm = {
              ...baseForm,
              handoffAgents: cfg.handoffAgents ?? project.handoffAgents ?? {},
              ...presetSettingsToForm(cfg),
              port: String(cfg.port),
              relayProxyUrl: cfg.relayProxyUrl ?? project.relayProxyUrl ?? "",
              clientPreset: inspected.inspection.status.clientPreset ?? baseForm.clientPreset,
              allowedOriginsText: cfg.allowedOrigins.join(", ")
            };
            if (inspected.inspection.status.safetyMode) {
              baseForm.safetyMode = inspected.inspection.status.safetyMode;
            } else {
              if (!cfg.allowExec) baseForm.safetyMode = "read-only-strict";
              else if (cfg.codexHandoffEnabled) baseForm.safetyMode = "sandbox-plus-handoff";
              else baseForm.safetyMode = "read-only-sandbox";
            }
            const detectedTunnel = inspected.inspection.status.tunnelMode;
            if (
              detectedTunnel === "none" ||
              detectedTunnel === "cloudflare" ||
              detectedTunnel === "worker-relay" ||
              detectedTunnel === "external"
            ) {
              baseForm.tunnel = detectedTunnel;
            }
            const detectedRelayAuthMode =
              inspected.inspection.status.relayAuthMode ??
              cfg.relayAuthMode ??
              inspected.inspection.savedRelayAuthMode;
            if (detectedRelayAuthMode === "oauth" || detectedRelayAuthMode === "bearer") {
              baseForm.relayAuthMode = detectedRelayAuthMode;
            }
          } else if (
            inspected.inspection.savedRelayAuthMode === "oauth" ||
            inspected.inspection.savedRelayAuthMode === "bearer"
          ) {
            baseForm.relayAuthMode = inspected.inspection.savedRelayAuthMode;
          }
          setFormValues(baseForm);
          setFormBaseline(baseForm);
        }
        setLoadedProjectId(project.id);
      } catch (error) {
        if (visitGen !== visitGenRef.current || seq !== inspectSeqRef.current) return;
        if (error instanceof StudioApiError && error.status === 401) {
          onSignedOut();
          return;
        }
        pushNotice("destructive", error instanceof Error ? error.message : "加载项目状态失败");
      } finally {
        if (visitGen === visitGenRef.current && seq === inspectSeqRef.current) {
          setInspecting(false);
        }
      }
    },
    [onSignedOut, session.trustedRelayBaseUrl, pushNotice]
  );

  React.useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  React.useEffect(() => {
    // Immediately invalidate previous project's state/credentials before loading the new one
    // so actions or copy buttons can never operate on stale cross-project state.
    visitGenRef.current += 1;
    revealGenRef.current += 1;
    inspectSeqRef.current += 1;
    auditSeqRef.current += 1;
    auditInFlightRef.current = false;
    setLoadingAudit(false);
    setInspecting(false);
    setLoadedProjectId(null);
    setInspection(null);
    setStatus(null);
    setSnippets(null);
    setAuditEntries([]);
    setAuditStats(undefined);
    setFormValues(null);
    setFormBaseline(null);
    setExportedInfo(null);
    setBanner(null);
    setRevealSecrets(false);

    if (!selectedProject) {
      return;
    }
    void loadProjectContext(selectedProject, false, true);
  }, [selectedProject?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshAuditOnly = React.useCallback(
    async (isPoll = false) => {
      if (!selectedProject || loadedProjectId !== selectedProject.id) return;
      if (isPoll && auditInFlightRef.current) return;
      const visitGen = visitGenRef.current;
      const seq = ++auditSeqRef.current;
      auditInFlightRef.current = true;
      setLoadingAudit(true);
      try {
        const res = await fetchAuditTail(selectedProject.projectRoot, 150);
        if (visitGen !== visitGenRef.current || seq !== auditSeqRef.current) return;
        setAuditEntries(res.entries);
        setAuditStats(res.stats);
      } catch {
        // Preserve last loaded entries on transient failure.
      } finally {
        if (visitGen === visitGenRef.current && seq === auditSeqRef.current) {
          auditInFlightRef.current = false;
          setLoadingAudit(false);
        }
      }
    },
    [selectedProject, loadedProjectId]
  );

  React.useEffect(() => {
    if (!liveAuditPolling || activeTab !== "audit" || !isProjectReady || auditDisabled) return;
    const timer = window.setInterval(() => {
      void refreshAuditOnly(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [liveAuditPolling, activeTab, isProjectReady, auditDisabled, refreshAuditOnly]);

  // The header, sidebar and tabs must describe the same service. Re-check every few
  // seconds and whenever the window regains focus, so a restart made elsewhere (CLI,
  // another Studio, a crash) never leaves a stale "stopped" or "running" label behind.
  const statusRef = React.useRef(status);
  statusRef.current = status;
  const revealRef = React.useRef(revealSecrets);
  revealRef.current = revealSecrets;
  React.useEffect(() => {
    if (!selectedProjectId || !isProjectReady || busyAction) return;
    let active = true;
    let checking = false;
    const sync = async () => {
      if (checking || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const res = await listProjectsApi();
        if (!active) return;
        setProjects(res.projects);
        const fresh = res.projects.find((item) => item.id === selectedProjectId);
        const current = statusRef.current;
        if (
          fresh &&
          (Boolean(fresh.status.running) !== Boolean(current?.running) ||
            fresh.status.runtimePid !== current?.runtimePid ||
            Boolean(fresh.status.relayAttached) !== Boolean(current?.relayAttached))
        ) {
          void loadProjectContext(fresh, revealRef.current, false);
        }
      } catch (error) {
        if (error instanceof StudioApiError && error.status === 401) onSignedOut();
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void sync(), 5000);
    const onFocus = () => void sync();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [selectedProjectId, isProjectReady, busyAction, loadProjectContext, onSignedOut]);

  const auditTotal = auditStats?.total ?? auditEntries.length;
  const deniedCount = React.useMemo(
    () => auditStats?.denied ?? auditEntries.filter((entry) => entry.action !== "allow").length,
    [auditStats, auditEntries]
  );

  React.useEffect(() => {
    if (!isProjectReady) {
      setAcknowledgedDeniedCount(null);
      return;
    }
    setAcknowledgedDeniedCount((prev) =>
      prev === null || activeTab === "audit" ? deniedCount : Math.min(prev, deniedCount)
    );
  }, [isProjectReady, activeTab, deniedCount]);

  const hasUnseenDenied =
    activeTab !== "audit" && acknowledgedDeniedCount !== null && deniedCount > acknowledgedDeniedCount;

  const isFormDirty = React.useMemo(
    () => Boolean(formValues && formBaseline && JSON.stringify(formValues) !== JSON.stringify(formBaseline)),
    [formValues, formBaseline]
  );

  function handleFormPatch(patch: Partial<ConfigFormValues>) {
    setFormValues((prev) => (prev ? { ...prev, ...patch } : prev));
  }

  function handlePresetChange(nextPreset: ClientPreset) {
    setFormValues((prev) => {
      const patch = prev && presetFormPatch(prev.clientPreset, nextPreset);
      return patch ? { ...prev, ...patch } : prev;
    });
  }

  function clearPlaintextCredentials() {
    revealGenRef.current += 1;
    inspectSeqRef.current += 1;
    setRevealSecrets(false);
    setSnippets((prev) => (prev ? maskSnippetsSynchronously(prev) : prev));
    setStatus((prev) => (prev ? { ...prev, token: undefined } : prev));
    setInspection((prev) =>
      prev ? { ...prev, status: { ...prev.status, token: undefined } } : prev
    );
  }

  async function handleToggleSecrets() {
    if (!selectedProject || loadedProjectId !== selectedProject.id || busyAction === "stop") return;
    const next = !revealSecrets;
    if (!next) {
      clearPlaintextCredentials();
      return;
    }
    await loadProjectContext(selectedProject, true, false);
  }

  async function executeStart(restartIfRunning: boolean) {
    if (!selectedProject || loadedProjectId !== selectedProject.id || !formValues || status?.legacyBridge) return;
    const targetProject = selectedProject;
    const submittedForm = formValues;
    const visitGen = visitGenRef.current;
    const parsedPort = Number(submittedForm.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      pushNotice("destructive", "端口号必须是 1~65535 之间的整数。");
      return;
    }
    const parsedMaxRead = Number(submittedForm.maxReadBytes);
    if (!Number.isInteger(parsedMaxRead) || parsedMaxRead < 1 || parsedMaxRead > 16 * 1024 * 1024) {
      pushNotice("destructive", "单次读取上限必须是 1 ~ 16777216（16 MiB）之间的整数。");
      return;
    }
    const parsedMaxBatchRead = Number(submittedForm.maxBatchReadBytes);
    if (!Number.isInteger(parsedMaxBatchRead) || parsedMaxBatchRead < 1 || parsedMaxBatchRead > 32 * 1024 * 1024) {
      pushNotice("destructive", "批量读取上限必须是 1 ~ 33554432（32 MiB）之间的整数。");
      return;
    }
    const parsedMaxOutput = Number(submittedForm.maxOutputBytes);
    if (!Number.isInteger(parsedMaxOutput) || parsedMaxOutput < 1 || parsedMaxOutput > 4 * 1024 * 1024) {
      pushNotice("destructive", "沙箱命令输出上限必须是 1 ~ 4194304（4 MiB）之间的整数。");
      return;
    }
    if (submittedForm.tunnel === "external" && !submittedForm.publicBaseUrl.trim()) {
      pushNotice("destructive", "使用外部反向代理时必须填写公网 Base URL。");
      return;
    }
    if (submittedForm.tunnel === "worker-relay") {
      if (!submittedForm.relayBaseUrl.trim() || !normalizeUrlOrigin(submittedForm.relayBaseUrl)) {
        pushNotice("destructive", "使用 Cloudflare Worker Relay 时必须填写合法的 Worker Base URL。");
        return;
      }
      if (!submittedForm.relayUrlApproved) {
        pushNotice("destructive", "请先在「模式配置」勾选确认 Cloudflare Worker 源属于你本人。");
        return;
      }
    }

    setBusyAction("start");
    setBanner(null);
    setExportedInfo(null);
    try {
      const origins = submittedForm.allowedOriginsText
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

      if (submittedForm.name.trim() && submittedForm.name.trim() !== targetProject.name) {
        await updateProjectApi(targetProject.id, { name: submittedForm.name.trim() });
      }

      const result = await startBridgeApi({
        projectRoot: targetProject.projectRoot,
        clientPreset: submittedForm.clientPreset,
        safetyMode: submittedForm.safetyMode,
        handoffAgents: submittedForm.handoffAgents,
        tunnel: submittedForm.tunnel,
        port: parsedPort,
        publicBaseUrl: submittedForm.tunnel === "external" ? submittedForm.publicBaseUrl.trim() : undefined,
        relayBaseUrl: submittedForm.tunnel === "worker-relay" ? submittedForm.relayBaseUrl.trim() : undefined,
        relayProxyUrl: submittedForm.tunnel === "worker-relay" ? submittedForm.relayProxyUrl.trim() : undefined,
        relayConnectorId:
          submittedForm.tunnel === "worker-relay" ? submittedForm.relayConnectorId.trim() || undefined : undefined,
        relayAuthMode: submittedForm.tunnel === "worker-relay" ? submittedForm.relayAuthMode : undefined,
        relayAdminToken:
          submittedForm.tunnel === "worker-relay" ? submittedForm.relayAdminToken.trim() || undefined : undefined,
        approveRelayBaseUrl: submittedForm.tunnel === "worker-relay" ? submittedForm.relayUrlApproved : undefined,
        sessionMode: submittedForm.sessionMode,
        toolProfile: submittedForm.toolProfile,
        toolResultMode: submittedForm.toolResultMode,
        maxReadBytes: parsedMaxRead,
        maxBatchReadBytes: parsedMaxBatchRead,
        maxOutputBytes: parsedMaxOutput,
        allowedOrigins: origins,
        restartIfRunning
      });

      if (visitGen !== visitGenRef.current) {
        await refreshProjects();
        return;
      }

      inspectSeqRef.current += 1;
      const startRevealGen = revealGenRef.current;
      const cfg = result.status.configSummary;
      const appliedForm: ConfigFormValues = {
        ...submittedForm,
        ...(cfg ? presetSettingsToForm(cfg) : {}),
        port: String(cfg?.port ?? parsedPort),
        relayProxyUrl: cfg?.relayProxyUrl ?? (submittedForm.tunnel === "worker-relay" ? submittedForm.relayProxyUrl.trim() : ""),
        allowedOriginsText: (cfg?.allowedOrigins ?? origins).join(", "),
        relayAdminToken: ""
      };
      setStatus(result.status);
      setSnippets(result.snippets);
      setRevealSecrets(true);
      setFormValues(appliedForm);
      setFormBaseline(appliedForm);
      pushNotice(
        "success",
        `${appliedForm.name || targetProject.name} 已启动（PID ${result.status.runtimePid ?? "-"}，端口 :${appliedForm.port}），可按「快速接入」步骤连接客户端。`
      );
      await refreshProjects();
      if (visitGen !== visitGenRef.current) return;
      await loadProjectContext(targetProject, startRevealGen === revealGenRef.current, false);
    } catch (error) {
      if (error instanceof StudioApiError && error.status === 401) {
        onSignedOut();
        return;
      }
      if (visitGen === visitGenRef.current) {
        pushNotice("destructive", error instanceof Error ? error.message : "启动失败");
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleStop() {
    if (!selectedProject || loadedProjectId !== selectedProject.id) return;
    const targetProject = selectedProject;
    const visitGen = visitGenRef.current;
    setBusyAction("stop");
    setBanner(null);
    clearPlaintextCredentials();
    try {
      const result = await stopBridgeApi(targetProject.projectRoot);
      if (visitGen !== visitGenRef.current) {
        await refreshProjects();
        return;
      }
      const maskedStatus = { ...result.status, token: undefined };
      setStatus(maskedStatus);
      setSnippets(maskSnippetsSynchronously(result.snippets));
      if (result.status.running || result.status.tunnelRunning) {
        pushNotice(
          "warning",
          `已向「${targetProject.name}」发送停止信号，但服务或隧道进程仍未退出，请刷新状态或在终端检查。`
        );
      } else {
        pushNotice("info", `${targetProject.name} 的 MCP RepoBridge 服务已停止。`);
      }
      await refreshProjects();
      if (visitGen !== visitGenRef.current) return;
      await loadProjectContext(targetProject, false, false);
    } catch (error) {
      if (visitGen === visitGenRef.current) {
        pushNotice("destructive", error instanceof Error ? error.message : "停止失败");
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRotate() {
    if (!selectedProject || loadedProjectId !== selectedProject.id || !formValues) return;
    const targetProject = selectedProject;
    const visitGen = visitGenRef.current;
    setBusyAction("rotate");
    setBanner(null);
    try {
      const result = await rotateBridgeApi(targetProject.projectRoot, {
        relayBaseUrl: formValues.relayBaseUrl.trim() || undefined,
        relayProxyUrl: formValues.relayProxyUrl.trim() || undefined,
        relayAdminToken: formValues.relayAdminToken.trim() || undefined,
        approveRelayBaseUrl: formValues.relayUrlApproved
      });
      if (visitGen !== visitGenRef.current) {
        await refreshProjects();
        return;
      }
      inspectSeqRef.current += 1;
      const rotateRevealGen = revealGenRef.current;
      setStatus(result.status);
      setSnippets(result.snippets);
      setRevealSecrets(true);
      handleFormPatch({ relayAdminToken: "" });
      pushNotice("success", "Bearer Token 已安全轮换并重启（原有命令策略完整保留），请在客户端更新配置。");
      await refreshProjects();
      if (visitGen !== visitGenRef.current) return;
      await loadProjectContext(targetProject, rotateRevealGen === revealGenRef.current, false);
    } catch (error) {
      if (visitGen === visitGenRef.current) {
        pushNotice("destructive", error instanceof Error ? error.message : "轮换密钥失败");
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleExportConfig(target: "superassistant-http" | "superassistant-stdio") {
    if (!selectedProject || loadedProjectId !== selectedProject.id) return;
    const targetProject = selectedProject;
    const visitGen = visitGenRef.current;
    setBusyAction("export");
    setBanner(null);
    try {
      const res = await exportSuperAssistantConfig(targetProject.projectRoot, target);
      if (visitGen !== visitGenRef.current) return;
      setExportedInfo(res);
      pushNotice("success", `已写入 ${res.filePath}（权限 0600），复制下方命令在终端运行即可。`);
    } catch (error) {
      if (visitGen === visitGenRef.current) {
        pushNotice("destructive", error instanceof Error ? error.message : "导出配置失败");
      }
    } finally {
      setBusyAction(null);
    }
  }

  function handleRemoveProject(project: StudioProject) {
    setProjectToRemove(project);
  }

  async function confirmRemoveProject() {
    if (!projectToRemove || removingProject) return;
    const target = projectToRemove;
    setRemovingProject(true);
    try {
      await removeProjectApi(target.id, true);
      setProjectToRemove(null);
      pushNotice("info", `已从工作台移除项目「${target.name}」。`);
      await refreshProjects();
    } catch (error) {
      pushNotice("destructive", error instanceof Error ? error.message : "移除项目失败");
    } finally {
      setRemovingProject(false);
    }
  }

  async function handleSignOut() {
    await logoutStudio().catch(() => undefined);
    onSignedOut();
  }

  function focusTab(next: WorkspaceTab) {
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const order = WORKSPACE_TABS.map((tab) => tab.id);
    const currentIndex = order.indexOf(activeTab);
    if (event.key === "ArrowRight") {
      event.preventDefault();
      focusTab(order[(currentIndex + 1) % order.length]);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusTab(order[(currentIndex - 1 + order.length) % order.length]);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusTab(order[0]);
    } else if (event.key === "End") {
      event.preventDefault();
      focusTab(order[order.length - 1]);
    }
  }

  const isRunning = Boolean(isProjectReady && status?.running);
  const isLegacyBridge = Boolean(isProjectReady && status?.legacyBridge);

  return (
    <div className="studio-app-shell relative min-h-dvh bg-background text-foreground lg:grid lg:h-dvh lg:min-h-0 lg:grid-cols-[256px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden">
      <ProjectSidebar
        projects={projects}
        pendingCounts={approvalNotifications.pendingCounts ?? (selectedProjectId ? { [selectedProjectId]: pendingApprovals.length } : {})}
        selectedId={selectedProjectId}
        studioPort={session.studioPort}
        version={session.version}
        resolvedTheme={resolvedTheme}
        onSelect={(id) => {
          setSelectedProjectId(id);
          if (approvalNotifications.pendingCounts?.[id]) setActiveTab("approvals");
        }}
        onOpenAddWizard={() => setAddWizardOpen(true)}
        onOpenMultiExport={() => setMultiExportOpen(true)}
        onRemoveProject={(project) => void handleRemoveProject(project)}
        onToggleTheme={toggleTheme}
        onSignOut={() => void handleSignOut()}
      />

      <main className="relative flex min-w-0 flex-col lg:min-h-0 lg:overflow-hidden">
        {loadingProjects ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-10 text-sm text-muted-foreground">
            <RefreshCw className="size-4 animate-spin" aria-hidden="true" />
            正在加载项目工作台...
          </div>
        ) : !selectedProject ? (
          <div className="flex flex-1 items-center justify-center p-8">
            {projectsLoadError ? (
              <div className="w-full max-w-md space-y-3 text-center">
                <Alert variant="destructive" role="alert">
                  {projectsLoadError}
                </Alert>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setLoadingProjects(true);
                    void refreshProjects();
                  }}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  重新加载项目列表
                </Button>
              </div>
            ) : (
              <div className="max-w-sm space-y-4 text-center">
                <div className="mx-auto flex size-11 items-center justify-center rounded-[10px] border border-border bg-card">
                  <FolderPlus className="size-5 text-foreground" aria-hidden="true" />
                </div>
                <div className="space-y-1.5">
                  <h1 className="text-[15px] font-semibold tracking-tight">欢迎使用 MCP RepoBridge Studio</h1>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    添加你的第一个本地代码仓库，4 步即可安全桥接到 Gemini 网页或 ChatGPT，支持多项目并行与实时审计。
                  </p>
                </div>
                <Button onClick={() => setAddWizardOpen(true)}>
                  <FolderPlus className="size-4" aria-hidden="true" />
                  添加第一个项目
                </Button>
              </div>
            )}
          </div>
        ) : !isProjectReady || !formValues ? (
          <>
            <header className="shrink-0 border-b border-border">
              <div className="flex h-12 items-center gap-3 px-5">
                <h1 className="min-w-0 max-w-[50%] truncate text-[15px] font-semibold tracking-tight">
                  {selectedProject.name}
                </h1>
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground" role="status">
                  <RefreshCw className="size-3 animate-spin" aria-hidden="true" />
                  正在读取项目状态...
                </span>
                <span
                  className="hidden min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground sm:block"
                  title={selectedProject.projectRoot}
                >
                  {selectedProject.projectRoot}
                </span>
              </div>
            </header>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 py-16 text-xs text-muted-foreground">
              {banner ? (
                <div className="w-full max-w-lg space-y-3 text-center">
                  <Alert variant={banner.variant} role={banner.variant === "destructive" ? "alert" : "status"}>
                    {banner.text}
                  </Alert>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setBanner(null);
                      void loadProjectContext(selectedProject, false, true);
                    }}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    重新加载项目状态
                  </Button>
                </div>
              ) : (
                <>
                  <RefreshCw className="size-5 animate-spin" aria-hidden="true" />
                  <span>正在检测项目环境、运行状态与审计记录...</span>
                </>
              )}
            </div>
          </>
        ) : (
          <>
            {/* Selected Project Top Bar */}
            <header className="shrink-0 border-b border-border bg-background">
              <div className="flex h-12 items-center gap-3 px-5">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <h1 className="min-w-0 max-w-[50%] truncate text-[15px] font-semibold tracking-tight">
                    {selectedProject.name}
                  </h1>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-xs">
                    <StatusDot
                      tone={isRunning ? "success" : "neutral"}
                      className={isRunning ? "ring-[3px] ring-status-success/20" : undefined}
                    />
                    <span className={isRunning ? "text-foreground" : "text-muted-foreground"}>
                      {isLegacyBridge ? (isRunning ? "旧版服务运行中" : "旧版 Relay 运行中") : isRunning ? "运行中" : "已停止"}
                    </span>
                    <span className="font-mono tabular-nums text-muted-foreground">
                      :{isRunning ? (status?.configSummary?.port ?? selectedProject.port) : selectedProject.port}
                    </span>
                  </span>
                  <span className="hidden shrink-0 text-xs text-muted-foreground md:inline">
                    {presetShortLabel(selectedProject.clientPreset)}
                    <span className="mx-1.5 text-border" aria-hidden="true">
                      /
                    </span>
                    {safetyShortLabel(selectedProject.safetyMode)}
                  </span>
                  <span
                    className="hidden min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/80 xl:block"
                    title={selectedProject.projectRoot}
                  >
                    {selectedProject.projectRoot}
                  </span>
                </div>

                {/* Primary Lifecycle Actions */}
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="刷新项目状态"
                    title="刷新状态"
                    disabled={inspecting}
                    onClick={() => {
                      void refreshProjects();
                      void loadProjectContext(selectedProject, revealSecrets, false);
                    }}
                  >
                    <RefreshCw className={cn("size-3.5", inspecting && "animate-spin")} aria-hidden="true" />
                  </Button>

                  {isRunning || isLegacyBridge ? (
                    <>
                      {!isLegacyBridge && (
                        <Button
                          variant="outline"
                          size="sm"
                          title="轮换 Bearer Token 并重启"
                          disabled={busyAction !== null}
                          onClick={() => void handleRotate()}
                        >
                          <KeyRound className="size-3.5" aria-hidden="true" />
                          <span className="sr-only sm:not-sr-only">
                            {busyAction === "rotate" ? "轮换中..." : "轮换密钥"}
                          </span>
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        title="停止 MCP 服务"
                        disabled={busyAction !== null}
                        onClick={() => void handleStop()}
                      >
                        <Square className="size-3.5" aria-hidden="true" />
                        <span className="sr-only sm:not-sr-only">
                          {busyAction === "stop" ? "停止中..." : "停止服务"}
                        </span>
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" disabled={busyAction !== null} onClick={() => void executeStart(false)}>
                      <Play className="size-3.5" aria-hidden="true" />
                      {busyAction === "start" ? "启动中..." : "启动服务"}
                    </Button>
                  )}
                </div>
              </div>

              {/* Accessible 3-Tab Strip */}
              <div
                role="tablist"
                aria-label="项目工作区视图"
                onKeyDown={handleTabKeyDown}
                className="studio-tablist flex h-9 items-stretch gap-0.5 px-3"
              >
                {WORKSPACE_TABS.map((tab) => {
                  const selected = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      ref={(el) => {
                        tabRefs.current[tab.id] = el;
                      }}
                      id={`tab-${tab.id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={`panel-${tab.id}`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setActiveTab(tab.id)}
                      className={cn(
                        "studio-tab inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {tab.icon}
                      <span>{tab.label}</span>
                      {tab.id === "approvals" && pendingApprovals.length > 0 && (
                        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-status-danger px-1 font-mono text-[10px] font-semibold tabular-nums text-white">
                          {pendingApprovals.length}
                          <span className="sr-only">项等待审批</span>
                        </span>
                      )}
                      {tab.id === "audit" && (
                        <>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{auditTotal}</span>
                          {hasUnseenDenied && (
                            <>
                              <StatusDot tone="danger" />
                              <span className="sr-only">（有新的策略拦截记录）</span>
                            </>
                          )}
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            </header>

            {isLegacyBridge && (
              <Alert variant="warning" role="status" className="shrink-0 rounded-none border-x-0 border-t-0 px-5 py-2">
                检测到升级前启动的服务。请先点击「停止服务」，再用当前配置启动。
                {formValues.tunnel === "worker-relay" && "保留原 Connector ID，并提供 Relay 管理员 Token，即可验证并复用原配对。"}
              </Alert>
            )}

            {pendingApprovals.length > 0 && activeTab !== "approvals" && (
              <Alert variant="warning" role="status" className="flex shrink-0 items-center gap-3 rounded-none border-x-0 border-t-0 px-5 py-2">
                <BellRing className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {providerLabel(pendingApprovals[0].providerId)} 正在等待你的审批：
                  {kindMeta(pendingApprovals[0].permission!.kind).label} · {pendingApprovals[0].permission!.title}
                  {pendingApprovals.length > 1 && "（共 " + pendingApprovals.length + " 项）"}
                </span>
                <Button size="xs" onClick={() => focusTab("approvals")}>去审批</Button>
              </Alert>
            )}

            {banner && (
              <Alert
                variant={banner.variant}
                role={banner.variant === "destructive" ? "alert" : "status"}
                className="flex shrink-0 items-start gap-3 rounded-none border-x-0 border-t-0 px-5 py-2"
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{banner.text}</span>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => setBanner(null)}
                  className="-my-0.5 shrink-0 cursor-pointer rounded p-0.5 opacity-70 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </Alert>
            )}

            {/* Active Tab Body */}
            {WORKSPACE_TABS.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <div
                  key={selected ? `${tab.id}-active` : tab.id}
                  id={`panel-${tab.id}`}
                  role="tabpanel"
                  aria-labelledby={`tab-${tab.id}`}
                  hidden={!selected}
                  className={
                    !selected
                      ? undefined
                      : tab.id === "audit" || tab.id === "config"
                        ? "relative lg:flex lg:min-h-0 lg:flex-1 lg:flex-col lg:overflow-hidden"
                        : "scroll-area lg:min-h-0 lg:flex-1 lg:overflow-y-auto [scrollbar-gutter:stable]"
                  }
                >
                  {selected && (
                  <PanelErrorBoundary resetKey={selectedProject.id + ":" + tab.id}>
                  {tab.id === "connect" && !isLegacyBridge && (
                    <div className="px-5 py-6 lg:px-8 lg:py-8">
                      <ConnectTab
                        project={selectedProject}
                        status={status}
                        snippets={snippets}
                        revealSecrets={revealSecrets}
                        busyAction={busyAction}
                        exportedInfo={exportedInfo}
                        relayBaseUrl={formValues.relayBaseUrl}
                        relayProxyUrl={formValues.relayProxyUrl}
                        relayConnectorId={formValues.relayConnectorId}
                        relayUrlApproved={formValues.relayUrlApproved}
                        onStart={() => void executeStart(isRunning)}
                        onToggleSecrets={() => void handleToggleSecrets()}
                        onExportConfig={(target) => void handleExportConfig(target)}
                        onGoConfig={() => focusTab("config")}
                      />
                    </div>
                  )}

                  {selected && tab.id === "approvals" && (
                    <ApprovalCenter
                      handoff={handoff}
                      configured={handoffConfigured}
                      running={isRunning}
                      notifications={approvalNotifications}
                      onGoConfig={() => focusTab("config")}
                    />
                  )}

                  {selected && tab.id === "config" && (
                    <ConfigTab
                      project={selectedProject}
                      values={formValues}
                      inspection={inspection}
                      status={status}
                      inspecting={inspecting}
                      busyAction={busyAction}
                      dirty={isFormDirty}
                      nativePickerSupported={nativePickerSupported}
                      onChange={handleFormPatch}
                      onPresetChange={handlePresetChange}
                      onInspect={() => void loadProjectContext(selectedProject, revealSecrets, false)}
                      onApplyAndStart={(event) => {
                        event.preventDefault();
                        void executeStart(isRunning);
                      }}
                      onOpenApprovals={() => focusTab("approvals")}
                      onRemoveProject={() => handleRemoveProject(selectedProject)}
                    />
                  )}

                  {selected && tab.id === "audit" && (
                    auditDisabled ? (
                      <div className="p-5">
                        <Alert variant="info">极致只读模式已关闭审计记录。</Alert>
                      </div>
                    ) : (
                      <AuditTab
                        entries={auditEntries}
                        stats={auditStats}
                        loading={loadingAudit}
                        livePolling={liveAuditPolling}
                        onTogglePolling={() => setLiveAuditPolling((prev) => !prev)}
                        onRefresh={() => void refreshAuditOnly(false)}
                      />
                    )
                  )}
                  </PanelErrorBoundary>
                  )}
                </div>
              );
            })}
          </>
        )}
      </main>

      <NoticeToasts toasts={toasts} onDismiss={dismissToast} />

      {/* Modals */}
      <AddProjectWizardModal
        open={addWizardOpen}
        suggestedPort={suggestedNextPort}
        nativePickerSupported={nativePickerSupported}
        platform={session.platform}
        trustedRelayBaseUrl={session.trustedRelayBaseUrl}
        onClose={() => setAddWizardOpen(false)}
        onCreated={(created, autoStarted) => {
          void refreshProjects({ selectId: created.id });
          setActiveTab("connect");
          pushNotice(
            "success",
            autoStarted
              ? `项目「${created.name}」已添加并启动（:${created.port}），直接按下方步骤接入客户端。`
              : `项目「${created.name}」已添加到工作台（:${created.port}），点击「启动服务」即可开始使用。`
          );
        }}
      />

      <MultiExportModal
        open={multiExportOpen}
        projects={projects}
        onClose={() => setMultiExportOpen(false)}
      />

      <ModalDialog
        open={projectToRemove !== null}
        onClose={() => {
          if (!removingProject) setProjectToRemove(null);
        }}
        preventDismiss={removingProject}
        maxWidthClass="max-w-md"
        title={projectToRemove ? `移除项目「${projectToRemove.name}」` : "移除项目"}
        description="仅停止该项目的本地桥接服务并从工作台列表中移除，绝不会删除你硬盘里的任何项目代码。"
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={removingProject}
              onClick={() => setProjectToRemove(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={removingProject}
              onClick={() => void confirmRemoveProject()}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              {removingProject ? "正在移除..." : "确认移除"}
            </Button>
          </>
        }
      >
        {projectToRemove && (
          <div className="space-y-3 text-xs">
            <div className="space-y-2 rounded-md border border-border bg-secondary/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">当前状态</span>
                <Badge variant={projectToRemove.status.running ? "warning" : "outline"}>
                  {projectToRemove.status.running ? "运行中 · 将自动停止服务" : "已停止"}
                </Badge>
              </div>
              <div className="space-y-1">
                <div className="text-muted-foreground">本地目录（不会被删除）</div>
                <div className="break-all rounded bg-background px-2 py-1 font-mono text-[11px] text-foreground">
                  {projectToRemove.projectRoot}
                </div>
              </div>
            </div>
            {projectToRemove.tunnel === "worker-relay" && projectToRemove.relayConnectorId && (
              <p className="leading-relaxed text-muted-foreground">
                提示：此项目已绑定 Worker Relay 连接器（<code className="font-mono">{projectToRemove.relayConnectorId}</code>）。从本机移除会立即断开本机转发；如需彻底清理云端记录，可按需在 Relay 撤销该连接器。
              </p>
            )}
          </div>
        )}
      </ModalDialog>
    </div>
  );
}

function NoticeToasts({ toasts, onDismiss }: { toasts: ToastNotice[]; onDismiss: (id: number) => void }) {
  return (
    <div
      aria-live="polite"
      aria-relevant="additions"
      className="pointer-events-none fixed inset-x-4 top-14 z-50 flex flex-col items-end gap-2 sm:left-auto sm:right-5 sm:w-[22rem]"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="studio-toast pointer-events-auto flex w-full items-start gap-2.5 rounded-[10px] border border-border bg-surface-elevated px-3.5 py-2.5 text-xs shadow-lg"
        >
          <StatusDot tone={toast.variant === "success" ? "success" : "neutral"} className="mt-1.5" />
          <p className="min-w-0 flex-1 leading-relaxed text-foreground [overflow-wrap:anywhere]">{toast.text}</p>
          <button
            type="button"
            aria-label="关闭通知"
            onClick={() => onDismiss(toast.id)}
            className="-mr-1 shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
