import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentIdSchema, type AgentId, type RuntimeConfig } from "../config/config.js";
import { PolicyError } from "../policy/errors.js";
import { assertNotSecretLike, resolveWorkspacePath } from "../policy/pathPolicy.js";
import { acquireProcessLock } from "../utils/processLock.js";
import { isMissingFile, openRegularFile, readBoundedFile } from "../utils/safeFile.js";
import { projectServiceStatePath } from "../utils/serviceState.js";
import { captureGitWorkspaceState, sha256File } from "../utils/workspaceRevision.js";
import { ensurePrivateHandoffDirectory, readPrivateStateFile, writePrivateStateFile } from "./privateState.js";
import { publicPermissionKind } from "./permissionDetails.js";

export const CODEX_TASK_STATUSES = ["queued", "running", "succeeded", "failed", "canceled"] as const;
export type CodexTaskStatus = typeof CODEX_TASK_STATUSES[number];
export type CodexTaskPriority = "low" | "normal" | "high";

export type CodexTask = z.output<typeof TaskEnvelopeSchema>["task"];
type ClaimedCodexTask = CodexTask & { claimId: string };
type FinishedCodexTask = CodexTask & {
  status: Extract<CodexTaskStatus, "succeeded" | "failed" | "canceled">;
  result: NonNullable<CodexTask["result"]>;
};

export type CodexTaskView = Omit<CodexTask, "prompt" | "claimId" | "permission" | "permissionGrant"> & {
  promptPreview: string;
  prompt?: string;
  awaitingLocalApproval?: { since?: string; kind?: string };
};

export type ApprovalPolicy = { autoAllowWorkspaceEdits: boolean };

export type CreateCodexTaskInput = {
  providerId?: AgentId;
  idempotencyProviderId?: AgentId;
  title: string;
  prompt: string;
  acceptanceCriteria?: string[];
  relevantFiles?: string[];
  priority?: CodexTaskPriority;
  idempotencyKey?: string;
};

export type CodexTaskQueuePaths = {
  workspaceRoot: string;
  queueRoot: string;
  tasksDir: string;
  logsDir: string;
  heartbeatsDir: string;
  idempotencyDir: string;
};

const TASK_ID_PATTERN = /^task_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{8}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const LEGACY_QUEUE_PATH = ".secure-mcp/codex-tasks";
const MIN_TASK_RECORD_READ_BYTES = 8 * 1024 * 1024;
const TERMINAL_STATUSES = new Set<CodexTaskStatus>(["succeeded", "failed", "canceled"]);
const idempotencyLocks = new Map<string, Promise<void>>();

const RelativeWorkspaceFile = z.string().refine((file) =>
  !file.includes("\\") && !file.includes("\0") && !path.posix.isAbsolute(file) &&
  !path.win32.isAbsolute(file) && file.split("/").every((part) => part && part !== "." && part !== ".."));
