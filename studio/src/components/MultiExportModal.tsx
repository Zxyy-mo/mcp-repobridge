import * as React from "react";
import { Eye, EyeOff, FileOutput, Layers } from "lucide-react";
import { exportMultiProjectConfig, type StudioProject } from "@/lib/api";
import { maskJsonAuthHeadersSynchronously } from "@/lib/presets";
import { Alert, Badge, Button, CodeBlock, ModalDialog } from "./ui";

type ExportedMultiResult = {
  filePath: string;
  proxyCommand: string;
  serverNames: string[];
  exportedProjectIds: string[];
  maskedConfigPreview: string;
};

export function MultiExportModal({
  open,
  projects,
  onClose
}: {
  open: boolean;
  projects: StudioProject[];
  onClose: () => void;
}) {
  const runningProjects = React.useMemo(
    () =>
      projects.filter(
        (item) =>
          item.status.running &&
          !item.status.legacyBridge &&
          item.status.configSummary?.authMode !== "relay-jwt" &&
          item.status.relayAuthMode !== "oauth"
      ),
    [projects]
  );
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [revealSecrets, setRevealSecrets] = React.useState(false);
  const [plaintextPreview, setPlaintextPreview] = React.useState<string | null>(null);
  const [exporting, setExporting] = React.useState(false);
  const [revealing, setRevealing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<ExportedMultiResult | null>(null);

  const exportSeqRef = React.useRef(0);
  const revealSeqRef = React.useRef(0);

  React.useEffect(() => {
    exportSeqRef.current += 1;
    revealSeqRef.current += 1;
    setExporting(false);
    setRevealing(false);
    setPlaintextPreview(null);
    setRevealSecrets(false);
    setResult(null);
    setError(null);
    if (open) {
      setSelectedIds(runningProjects.map((item) => item.id));
    }
  }, [open, runningProjects]);

  function toggleProject(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  async function handleExport() {
    if (selectedIds.length === 0) {
      setError("请至少勾选一个正在运行的项目。");
      return;
    }
    const seq = ++exportSeqRef.current;
    revealSeqRef.current += 1;
    const targetIds = [...selectedIds];
    setExporting(true);
    setRevealing(false);
    setRevealSecrets(false);
    setPlaintextPreview(null);
    setError(null);
    try {
      const res = await exportMultiProjectConfig({
        projectIds: targetIds,
        includeSecrets: false,
        previewOnly: false
      });
      if (seq !== exportSeqRef.current) return;
      setResult({
        filePath: res.filePath,
        proxyCommand: res.proxyCommand,
        serverNames: res.serverNames,
        exportedProjectIds: targetIds,
        maskedConfigPreview: maskJsonAuthHeadersSynchronously(res.configPreview)
      });
    } catch (err) {
      if (seq !== exportSeqRef.current) return;
      setPlaintextPreview(null);
      setRevealSecrets(false);
      setError(err instanceof Error ? err.message : "多项目导出失败");
    } finally {
      if (seq === exportSeqRef.current) {
        setExporting(false);
      }
    }
  }

  async function handleTogglePreviewSecrets() {
    if (!result) return;
    if (revealSecrets) {
      revealSeqRef.current += 1;
      setRevealing(false);
      setRevealSecrets(false);
      setPlaintextPreview(null);
      return;
    }
    const seq = ++revealSeqRef.current;
    setRevealing(true);
    setError(null);
    try {
      const res = await exportMultiProjectConfig({
        projectIds: result.exportedProjectIds,
        includeSecrets: true,
        previewOnly: true
      });
      if (seq !== revealSeqRef.current) return;
      setPlaintextPreview(res.configPreview);
      setRevealSecrets(true);
    } catch (err) {
      if (seq !== revealSeqRef.current) return;
      setPlaintextPreview(null);
      setRevealSecrets(false);
      setError(err instanceof Error ? err.message : "加载明文预览失败");
    } finally {
      if (seq === revealSeqRef.current) {
        setRevealing(false);
      }
    }
  }

  const displayedPreview = result
    ? revealSecrets && plaintextPreview !== null
      ? plaintextPreview
      : result.maskedConfigPreview
    : "";

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="多项目联合导出（MCP-SuperAssistant）"
      description="把多个正在运行的本地项目合并写入同一份配置文件，一个本地 proxy 即可在 Gemini 网页同时跨项目读代码。"
      footer={
        <>
          <span className="text-[11px] text-muted-foreground">
            配置文件以 <code className="font-mono">0600</code> 权限写入 <code className="font-mono">~/.mcp-repobridge/</code>
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              关闭
            </Button>
            <Button
              size="sm"
              disabled={runningProjects.length === 0 || selectedIds.length === 0 || exporting}
              onClick={() => void handleExport()}
            >
              <FileOutput className="size-3.5" aria-hidden="true" />
              {exporting ? "生成中..." : `合并写入（${selectedIds.length} 个项目）`}
            </Button>
          </div>
        </>
      }
    >
      <div className="space-y-4">
        {error && (
          <Alert variant="destructive" role="alert">
            {error}
          </Alert>
        )}

        {runningProjects.length === 0 ? (
          <Alert variant="warning">
            目前还没有正在运行的项目。请先在工作台中启动至少 1 个（或多个）项目的 MCP RepoBridge，再回来联合导出。
          </Alert>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">选择要合并的项目（仅列运行中）</span>
              <span className="text-[11px] text-muted-foreground">
                每个项目会以独立服务器名注册，工具自动按项目名隔离前缀
              </span>
            </div>
            <div className="space-y-1.5">
              {runningProjects.map((project) => {
                const checked = selectedIds.includes(project.id);
                return (
                  <label
                    key={project.id}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-xs transition-colors hover:bg-hover has-[:checked]:bg-selected has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <input
                        id={`multi-export-project-${project.id}`}
                        name="multiExportProject"
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProject(project.id)}
                        className="size-3.5 rounded"
                      />
                      <span className="font-semibold text-foreground truncate">{project.name}</span>
                      <span className="font-mono text-[11px] text-muted-foreground truncate">
                        {project.projectRoot}
                      </span>
                    </span>
                    <Badge variant="success" className="font-mono shrink-0">
                      :{project.port}
                    </Badge>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {result && (
          <div className="space-y-3 pt-1">
            <Alert variant="success">
              <div className="flex items-start gap-2">
                <Layers className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  已写入 <code className="font-mono">{result.filePath}</code>，包含{" "}
                  <strong>{result.serverNames.join("、")}</strong> 共 {result.serverNames.length} 个项目。
                </span>
              </div>
            </Alert>

            <div className="flex items-center justify-end">
              <Button
                variant="ghost"
                size="sm"
                aria-pressed={revealSecrets}
                disabled={revealing}
                onClick={() => void handleTogglePreviewSecrets()}
              >
                {revealSecrets ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
                {revealing ? "加载中..." : revealSecrets ? "隐藏明文" : "预览明文"}
              </Button>
            </div>

            <CodeBlock
              title="启动联合本地代理（然后扩展连接 http://localhost:3006/mcp）"
              code={result.proxyCommand}
            />
            <CodeBlock
              title="已写入的 mcp-superassistant.multi.json 预览"
              code={displayedPreview}
            />
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
