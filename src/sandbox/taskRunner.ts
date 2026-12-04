import { createHash, randomUUID } from "node:crypto";
import { StructuredToolError } from "../policy/errors.js";
import { isMissingFile } from "../utils/safeFile.js";
import type { WorkspaceEditService } from "../workspaceEdit/service.js";
import { prepareDirectEditSnapshot, removeWorkspaceSnapshot } from "./workspaceSnapshot.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { RuntimeConfig } from "../config/config.js";
import { buildDockerTaskArgs, POLICY_LABEL, SANDBOX_LABEL, sandboxPolicyHash, TASK_LABEL } from "./dockerArgs.js";
import {
  assertDockerSuccess,
  inspectContainer,
  isDockerNotFound,
  isOwnedContainer,
  parseDockerContainerId,
  removeVerifiedContainer,
  resolveDockerClient,
  resolveRunnableSandbox,
  withSandboxLock,
  type DockerClient
} from "./dockerClient.js";
import {
  createSandboxTask,
  readSandboxTask,
  readSandboxTaskLogs,
  sandboxTaskLogPaths,
  writeSandboxTask,
  type SandboxTask
} from "./taskStore.js";

type ActiveSandboxTask = {
  child: ChildProcessWithoutNullStreams;
  containerId: string;
  docker: DockerClient;
  completion: Promise<SandboxTask>;
  cancellation?: SandboxTask["cancellation"];
  stopping?: Promise<void>;
  publishing?: boolean;
};

type DirectCommand = {
  edits: WorkspaceEditService;
  paths?: string[];
  operationId?: string;
  confirmPublication?: () => Promise<void>;
};

type PreparedDirectCommand = DirectCommand & {
  snapshot: Awaited<ReturnType<typeof prepareDirectEditSnapshot>>;
};

const activeTasks = new Map<string, ActiveSandboxTask>();

export async function runSandboxCommand(
  config: RuntimeConfig,
  input: {
    command: string;
    workdir: string;
    timeoutMs: number;
    yieldMs?: number;
    projectTask?: SandboxTask["projectTask"];
    direct?: DirectCommand;
  }
) {
  const { task, active, autoStarted } = await withSandboxLock(config, async () => {
    const direct = input.direct;
    const id = direct?.operationId ? "sandbox_edit_" + createHash("sha256").update(direct.operationId).digest("hex") : undefined;
    const publishFingerprint = id ? createHash("sha256").update(JSON.stringify({
      command: input.command, workdir: input.workdir, timeoutMs: input.timeoutMs, paths: direct?.paths
    })).digest("hex") : undefined;
    if (id) {
      const saved = await readSandboxTask(config, id).catch((error) => {
        if (isMissingFile(error)) return undefined;
        throw error;
      });
      if (saved) {
        if (saved.publishFingerprint !== publishFingerprint) throw new StructuredToolError({
          code: "EDIT_ID_REUSED", category: "validation", message: "operationId already names a different command."
        });
        const active = activeTasks.get(id);
        return { task: active ? saved : (await sandboxTaskStatus(config, id)).task, active, autoStarted: false };
      }
    }
    const docker = await resolveDockerClient();
    const sandbox = await resolveRunnableSandbox(config, docker);
    const prepared = direct ? { ...direct, snapshot: await prepareDirectEditSnapshot(config, direct.edits, direct.paths) } : undefined;
    try {
      const task = await createSandboxTask(config, {
        ...input, id, publishFingerprint, snapshotPath: prepared?.snapshot.workspacePath,
        snapshotId: prepared ? randomUUID() : undefined
      });
      const active = await launchTask(config, docker, sandbox, task, prepared);
      return { task, active, autoStarted: sandbox.autoStarted };
    } catch (error) {
      if (prepared) await removeWorkspaceSnapshot(prepared.snapshot.workspacePath).catch(() => undefined);
      throw error;
    }
  });
  if (!active) return { ...await completedTaskResponse(config, task), autoStarted };
  const yieldMs = Math.min(input.yieldMs ?? config.sandbox.commandYieldMs, input.timeoutMs);
  const completed = await Promise.race([
    active.completion.then(() => true),
    delay(yieldMs).then(() => false)
  ]);
  if (completed) return { ...await completedTaskResponse(config, await active.completion), autoStarted };
  return {
    accepted: true,
    autoStarted,
    taskId: task.id,
    snapshotId: task.snapshotId,
    status: "running",
    nextAction: {
      tool: "sandbox_task_status",
      arguments: { taskId: task.id },
      reason: "The command is still running; query its durable task record."
    }
  };
}