const TaskEnvelopeSchema = z.object({
  workspaceId: z.string().regex(SHA256_PATTERN),
  task: z.object({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    providerId: AgentIdSchema.optional(),
    providerRevision: z.string().regex(SHA256_PATTERN).optional(),
    permission: z.object({
      id: z.uuid(), title: z.string().max(500), sessionScope: z.uuid().optional(),
      decision: z.enum(["allow", "deny"]).optional(),
      requestedAt: z.iso.datetime().optional(),
      kind: z.string().max(40).optional(),
      tool: z.string().max(120).optional(),
      locations: z.array(z.object({ path: z.string().max(4096), outside: z.boolean() })).max(20).optional(),
      fields: z.array(z.object({ key: z.string().max(80), value: z.string().max(4001) })).max(12).optional(),
      diffs: z.array(z.object({
        path: z.string().max(4096), oldText: z.string().max(8001).optional(), newText: z.string().max(8001), truncated: z.boolean().optional()
      })).max(3).optional()
    }).optional(),
    permissionGrant: z.object({ id: z.uuid(), sessionScope: z.uuid() }).optional(),
    id: z.string().regex(TASK_ID_PATTERN),
    status: z.enum(CODEX_TASK_STATUSES),
    title: z.string().min(1),
    prompt: z.string().min(1),
    acceptanceCriteria: z.array(z.string()).max(20),
    relevantFiles: z.array(RelativeWorkspaceFile).max(50),
    priority: z.enum(["low", "normal", "high"]),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    createdBy: z.literal("mcp"),
    attempts: z.number().int().nonnegative(),
    claimId: z.uuid().optional(),
    idempotencyKey: z.string().optional(),
    baseline: z.object({
      capturedAt: z.iso.datetime(),
      gitHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
      workspaceChanges: z.array(z.string()),
      relevantFiles: z.array(z.object({
        path: RelativeWorkspaceFile,
        sha256: z.string().regex(SHA256_PATTERN),
        size: z.number().int().nonnegative(),
        mtimeMs: z.number()
      })).max(50)
    }),
    worker: z.object({
      workerId: z.string(),
      pid: z.number().int().optional(),
      startedAt: z.iso.datetime(),
      command: z.string(),
      args: z.array(z.string())
    }).optional(),
    result: z.object({
      finishedAt: z.iso.datetime(),
      exitCode: z.number().int().nullable(),
      signal: z.custom<NodeJS.Signals>((signal) =>
        typeof signal === "string" && Object.hasOwn(os.constants.signals, signal)).nullable(),
      timedOut: z.boolean(),
      truncated: z.boolean(),
      canceled: z.boolean(),
      stdoutTail: z.string(),
      stderrTail: z.string(),
      logPath: z.string(),
      changedFiles: z.array(z.string()),
      preexistingChanges: z.array(z.string()),
      diffStat: z.string().optional(),
      contextDrift: z.array(z.object({
        path: RelativeWorkspaceFile,
        expectedSha256: z.string().regex(SHA256_PATTERN),
        actualSha256: z.string().regex(SHA256_PATTERN).optional(),
        reason: z.string()
      })).optional()
    }).optional(),
    cancellation: z.object({
      requestedAt: z.iso.datetime(),
      reason: z.string().optional()
    }).optional()
  })
});
const ApprovalPolicySchema = z.object({ schemaVersion: z.literal(1), autoAllowWorkspaceEdits: z.boolean() });
const IdempotencyRecordSchema = z.object({
  taskId: z.string().regex(TASK_ID_PATTERN),
  requestDigest: z.string().regex(SHA256_PATTERN)
});

export async function createCodexTask(
  config: RuntimeConfig,
  input: CreateCodexTaskInput
): Promise<{ task: CodexTask; reused: boolean }> {
  if (!input.idempotencyKey) return createCodexTaskUnlocked(config, input);
  const lockKey = `${config.workspace.root}\0${input.idempotencyKey.trim()}`;
  const previous = idempotencyLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  idempotencyLocks.set(lockKey, tail);
  await previous;
  try {
    return await createCodexTaskUnlocked(config, input);
  } finally {
    release();
    if (idempotencyLocks.get(lockKey) === tail) idempotencyLocks.delete(lockKey);
  }
}

