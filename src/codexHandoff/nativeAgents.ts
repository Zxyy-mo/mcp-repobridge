import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { AgentId } from "../config/config.js";
import { mergeToolCall, type ToolCallInfo } from "./permissionDetails.js";

export type AgentProtocol = "acp" | "codex-app-server" | "claude-stream-json";

export type LocalApprovalDecision = "allow" | "deny" | "cancel";

export type NativeSessionContext = {
  stdin: Writable;
  stdout: Readable;
  workspaceRoot: string;
  prompt: string;
  maxMessageBytes: number;
  signal: AbortSignal;
  isCanceled: () => boolean;
  progress: (message: string) => void;
  appendText: (chunk: string) => void;
  hasText: () => boolean;
  setCancelTurn: (handler: () => Promise<void>) => void;
  requestApproval: (call: ToolCallInfo) => Promise<LocalApprovalDecision>;
};

export type NativeSessionOutcome = {
  ok: boolean;
  canceled: boolean;
  ending: string;
};

export function detectAgentProtocol(provider: AgentId, executable: string): AgentProtocol {
  if (provider === "agy") return "acp";
  const normalized = executable.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("fixturehandoffagent")) return "acp";
  if (provider === "codex") {
    return normalized.includes("codex-acp") ? "acp" : "codex-app-server";
  }
  if (provider === "claude") {
    return normalized.includes("claude-agent-acp") ? "acp" : "claude-stream-json";
  }
  return "acp";
}

export function agentLaunchArgs(provider: AgentId, executable: string, isJs: boolean): string[] {
  const prefix = isJs ? [executable] : [];
  const protocol = detectAgentProtocol(provider, executable);
  if (protocol === "codex-app-server") {
    return [...prefix, "app-server", "--stdio"];
  }
  if (protocol === "claude-stream-json") {
    return [
      ...prefix,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--verbose"
    ];
  }
  return [...prefix, ...(provider === "agy" ? ["acp", "--sandbox"] : [])];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJsonLine(stdin: Writable, payload: unknown): void {
  if (stdin.destroyed || stdin.writableEnded) return;
  stdin.write(`${JSON.stringify(payload)}\n`);
}

function attachNdjsonReader(
  stdout: Readable,
  maxLineBytes: number,
  onMessage: (message: Record<string, unknown>) => void,
  onClose: (error?: Error) => void
): () => void {
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let closed = false;

  const finish = (error?: Error) => {
    if (closed) return;
    closed = true;
    pendingChunks = [];
    pendingBytes = 0;
    cleanup();
    onClose(error);
  };

  const emitLine = (lineBuf: Buffer) => {
    const trimmedLen = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
    if (trimmedLen === 0) return;
    if (trimmedLen > maxLineBytes) {
      finish(new Error(`Agent output line exceeded maximum message size (${trimmedLen} > ${maxLineBytes} bytes)`));
      return;
    }
    const line = lineBuf.subarray(0, trimmedLen).toString("utf8").trim();
    if (!line) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) onMessage(parsed);
    } catch {
      // Ignore non-JSON diagnostic lines on stdout.
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let offset = 0;
    while (offset < buf.length && !closed) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const rest = offset === 0 ? buf : buf.subarray(offset);
        pendingBytes += rest.length;
        if (pendingBytes > maxLineBytes) {
          finish(new Error(`Agent output line exceeded maximum message size (> ${maxLineBytes} bytes)`));
          return;
        }
        pendingChunks.push(rest);
        break;
      }
      const segment = buf.subarray(offset, nl);
      const totalLen = pendingBytes + segment.length;
      if (totalLen > maxLineBytes) {
        finish(new Error(`Agent output line exceeded maximum message size (${totalLen} > ${maxLineBytes} bytes)`));
        return;
      }
      const fullLine = pendingChunks.length > 0
        ? Buffer.concat([...pendingChunks, segment], totalLen)
        : segment;
      pendingChunks = [];
      pendingBytes = 0;
      emitLine(fullLine);
      offset = nl + 1;
    }
  };

  const onEnd = () => {
    if (closed) return;
    if (pendingBytes > 0) {
      const tail = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes);
      pendingChunks = [];
      pendingBytes = 0;
      emitLine(tail);
    }
    finish();
  };

  const onError = (error: Error) => finish(error);

  const cleanup = () => {
    stdout.off("data", onData);
    stdout.off("end", onEnd);
    stdout.off("close", onEnd);
    stdout.off("error", onError);
  };

  stdout.on("data", onData);
  stdout.on("end", onEnd);
  stdout.on("close", onEnd);
  stdout.on("error", onError);
  return cleanup;
}