export async function sandboxTaskStatus(config: RuntimeConfig, taskId: string) {
  let task = await readSandboxTask(config, taskId);
  if (task.status === "running" && !activeTasks.has(taskId)) {
    await terminateOrphanContainerTask(config, task);
    if (task.snapshotPath) await removeWorkspaceSnapshot(task.snapshotPath);
    task = finishTask(task, "interrupted");
    await writeSandboxTask(config, task);
  }
  return {
    task: publicTask(task),
    nextAction: task.status === "running"
      ? {
        tool: "sandbox_task_tail",
        arguments: { taskId },
        reason: "Read new output while the sandbox command continues."
      }
      : undefined
  };
}

export async function sandboxTaskTail(
  config: RuntimeConfig,
  input: { taskId: string; stdoutOffset?: number; stderrOffset?: number; maxBytes?: number }
) {
  const task = await readSandboxTask(config, input.taskId);
  const logs = await readSandboxTaskLogs(config, input.taskId, input);
  const hasMore = logs.stdout.truncated || logs.stderr.truncated || task.status === "running";
  return {
    status: task.status,
    ...logs,
    nextAction: hasMore
      ? {
        tool: "sandbox_task_tail",
        arguments: {
          taskId: input.taskId,
          stdoutOffset: logs.stdout.nextOffset,
          stderrOffset: logs.stderr.nextOffset,
          maxBytes: input.maxBytes
        },
        reason: task.status === "running"
          ? "Wait briefly, then continue reading from the returned log offsets."
          : "Continue reading the remaining persisted task output."
      }
      : undefined
  };
}

export async function cancelSandboxTask(config: RuntimeConfig, taskId: string, reason?: string) {
  const task = await readSandboxTask(config, taskId);
  if (task.status !== "running") return { task: publicTask(task) };
  const cancellation = { requestedAt: new Date().toISOString(), reason: reason?.trim() || undefined };
  const active = activeTasks.get(taskId);
  if (active) {
    if (active.publishing) return { task: publicTask(await active.completion) };
    active.cancellation ??= cancellation;
    await stopActiveTask(config, active);
    return { task: publicTask(await active.completion) };
  }
  await terminateOrphanContainerTask(config, task);
  if (task.snapshotPath) await removeWorkspaceSnapshot(task.snapshotPath);
  const canceled: SandboxTask = {
    ...finishTask(task, "canceled"),
    cancellation
  };
  await writeSandboxTask(config, canceled);
  return { task: publicTask(canceled) };
}

async function launchTask(
  config: RuntimeConfig,
  docker: DockerClient,
  sandbox: Awaited<ReturnType<typeof resolveRunnableSandbox>>,
  task: SandboxTask,
  direct?: PreparedDirectCommand
): Promise<ActiveSandboxTask> {
  let verifiedContainerId: string | undefined;
  let stdoutHandle: FileHandle | undefined;
  let stderrHandle: FileHandle | undefined;
  try {
    const result = await docker.run(buildDockerTaskArgs(config, {
      sandboxId: sandbox.container.Id,
      imageId: sandbox.container.Image,
      snapshotWorkspacePath: direct?.snapshot.workspacePath ?? sandbox.snapshotWorkspacePath,
      taskId: task.id,
      command: task.command,
      workdir: task.workdir
    }));
    assertDockerSuccess(result, "create Docker sandbox task");
    const id = parseDockerContainerId(result.stdout);
    const container = await inspectContainer(docker, id);
    if (!container || !isOwnedContainer(config, container) ||
        container.Config.Labels?.[TASK_LABEL] !== task.id ||
        container.Config.Labels?.[SANDBOX_LABEL] !== sandbox.container.Id ||
        container.Config.Labels?.[POLICY_LABEL] !== sandboxPolicyHash(config)) {
      throw new Error("The created Docker sandbox task could not be verified");
    }
    verifiedContainerId = container.Id;
    task = { ...task, dockerContainerId: verifiedContainerId, dockerEndpointKey: docker.endpointKey };
    await writeSandboxTask(config, task);
    const logs = await sandboxTaskLogPaths(config, task.id);
    stdoutHandle = await fs.open(logs.stdout, "a");
    stderrHandle = await fs.open(logs.stderr, "a");
    return attachTask(config, docker, task, verifiedContainerId, stdoutHandle, stderrHandle, direct);
  } catch (error) {
    await Promise.allSettled([stdoutHandle?.close(), stderrHandle?.close()]);
    if (verifiedContainerId) await removeVerifiedContainer(docker, verifiedContainerId);
    await writeSandboxTask(config, finishTask(task, "failed"));
    throw error;
  }
}