async function createCodexTaskUnlocked(
  config: RuntimeConfig,
  input: CreateCodexTaskInput
): Promise<{ task: CodexTask; reused: boolean }> {
  ensureHandoffEnabled(config);
  const providerPath = input.providerId && config.codexHandoff.agents?.[input.providerId];
  if (input.providerId && (!providerPath || config.safetyMode !== "sandbox-plus-handoff")) throw new PolicyError("Agent is not enabled for this project");
  const title = input.title.trim();
  const prompt = input.prompt.trim();
  if (!title) throw new PolicyError("Codex task title cannot be empty");
  if (!prompt) throw new PolicyError("Codex task prompt cannot be empty");
  if (Buffer.byteLength(title, "utf8") > 300) {
    throw new PolicyError("Codex task title exceeds 300 bytes");
  }
  if (Buffer.byteLength(prompt, "utf8") > config.codexHandoff.maxPromptBytes) {
    throw new PolicyError(`Codex task prompt exceeds ${config.codexHandoff.maxPromptBytes} bytes`);
  }

  const acceptanceCriteria = (input.acceptanceCriteria ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 20);
  const relevantFiles = await normalizeRelevantFiles(config, input.relevantFiles ?? []);
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const requestDigest = createHash("sha256").update(JSON.stringify({
    providerId: "idempotencyProviderId" in input ? input.idempotencyProviderId : input.providerId,
    title,
    prompt,
    acceptanceCriteria,
    relevantFiles,
    priority: input.priority ?? "normal"
  })).digest("hex");
  if (idempotencyKey) {
    const existing = await readIdempotencyRecord(config, idempotencyKey);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new PolicyError("Codex task idempotency key conflicts with different request content");
      }
      return { task: await readCodexTask(config, existing.taskId), reused: true };
    }
  }
  const git = await captureGitWorkspaceState(config.workspace.root);
  const workspaceRoot = await fs.realpath(config.workspace.root);
  const relevantFileSnapshots = await Promise.all(relevantFiles.map(async (file) => ({
    path: file,
    ...await sha256File(path.join(workspaceRoot, file), config.workspace.maxHashBytes)
  })));
  const now = new Date().toISOString();
  const task: CodexTask = {
    schemaVersion: input.providerId ? 2 : 1,
    providerId: input.providerId,
    providerRevision: providerPath ? workspaceId(providerPath) : undefined,
    id: makeTaskId(),
    status: "queued",
    title,
    prompt,
    acceptanceCriteria,
    relevantFiles,
    priority: input.priority ?? "normal",
    createdAt: now,
    updatedAt: now,
    createdBy: "mcp",
    attempts: 0,
    idempotencyKey,
    baseline: {
      capturedAt: now,
      gitHead: git?.head,
      workspaceChanges: git?.changes ?? [],
      relevantFiles: relevantFileSnapshots
    }
  };
  await writeTask(config, task);
  if (idempotencyKey) {
    await writeIdempotencyRecord(config, idempotencyKey, { taskId: task.id, requestDigest });
  }
  return { task, reused: false };
}

export async function listCodexTasks(
  config: RuntimeConfig,
  input: { status?: CodexTaskStatus; limit?: number; managed?: boolean } = {}
): Promise<CodexTask[]> {
  const tasks: CodexTask[] = [];
  for await (const task of scanCodexTasks(config)) {
    if (input.status && task.status !== input.status) continue;
    if (input.managed !== undefined && Boolean(task.providerId) !== input.managed) continue;
    tasks.push(task);
  }
  const limit = Math.min(input.limit ?? config.codexHandoff.maxTasksListed, config.codexHandoff.maxTasksListed);
  return tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt)).slice(0, limit);
}

