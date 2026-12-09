import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PolicyError, StructuredToolError } from "../policy/errors.js";

// Docker CLI wording for "the configured sandbox is absent or stopped".
const SANDBOX_NOT_RUNNING_PATTERN = /no such container|\bcontainer\b[^\n]*\bis not running/i;
// Daemon unreachable: the unix-socket wording plus the generic TCP and
// Windows named-pipe wording of the Docker CLI.
const DOCKER_DAEMON_UNAVAILABLE_PATTERN =
  /cannot connect to the docker daemon|failed to connect to the docker api|error during connect|docker daemon is running/i;
const DOCKER_EXECUTABLE_MISSING_PATTERN = /spawn docker ENOENT|docker executable.*not found/i;

export type ToolRecovery = {
  tool: string;
  arguments: Record<string, unknown>;
  reason: string;
};

export type ToolErrorBody = {
  code: string;
  category: "validation" | "permission" | "not_found" | "execution" | "runtime" | "internal";
  message: string;
  retryable: boolean;
  recovery?: ToolRecovery;
  details?: Record<string, unknown>;
};

export type ToolEnvelope = {
  status: "succeeded" | "accepted" | "failed";
  data?: unknown;
  meta: {
    requestId: string;
    tool: string;
    durationMs: number;
  };
  nextAction?: ToolRecovery;
  error?: ToolErrorBody;
};

export type ToolResultMode = "summary-only" | "text-and-structured";

export type SafeToolCallOptions = {
  resultMode?: ToolResultMode;
  maxTextBytes?: number;
  maxStructuredBytes?: number;
  registeredTools?: ReadonlySet<string>;
};

const DEFAULT_MAX_TEXT_BYTES = 512 * 1024;
const DEFAULT_MAX_STRUCTURED_BYTES = 8 * 1024 * 1024;

function filterRecovery(
  recovery: ToolRecovery | undefined,
  registeredTools?: ReadonlySet<string>
): ToolRecovery | undefined {
  if (!recovery) return undefined;
  if (registeredTools && !registeredTools.has(recovery.tool)) {
    return undefined;
  }
  return recovery;
}

function sanitizeErrorRecovery(
  errorBody: ToolErrorBody,
  registeredTools?: ReadonlySet<string>
): ToolErrorBody {
  if (!errorBody.recovery) return errorBody;
  const recovery = filterRecovery(errorBody.recovery, registeredTools);
  if (recovery) return errorBody;
  const { recovery: _dropped, ...rest } = errorBody;
  return rest;
}

export async function safeToolCall(
  tool: string,
  call: () => Promise<unknown>,
  options?: SafeToolCallOptions
): Promise<CallToolResult> {
  const started = Date.now();
  const requestId = `req_${randomUUID()}`;
  const registeredTools = options?.registeredTools;
  try {
    const data = await call();
    const rawDerivedError = deriveResultError(tool, data);
    const derivedError = rawDerivedError
      ? sanitizeErrorRecovery(rawDerivedError, registeredTools)
      : undefined;
    const envelope: ToolEnvelope = derivedError
      ? {
        status: "failed",
        data,
        meta: { requestId, tool, durationMs: Date.now() - started },
        nextAction: derivedError.recovery,
        error: derivedError
      }
      : {
        status: isRecord(data) && data.accepted === true ? "accepted" : "succeeded",
        data,
        meta: { requestId, tool, durationMs: Date.now() - started },
        nextAction: filterRecovery(deriveNextAction(tool, data), registeredTools)
      };
    return envelopeResult(envelope, options);
  } catch (error) {
    const classified = sanitizeErrorRecovery(classifyThrownError(tool, error), registeredTools);
    const envelope: ToolEnvelope = {
      status: "failed",
      meta: { requestId, tool, durationMs: Date.now() - started },
      nextAction: classified.recovery,
      error: classified
    };
    return envelopeResult(envelope, options);
  }
}

export function envelopeResult(envelope: ToolEnvelope, options?: SafeToolCallOptions): CallToolResult {
  const maxStructuredBytes = Math.max(1024, options?.maxStructuredBytes ?? DEFAULT_MAX_STRUCTURED_BYTES);
  const boundedEnvelope = boundStructuredEnvelope(envelope, maxStructuredBytes);
  const resultMode = options?.resultMode ?? "summary-only";
  const maxTextBytes = options?.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const text = resultMode === "text-and-structured"
    ? formatTextAndStructured(boundedEnvelope, maxTextBytes)
    : utf8Prefix(summarizeEnvelope(boundedEnvelope), maxTextBytes);
  return {
    content: [{ type: "text", text }],
    structuredContent: boundedEnvelope,
    isError: boundedEnvelope.status === "failed"
  };
}