function attachTask(
  config: RuntimeConfig,
  docker: DockerClient,
  task: SandboxTask,
  containerId: string,
  stdoutHandle: FileHandle,
  stderrHandle: FileHandle,
  direct?: PreparedDirectCommand
): ActiveSandboxTask {
  const stdoutSink = createLogSink(stdoutHandle, config.sandbox.maxTaskLogBytes);
  const stderrSink = createLogSink(stderrHandle, config.sandbox.maxTaskLogBytes);
  const child = docker.attach(containerId);
  let timedOut = false;
  let settled = false;
  let resolveCompletion!: (task: SandboxTask) => void;
  let rejectCompletion!: (error: unknown) => void;
  const completion = new Promise<SandboxTask>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  const active: ActiveSandboxTask = { child, containerId, docker, completion };
  activeTasks.set(task.id, active);
  void completion.catch(() => undefined);

  child.stdout.on("data", (chunk: Buffer) => stdoutSink.append(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderrSink.append(chunk));
  child.stdin.on("error", () => undefined);
  child.stdin.end();

  const timeout = setTimeout(() => {
    timedOut = true;
    void stopActiveTask(config, active).catch(() => undefined);
  }, task.timeoutMs);
  timeout.unref();

  const finalize = async (code: number | null, signal: NodeJS.Signals | null, spawnError?: unknown) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    try {
      if (spawnError) stderrSink.append(Buffer.from(spawnError instanceof Error ? spawnError.message : String(spawnError)));
      const [cleanup, logs] = await Promise.allSettled([
        Promise.resolve(active.stopping).then(() => removeVerifiedContainer(docker, containerId)),
        Promise.all([stdoutSink.close(), stderrSink.close()])
      ]);
      if (cleanup.status === "rejected") throw cleanup.reason;
      if (logs.status === "rejected") throw logs.reason;
      const status = active.cancellation ? "canceled" : code === 0 && !timedOut ? "succeeded" : "failed";
      let writeback: SandboxTask["writeback"];
      if (direct?.operationId && direct.paths) {
        if (status === "succeeded" && !active.cancellation) {
          active.publishing = true;
          try {
            direct.edits.assertOpen();
            await direct.confirmPublication?.();
            const receipt = await direct.edits.mutate({
              action: "publish_snapshot", operationId: direct.operationId,
              fingerprint: "command:" + task.publishFingerprint, snapshot: direct.snapshot.workspacePath,
              paths: direct.paths, baseline: direct.snapshot.baseline
            });
            writeback = { status: "saved", receipt };
          } catch (error) {
            writeback = { status: "failed", message: error instanceof Error ? error.message : "Unable to save command output" };
          }
        } else {
          writeback = { status: "discarded", message: "The command did not finish successfully." };
        }
      }
      const finished: SandboxTask = {
        ...finishTask(task, status),
        writeback,
        cancellation: active.cancellation,
        result: {
          finishedAt: new Date().toISOString(),
          exitCode: code,
          signal,
          timedOut,
          truncated: stdoutSink.truncated() || stderrSink.truncated(),
          stdoutBytes: stdoutSink.bytesWritten(),
          stderrBytes: stderrSink.bytesWritten()
        }
      };
      await writeSandboxTask(config, finished);
      resolveCompletion(finished);
    } catch (error) {
      rejectCompletion(error);
    } finally {
      if (direct) await removeWorkspaceSnapshot(direct.snapshot.workspacePath).catch(() => undefined);
      activeTasks.delete(task.id);
    }
  };

  child.on("error", (error) => void finalize(null, null, error));
  child.on("close", (code, signal) => void finalize(code, signal));
  return active;
}

