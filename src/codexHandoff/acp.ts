import { client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RuntimeConfig } from "../config/config.js";
import { openRegularFile } from "../utils/safeFile.js";
import { ownWindowsTree } from "../utils/windowsJob.js";
import { captureGitWorkspaceState } from "../utils/workspaceRevision.js";
import { isInside } from "./privateState.js";
import {
  agentLaunchArgs,
  detectAgentProtocol,
  runClaudeStreamJsonSession,
  runCodexAppServerSession,
  type LocalApprovalDecision
} from "./nativeAgents.js";
import { describePermission, isWorkspaceFileEdit, mergeToolCall, publicPermissionKind, type ToolCallInfo } from "./permissionDetails.js";
import { ensureQueuePaths, readApprovalPolicy, readCodexTask, updateTaskPermission, type CodexTask } from "./taskStore.js";

class PreflightError extends Error {}

const MIN_AGENT_PROTOCOL_BYTES = 1024 * 1024 * 1024; // 1 GiB stdout wire fuse for long production sessions
const MAX_AGENT_STDERR_BYTES = 32 * 1024 * 1024; // 32 MiB separate stderr diagnostic fuse
const MIN_AGENT_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MiB single JSON-RPC frame cap

export function tailUtf8Bytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(value, "utf8");
  if (buf.length <= maxBytes) return { text: value, truncated: false };
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte character.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

export function rememberToolCall(toolCalls: Map<string, ToolCallInfo>, update: ToolCallInfo): void {
  const prev = toolCalls.get(update.toolCallId);
  toolCalls.delete(update.toolCallId);
  toolCalls.set(update.toolCallId, mergeToolCall(prev, update));
  if (toolCalls.size > 200) toolCalls.delete(toolCalls.keys().next().value!);
}

