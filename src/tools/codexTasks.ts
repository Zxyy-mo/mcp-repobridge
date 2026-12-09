import { AgentIdSchema, type AgentId, type RuntimeConfig } from "../config/config.js";
import { auditToolCall } from "../audit/auditLog.js";
import {
  awaitingLocalApproval,
  cancelCodexTask,
  createCodexTask,
  listCodexTasks,
  readCodexTask,
  tailCodexTaskLog,
  taskToView,
  type CodexTaskPriority,
  type CodexTaskStatus
} from "../codexHandoff/taskStore.js";
import { listWorkerHeartbeats } from "../codexHandoff/workerHeartbeat.js";

function configuredManagedAgents(config: RuntimeConfig): AgentId[] {
  if (config.safetyMode !== "sandbox-plus-handoff" || !config.codexHandoff.enabled) return [];
  return AgentIdSchema.options.filter((id) => Boolean(config.codexHandoff.agents?.[id]));
}

export async function codexTaskCreateTool(
  config: RuntimeConfig,
  input: {
    providerId?: AgentId;
    title: string;
    prompt: string;
    acceptanceCriteria?: string[];
    relevantFiles?: string[];
    priority?: CodexTaskPriority;
    idempotencyKey?: string;
  }
) {
  return auditToolCall(
    config,
    input.providerId ? "agent_task_create" : "codex_task_create",
    {
      title: input.title.slice(0, 120),
      relevantFileCount: input.relevantFiles?.length ?? 0,
      acceptanceCriteriaCount: input.acceptanceCriteria?.length ?? 0,
      priority: input.priority ?? "normal"
    },
    async () => {
      const managedProviders = configuredManagedAgents(config);
      const routedToManagedCodex = !input.providerId && managedProviders.includes("codex");
      const effectiveProviderId = routedToManagedCodex ? "codex" : input.providerId;

      const { task, reused } = await createCodexTask(config, {
        ...input,
        providerId: effectiveProviderId,
        idempotencyProviderId: input.providerId
      });
      const worker = await listWorkerHeartbeats(config);
      const taskProviderId = task.providerId;
      const workerOnline = worker.workers.some((w) => w.online && !!w.managed === !!taskProviderId);
      const managedWorkerOnline = worker.workers.some((w) => w.online && w.managed);
      const note = routedToManagedCodex && taskProviderId === "codex"
        ? workerOnline
          ? "Routed to the project-managed codex worker (Studio approval enabled); follow nextAction."
          : "Routed to the project-managed codex worker, but no Studio-managed worker heartbeat is online yet. Restart the project in Studio if it stays queued."
        : taskProviderId
          ? workerOnline
            ? `Queued for the project-managed ${taskProviderId} worker; follow nextAction.`
            : `Queued for the project-managed ${taskProviderId} worker, but no Studio-managed worker heartbeat is online yet.`
          : workerOnline
            ? "Task queued for the online local Codex worker."
            : managedWorkerOnline && managedProviders.length > 0
              ? `Task queued in the legacy unmanaged CLI queue (no providerId). The online Studio-managed worker only claims agent_task_create tasks (configured agents: ${managedProviders.join(", ")}). Cancel this task and re-submit via agent_task_create, or start a manual CLI codex-worker.`
              : "Task queued. Start or keep a local codex-worker process running to execute it.";
      return {
        accepted: true,
        task: taskToView(task),
        reused,
        workerOnline,
        ...(routedToManagedCodex && taskProviderId === "codex" ? { routedToManagedProvider: "codex" as const } : {}),
        workerCommand: taskProviderId ? undefined : "npm run --silent codex-worker -- --config <runtime.config.json> --once",
        note,
        nextAction: {
          tool: "codex_task_status",
          arguments: { taskId: task.id },
          reason: "Query the durable task status after the local worker claims it."
        }
      };
    }
  );
}

export async function codexTaskListTool(
  config: RuntimeConfig,
  input: { status?: CodexTaskStatus; limit?: number } = {}
) {
  return auditToolCall(
    config,
    "codex_task_list",
    {
      status: input.status,
      limit: input.limit
    },
    async () => {
      const tasks = await listCodexTasks(config, input);
      return {
        tasks: tasks.map((task) => taskToView(task)),
        count: tasks.length
      };
    }
  );
}

function approvalNextAction(taskId: string) {
  return {
    tool: "codex_task_status",
    arguments: { taskId },
    reason: "Tell the user to review the pending request in local RepoBridge Studio. After they respond, call codex_task_status with this taskId."
  };
}