function stopActiveTask(config: RuntimeConfig, active: ActiveSandboxTask): Promise<void> {
  active.stopping ??= stopTaskContainer(config, active.docker, active.containerId)
    .finally(() => { active.child.kill("SIGKILL"); });
  return active.stopping;
}

async function terminateOrphanContainerTask(config: RuntimeConfig, task: SandboxTask): Promise<void> {
  // Older task records have no isolated container. They cannot provide an
  // authoritative target for cancellation.
  if (!task.dockerContainerId) return;
  const docker = await resolveDockerClient();
  if (task.dockerEndpointKey !== docker.endpointKey) {
    throw new Error("The Docker endpoint selection changed since this sandbox task started");
  }
  const id = parseDockerContainerId(task.dockerContainerId);
  const container = await inspectContainer(docker, id);
  if (!container) return;
  if (!isOwnedContainer(config, container) || container.Config.Labels?.[TASK_LABEL] !== task.id) {
    throw new Error("Refusing to stop an unverified Docker sandbox task");
  }
  await stopTaskContainer(config, docker, container.Id);
  await removeVerifiedContainer(docker, container.Id);
}

async function stopTaskContainer(config: RuntimeConfig, docker: DockerClient, id: string): Promise<void> {
  const graceSeconds = Math.ceil(config.sandbox.taskCancelGraceMs / 1000);
  try {
    const result = await docker.run(
      ["stop", "--signal", "SIGTERM", "--time", String(graceSeconds), "--", id],
      graceSeconds * 1000 + 5000
    );
    if (isDockerNotFound(result, id)) return;
    assertDockerSuccess(result, "stop Docker sandbox task");
  } catch {
    // Docker owns the PID namespace and can force-remove the exact container
    // even if the command ignores termination signals.
    await removeVerifiedContainer(docker, id);
  }
}

function finishTask(task: SandboxTask, status: SandboxTask["status"]): SandboxTask {
  const now = new Date().toISOString();
  return {
    ...task,
    status,
    updatedAt: now,
    result: {
      finishedAt: now,
      exitCode: null,
      signal: null,
      timedOut: false,
      truncated: false,
      stdoutBytes: 0,
      stderrBytes: 0
    }
  };
}

function publicTask(task: SandboxTask): SandboxTask {
  const { dockerContainerId: _dockerContainerId, dockerEndpointKey: _dockerEndpointKey, snapshotPath: _snapshotPath,
    publishFingerprint: _publishFingerprint, ...record } = task;
  return record;
}

async function completedTaskResponse(config: RuntimeConfig, task: SandboxTask) {
  const logs = await readSandboxTaskLogs(config, task.id);
  return {
    accepted: false,
    taskId: task.id,
    status: task.status,
    snapshotId: task.snapshotId,
    writeback: task.writeback,
    code: task.result?.exitCode ?? null,
    signal: task.result?.signal ?? null,
    stdout: logs.stdout.content,
    stderr: logs.stderr.content,
    timedOut: task.result?.timedOut ?? false,
    truncated: task.result?.truncated ?? false
  };
}

function createLogSink(handle: FileHandle, maxBytes: number) {
  let queue = Promise.resolve();
  let stored = 0;
  let wasTruncated = false;
  return {
    append(chunk: Buffer) {
      const remaining = Math.max(0, maxBytes - stored);
      if (chunk.length > remaining) wasTruncated = true;
      if (remaining === 0) return;
      const selected = chunk.subarray(0, remaining);
      stored += selected.length;
      queue = queue.then(async () => {
        await handle.write(selected);
      });
    },
    async close() {
      await queue;
      await handle.close();
    },
    bytesWritten: () => stored,
    truncated: () => wasTruncated
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}