function boundStructuredEnvelope(envelope: ToolEnvelope, maxBytes: number): ToolEnvelope {
  let error: ToolErrorBody;
  try {
    if (Buffer.byteLength(JSON.stringify(envelope), "utf8") <= maxBytes) return envelope;
    error = {
      code: "RESULT_BUDGET_EXCEEDED",
      category: "execution",
      message: "Tool result exceeds the structured output limit. Request a smaller result.",
      retryable: false
    };
  } catch {
    error = {
      code: "INVALID_TOOL_RESULT",
      category: "internal",
      message: "Tool result could not be serialized.",
      retryable: false
    };
  }
  return { status: "failed", meta: envelope.meta, error };
}

function formatTextAndStructured(envelope: ToolEnvelope, maxTextBytes: number): string {
  const summary = summarizeEnvelope(envelope);
  const payloadObject: Record<string, unknown> = {
    status: envelope.status
  };
  if (envelope.data !== undefined) {
    payloadObject.data = envelope.data;
  }
  if (envelope.nextAction !== undefined) {
    payloadObject.nextAction = envelope.nextAction;
  }
  if (envelope.error !== undefined) {
    payloadObject.error = envelope.error;
  }

  let serializedPayload: string;
  try {
    serializedPayload = JSON.stringify(payloadObject, null, 2);
  } catch {
    return utf8Prefix(summary, maxTextBytes);
  }

  const combined = `${summary}\n\n${serializedPayload}`;
  if (Buffer.byteLength(combined, "utf8") <= maxTextBytes) {
    return combined;
  }
  const suffix = "\n... [text payload truncated; inspect structuredContent or narrow offset/limit]";
  const budget = maxTextBytes - Buffer.byteLength(suffix, "utf8");
  return budget < 0 ? utf8Prefix(summary, maxTextBytes) : `${utf8Prefix(combined, budget)}${suffix}`;
}

function utf8Prefix(text: string, limit: number): string {
  const encoded = Buffer.from(text, "utf8");
  let end = Math.max(0, Math.min(limit, encoded.length));
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1;
  return encoded.toString("utf8", 0, end);
}

function deriveResultError(tool: string, data: unknown): ToolErrorBody | undefined {
  if (!isRecord(data)) return undefined;
  const code = typeof data.code === "number" || data.code === null ? data.code : undefined;
  const stderr = typeof data.stderr === "string" ? data.stderr : "";
  const timedOut = data.timedOut === true;
  if ((tool === "exec_container" || tool === "project_task_run" || tool === "sandbox_task_status")) {
    const result = tool === "sandbox_task_status" && isRecord(data.task) ? data.task : data;
    if (isRecord(result.writeback) && result.writeback.status === "failed") {
      return {
        code: "EDIT_WRITEBACK_FAILED",
        category: "execution",
        message: String(result.writeback.message ?? "Unable to save command output"),
        retryable: false
      };
    }
  }
  if (tool === "mcp_call" && isRecord(data.upstream) && data.upstream.isError === true) {
    return {
      code: "MCP_CALL_FAILED",
      category: "execution",
      message: "The configured upstream MCP tool returned an error result.",
      retryable: false,
      details: {
        server: data.server,
        tool: data.tool
      }
    };
  }
  if (/unmanaged container/i.test(stderr)) {
    return {
      code: "SANDBOX_NAME_CONFLICT",
      category: "runtime",
      message: "The configured container name belongs to a container not managed by MCP RepoBridge.",
      retryable: false
    };
  }
  // A command that exceeded its yield is still running as a task: it has no exit
  // code yet and is reported as accepted, with the task poll as the next action.
  if (
    (tool === "exec_container" || tool === "project_task_run") &&
    code !== undefined &&
    (code !== 0 || timedOut)
  ) {
    if (SANDBOX_NOT_RUNNING_PATTERN.test(stderr)) {
      return {
        code: "SANDBOX_NOT_RUNNING",
        category: "runtime",
        message: "The configured Docker sandbox is not running.",
        retryable: true,
        recovery: {
          tool: "sandbox_start",
          arguments: {},
          reason: "Start the fixed configured sandbox, then retry the same command."
        }
      };
    }
    // The task runner reports docker-level failures as failed tasks (stderr of
    // a finished task) instead of throwing, so classify them here as well.
    if (DOCKER_DAEMON_UNAVAILABLE_PATTERN.test(stderr)) {
      return {
        code: "DOCKER_UNAVAILABLE",
        category: "runtime",
        message: "The Docker daemon is unavailable to MCP RepoBridge.",
        retryable: true
      };
    }
    if (DOCKER_EXECUTABLE_MISSING_PATTERN.test(stderr)) {
      return {
        code: "DOCKER_UNAVAILABLE",
        category: "runtime",
        message: "The Docker executable is unavailable to MCP RepoBridge.",
        retryable: false
      };
    }
    if (timedOut) {
      return {
        code: "COMMAND_TIMEOUT",
        category: "execution",
        message: "The sandbox command exceeded its configured timeout.",
        retryable: false,
        details: { exitCode: code }
      };
    }
    return {
      code: "COMMAND_FAILED",
      category: "execution",
      message: "The sandbox command exited unsuccessfully.",
      retryable: false,
      details: { exitCode: code, signal: data.signal }
    };
  }
  if ((tool === "sandbox_start" || tool === "sandbox_stop") && code !== undefined && code !== 0) {
    return {
      code: tool === "sandbox_start" ? "SANDBOX_START_FAILED" : "SANDBOX_STOP_FAILED",
      category: "runtime",
      message: `The configured sandbox could not be ${tool === "sandbox_start" ? "started" : "stopped"}.`,
      retryable: true,
      details: { exitCode: code }
    };
  }
  return undefined;
}