// ---- Native Codex App Server driver (`codex app-server --stdio`) ----------

function formatCommandValue(command: unknown): string | undefined {
  if (typeof command === "string" && command.trim()) return command;
  if (Array.isArray(command)) {
    const parts = command.filter((part): part is string => typeof part === "string" && part.length > 0);
    return parts.length > 0 ? parts.join(" ") : undefined;
  }
  return undefined;
}

function extractCodexFileChanges(rawChanges: unknown): {
  locations: Array<{ path: string }>;
  content: Array<{ type: string; path: string; newText: string }>;
  kind?: string;
} {
  const locations: Array<{ path: string }> = [];
  const content: Array<{ type: string; path: string; newText: string }> = [];
  let entryCount = 0;
  let hasDelete = false;
  let hasMove = false;

  const inspectEntry = (entryPath: string | undefined, entry: Record<string, unknown>) => {
    entryCount += 1;
    const filePath =
      entryPath ??
      (typeof entry.path === "string" ? entry.path : undefined) ??
      (typeof entry.filePath === "string" ? entry.filePath : undefined);
    if (filePath) locations.push({ path: filePath });

    const rawKind =
      typeof entry.kind === "string"
        ? entry.kind
        : isRecord(entry.kind) && typeof entry.kind.type === "string"
          ? entry.kind.type
          : typeof entry.type === "string"
            ? entry.type
            : undefined;
    if (rawKind && /delete|remove/i.test(rawKind)) hasDelete = true;
    if (rawKind && /move|rename/i.test(rawKind)) hasMove = true;
    if (isRecord(entry.kind) && typeof entry.kind.move_path === "string") {
      hasMove = true;
      locations.push({ path: entry.kind.move_path });
    }

    const diffText =
      typeof entry.diff === "string"
        ? entry.diff
        : typeof entry.unified_diff === "string"
          ? entry.unified_diff
          : typeof entry.content === "string"
            ? entry.content
            : undefined;
    if (filePath && diffText) {
      content.push({ type: "diff", path: filePath, newText: diffText });
    }
  };

  if (Array.isArray(rawChanges)) {
    for (const item of rawChanges) {
      if (isRecord(item)) inspectEntry(undefined, item);
    }
  } else if (isRecord(rawChanges)) {
    for (const [key, value] of Object.entries(rawChanges)) {
      if (isRecord(value)) inspectEntry(key, value);
    }
  }

  const kind = entryCount === 0 ? undefined : hasDelete ? "delete" : hasMove ? "move" : "edit";
  return { locations, content, kind };
}

function codexItemToToolCall(item: Record<string, unknown>): ToolCallInfo | undefined {
  const id = typeof item.id === "string" ? item.id : undefined;
  const type = typeof item.type === "string" ? item.type : undefined;
  if (!id || !type) return undefined;

  if (type === "commandExecution") {
    const cmd = formatCommandValue(item.command);
    return {
      toolCallId: id,
      kind: "execute",
      name: "commandExecution",
      title: cmd ? `Run: ${cmd.slice(0, 120)}` : "Run command",
      rawInput: {
        ...(cmd ? { CommandLine: cmd } : {}),
        ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {})
      }
    };
  }
  if (type === "fileChange") {
    const parsed = extractCodexFileChanges(item.changes);
    return {
      toolCallId: id,
      kind: parsed.kind,
      name: "fileChange",
      title: parsed.locations.length
        ? `Edit ${parsed.locations.map((l) => l.path).slice(0, 3).join(", ")}`
        : "Edit workspace files",
      locations: parsed.locations,
      content: parsed.content
    };
  }
  return undefined;
}

