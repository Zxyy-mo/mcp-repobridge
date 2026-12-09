import * as React from "react";
import {
  BellOff,
  BellRing,
  CircleStop,
  Clock,
  FilePenLine,
  FileText,
  FolderInput,
  Globe,
  Inbox,
  Search,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { HandoffPermission, HandoffTask } from "@/lib/api";
import { PROVIDER_LABEL, type ApprovalNotifications, type HandoffController } from "@/lib/handoff";
import { cn } from "@/lib/utils";
import { Alert, Badge, Button, StatusDot, type BadgeVariant } from "./ui";

type KindMeta = { label: string; variant: BadgeVariant; Icon: LucideIcon };

const KIND_META: Record<string, KindMeta> = {
  execute: { label: "执行命令", variant: "destructive", Icon: Terminal },
  fetch: { label: "访问网络", variant: "destructive", Icon: Globe },
  delete: { label: "删除文件", variant: "destructive", Icon: Trash2 },
  edit: { label: "修改文件", variant: "warning", Icon: FilePenLine },
  move: { label: "移动文件", variant: "warning", Icon: FolderInput },
  read: { label: "读取文件", variant: "success", Icon: FileText },
  search: { label: "搜索", variant: "success", Icon: Search }
};
const OTHER_KIND: KindMeta = { label: "其他操作", variant: "secondary", Icon: ShieldAlert };
const COMMAND_KEYS = new Set(["CommandLine", "commandLine", "command", "Command", "cmd"]);
const SUMMARY_KEYS = new Set(["toolSummary", "description", "Description"]);

const STATUS_META: Record<HandoffTask["status"] | "canceling", { label: string; variant: BadgeVariant }> = {
  queued: { label: "排队中", variant: "secondary" },
  running: { label: "运行中", variant: "info" },
  canceling: { label: "取消中", variant: "warning" },
  succeeded: { label: "已完成", variant: "success" },
  failed: { label: "失败", variant: "destructive" },
  canceled: { label: "已取消", variant: "outline" }
};

export function kindMeta(kind?: string): KindMeta {
  return kind && Object.hasOwn(KIND_META, kind) ? KIND_META[kind] : OTHER_KIND;
}

export function providerLabel(providerId: string): string {
  return PROVIDER_LABEL[providerId] ?? providerId;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function ago(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const ms = now - Date.parse(iso);
  if (ms < 60_000) return "刚刚";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} 小时前`;
  return new Date(iso).toLocaleString();
}

function useNow(): number {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function CancelTaskButton({ disabled, onConfirm }: { disabled: boolean; onConfirm: () => void }) {
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      size="xs"
      variant={armed ? "destructive" : "ghost"}
      disabled={disabled}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onConfirm();
      }}
    >
      <CircleStop className="size-3" aria-hidden="true" />
      {armed ? "再点一次确认取消" : "取消任务"}
    </Button>
  );
}

function DiffView({ diff }: { diff: NonNullable<HandoffPermission["diffs"]>[number] }) {
  // An empty side has no lines, so an append shows only additions.
  const toLines = (text?: string) => (text ? text.replace(/\n$/, "").split("\n") : []);
  const before = toLines(diff.oldText);
  const after = toLines(diff.newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) end++;
  const lines = [
    ...(start > 0 ? [{ mark: " ", text: before[start - 1] }] : []),
    ...before.slice(start, before.length - end).map((text) => ({ mark: "-", text })),
    ...after.slice(start, after.length - end).map((text) => ({ mark: "+", text })),
    ...(end > 0 ? [{ mark: " ", text: after[after.length - end] }] : [])
  ];
  const shown = lines.slice(0, 60);
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center gap-2 border-b border-border bg-secondary/60 px-2.5 py-1 font-mono text-[11px]">
        <span className="min-w-0 flex-1 truncate" title={diff.path}>{diff.path}</span>
        {diff.oldText === undefined && <Badge variant="info">新文件</Badge>}
        {diff.truncated && <span className="text-muted-foreground">内容过长，已截断</span>}
      </div>
      <pre className="max-h-64 overflow-auto py-1 font-mono text-[11.5px] leading-5">
        {shown.map((line, index) => (
          <div
            key={index}
            className={cn(
              "whitespace-pre-wrap break-all px-2.5",
              line.mark === "-" && "bg-status-danger/10",
              line.mark === "+" && "bg-status-success/10",
              line.mark === " " && "text-muted-foreground"
            )}
          >
            <span aria-hidden="true" className="mr-2 select-none opacity-60">{line.mark}</span>
            <span className="sr-only">{line.mark === "-" ? "删除：" : line.mark === "+" ? "新增：" : "上下文："}</span>
            {line.text || " "}
          </div>
        ))}
        {lines.length > shown.length && (
          <div className="px-2.5 text-muted-foreground">… 还有 {lines.length - shown.length} 行未显示</div>
        )}
      </pre>
    </div>
  );
}

function ApprovalCard({
  task,
  now,
  busy,
  onDecide,
  onCancel
}: {
  task: HandoffTask;
  now: number;
  busy: boolean;
  onDecide: (taskId: string, id: string, decision: "allow" | "deny" | "trust-task") => void;
  onCancel?: (taskId: string) => void;
}) {
  const p = task.permission!;
  const meta = kindMeta(p.kind);
  const command = p.fields?.find((field) => COMMAND_KEYS.has(field.key))?.value;
  const summary = p.fields?.find((field) => SUMMARY_KEYS.has(field.key))?.value;
  const otherFields = (p.fields ?? []).filter((field) => !COMMAND_KEYS.has(field.key) && !SUMMARY_KEYS.has(field.key));
  const outside = p.locations?.some((location) => location.outside);
  const headingId = `approval-${p.id}`;
  return (
    <article
      aria-labelledby={headingId}
      className="space-y-3 rounded-[10px] border border-status-warning/50 bg-card p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={meta.variant}>
          <meta.Icon className="size-3" aria-hidden="true" />
          {meta.label}
        </Badge>
        <Badge variant="outline">{providerLabel(task.providerId)}</Badge>
        {outside && <Badge variant="destructive">涉及工作区外路径</Badge>}
        {p.requestedAt && (
          <span className="ml-auto inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
            <Clock className="size-3" aria-hidden="true" />
            <time dateTime={p.requestedAt} title={new Date(p.requestedAt).toLocaleString()}>已等待 {duration(now - Date.parse(p.requestedAt))}</time>
          </span>
        )}
      </div>

      <div className="space-y-1">
        <h3 id={headingId} className="text-sm font-semibold [overflow-wrap:anywhere]">
          {command ? "Agent 想执行这条命令" : p.title}
        </h3>
        {summary && <p className="text-xs text-muted-foreground">{summary}</p>}
      </div>

      {command && (
        <pre className="max-h-48 overflow-auto rounded-md bg-secondary/70 px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap break-all">
          {command}
        </pre>
      )}

      {p.diffs?.map((diff, index) => <DiffView key={index} diff={diff} />)}

      {!!p.locations?.length && (
        <ul className="space-y-1 text-xs">
          {p.locations.map((location) => (
            <li key={location.path} className="flex items-center gap-1.5 font-mono">
              <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 break-all">{location.path}</span>
              {location.outside && <Badge variant="destructive">工作区外</Badge>}
            </li>
          ))}
        </ul>
      )}

      {otherFields.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">工具参数（{p.tool ?? "未命名工具"}）</summary>
          <dl className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
            {otherFields.map((field) => (
              <React.Fragment key={field.key}>
                <dt className="font-mono text-muted-foreground">{field.key}</dt>
                <dd className="max-h-32 overflow-auto font-mono whitespace-pre-wrap break-all">{field.value}</dd>
              </React.Fragment>
            ))}
          </dl>
        </details>
      )}

      <div className="space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
        <p className="[overflow-wrap:anywhere]">
          来自任务「<span className="text-foreground">{task.title}</span>」 · <span className="font-mono">{task.taskId}</span>
        </p>
        {task.prompt && (
          <details>
            <summary className="cursor-pointer">查看 Gemini 提交的原始指令</summary>
            <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words text-foreground">{task.prompt}</p>
          </details>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => onDecide(task.taskId, p.id, "deny")}>
          拒绝
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => onDecide(task.taskId, p.id, "allow")}>
          仅允许这一次
        </Button>
        {p.canTrustTask && (
          <Button size="sm" disabled={busy} onClick={() => onDecide(task.taskId, p.id, "trust-task")}>
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            信任本次任务
          </Button>
        )}
        {onCancel && (
          <span className="ml-auto">
            <CancelTaskButton disabled={busy} onConfirm={() => onCancel(task.taskId)} />
          </span>
        )}
      </div>
      {p.canTrustTask && (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          「信任本次任务」会自动允许这个任务之后的全部请求（包括执行命令），直到任务结束；新任务仍会询问，可随时恢复逐次确认。
        </p>
      )}
    </article>
  );
}

function TaskRow({
  task,
  now,
  busy,
  onCancel,
  onRevoke
}: {
  task: HandoffTask;
  now: number;
  busy: boolean;
  onCancel?: (taskId: string) => void;
  onRevoke: (taskId: string, grantId: string) => void;
}) {
  const active = task.status === "queued" || task.status === "running";
  const status = STATUS_META[task.canceling ? "canceling" : task.status] ?? STATUS_META.running;
  const since = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? duration(now - Date.parse(iso)) : "");
  const timing = active
    ? task.startedAt
      ? `已运行 ${since(task.startedAt)}`
      : task.createdAt ? `已排队 ${since(task.createdAt)}` : ""
    : ago(task.finishedAt ?? task.createdAt, now);
  const files = task.changedFiles ?? [];
  return (
    <li className="space-y-1.5 rounded-md border border-border bg-card px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={status.variant}>{status.label}</Badge>
        <span className="font-medium">{providerLabel(task.providerId)}</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{timing}</span>
      </div>
      {(task.grantId || (active && !task.canceling && onCancel)) && (
        <div className="flex flex-wrap items-center gap-2">
          {task.grantId && (
            <>
              <Badge variant="info">
                <ShieldCheck className="size-3" aria-hidden="true" />
                已信任本任务
              </Badge>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onRevoke(task.taskId, task.grantId!)}>
                恢复逐次确认
              </Button>
            </>
          )}
          {active && !task.canceling && onCancel && (
            <span className="ml-auto">
              <CancelTaskButton disabled={busy} onConfirm={() => onCancel(task.taskId)} />
            </span>
          )}
        </div>
      )}
      {!active && task.status === "failed" && task.error && (
        <p className="rounded bg-destructive/10 px-2.5 py-1.5 text-xs leading-relaxed text-destructive [overflow-wrap:anywhere]">
          <span className="font-medium whitespace-nowrap">失败原因：</span>
          {task.error}
        </p>
      )}
      {!active && files.length > 0 && (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          <span className="whitespace-nowrap">改动：</span>
          <span className="font-mono">{files.slice(0, 5).join("、")}</span>
          {files.length > 5 && ` 等 ${files.length} 个文件`}
        </p>
      )}
      <p className="font-mono text-[11px] text-muted-foreground">{task.taskId}</p>
    </li>
  );
}

export function ApprovalCenter({
  handoff,
  configured,
  running,
  notifications,
  onGoConfig
}: {
  handoff: HandoffController;
  configured: boolean;
  running: boolean;
  notifications: ApprovalNotifications;
  onGoConfig: () => void;
}) {
  const now = useNow();
  const { state, error, busy } = handoff;
  const tasks = state?.tasks ?? [];
  const unmanagedQueued = state?.unmanagedQueued ?? [];
  const pending = tasks.filter((task) => task.permission);
  const active = tasks.filter((task) => !task.permission && (task.status === "queued" || task.status === "running"));
  const recent = tasks.filter((task) => task.status !== "queued" && task.status !== "running");
  const decide = (taskId: string, id: string, decision: "allow" | "deny" | "trust-task" | "revoke") =>
    void handoff.decide(taskId, id, decision);
  const cancel = state?.legacyBackend ? undefined : (taskId: string) => void handoff.cancel(taskId);

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 px-5 py-6 lg:px-8 lg:py-8">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">任务审批</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Gemini 提交给本地 Agent 的任务在这里请求许可。审批只能在本机完成，Gemini 无法替你批准。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {configured && running && (
            <span className="inline-flex items-center gap-1.5 text-xs">
              <StatusDot tone={state?.online ? "success" : "warning"} />
              {state?.online ? "Worker 在线" : "等待 Worker 心跳"}
            </span>
          )}
        </div>
      </header>

      <section aria-label="任务提醒" className="space-y-2 rounded-md border border-border p-3 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" aria-pressed={notifications.osEnabled ?? false}
            disabled={notifications.busy || notifications.osEnabled === undefined} onClick={() => void notifications.changeOs()}>
            {notifications.osEnabled ? <BellRing className="size-3.5" /> : <BellOff className="size-3.5" />}
            本机系统通知{notifications.osEnabled ? "已开启" : "已关闭"}
          </Button>
          <Button size="sm" variant="ghost" disabled={notifications.busy || notifications.osEnabled === undefined}
            onClick={() => void notifications.changeOs(true)}>发送测试通知</Button>
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={notifications.sound} onChange={() => void notifications.toggleSound()} />
            本页提示音
          </label>
        </div>
        <p className="text-muted-foreground">Studio 后台运行期间，关闭标签页也能收到各项目的审批和完成提醒。</p>
        {!notifications.osEnabled && (
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={notifications.enabled}
              disabled={notifications.permission === "unsupported" || notifications.permission === "denied"}
              onChange={() => void notifications.toggle()} />
            浏览器后台通知{notifications.permission === "denied" && "（已被浏览器阻止）"}
          </label>
        )}
        {notifications.feedback && <p role="status">{notifications.feedback}</p>}
      </section>

      {!configured ? (
        <Alert variant="info" className="flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1">本项目未启用「沙箱 + 本地 Agent Handoff」，没有需要审批的任务。</span>
          <Button size="xs" variant="outline" onClick={onGoConfig}>去「模式配置」</Button>
        </Alert>
      ) : !running ? (
        <Alert variant="info">服务未运行。启动服务后，本地 Agent 的任务和审批请求会显示在这里。</Alert>
      ) : (
        <>
          {state?.legacyBackend ? (
            <Alert variant="warning">
              当前运行的 Studio 是更新前启动的：可以照常审批，但操作详情、本地取消和「自动允许修改工作区内的文件」需要重启 Studio 后才会出现。
            </Alert>
          ) : (
          <label className="flex items-start gap-3 rounded-[10px] border border-border bg-card p-3.5 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-3.5 rounded"
              checked={state?.policy.autoAllowWorkspaceEdits ?? false}
              disabled={busy || !state}
              onChange={(event) => void handoff.setPolicy({ autoAllowWorkspaceEdits: event.target.checked })}
            />
            <span className="min-w-0">
              <span className="font-medium">自动允许修改工作区内的文件</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                执行命令、删除、移动、联网，以及工作区外、.git 或敏感文件仍会询问。依据 Agent 上报的路径判断，不是文件系统沙箱；完成后可用 git diff 检查改动。注意：若本机 Agent 自身配置已放行编辑或跨工作区访问（例如 Antigravity CLI 的 <code className="font-mono">~/.gemini/antigravity-cli/settings.json</code> 中启用了 <code className="font-mono">accept-edits</code> 或 <code className="font-mono">allowNonWorkspaceAccess</code>），对应操作会遵循本机配置直接执行，不经过此处开关。
              </span>
            </span>
          </label>
          )}

          {error && <Alert variant="destructive" role="alert">{error}</Alert>}

          {unmanagedQueued.length > 0 && (
            <section aria-label="旧版手动队列滞留任务" className="space-y-2">
              <Alert variant="warning">
                检测到 {unmanagedQueued.length} 个旧版手动队列任务（未绑定托管 Agent，通常是启用本机 Agent 前由 <code className="font-mono">codex_task_create</code> 提交的）。Studio 托管 Worker 不会自动领取这些任务，请取消后让大模型重新提交。
              </Alert>
              <ul className="space-y-2">
                {unmanagedQueued.map((item) => (
                  <li
                    key={item.taskId}
                    className="flex flex-wrap items-center gap-2 rounded-md border border-status-warning/40 bg-card px-3 py-2.5 text-sm"
                  >
                    <Badge variant="warning">旧版手动队列</Badge>
                    <span className="min-w-0 flex-1 truncate" title={item.title}>{item.title}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{item.taskId}</span>
                    {cancel && (
                      <CancelTaskButton disabled={busy} onConfirm={() => cancel(item.taskId)} />
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {pending.length > 0 && (
            <section aria-label="等待审批" className="space-y-3">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <StatusDot tone="danger" />
                等待你的审批
                <span className="font-mono text-xs text-muted-foreground">{pending.length}</span>
              </h3>
              {pending.map((task) => (
                <ApprovalCard key={task.permission!.id} task={task} now={now} busy={busy} onDecide={decide} onCancel={cancel} />
              ))}
            </section>
          )}

          {active.length > 0 && (
            <section aria-label="进行中的任务" className="space-y-2">
              <h3 className="text-sm font-semibold">进行中</h3>
              <ul className="space-y-2">
                {active.map((task) => (
                  <TaskRow key={task.taskId} task={task} now={now} busy={busy} onCancel={cancel}
                    onRevoke={(taskId, grantId) => decide(taskId, grantId, "revoke")} />
                ))}
              </ul>
            </section>
          )}

          {recent.length > 0 && (
            <section aria-label="最近完成的任务" className="space-y-2">
              <h3 className="text-sm font-semibold">最近完成</h3>
              <ul className="space-y-2">
                {recent.map((task) => (
                  <TaskRow key={task.taskId} task={task} now={now} busy={busy} onCancel={cancel}
                    onRevoke={(taskId, grantId) => decide(taskId, grantId, "revoke")} />
                ))}
              </ul>
            </section>
          )}

          {state && tasks.length === 0 && unmanagedQueued.length === 0 && (
            <div className="flex flex-col items-center gap-2 rounded-[10px] border border-dashed border-border px-6 py-10 text-center">
              <Inbox className="size-5 text-muted-foreground" aria-hidden="true" />
              <p className="text-sm font-medium">暂无任务</p>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                在 Gemini 里让它调用 agent_task_create，任务和审批请求会出现在这里。
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