function deriveNextAction(tool: string, data: unknown): ToolRecovery | undefined {
  if (!isRecord(data)) return undefined;
  if (isRecovery(data.nextAction)) return data.nextAction;
  if (tool === "read_file" && typeof data.path === "string" && typeof data.nextOffset === "number") {
    return {
      tool: "read_file",
      arguments: { path: data.path, offset: data.nextOffset },
      reason: "Continue reading the truncated file from the returned byte offset."
    };
  }
  if (tool === "sandbox_status" && data.running === false) {
    return {
      tool: "sandbox_start",
      arguments: {},
      reason: "Start the fixed configured sandbox before executing commands."
    };
  }
  return undefined;
}

function isRecovery(value: unknown): value is ToolRecovery {
  return isRecord(value) && typeof value.tool === "string" && isRecord(value.arguments) && typeof value.reason === "string";
}

function classifyThrownError(tool: string, error: unknown): ToolErrorBody {
  const message = error instanceof Error ? error.message : String(error);
  const nodeCode = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
  if (error instanceof StructuredToolError) {
    return {
      code: error.toolCode,
      category: error.category,
      message: error.message,
      retryable: error.retryable,
      recovery: error.recovery,
      details: error.details
    };
  }
  if (SANDBOX_NOT_RUNNING_PATTERN.test(message)) {
    return {
      code: "SANDBOX_NOT_RUNNING",
      category: "runtime",
      message: "The configured Docker sandbox is not running.",
      retryable: true,
      recovery: {
        tool: "sandbox_start",
        arguments: {},
        reason: "Start the fixed configured sandbox, then retry the original request."
      }
    };
  }
  if (DOCKER_DAEMON_UNAVAILABLE_PATTERN.test(message)) {
    return {
      code: "DOCKER_UNAVAILABLE",
      category: "runtime",
      message: "The Docker daemon is unavailable to MCP RepoBridge.",
      retryable: true
    };
  }
  if (DOCKER_EXECUTABLE_MISSING_PATTERN.test(message)) {
    return {
      code: "DOCKER_UNAVAILABLE",
      category: "runtime",
      message: "The Docker executable is unavailable to MCP RepoBridge.",
      retryable: false
    };
  }
  if (/unmanaged container/i.test(message)) {
    return {
      code: "SANDBOX_NAME_CONFLICT",
      category: "runtime",
      message: "The configured container name belongs to a container not managed by MCP RepoBridge.",
      retryable: false
    };
  }
  if (nodeCode === "ENOENT") {
    return {
      code: "NOT_FOUND",
      category: "not_found",
      message,
      retryable: false,
      recovery: recoveryForNotFound(tool)
    };
  }
  if (nodeCode === "EACCES" || nodeCode === "EPERM") {
    return {
      code: "PERMISSION_DENIED",
      category: "permission",
      message,
      retryable: false
    };
  }
  if (error instanceof PolicyError) {
    const denied = /blocked|rejected|disabled by policy|escapes workspace|symlink escapes/i.test(message);
    return {
      code: denied ? "POLICY_DENIED" : "INVALID_ARGUMENT",
      category: denied ? "permission" : "validation",
      message,
      retryable: false
    };
  }
  if (/must be|cannot be empty|exceeds|max length|positive|unsafe glob|invalid/i.test(message)) {
    return {
      code: "INVALID_ARGUMENT",
      category: "validation",
      message,
      retryable: false
    };
  }
  return {
    code: "INTERNAL_ERROR",
    category: "internal",
    message,
    retryable: false
  };
}

function recoveryForNotFound(tool: string): ToolRecovery | undefined {
  if (tool === "read_file") {
    return {
      tool: "find_files",
      arguments: { pattern: "**/*" },
      reason: "Locate the intended workspace path before retrying the read."
    };
  }
  if (tool === "codex_task_status" || tool === "codex_task_tail" || tool === "codex_task_cancel") {
    return {
      tool: "codex_task_list",
      arguments: {},
      reason: "Refresh the available Codex task identifiers."
    };
  }
  return undefined;
}