export async function runCodexAppServerSession(ctx: NativeSessionContext): Promise<NativeSessionOutcome> {
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const toolCalls = new Map<string, ToolCallInfo>();
  let threadId: string | undefined;
  let activeTurnId: string | undefined;
  let activeAgentMessageId: string | undefined;
  let streamedAgentMessageIds = new Set<string>();
  const earlyCompletions: Array<{ threadId?: string; turnId?: string; status: string }> = [];

  let resolveTurn!: (outcome: NativeSessionOutcome) => void;
  let rejectTurn!: (error: Error) => void;
  const turnFinished = new Promise<NativeSessionOutcome>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  // Prevent Node 24 unhandledRejection crashes if EOF/abort fails the session before turnFinished is awaited.
  void turnFinished.catch(() => undefined);
  let settled = false;
  const finishTurn = (outcome: NativeSessionOutcome) => {
    if (settled) return;
    settled = true;
    resolveTurn(outcome);
  };
  const failTurn = (error: Error) => {
    if (settled) return;
    settled = true;
    rejectTurn(error);
  };

  const sendRequest = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      if (ctx.signal.aborted) {
        reject(new Error("Task aborted"));
        return;
      }
      const id = nextId++;
      pending.set(id, {
        resolve: (value) => resolve(isRecord(value) ? value : {}),
        reject
      });
      writeJsonLine(ctx.stdin, { jsonrpc: "2.0", id, method, params });
    });

  const sendNotification = (method: string, params: Record<string, unknown> = {}) => {
    writeJsonLine(ctx.stdin, { jsonrpc: "2.0", method, params });
  };

  const sendResponse = (id: unknown, result: Record<string, unknown>) => {
    writeJsonLine(ctx.stdin, { jsonrpc: "2.0", id, result });
  };

  const handleTurnCompleted = (completedThreadId: string | undefined, completedTurnId: string | undefined, status: string) => {
    if (threadId && completedThreadId && completedThreadId !== threadId) return;
    if (!activeTurnId) {
      earlyCompletions.push({ threadId: completedThreadId, turnId: completedTurnId, status });
      return;
    }
    if (completedTurnId && completedTurnId !== activeTurnId) return;
    if (status === "inProgress") return;
    const isCanceled = status === "interrupted" || status === "cancelled" || ctx.isCanceled();
    finishTurn({
      ok: status === "completed" && !ctx.signal.aborted,
      canceled: isCanceled,
      ending: `Codex stop reason: ${["completed", "failed", "interrupted", "cancelled"].includes(status) ? status : "unknown"}`
    });
  };

  const handleServerRequest = async (id: unknown, method: string, params: Record<string, unknown>) => {
    ctx.signal.throwIfAborted();

    if (method === "item/commandExecution/requestApproval") {
      const itemId = typeof params.itemId === "string" ? params.itemId : randomUUID();
      const cmd = formatCommandValue(params.command);
      const rawInput: Record<string, unknown> = {
        ...(cmd ? { CommandLine: cmd } : {}),
        ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
        ...(typeof params.reason === "string" && params.reason ? { reason: params.reason } : {})
      };
      const call = mergeToolCall(toolCalls.get(itemId), {
        toolCallId: itemId,
        kind: "execute",
        name: "commandExecution",
        title: cmd ? `Run: ${cmd.slice(0, 120)}` : (typeof params.reason === "string" && params.reason ? params.reason : "Run command"),
        rawInput
      });
      const decision = await ctx.requestApproval(call);
      const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : [];
      const rejectChoice = decision === "deny" && available.includes("decline") ? "decline" : "cancel";
      sendResponse(id, { decision: decision === "allow" ? "accept" : rejectChoice });
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      const itemId = typeof params.itemId === "string" ? params.itemId : randomUUID();
      const cached = toolCalls.get(itemId);
      const extracted = extractCodexFileChanges(params.changes);
      const grantLocations =
        extracted.locations.length === 0 && !cached?.locations?.length && typeof params.grantRoot === "string" && params.grantRoot
          ? [{ path: params.grantRoot }]
          : extracted.locations;
      const merged = mergeToolCall(cached, {
        toolCallId: itemId,
        ...(extracted.kind ? { kind: extracted.kind } : {}),
        name: "fileChange",
        title:
          typeof params.reason === "string" && params.reason
            ? params.reason
            : grantLocations.length
              ? `Edit ${grantLocations.map((l) => l.path).slice(0, 3).join(", ")}`
              : cached?.title ?? "Edit workspace files",
        ...(grantLocations.length ? { locations: grantLocations } : {}),
        ...(extracted.content.length ? { content: extracted.content } : {}),
        ...(typeof params.reason === "string" && params.reason ? { rawInput: { reason: params.reason } } : {})
      });
      // Without concrete change metadata from either item/started or requestApproval, fall back
      // to "other" so automatic workspace-edit approval never silently accepts an unknown file op.
      const call: ToolCallInfo = merged.kind ? merged : { ...merged, kind: "other" };
      const decision = await ctx.requestApproval(call);
      sendResponse(id, { decision: decision === "allow" ? "accept" : "cancel" });
      return;
    }

    if (method === "item/permissions/requestApproval") {
      ctx.progress("Permission declined: unsupported Codex additional permission request");
      sendResponse(id, { permissions: {}, scope: "turn" });
      return;
    }

    // Fail-closed for interactive elicitation or unknown server requests.
    ctx.progress(`Permission declined: unsupported Codex request (${method})`);
    writeJsonLine(ctx.stdin, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported request: ${method}` }
    });
  };

  const detach = attachNdjsonReader(
    ctx.stdout,
    ctx.maxMessageBytes,
    (msg) => {
      const hasId = msg.id !== undefined && msg.id !== null;
      const hasMethod = typeof msg.method === "string";

      // Response to our request
      if (hasId && !hasMethod) {
        const key = Number(msg.id);
        const entry = pending.get(key);
        if (!entry) return;
        pending.delete(key);
        if (isRecord(msg.error)) {
          const err = new Error(typeof msg.error.message === "string" ? msg.error.message : "Codex RPC error") as Error & { code?: unknown };
          err.code = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      const params = isRecord(msg.params) ? msg.params : {};

      // Server -> client request
      if (hasId && hasMethod) {
        const method = msg.method as string;
        void handleServerRequest(msg.id, method, params).catch(() => {
          if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
            sendResponse(msg.id, { decision: "cancel" });
            return;
          }
          const error = ctx.signal.aborted
            ? { code: -32000, message: "Task aborted" }
            : { code: -32603, message: "Server request handling failed" };
          writeJsonLine(ctx.stdin, { jsonrpc: "2.0", id: msg.id, error });
        });
        return;
      }

      if (!hasMethod) return;
      const method = msg.method as string;

      if (method === "item/agentMessage/delta") {
        if (typeof params.delta === "string" && params.delta) {
          const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
          if (itemId && itemId !== activeAgentMessageId) {
            if (ctx.hasText()) ctx.appendText("\n\n");
            activeAgentMessageId = itemId;
          }
          if (itemId) streamedAgentMessageIds.add(itemId);
          ctx.appendText(params.delta);
        }
        return;
      }

      if (method === "item/started" || method === "item/completed") {
        const item = isRecord(params.item) ? params.item : undefined;
        if (!item) return;
        if (method === "item/completed" && item.type === "agentMessage" && typeof item.text === "string" && item.text) {
          const itemId = typeof item.id === "string" ? item.id : undefined;
          const alreadyStreamed = itemId ? streamedAgentMessageIds.has(itemId) : ctx.hasText();
          if (!alreadyStreamed) {
            if (ctx.hasText()) ctx.appendText("\n\n");
            if (itemId) activeAgentMessageId = itemId;
            ctx.appendText(item.text);
          }
        }
        const call = codexItemToToolCall(item);
        if (call) {
          const prev = toolCalls.get(call.toolCallId);
          toolCalls.delete(call.toolCallId);
          toolCalls.set(call.toolCallId, mergeToolCall(prev, call));
          if (toolCalls.size > 200) toolCalls.delete(toolCalls.keys().next().value!);
          ctx.progress(`${method === "item/started" ? "tool_call" : "tool_call_update"} ${call.kind ?? "tool"} ${method === "item/started" ? "in_progress" : "completed"}`);
        }
        return;
      }

      if (method === "turn/completed") {
        const turn = isRecord(params.turn) ? params.turn : {};
        const status = typeof turn.status === "string" ? turn.status : "failed";
        handleTurnCompleted(
          typeof params.threadId === "string" ? params.threadId : undefined,
          typeof turn.id === "string" ? turn.id : undefined,
          status
        );
      }
    },
    (error) => {
      for (const entry of pending.values()) {
        entry.reject(error ?? new Error("Codex app-server closed unexpectedly"));
      }
      pending.clear();
      failTurn(error ?? new Error("Codex app-server exited before turn completed"));
    }
  );

  const onAbort = () => {
    for (const entry of pending.values()) {
      entry.reject(new Error("Task aborted"));
    }
    pending.clear();
    failTurn(new Error("Task aborted"));
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });

  try {
    ctx.progress("Starting codex (native app-server)");
    await sendRequest("initialize", {
      clientInfo: { name: "mcp-repobridge", version: "0.4.0" },
      capabilities: { experimentalApi: true }
    });
    sendNotification("initialized", {});
    ctx.signal.throwIfAborted();

    const startedThread = await sendRequest("thread/start", {
      cwd: ctx.workspaceRoot,
      approvalPolicy: "on-request",
      sandbox: "workspace-write"
    });
    const threadObj = isRecord(startedThread.thread) ? startedThread.thread : undefined;
    threadId =
      (typeof threadObj?.id === "string" ? threadObj.id : undefined) ??
      (typeof startedThread.threadId === "string" ? startedThread.threadId : undefined);
    if (!threadId) throw new Error("Codex app-server returned no thread ID");

    ctx.setCancelTurn(async () => {
      if (threadId && activeTurnId) {
        await sendRequest("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => undefined);
      }
    });
    ctx.signal.throwIfAborted();

    ctx.progress("Session ready; prompt sent");
    const startedTurn = await sendRequest("turn/start", {
      threadId,
      input: [{ type: "text", text: ctx.prompt }]
    });
    const turnObj = isRecord(startedTurn.turn) ? startedTurn.turn : undefined;
    activeTurnId =
      (typeof turnObj?.id === "string" ? turnObj.id : undefined) ??
      (typeof startedTurn.turnId === "string" ? startedTurn.turnId : undefined);

    const early = earlyCompletions.find((item) => !activeTurnId || !item.turnId || item.turnId === activeTurnId);
    if (early) {
      handleTurnCompleted(early.threadId, early.turnId, early.status);
    }

    return await turnFinished;
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
    detach();
  }
}

// ---- Native Claude Code CLI driver (`claude -p --input/output-format stream-json`) ----

function claudeToolKind(toolName: string): string | undefined {
  const lower = toolName.toLowerCase();
  if (lower === "bash" || lower === "execute" || lower === "shell") return "execute";
  if (lower === "edit" || lower === "write" || lower === "multiedit" || lower === "notebookedit") return "edit";
  if (lower === "read" || lower === "ls") return "read";
  if (lower === "glob" || lower === "grep") return "search";
  if (lower === "webfetch" || lower === "websearch") return "fetch";
  if (lower.includes("delete") || lower.includes("remove")) return "delete";
  return undefined;
}

function claudeToolToToolCall(
  toolUseId: string,
  toolName: string,
  rawInput: unknown,
  title?: string,
  description?: string
): ToolCallInfo {
  const input = isRecord(rawInput) ? rawInput : undefined;
  const kind = claudeToolKind(toolName);
  const content: Array<{ type: string; path: string; oldText?: string; newText: string }> = [];
  const locations: Array<{ path: string }> = [];

  const filePath =
    typeof input?.file_path === "string"
      ? input.file_path
      : typeof input?.path === "string"
        ? input.path
        : typeof input?.notebook_path === "string"
          ? input.notebook_path
          : undefined;
  if (filePath) locations.push({ path: filePath });

  if (toolName === "Write" && filePath && typeof input?.content === "string") {
    content.push({ type: "diff", path: filePath, newText: input.content });
  } else if (toolName === "MultiEdit" && filePath && Array.isArray(input?.edits)) {
    for (const edit of input.edits.slice(0, 3)) {
      if (isRecord(edit) && typeof edit.new_string === "string") {
        content.push({
          type: "diff",
          path: filePath,
          ...(typeof edit.old_string === "string" ? { oldText: edit.old_string } : {}),
          newText: edit.new_string
        });
      }
    }
  }

  let normalizedInput: unknown = rawInput;
  if (toolName === "Bash" && input && typeof input.command === "string") {
    normalizedInput = {
      CommandLine: input.command,
      ...(typeof input.description === "string" && input.description ? { description: input.description } : {})
    };
  }

  const fallbackTitle =
    toolName === "Bash" && input && typeof input.command === "string"
      ? `Run: ${input.command.slice(0, 120)}`
      : filePath
        ? `${toolName} ${filePath}`
        : toolName;

  return {
    toolCallId: toolUseId,
    kind,
    name: toolName,
    title: title || description || fallbackTitle,
    ...(locations.length ? { locations } : {}),
    ...(content.length ? { content } : {}),
    rawInput: normalizedInput
  };
}

export async function runClaudeStreamJsonSession(ctx: NativeSessionContext): Promise<NativeSessionOutcome> {
  const initRequestId = randomUUID();
  const toolCalls = new Map<string, ToolCallInfo>();

  let resolveInit!: () => void;
  let rejectInit!: (error: Error) => void;
  let initSettled = false;
  const initReady = new Promise<void>((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
  });

  let resolveResult!: (outcome: NativeSessionOutcome) => void;
  let rejectResult!: (error: Error) => void;
  let resultSettled = false;
  const resultFinished = new Promise<NativeSessionOutcome>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // Prevent Node 24 unhandledRejection crashes if EOF/abort occurs during initialize before resultFinished is awaited.
  void resultFinished.catch(() => undefined);

  const finishInit = (error?: Error) => {
    if (initSettled) return;
    initSettled = true;
    if (error) rejectInit(error);
    else resolveInit();
  };

  const finishResult = (outcome: NativeSessionOutcome) => {
    if (resultSettled) return;
    resultSettled = true;
    resolveResult(outcome);
  };

  const failResult = (error: Error) => {
    if (resultSettled) return;
    resultSettled = true;
    rejectResult(error);
  };

  const handleControlRequest = async (msg: Record<string, unknown>) => {
    const requestId = typeof msg.request_id === "string" ? msg.request_id : "";
    const req = isRecord(msg.request) ? msg.request : {};
    const subtype = typeof req.subtype === "string" ? req.subtype : "";
    if (!requestId) return;

    if (subtype !== "can_use_tool") {
      writeJsonLine(ctx.stdin, {
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Unsupported control request: ${subtype}`
        }
      });
      return;
    }

    const toolName = typeof req.tool_name === "string" ? req.tool_name : "Tool";
    const toolUseId = typeof req.tool_use_id === "string" ? req.tool_use_id : requestId;
    if (toolName === "AskUserQuestion") {
      ctx.progress("Declined interactive AskUserQuestion in unattended worker");
      writeJsonLine(ctx.stdin, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            behavior: "deny",
            toolUseID: toolUseId,
            message: "This background worker is non-interactive. Do not call AskUserQuestion. Continue with a reasonable default or list the options, trade-offs, and your recommendation in your final text response for the main conversation to decide."
          }
        }
      });
      return;
    }
    const inputObj = isRecord(req.input) ? req.input : {};
    const call = mergeToolCall(
      toolCalls.get(toolUseId),
      claudeToolToToolCall(
        toolUseId,
        toolName,
        inputObj,
        typeof req.title === "string" ? req.title : undefined,
        typeof req.description === "string" ? req.description : undefined
      )
    );

    const decision = await ctx.requestApproval(call);
    if (decision === "allow") {
      writeJsonLine(ctx.stdin, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            behavior: "allow",
            updatedInput: inputObj,
            toolUseID: toolUseId
          }
        }
      });
    } else {
      const canceled = ctx.isCanceled() || decision === "cancel";
      writeJsonLine(ctx.stdin, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: {
            behavior: "deny",
            message: canceled ? "Task canceled" : "Denied by local Studio operator",
            ...(canceled ? { interrupt: true } : {}),
            toolUseID: toolUseId
          }
        }
      });
    }
  };

  const detach = attachNdjsonReader(
    ctx.stdout,
    ctx.maxMessageBytes,
    (msg) => {
      const type = typeof msg.type === "string" ? msg.type : "";

      if (type === "control_response") {
        const resp = isRecord(msg.response) ? msg.response : {};
        if (resp.request_id === initRequestId) {
          if (resp.subtype === "success") finishInit();
          else finishInit(new Error(typeof resp.error === "string" ? resp.error : "Claude initialization failed"));
        }
        return;
      }

      if (type === "control_request") {
        void handleControlRequest(msg).catch(() => {
          if (typeof msg.request_id === "string") {
            writeJsonLine(ctx.stdin, {
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: { behavior: "deny", message: "Permission handling failed" }
              }
            });
          }
        });
        return;
      }

      if (type === "assistant") {
        const message = isRecord(msg.message) ? msg.message : undefined;
        if (message?.stop_reason === "max_tokens") ctx.progress("Model reached max_tokens; waiting for continuation");
        const content = Array.isArray(message?.content) ? message.content : [];
        for (const block of content) {
          if (!isRecord(block)) continue;
          if (block.type === "text" && typeof block.text === "string" && block.text) {
            if (ctx.hasText()) ctx.appendText("\n\n");
            ctx.appendText(block.text);
          } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
            const call = claudeToolToToolCall(block.id, block.name, block.input);
            const prev = toolCalls.get(call.toolCallId);
            toolCalls.delete(call.toolCallId);
            toolCalls.set(call.toolCallId, mergeToolCall(prev, call));
            if (toolCalls.size > 200) toolCalls.delete(toolCalls.keys().next().value!);
            ctx.progress(`tool_call ${call.kind ?? "tool"} in_progress`);
          }
        }
        return;
      }

      if (type === "result") {
        if (!ctx.hasText() && typeof msg.result === "string" && msg.result) {
          ctx.appendText(msg.result);
        }
        const subtype = typeof msg.subtype === "string" ? msg.subtype : (msg.is_error ? "error" : "success");
        const isError = msg.is_error === true;
        const isCanceled = subtype === "interrupted" || subtype === "cancelled" || ctx.isCanceled();
        finishResult({
          ok: !isError && subtype === "success" && !ctx.signal.aborted,
          canceled: isCanceled,
          ending: `Claude stop reason: ${["success", "error", "error_during_execution", "error_max_turns",
            "error_max_budget_usd", "error_max_structured_output_retries", "interrupted", "cancelled"].includes(subtype) ? subtype : "unknown"}`
        });
      }
    },
    (error) => {
      const err = error ?? new Error("Claude CLI exited before completing task");
      finishInit(err);
      failResult(err);
    }
  );

  const onAbort = () => {
    const err = new Error("Task aborted");
    finishInit(err);
    failResult(err);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });

  try {
    ctx.progress("Starting claude (native CLI)");
    writeJsonLine(ctx.stdin, {
      type: "control_request",
      request_id: initRequestId,
      request: { subtype: "initialize" }
    });
    await initReady;
    ctx.signal.throwIfAborted();

    ctx.setCancelTurn(async () => {
      writeJsonLine(ctx.stdin, {
        type: "control_request",
        request_id: randomUUID(),
        request: { subtype: "interrupt" }
      });
    });

    ctx.progress("Session ready; prompt sent");
    writeJsonLine(ctx.stdin, {
      type: "user",
      message: { role: "user", content: ctx.prompt }
    });

    return await resultFinished;
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
    detach();
  }
}