export async function runAcpTask(config: RuntimeConfig, task: CodexTask, prompt: string, env: NodeJS.ProcessEnv, stop?: AbortSignal):
Promise<NonNullable<CodexTask["result"]>> {
  const settings = config.codexHandoff;
  const { logsDir, workspaceRoot } = await ensureQueuePaths(config);
  const logPath = `logs/${task.id}.log`;
  const log = await openRegularFile(path.join(logsDir, `${task.id}.log`), {
    flags: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, privateOwner: true, singleLink: true
  });
  let written = 0, stdoutReceived = 0, stderrReceived = 0, timedOut = false, protocolExceeded = false, textTrimmed = false, canceled = false, ok = false, spawned = false;
  let ending = "Agent did not complete", text = "", sessionId: string | undefined;
  let interruptedApproval: { kind: string; since: number } | undefined;
  let permissionTurn = Promise.resolve(), closed = false;
  let writes = Promise.resolve(), terminate: (() => void) | undefined, cancelTurn: (() => Promise<void>) | undefined;
  const maxProtocolBytes = Math.max(settings.maxResultBytes * 256, MIN_AGENT_PROTOCOL_BYTES);
  const maxMessageBytes = Math.max(settings.maxResultBytes, MIN_AGENT_MESSAGE_BYTES);
  const maxTextBufferBytes = Math.max(settings.maxResultBytes * 2, 1024 * 1024);
  const appendText = (chunk: string) => {
    if (!chunk) return;
    text += chunk;
    if (text.length > maxTextBufferBytes) {
      text = tailUtf8Bytes(text, settings.maxResultBytes).text;
      textTrimmed = true;
    }
  };
  const abort = new AbortController();
  let abortedAt: number | undefined;
  const progress = (message: string, force = false) => {
    const line = `${new Date().toISOString()} ${message}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    if (!force && written + bytes > settings.maxResultBytes) return;
    written += bytes;
    writes = writes.then(() => log.writeFile(line)).catch(() => abort.abort());
  };
  const cancel = () => { canceled = true; abort.abort(); };
  const deadline = setTimeout(() => {
    if (abort.signal.aborted) return;
    timedOut = true;
    abort.abort();
  }, settings.taskTimeoutMs);
  let checking = false;
  const poll = setInterval(async () => {
    if (checking || abort.signal.aborted) return;
    checking = true;
    try {
      const latest = await readCodexTask(config, task.id);
      if (latest.cancellation || latest.claimId !== task.claimId) cancel();
    } catch { abort.abort(); }
    finally { checking = false; }
  }, settings.cancellationPollIntervalMs);
  let grace: NodeJS.Timeout | undefined;
  abort.signal.addEventListener("abort", () => {
    abortedAt = Date.now();
    void cancelTurn?.().catch(() => undefined);
    grace = setTimeout(() => terminate?.(), settings.cancellationGraceMs);
  }, { once: true });
  stop?.addEventListener("abort", cancel, { once: true });
  try {
    const provider = task.providerId!;
    const configured = settings.agents?.[provider];
    if (config.safetyMode !== "sandbox-plus-handoff" || !configured ||
      createHash("sha256").update(configured).digest("hex") !== task.providerRevision) throw new PreflightError("Local provider configuration changed");
    const executable = await fs.realpath(configured);
    if (isInside(workspaceRoot, executable) || isInside(workspaceRoot, fileURLToPath(import.meta.url)) ||
      !(await fs.stat(executable)).isFile()) {
      throw new PreflightError("The agent and RepoBridge installation must be outside the task workspace (cannot run local Agent tasks against RepoBridge's own folder)");
    }
    const js = /\.(?:c|m)?js$/i.test(executable);
    if (process.platform === "win32" && !js && !/\.exe$/i.test(executable)) {
      throw new PreflightError("Select a native .exe or JavaScript entry, not a shell shim");
    }
    const protocol = detectAgentProtocol(provider, executable);
    const command = js ? process.execPath : executable;
    const args = agentLaunchArgs(provider, executable, js);
    if (stop?.aborted || (await readCodexTask(config, task.id)).cancellation) cancel();
    abort.signal.throwIfAborted();
    const opts = { cwd: workspaceRoot, env, windowsHide: true };
    const launcherUrl = new URL("../cli/agentLauncher.js", import.meta.url);
    const resolvedLauncher = existsSync(launcherUrl)
      ? launcherUrl
      : new URL("../../dist/cli/agentLauncher.js", import.meta.url);
    const child = process.platform === "win32"
      ? fork(resolvedLauncher, [command, ...args], { ...opts, execArgv: [], silent: true })
      : spawn(command, args, { ...opts, shell: false, detached: true });
    child.on("error", () => abort.abort());
    if (!child.pid) throw new PreflightError("Agent executable did not start");
    spawned = true;
    if (process.platform === "win32") {
      try { terminate = ownWindowsTree(child.pid); child.send!("start"); }
      catch (e) { child.kill(); throw e; }
    } else {
      terminate = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } };
    }
    const stdoutBudget = (chunk: Buffer) => {
      stdoutReceived += chunk.length;
      if (stdoutReceived > maxProtocolBytes && !protocolExceeded) { protocolExceeded = true; abort.abort(); terminate?.(); }
    };
    const stderrBudget = (chunk: Buffer) => {
      stderrReceived += chunk.length;
      if (stderrReceived > MAX_AGENT_STDERR_BYTES && !protocolExceeded) { protocolExceeded = true; abort.abort(); terminate?.(); }
    };
    child.stdin!.on("error", () => undefined);
    child.stdout!.on("error", () => undefined);
    child.stderr!.on("error", () => undefined);
    child.stderr!.on("data", stderrBudget);
    child.stdout!.on("data", stdoutBudget);
    const sessionScope = randomUUID();
    const requestLocalApproval = async (call: ToolCallInfo): Promise<LocalApprovalDecision> => {
      if (closed || !task.claimId || abort.signal.aborted) return "cancel";
      // Tools can request permission concurrently; only publish one local prompt at a time.
      const previous = permissionTurn;
      let release!: () => void;
      permissionTurn = new Promise<void>(resolve => { release = resolve; });
      const id = randomUUID();
      let published = false;
      let wait: typeof interruptedApproval;
      await previous;
      try {
        if (abort.signal.aborted || closed) return "cancel";
        const { details, targets } = describePermission(call, workspaceRoot);
        if ((await readApprovalPolicy(config)).autoAllowWorkspaceEdits && await isWorkspaceFileEdit(workspaceRoot, details.kind, targets)) {
          const current = await readCodexTask(config, task.id);
          if (abort.signal.aborted || closed || current.claimId !== task.claimId || current.cancellation) return "cancel";
          progress(`Local policy: allowed workspace edit ${details.locations.map(l => l.path).join(", ").slice(0, 300)}`);
          return "allow";
        }
        const requestedAt = new Date().toISOString();
        const use = await updateTaskPermission(config, task.id, { claimId: task.claimId, permission: {
          id, sessionScope, title: (call.title || "Agent tool request").slice(0, 500), requestedAt, ...details } });
        published = use !== "auto-allowed";
        if (published) wait = { kind: publicPermissionKind(details.kind) ?? "tool", since: Date.parse(requestedAt) };
        if (abort.signal.aborted || closed) return "cancel";
        if (use === "auto-allowed") {
          progress(`Task approval: allowed ${details.kind ?? "tool"} once`);
          return "allow";
        }
        progress(`Waiting for local approval in Studio (${publicPermissionKind(details.kind) ?? "tool"})`);
        while (!abort.signal.aborted && !closed) {
          const current = await readCodexTask(config, task.id);
          if (abort.signal.aborted || closed || current.claimId !== task.claimId || current.cancellation || current.permission?.id !== id) return "cancel";
          const decision = current.permission.decision;
          if (decision) {
            await updateTaskPermission(config, task.id, { claimId: task.claimId });
            published = false;
            if (abort.signal.aborted || closed) return "cancel";
            progress(current.permissionGrant?.id === id ? "Local decision: trust this task" : `Local decision: ${decision}`);
            return decision === "allow" ? "allow" : "deny";
          }
          await delay(Math.min(settings.cancellationPollIntervalMs, 500));
        }
      } catch {
        return "cancel";
      } finally {
        if (published) {
          if (wait && (abort.signal.aborted || closed)) {
            // A decision may have landed between the last worker poll and the deadline.
            const latest = await readCodexTask(config, task.id).catch(() => undefined);
            if (!latest || (latest.permission?.id === id && (!latest.permission.decision ||
              (abortedAt !== undefined && Date.parse(latest.updatedAt) > abortedAt)))) interruptedApproval = wait;
          }
          await updateTaskPermission(config, task.id, { claimId: task.claimId }).catch(() => undefined);
        }
        release();
      }
      return "cancel";
    };

    if (protocol !== "acp") {
      try {
        const runner = protocol === "codex-app-server" ? runCodexAppServerSession : runClaudeStreamJsonSession;
        const outcome = await runner({
          stdin: child.stdin!,
          stdout: child.stdout!,
          workspaceRoot,
          prompt,
          maxMessageBytes,
          signal: abort.signal,
          isCanceled: () => canceled,
          progress,
          appendText,
          hasText: () => text.length > 0,
          setCancelTurn: (handler) => { cancelTurn = handler; },
          requestApproval: requestLocalApproval
        });
        ending = outcome.ending;
        canceled ||= outcome.canceled && !timedOut;
        ok = outcome.ok;
      } finally { closed = true; }
    } else {
      const toolCalls = new Map<string, ToolCallInfo>();
      const app = client({ name: "mcp-repobridge" })
        .onNotification(methods.client.session.update, ({ params }) => {
          if (params.sessionId !== sessionId || abort.signal.aborted) return;
          const u = params.update;
          if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") appendText(u.content.text);
          if (u.sessionUpdate === "plan") progress("Plan updated");
          if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
            progress([u.sessionUpdate, u.kind, u.status].filter(Boolean).join(" "));
            // Remember tool details so a later permission request can show what it would do.
            rememberToolCall(toolCalls, u);
          }
        })
        .onRequest(methods.client.session.requestPermission, async ({ params }) => {
          const deny = { outcome: { outcome: "cancelled" as const } };
          if (closed || !sessionId || params.sessionId !== sessionId || !task.claimId || abort.signal.aborted) return deny;
          const allow = params.options.find(o => o.kind === "allow_once");
          if (!allow) {
            progress("Permission declined: agent offered no one-time allow option");
            return deny;
          }
          const call = mergeToolCall(toolCalls.get(params.toolCall.toolCallId), params.toolCall);
          const decision = await requestLocalApproval(call);
          if (decision === "allow") return { outcome: { outcome: "selected" as const, optionId: allow.optionId } };
          if (decision === "deny") {
            const reject = params.options.find(o => o.kind === "reject_once");
            return reject ? { outcome: { outcome: "selected" as const, optionId: reject.optionId } } : deny;
          }
          return deny;
        });
      const conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>, { maxMessageBytes }));
      try {
        progress(`Starting ${provider}`);
        const hello = await conn.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        if (hello.protocolVersion !== 1) throw new Error("Unsupported ACP version");
        abort.signal.throwIfAborted();
        const session = await conn.agent.request("session/new", { cwd: workspaceRoot, mcpServers: [] });
        sessionId = session.sessionId;
        cancelTurn = () => conn.agent.notify("session/cancel", { sessionId: session.sessionId });
        abort.signal.throwIfAborted();
        progress("Session ready; prompt sent");
        const result = await conn.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
        ending = `ACP stop reason: ${result.stopReason}`;
        canceled ||= result.stopReason === "cancelled" && !timedOut;
        ok = result.stopReason === "end_turn" && !abort.signal.aborted;
      } finally { closed = true; conn.close(); }
    }
  } catch (e) {
    // Do not forward arbitrary adapter diagnostics (they may include login links or credentials).
    // Safe, hardcoded PreflightError messages are preserved verbatim so local operators see why startup was blocked.
    ending = canceled ? "Task canceled" : timedOut ? "Task timed out" : protocolExceeded ? "Output limit exceeded" :
      e instanceof PreflightError ? e.message :
      `Agent setup or protocol failed${typeof (e as { code?: unknown })?.code === "number" ? ` (RPC ${(e as { code: number }).code})` : ""}; check the local executable and its sign-in`;
  } finally {
    const endedAt = abortedAt ?? Date.now();
    terminate?.();
    clearTimeout(grace); clearTimeout(deadline); clearInterval(poll);
    stop?.removeEventListener("abort", cancel);
    await permissionTurn;
    if (timedOut) {
      ok = false;
      ending = "Task timed out";
    }
    if (!ok && interruptedApproval) {
      const seconds = Math.max(0, Math.floor((endedAt - interruptedApproval.since) / 1000));
      const reason = timedOut ? "Task timed out" : canceled ? "Task canceled" : protocolExceeded ? "Output limit exceeded" : "Agent stopped";
      const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      ending = `${reason} while waiting for local approval in Studio (${interruptedApproval.kind}, waited ${duration})`;
    }
    progress(ending, true);
    await writes;
    await log.close();
  }
  const git = spawned ? await captureGitWorkspaceState(workspaceRoot) : undefined;
  const boundedText = tailUtf8Bytes(text, settings.maxResultBytes);
  return { finishedAt: new Date().toISOString(), exitCode: ok ? 0 : 1, signal: null, timedOut,
    truncated: protocolExceeded || textTrimmed || boundedText.truncated, canceled,
    stdoutTail: boundedText.text, stderrTail: ok ? "" : ending, logPath, changedFiles: git?.changes ?? [],
    preexistingChanges: task.baseline.workspaceChanges, diffStat: git?.diffStat };
}