// Studio must see pending tasks beyond the public list limit. Avoid reopening immutable finished records each poll.
export async function* scanCodexTasks(config: RuntimeConfig, skipIds?: ReadonlySet<string>): AsyncGenerator<CodexTask> {
  ensureHandoffEnabled(config);
  const { tasksDir, workspaceRoot } = await ensureQueuePaths(config);
  let entries: string[];
  try {
    entries = await fs.readdir(tasksDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const taskId = entry.slice(0, -5);
    if (!TASK_ID_PATTERN.test(taskId) || skipIds?.has(taskId)) continue;
    try {
      yield await readTaskFile(config, workspaceRoot, tasksDir, taskId);
    } catch (error) {
      if (!(error instanceof PolicyError) && !isMissingFile(error)) throw error;
      // An invalid record must not be claimable or block other queued work.
    }
  }
}

export async function readCodexTask(config: RuntimeConfig, taskId: string): Promise<CodexTask> {
  ensureHandoffEnabled(config);
  assertValidTaskId(taskId);
  const { tasksDir, workspaceRoot } = await ensureQueuePaths(config);
  return readTaskFile(config, workspaceRoot, tasksDir, taskId);
}

export async function cancelCodexTask(
  config: RuntimeConfig,
  taskId: string,
  reason?: string,
  options: { onlyManagedOrQueued?: boolean } = {}
): Promise<CodexTask> {
  assertValidTaskId(taskId);
  return withTaskTransition(config, async () => {
    const task = await readCodexTask(config, taskId);
    if (options.onlyManagedOrQueued && !task.providerId && task.status !== "queued" && task.status !== "canceled") {
      throw new PolicyError("Only local agent tasks or queued unmanaged tasks can be canceled here");
    }
    if (TERMINAL_STATUSES.has(task.status) || task.cancellation) return task;
    const now = new Date().toISOString();
    const updated: CodexTask = {
      ...task,
      status: task.status === "running" ? "running" : "canceled",
      permission: undefined,
      permissionGrant: undefined,
      updatedAt: now,
      cancellation: {
        requestedAt: now,
        reason: reason?.trim() || undefined
      }
    };
    await writeTask(config, updated);
    return updated;
  });
}

export async function claimNextCodexTask(
  config: RuntimeConfig,
  worker: { workerId: string; pid?: number; managed?: boolean }
): Promise<ClaimedCodexTask | undefined> {
  ensureHandoffEnabled(config);
  const tasks = await listCodexTasks(config, { status: "queued", limit: config.codexHandoff.maxTasksListed, managed: !!worker.managed });
  if (tasks.length === 0) return undefined;
  return withTaskTransition(config, async () => {
    for (const task of tasks.reverse()) {
      const latest = await readCodexTask(config, task.id);
      if (latest.status !== "queued" || Boolean(latest.providerId) !== !!worker.managed) continue;
      const now = new Date().toISOString();
      const running: ClaimedCodexTask = {
        ...latest,
        status: "running",
        attempts: latest.attempts + 1,
        claimId: randomUUID(),
        permission: undefined,
        permissionGrant: undefined,
        updatedAt: now,
        worker: {
          workerId: worker.workerId,
          pid: worker.pid,
          startedAt: now,
          command: latest.providerId ?? config.codexHandoff.codexCommand,
          args: latest.providerId ? [] : config.codexHandoff.codexArgs
        }
      };
      await writeTask(config, running);
      return running;
    }
    return undefined;
  });
}

export async function finishCodexTask(
  config: RuntimeConfig,
  claim: Pick<ClaimedCodexTask, "id" | "claimId">,
  result: NonNullable<CodexTask["result"]>
): Promise<FinishedCodexTask> {
  return withTaskTransition(config, async () => {
    const task = await readCodexTask(config, claim.id);
    if (task.status !== "running" || task.claimId !== claim.claimId) {
      throw new PolicyError("Codex task is no longer held by this worker claim");
    }
    const canceled = Boolean(task.cancellation) || result.canceled;
    const finished: FinishedCodexTask = {
      ...task,
      status: canceled ? "canceled" : result.exitCode === 0 && !result.timedOut ? "succeeded" : "failed",
      permission: undefined,
      permissionGrant: undefined,
      updatedAt: new Date().toISOString(),
      result
    };
    await writeTask(config, finished);
    return finished;
  });
}

export async function reconcileExitedManagedWorkerTasks(
  config: RuntimeConfig,
  worker: { workerId: string; pid?: number; exitCode: number | null; signal: NodeJS.Signals | null; reason?: string }
): Promise<FinishedCodexTask[]> {
  if (!config.codexHandoff.enabled) return [];
  const runningTasks = await listCodexTasks(config, {
    status: "running",
    limit: config.codexHandoff.maxTasksListed,
    managed: true
  });
  const candidates = runningTasks.filter(
    (task) =>
      Boolean(task.providerId) &&
      task.worker?.workerId === worker.workerId &&
      (worker.pid === undefined || task.worker?.pid === worker.pid)
  );
  if (candidates.length === 0) return [];

  const gitState = await captureGitWorkspaceState(config.workspace.root).catch(() => undefined);
  const validSignal =
    worker.signal && Object.hasOwn(os.constants.signals, worker.signal) ? worker.signal : null;
  const fallbackReason =
    worker.reason ??
    (validSignal
      ? `Managed worker terminated by ${validSignal} before finishing the task.`
      : `Managed worker exited unexpectedly (code ${worker.exitCode ?? "unknown"}) before finishing the task.`);

  return withTaskTransition(config, async () => {
    const finalized: FinishedCodexTask[] = [];
    for (const candidate of candidates) {
      const latest = await readCodexTask(config, candidate.id);
      if (
        latest.status !== "running" ||
        !latest.providerId ||
        latest.worker?.workerId !== worker.workerId ||
        (worker.pid !== undefined && latest.worker?.pid !== worker.pid)
      ) {
        continue;
      }
      const now = new Date().toISOString();
      const canceled = Boolean(latest.cancellation);
      const finished: FinishedCodexTask = {
        ...latest,
        status: canceled ? "canceled" : "failed",
        permission: undefined,
        permissionGrant: undefined,
        updatedAt: now,
        result: {
          finishedAt: now,
          exitCode: worker.exitCode ?? (canceled ? null : 1),
          signal: validSignal,
          timedOut: false,
          truncated: false,
          canceled,
          stdoutTail: "",
          stderrTail: fallbackReason,
          logPath: `logs/${latest.id}.log`,
          changedFiles: gitState?.changes ?? [],
          preexistingChanges: latest.baseline.workspaceChanges,
          diffStat: gitState?.diffStat
        }
      };
      await writeTask(config, finished);
      finalized.push(finished);
    }
    return finalized;
  });
}

async function withTaskTransition<T>(config: RuntimeConfig, transition: () => Promise<T>): Promise<T> {
  const { queueRoot } = await ensureQueuePaths(config);
  const release = await acquireProcessLock(path.join(queueRoot, "transitions.sqlite"), 15_000);
  try {
    return await transition();
  } finally {
    release();
  }
}

export const LocalPermissionDecision = z.enum(["allow", "deny", "trust-task", "revoke"]);

export async function updateTaskPermission(config: RuntimeConfig, taskId: string, request:
  { claimId: string; permission?: NonNullable<CodexTask["permission"]> } |
  { id: string; decision: z.infer<typeof LocalPermissionDecision> }): Promise<"auto-allowed" | undefined> {
  return withTaskTransition(config, async () => {
    const task = await readCodexTask(config, taskId);
    if (!task.providerId || task.status !== "running" || task.cancellation) throw new PolicyError("Task is not awaiting approval");
    if ("claimId" in request) {
      if (task.claimId !== request.claimId) throw new PolicyError("Worker claim expired");
      // Serialize each use of the grant with local revocation and task cancellation.
      if (request.permission?.sessionScope && task.permissionGrant?.sessionScope === request.permission.sessionScope) {
        return "auto-allowed";
      }
      task.permission = request.permission;
    } else if (request.decision === "revoke") {
      if (task.permissionGrant?.id !== request.id) throw new PolicyError("Task approval expired");
      task.permissionGrant = undefined;
    } else {
      if (task.permission?.id !== request.id || task.permission.decision) throw new PolicyError("Permission request expired");
      if (request.decision === "trust-task") {
        if (!task.permission.sessionScope) throw new PolicyError("This worker only supports one-time approval");
        task.permissionGrant = { id: request.id, sessionScope: task.permission.sessionScope };
        task.permission.decision = "allow";
      } else {
        task.permission.decision = request.decision;
      }
    }
    await writeTask(config, task);
    return undefined;
  });
}

// Local-only policy written by Studio. A missing or invalid file keeps the default: ask.
export async function readApprovalPolicy(config: RuntimeConfig): Promise<ApprovalPolicy> {
  const { queueRoot } = await ensureQueuePaths(config);
  try {
    const parsed = ApprovalPolicySchema.parse(JSON.parse(await readPrivateStateFile(path.join(queueRoot, "approval-policy.json"), 4096)));
    return { autoAllowWorkspaceEdits: parsed.autoAllowWorkspaceEdits };
  } catch {
    return { autoAllowWorkspaceEdits: false };
  }
}

export async function writeApprovalPolicy(config: RuntimeConfig, policy: ApprovalPolicy): Promise<void> {
  const { queueRoot } = await ensureQueuePaths(config);
  await writePrivateStateFile(path.join(queueRoot, "approval-policy.json"),
    `${JSON.stringify({ schemaVersion: 1, autoAllowWorkspaceEdits: policy.autoAllowWorkspaceEdits })}\n`);
}

export async function writeCodexTaskLog(config: RuntimeConfig, taskId: string, content: string): Promise<string> {
  assertValidTaskId(taskId);
  const { logsDir } = await ensureQueuePaths(config);
  const logPath = path.join(logsDir, `${taskId}.log`);
  await writePrivateStateFile(logPath, content);
  return `logs/${taskId}.log`;
}

export async function tailCodexTaskLog(
  config: RuntimeConfig,
  taskId: string,
  input: { offset?: number; bytes?: number } = {}
): Promise<{
  taskId: string;
  content: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  bytesRead: number;
  truncated: boolean;
}> {
  assertValidTaskId(taskId);
  const { logsDir } = await ensureQueuePaths(config);
  const logPath = path.join(logsDir, `${taskId}.log`);
  const maxBytes = Math.min(input.bytes ?? config.codexHandoff.maxResultBytes, config.codexHandoff.maxResultBytes);
  if (input.offset !== undefined && input.offset < 0) throw new PolicyError("Codex task log offset must be non-negative");
  try {
    const handle = await openRegularFile(logPath, { privateOwner: true, singleLink: true });
    try {
      const stat = await handle.stat();
      const start = input.offset === undefined
        ? Math.max(0, stat.size - maxBytes)
        : Math.min(input.offset, stat.size);
      const bytesToRead = Math.min(maxBytes, stat.size - start);
      const data = await readBoundedFile(handle, bytesToRead, start);
      const bytesRead = data.length;
      const end = start + bytesRead;
      return {
        taskId,
        content: data.toString("utf8"),
        offset: start,
        nextOffset: end,
        totalBytes: stat.size,
        bytesRead,
        truncated: end < stat.size
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { taskId, content: "", offset: 0, nextOffset: 0, totalBytes: 0, bytesRead: 0, truncated: false };
    }
    throw error;
  }
}

export function awaitingLocalApproval(task: CodexTask): CodexTaskView["awaitingLocalApproval"] {
  const p = task.permission;
  return task.status === "running" && p && !p.decision ? { since: p.requestedAt, kind: publicPermissionKind(p.kind) } : undefined;
}

export function taskToView(task: CodexTask, options: { includePrompt?: boolean } = {}): CodexTaskView {
  const promptPreview = task.prompt.length > 500 ? `${task.prompt.slice(0, 500)}...` : task.prompt;
  const { claimId: _claimId, permission: _localPermission, permissionGrant: _localGrant, ...taskFields } = task;
  const approval = awaitingLocalApproval(task);
  const view: CodexTaskView = {
    ...taskFields,
    promptPreview,
    // Tell the MCP client that a local decision is pending without revealing the request details.
    ...(approval ? { awaitingLocalApproval: approval } : {})
  };
  if (!options.includePrompt) {
    delete view.prompt;
  }
  return view;
}

export function assertValidTaskId(taskId: string): void {
  if (!TASK_ID_PATTERN.test(taskId)) {
    throw new PolicyError(`Invalid Codex task id: ${taskId}`);
  }
}

export function ensureHandoffEnabled(config: RuntimeConfig): void {
  if (!config.codexHandoff.enabled) {
    throw new PolicyError("Codex handoff is disabled by policy");
  }
}

async function normalizeRelevantFiles(config: RuntimeConfig, requestedFiles: string[]): Promise<string[]> {
  const workspaceRoot = await fs.realpath(config.workspace.root);
  const normalized = new Set<string>();
  for (const requestedFile of requestedFiles.slice(0, 50)) {
    const resolved = await resolveWorkspacePath(workspaceRoot, requestedFile);
    assertNotSecretLike(workspaceRoot, resolved);
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new PolicyError(`Codex relevant file must be a regular file: ${requestedFile}`);
    }
    if (stat.size > config.workspace.maxHashBytes) {
      throw new PolicyError(
        `Codex relevant file exceeds the ${config.workspace.maxHashBytes} byte snapshot limit: ${requestedFile}`
      );
    }
    const file = path.relative(workspaceRoot, resolved).split(path.sep).join("/");
    if (!RelativeWorkspaceFile.safeParse(file).success) {
      throw new PolicyError("Codex relevant file has an unsupported path");
    }
    normalized.add(file);
  }
  return [...normalized].sort();
}

function normalizeIdempotencyKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(normalized)) {
    throw new PolicyError("Codex task idempotency key must use 1-200 safe ASCII characters");
  }
  return normalized;
}

