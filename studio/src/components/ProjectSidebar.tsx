import * as React from "react";
import {
  FolderPlus,
  Layers,
  Lock,
  LogOut,
  Moon,
  Plus,
  Shield,
  Sun,
  Trash2
} from "lucide-react";
import type { StudioProject } from "@/lib/api";
import { presetShortLabel } from "@/lib/presets";
import type { ResolvedTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { Button, StatusDot } from "./ui";

export function ProjectSidebar({
  projects,
  pendingCounts,
  selectedId,
  studioPort,
  version,
  resolvedTheme,
  onSelect,
  onOpenAddWizard,
  onOpenMultiExport,
  onRemoveProject,
  onToggleTheme,
  onSignOut
}: {
  projects: StudioProject[];
  pendingCounts: Record<string, number>;
  selectedId: string | null;
  studioPort: number;
  version: string;
  resolvedTheme: ResolvedTheme;
  onSelect: (id: string) => void;
  onOpenAddWizard: () => void;
  onOpenMultiExport: () => void;
  onRemoveProject: (project: StudioProject) => void;
  onToggleTheme: () => void;
  onSignOut: () => void;
}) {
  const runningCount = projects.filter((item) => item.status.running).length;
  const pendingCount = projects.reduce((sum, p) => sum + (p.status.running ? pendingCounts[p.id] ?? 0 : 0), 0);
  const themeToggleLabel = resolvedTheme === "dark" ? "切换为浅色主题" : "切换为深色主题";

  return (
    <aside
      aria-label="项目工作台导航"
      className="flex w-full min-w-0 flex-col border-b border-border bg-sidebar lg:h-full lg:min-h-0 lg:border-b-0 lg:border-r"
    >
      {/* Brand Header */}
      <div className="flex h-12 shrink-0 items-center gap-2.5 px-4">
        <div className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
          <Shield className="size-3.5" aria-hidden="true" />
        </div>
        <span className="min-w-0 truncate text-[13px] font-semibold tracking-tight">MCP RepoBridge</span>
        <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">v{version}</span>
      </div>

      {/* Project List */}
      <div className="flex h-8 shrink-0 items-center justify-between pl-4 pr-2">
        <h2 className="text-[11px] font-medium text-muted-foreground">
          我的项目 <span className="font-mono tabular-nums">{projects.length}</span>
          {pendingCount > 0 && <span className="ml-2 text-status-danger">{pendingCount} 项待审批</span>}
        </h2>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="添加映射项目"
          title="添加映射项目"
          onClick={onOpenAddWizard}
          className="size-6 text-muted-foreground hover:text-foreground"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      <nav
        aria-label="已配置的本地项目"
        className="scroll-area min-h-0 flex-1 overflow-y-auto px-2 pb-2 max-lg:max-h-60"
      >
        {projects.length === 0 ? (
          <div className="space-y-3 rounded-md border border-dashed border-border px-3 py-5 text-center">
            <p className="text-xs leading-relaxed text-muted-foreground">还没有添加本地项目</p>
            <Button variant="outline" size="sm" onClick={onOpenAddWizard}>
              <FolderPlus className="size-3.5" aria-hidden="true" />
              添加映射项目
            </Button>
          </div>
        ) : (
          <ul className="space-y-px">
            {projects.map((project) => {
              const active = project.id === selectedId;
              const running = Boolean(project.status.running);
              return (
                <li key={project.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => onSelect(project.id)}
                    aria-current={active ? "page" : undefined}
                    title={project.projectRoot}
                    className={cn(
                      "flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active ? "bg-selected" : "hover:bg-hover"
                    )}
                  >
                    <span className="flex items-center gap-2">
                      <StatusDot
                        tone={running ? "success" : "neutral"}
                        className={running ? "ring-[3px] ring-status-success/20" : undefined}
                      />
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-[13px] text-foreground",
                          active ? "font-semibold" : "font-medium"
                        )}
                      >
                        {project.name}
                      </span>
                      {running && pendingCounts[project.id] > 0 && (
                        <span className="rounded-full bg-status-danger px-1.5 text-[10px] font-semibold text-white">
                          {pendingCounts[project.id]}<span className="sr-only"> 项待审批</span>
                        </span>
                      )}
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        :{project.port}
                      </span>
                    </span>
                    <span className="flex items-center gap-2 pl-3.5 pr-6 text-[11px] text-muted-foreground">
                      <span className="min-w-0 flex-1 truncate">{presetShortLabel(project.clientPreset)}</span>
                      {project.auditSummary.denied > 0 && (
                        <span
                          className="shrink-0 tabular-nums text-status-danger"
                          title={"安全审计中有 " + project.auditSummary.denied + " 次工具调用被安全策略拦截，与服务是否运行无关"}
                        >
                          拦截 {project.auditSummary.denied}
                        </span>
                      )}
                    </span>
                    <span className="sr-only">{running ? "，运行中" : "，已停止"}</span>
                  </button>

                  <button
                    type="button"
                    aria-label={`从工作台移除 ${project.name}`}
                    title="从工作台移除（不删除项目文件）"
                    onClick={(event) => {
                      event.stopPropagation();
                      onRemoveProject(project);
                    }}
                    className={cn(
                      "absolute bottom-1 right-1.5 cursor-pointer rounded p-0.5 text-muted-foreground transition-opacity hover:bg-hover hover:text-destructive focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:opacity-100",
                      active ? "opacity-55 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
                    )}
                  >
                    <Trash2 className="size-3" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </nav>

      {/* Bottom Multi-Project Export & Controls */}
      <div className="shrink-0 space-y-1 border-t border-border p-2">
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-between px-2 text-muted-foreground hover:text-foreground"
          onClick={onOpenMultiExport}
        >
          <span className="inline-flex items-center gap-2">
            <Layers className="size-3.5" aria-hidden="true" />
            多项目联合导出
          </span>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
            <StatusDot tone={runningCount > 0 ? "success" : "neutral"} />
            {runningCount} 运行中
          </span>
        </Button>

        <div className="flex items-center gap-0.5 pl-2">
          <span
            className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11px] text-muted-foreground"
            title="Studio 仅监听本机回环地址"
          >
            <Lock className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">127.0.0.1:{studioPort}</span>
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
            onClick={onToggleTheme}
            aria-label={themeToggleLabel}
            title={themeToggleLabel}
          >
            {resolvedTheme === "dark" ? (
              <Sun className="size-3.5" aria-hidden="true" />
            ) : (
              <Moon className="size-3.5" aria-hidden="true" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
            onClick={onSignOut}
            aria-label="锁定控制面板"
            title="锁定控制面板"
          >
            <LogOut className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </aside>
  );
}