function summarizeEnvelope(envelope: ToolEnvelope): string {
  if (envelope.status === "failed") {
    return `${envelope.meta.tool} failed [${envelope.error?.code ?? "UNKNOWN"}]: ${envelope.error?.message ?? "Unknown error"}`;
  }
  const data = isRecord(envelope.data) ? envelope.data : undefined;
  if (data && (envelope.meta.tool === "codex_task_status" || envelope.meta.tool === "codex_task_tail")) {
    const task = isRecord(data.task) ? data.task : data;
    const state = `Task ${String(task.id ?? task.taskId)} is ${String(task.status)}.`;
    const approval = task.awaitingLocalApproval;
    const wait = isRecord(approval)
      ? ` Waiting for local approval in Studio (${String(approval.kind ?? "operation")})${approval.since ? " since " + String(approval.since) : ""}.` : "";
    const failure = task.providerId && task.status === "failed" && isRecord(task.result) ? task.result.stderrTail : undefined;
    return [state + wait, failure, envelope.nextAction?.reason].filter(Boolean).join(" ");
  }
  if (envelope.meta.tool === "workspace_edit" && data && Array.isArray(data.changes)) {
    const paths = data.changes.map((change) => isRecord(change) ? String(change.path) : "").join(", ");
    return `Saved ${data.changes.length} workspace files (${String(data.changeId)}). ${paths}`;
  }
  if (envelope.meta.tool === "read_file" && data) {
    return `Read ${String(data.path ?? "file")} (${String(data.bytesRead ?? 0)} bytes${data.truncated ? ", truncated" : ""}).`;
  }
  if (envelope.meta.tool === "read_files" && data && Array.isArray(data.results)) {
    return `Read ${data.results.length} workspace files (${String(data.totalBytes ?? 0)} bytes${data.truncated ? ", continuation available" : ""}).`;
  }
  if (envelope.meta.tool === "list_directory" && data && Array.isArray(data.entries)) {
    return `Listed ${data.entries.length} workspace entries${data.truncated ? " (truncated)" : ""}.`;
  }
  if (envelope.meta.tool === "grep_files" && data && Array.isArray(data.matches)) {
    return `Found ${data.matches.length} text matches${data.truncated ? " (truncated)" : ""}.`;
  }
  if (envelope.meta.tool === "find_files" && data && Array.isArray(data.results)) {
    return `Found ${data.results.length} workspace paths${data.truncated ? " (truncated)" : ""}.`;
  }
  if (data && ["exec_container", "project_task_run", "sandbox_task_status"].includes(envelope.meta.tool)) {
    const result = isRecord(data.task) ? data.task : data;
    if (typeof result.snapshotId === "string") {
      const state = data.accepted ? "running" : String(result.status);
      const writeback = isRecord(result.writeback) ? ` Output ${String(result.writeback.status)}.` : "";
      return `Sandbox task ${String(result.taskId ?? result.id)} is ${state}. Snapshot ${result.snapshotId}.${writeback}`;
    }
  }
  if (envelope.meta.tool === "exec_container" && data) {
    if (data.accepted === true) return `Sandbox command is running as task ${String(data.taskId ?? "unknown")}.`;
    return `Sandbox command completed with exit code ${String(data.code ?? "unknown")}.`;
  }
  if (envelope.meta.tool === "project_task_list" && data) {
    return `Discovered ${String(data.count ?? 0)} project tasks.`;
  }
  if (envelope.meta.tool === "project_task_run" && data) {
    if (data.accepted === true) return `Project task is running as sandbox task ${String(data.taskId ?? "unknown")}.`;
    return `Project task completed with exit code ${String(data.code ?? "unknown")}.`;
  }
  if (envelope.meta.tool === "sandbox_status" && data) {
    return data.running === true ? "Sandbox is running." : "Sandbox is not running.";
  }
  if (envelope.meta.tool === "workspace_bootstrap" && data) {
    return data.ready === true ? "Workspace runtime is ready." : "Workspace runtime needs setup; follow nextAction.";
  }
  if (envelope.meta.tool === "extension_discover" && data) {
    return `Discovered ${String(data.count ?? 1)} configured ${String(data.kind ?? "extension")} item(s).`;
  }
  if (envelope.meta.tool === "skill_read" && data) {
    return `Read configured Skill ${String(isRecord(data.skill) ? data.skill.name : "instructions")} (${String(data.bytesRead ?? 0)} bytes).`;
  }
  if (envelope.meta.tool === "mcp_call" && data) {
    return `Configured MCP call ${String(data.server ?? "server")}/${String(data.tool ?? "tool")} completed.`;
  }
  return `${envelope.meta.tool} succeeded.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