async function readIdempotencyRecord(
  config: RuntimeConfig,
  key: string
): Promise<{ taskId: string; requestDigest: string } | undefined> {
  const { idempotencyDir } = await ensureQueuePaths(config);
  try {
    const content = await readPrivateStateFile(path.join(idempotencyDir, `${idempotencyFileId(key)}.json`), 1024);
    return IdempotencyRecordSchema.parse(JSON.parse(content));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeIdempotencyRecord(
  config: RuntimeConfig,
  key: string,
  record: { taskId: string; requestDigest: string }
): Promise<void> {
  const { idempotencyDir } = await ensureQueuePaths(config);
  const destination = path.join(idempotencyDir, `${idempotencyFileId(key)}.json`);
  await writePrivateStateFile(destination, `${JSON.stringify(record)}\n`);
}

function idempotencyFileId(key: string): string {
  return workspaceId(key).slice(0, 32);
}

async function writeTask(config: RuntimeConfig, task: CodexTask): Promise<void> {
  const { tasksDir, workspaceRoot } = await ensureQueuePaths(config);
  const destination = path.join(tasksDir, `${task.id}.json`);
  const record = `${JSON.stringify({ workspaceId: workspaceId(workspaceRoot), task })}\n`;
  if (Buffer.byteLength(record, "utf8") > maxTaskRecordBytes(config)) {
    throw new PolicyError("Codex task record is too large");
  }
  await writePrivateStateFile(destination, record);
}

async function readTaskFile(
  config: RuntimeConfig,
  workspaceRoot: string,
  tasksDir: string,
  taskId: string
): Promise<CodexTask> {
  try {
    const content = await readPrivateStateFile(path.join(tasksDir, `${taskId}.json`), maxTaskRecordBytes(config));
    const record = TaskEnvelopeSchema.parse(JSON.parse(content));
    if (record.workspaceId !== workspaceId(workspaceRoot) || record.task.id !== taskId ||
        (record.task.schemaVersion === 2) !== Boolean(record.task.providerId && record.task.providerRevision) ||
        (record.task.schemaVersion === 1 && (record.task.providerId || record.task.providerRevision))) {
      throw new PolicyError("Codex task record does not match this workspace and task id");
    }
    return record.task;
  } catch (error) {
    if (isMissingFile(error) || error instanceof PolicyError) throw error;
    throw new PolicyError("Invalid Codex task record");
  }
}

function maxTaskRecordBytes(config: RuntimeConfig): number {
  return Math.max(
    MIN_TASK_RECORD_READ_BYTES,
    8 * (config.codexHandoff.maxPromptBytes + 2 * config.codexHandoff.maxResultBytes)
  );
}

export async function ensureQueuePaths(config: RuntimeConfig): Promise<CodexTaskQueuePaths> {
  ensureHandoffEnabled(config);
  const workspaceRoot = await fs.realpath(config.workspace.root);
  const requested = config.codexHandoff.queuePath;
  if (requested && requested !== LEGACY_QUEUE_PATH && !path.isAbsolute(requested)) {
    throw new PolicyError("Codex queue path must be absolute and outside the workspace");
  }
  const queueRoot = requested && requested !== LEGACY_QUEUE_PATH
    ? path.resolve(requested)
    : projectServiceStatePath(workspaceRoot, "codex-tasks");
  await ensurePrivateHandoffDirectory(workspaceRoot, queueRoot);
  const tasksDir = path.join(queueRoot, "tasks");
  const logsDir = path.join(queueRoot, "logs");
  const heartbeatsDir = path.join(queueRoot, "worker-heartbeats");
  const idempotencyDir = path.join(queueRoot, "idempotency");
  await Promise.all([tasksDir, logsDir, heartbeatsDir, idempotencyDir]
    .map((directory) => ensurePrivateHandoffDirectory(workspaceRoot, directory)));
  return { workspaceRoot, queueRoot, tasksDir, logsDir, heartbeatsDir, idempotencyDir };
}

function workspaceId(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeTaskId(): string {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `task_${timestamp}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}