export async function codexTaskStatusTool(
  config: RuntimeConfig,
  input: { taskId: string; includePrompt?: boolean }
) {
  return auditToolCall(
    config,
    "codex_task_status",
    {
      taskId: input.taskId,
      includePrompt: Boolean(input.includePrompt)
    },
    async () => {
      const rawTask = await readCodexTask(config, input.taskId);
      const task = taskToView(rawTask, { includePrompt: input.includePrompt });
      if (task.status === "queued") {
        const heartbeat = await listWorkerHeartbeats(config);
        const compatibleWorkerOnline = heartbeat.workers.some((w) => w.online && !!w.managed === !!rawTask.providerId);
        const managedWorkerOnline = heartbeat.workers.some((w) => w.online && w.managed);
        const managedProviders = configuredManagedAgents(config);
        if (!compatibleWorkerOnline && !rawTask.providerId && managedWorkerOnline) {
          const hint = managedProviders.length > 0
            ? `This queued task has no providerId (legacy unmanaged CLI queue), so the online Studio-managed worker cannot claim it. Cancel this task and re-submit via agent_task_create (providerId: ${managedProviders.join(" | ")})${managedProviders.includes("codex") ? " or codex_task_create" : ""}.`
            : "This queued task has no providerId (legacy unmanaged CLI queue), so the online Studio-managed worker cannot claim it. Cancel it and re-submit via agent_task_create after enabling a local agent in Studio.";
          return {
            task,
            workerOnline: false,
            workerMismatch: true,
            managedAgents: managedProviders,
            note: hint,
            nextAction: {
              tool: "codex_task_cancel",
              arguments: { taskId: task.id, reason: "Queued in unmanaged CLI queue while Studio-managed worker is active" },
              reason: hint
            }
          };
        }
        if (!compatibleWorkerOnline) {
          const reason = rawTask.providerId
            ? `No online Studio-managed worker is currently claiming ${rawTask.providerId} tasks. Check that the project is running in Studio with ${rawTask.providerId} enabled.`
            : "No compatible local codex-worker is online for this queued task. Start a local codex-worker or cancel and submit via agent_task_create.";
          return {
            task,
            workerOnline: false,
            note: reason,
            nextAction: {
              tool: "codex_task_status",
              arguments: { taskId: task.id },
              reason
            }
          };
        }
        return {
          task,
          workerOnline: true,
          nextAction: {
            tool: "codex_task_status",
            arguments: { taskId: task.id },
            reason: "Wait briefly for a worker to claim the queued task, then query again."
          }
        };
      }
      return {
        task,
        awaitingLocalApproval: task.awaitingLocalApproval,
        nextAction: task.awaitingLocalApproval ? approvalNextAction(task.id) : task.status === "running"
          ? {
            tool: "codex_task_tail",
            arguments: { taskId: task.id },
            reason: "Read the worker log while the task runs."
          }
          : undefined
      };
    }
  );
}

export async function codexTaskTailTool(
  config: RuntimeConfig,
  input: { taskId: string; offset?: number; bytes?: number }
) {
  return auditToolCall(
    config,
    "codex_task_tail",
    {
      taskId: input.taskId,
      offset: input.offset,
      bytes: input.bytes
    },
    async () => {
      const [log, task] = await Promise.all([
        tailCodexTaskLog(config, input.taskId, input),
        readCodexTask(config, input.taskId)
      ]);
      const approval = awaitingLocalApproval(task);
      let nextAction;
      if (approval) {
        nextAction = approvalNextAction(task.id);
      } else if (task.status === "running" && !log.truncated && log.bytesRead === 0) {
        nextAction = {
          tool: "codex_task_status",
          arguments: { taskId: task.id },
          reason: "No new log entries. Wait at least 10 seconds, then call codex_task_status with this same taskId."
        };
      } else if (log.truncated || task.status === "running") {
        nextAction = {
          tool: "codex_task_tail",
          arguments: { taskId: task.id, offset: log.nextOffset, bytes: input.bytes },
          reason: log.truncated ? "Continue reading the remaining persisted worker log."
            : "Wait briefly, then continue reading the worker log from the returned offset."
        };
      }
      return { ...log, status: task.status, awaitingLocalApproval: approval, nextAction };
    }
  );
}

export async function codexTaskCancelTool(
  config: RuntimeConfig,
  input: { taskId: string; reason?: string }
) {
  return auditToolCall(
    config,
    "codex_task_cancel",
    {
      taskId: input.taskId
    },
    async () => ({
      task: taskToView(await cancelCodexTask(config, input.taskId, input.reason))
    })
  );
}
