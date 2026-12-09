import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  agentLaunchArgs,
  detectAgentProtocol,
  runClaudeStreamJsonSession,
  runCodexAppServerSession
} from "../src/codexHandoff/nativeAgents.js";
import { describePermission, type ToolCallInfo } from "../src/codexHandoff/permissionDetails.js";
import { runAcpTask, tailUtf8Bytes } from "../src/codexHandoff/acp.js";
import { claimNextCodexTask, createCodexTask, finishCodexTask, tailCodexTaskLog } from "../src/codexHandoff/taskStore.js";
import { buildWorkerChildEnv, renderCodexTaskPrompt } from "../src/codexHandoff/worker.js";
import { testConfig } from "./helpers.js";

function createJsonLineChannel() {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const sent: Array<Record<string, unknown>> = [];
  let buf = "";

  const listeners: Array<(msg: Record<string, unknown>) => void> = [];
  clientToAgent.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        sent.push(msg);
        for (const fn of listeners) fn(msg);
      }
      nl = buf.indexOf("\n");
    }
  });

  const emitFromAgent = (msg: unknown) => {
    agentToClient.write(`${JSON.stringify(msg)}\n`);
  };

  return {
    stdin: clientToAgent,
    stdout: agentToClient,
    sent,
    onClientMessage: (fn: (msg: Record<string, unknown>) => void) => listeners.push(fn),
    emitFromAgent
  };
}

describe("native CLI protocol detection and launch args", () => {
  it("routes native codex/claude binaries to native protocols while keeping ACP adapters and fixtures on ACP", () => {
    expect(detectAgentProtocol("agy", "C:\\AppData\\agy\\bin\\agy.exe")).toBe("acp");
    expect(detectAgentProtocol("codex", "C:\\pnpm\\global\\v11\\abc\\node_modules\\@openai\\codex\\bin\\codex.js")).toBe("codex-app-server");
    expect(detectAgentProtocol("codex", "/usr/local/bin/codex")).toBe("codex-app-server");
    expect(detectAgentProtocol("codex", "C:\\global\\@agentclientprotocol\\codex-acp\\dist\\index.js")).toBe("acp");
    expect(detectAgentProtocol("codex", "C:\\repo\\test\\fixtureHandoffAgent.mjs")).toBe("acp");

    expect(detectAgentProtocol("claude", "C:\\pnpm\\global\\v11\\def\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe")).toBe("claude-stream-json");
    expect(detectAgentProtocol("claude", "/usr/local/bin/claude")).toBe("claude-stream-json");
    expect(detectAgentProtocol("claude", "C:\\global\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js")).toBe("acp");

    expect(agentLaunchArgs("codex", "/pkg/bin/codex.js", true)).toEqual(["/pkg/bin/codex.js", "app-server", "--stdio"]);
    expect(agentLaunchArgs("claude", "/usr/local/bin/claude", false)).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--permission-prompt-tool",
      "stdio",
      "--verbose"
    ]);
    expect(agentLaunchArgs("agy", "/usr/local/bin/agy", false)).toEqual(["acp", "--sandbox"]);
  });
});

describe("native Codex app-server driver", () => {
  it("runs initialize, thread/start, turn/start, file/command approvals, and streams text to completion", async () => {
    const ch = createJsonLineChannel();
    const seenApprovals: ToolCallInfo[] = [];
    const logs: string[] = [];
    let streamedText = "";
    const abort = new AbortController();

    ch.onClientMessage((msg) => {
      if (msg.method === "initialize") {
        ch.emitFromAgent({ id: msg.id, result: { userAgent: "codex-test/0.172.0" } });
      } else if (msg.method === "thread/start") {
        ch.emitFromAgent({ id: msg.id, result: { thread: { id: "thread-1" } } });
      } else if (msg.method === "turn/start") {
        ch.emitFromAgent({ id: msg.id, result: { turn: { id: "turn-1" } } });
        ch.emitFromAgent({
          method: "item/started",
          params: {
            item: {
              id: "item-edit-1",
              type: "fileChange",
              changes: [{ path: "marker.txt", kind: "modify", diff: "+hello\n" }]
            }
          }
        });
        ch.emitFromAgent({
          id: 901,
          method: "item/fileChange/requestApproval",
          params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-edit-1", reason: "Update marker.txt" }
        });
      } else if (msg.id === 901 && msg.result) {
        expect(msg.result).toEqual({ decision: "accept" });
        ch.emitFromAgent({
          id: 902,
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "item-cmd-1",
            command: "npm test",
            cwd: "/workspace",
            availableDecisions: ["accept", "decline", "cancel"]
          }
        });
      } else if (msg.id === 902 && msg.result) {
        expect(msg.result).toEqual({ decision: "decline" });
        ch.emitFromAgent({ method: "item/agentMessage/delta", params: { delta: "Updated marker.txt." } });
        ch.emitFromAgent({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
      }
    });

    const outcome = await runCodexAppServerSession({
      stdin: ch.stdin,
      stdout: ch.stdout,
      workspaceRoot: process.cwd(),
      prompt: "Update marker.txt",
      maxMessageBytes: 200_000,
      signal: abort.signal,
      isCanceled: () => false,
      progress: (line) => logs.push(line),
      appendText: (chunk) => { streamedText += chunk; },
      hasText: () => streamedText.length > 0,
      setCancelTurn: () => undefined,
      requestApproval: async (call) => {
        seenApprovals.push(call);
        return call.kind === "edit" ? "allow" : "deny";
      }
    });

    expect(outcome).toEqual({ ok: true, canceled: false, ending: "Codex stop reason: completed" });
    expect(streamedText).toBe("Updated marker.txt.");
    expect(seenApprovals).toHaveLength(2);
    const editDetails = describePermission(seenApprovals[0], process.cwd());
    expect(editDetails.details.kind).toBe("edit");
    expect(editDetails.details.locations).toEqual([{ path: "marker.txt", outside: false }]);
    expect(editDetails.details.diffs[0]?.newText).toContain("+hello");
    const cmdDetails = describePermission(seenApprovals[1], process.cwd());
    expect(cmdDetails.details.kind).toBe("execute");
    expect(cmdDetails.details.fields.some((f) => f.key === "CommandLine" && f.value === "npm test")).toBe(true);
    expect(logs).toContain("Session ready; prompt sent");
  });

  it("sends turn/interrupt and answers late server requests when canceled mid-turn", async () => {
    const ch = createJsonLineChannel();
    const abort = new AbortController();
    let cancelFn: (() => Promise<void>) | undefined;

    ch.onClientMessage((msg) => {
      if (msg.method === "initialize") ch.emitFromAgent({ id: msg.id, result: {} });
      else if (msg.method === "thread/start") ch.emitFromAgent({ id: msg.id, result: { thread: { id: "thread-2" } } });
      else if (msg.method === "turn/start") {
        ch.emitFromAgent({ id: msg.id, result: { turn: { id: "turn-2" } } });
        setTimeout(() => {
          void cancelFn?.();
          abort.abort();
          ch.emitFromAgent({ id: 901, method: "item/fileChange/requestApproval" });
          ch.emitFromAgent({ id: 902, method: "item/tool/requestUserInput" });
        }, 10);
      } else if (msg.method === "turn/interrupt") {
        ch.emitFromAgent({ id: msg.id, result: {} });
      }
    });

    await expect(
      runCodexAppServerSession({
        stdin: ch.stdin,
        stdout: ch.stdout,
        workspaceRoot: process.cwd(),
        prompt: "Long work",
        maxMessageBytes: 200_000,
        signal: abort.signal,
        isCanceled: () => true,
        progress: () => undefined,
        appendText: () => undefined,
        hasText: () => false,
        setCancelTurn: (fn) => { cancelFn = fn; },
        requestApproval: async () => "cancel"
      })
    ).rejects.toThrow(/aborted/i);

    expect(ch.sent.some((m) => m.method === "turn/interrupt")).toBe(true);
    expect(ch.sent.find((m) => m.id === 901)).toEqual({ jsonrpc: "2.0", id: 901, result: { decision: "cancel" } });
    expect(ch.sent.find((m) => m.id === 902)).toEqual({
      jsonrpc: "2.0", id: 902, error: { code: expect.any(Number), message: expect.stringMatching(/aborted/i) }
    });
  });
});

describe("native Claude CLI stream-json driver", () => {
  it("denies AskUserQuestion before approval and lets Claude finish with text options", async () => {
    const ch = createJsonLineChannel();
    const requestApproval = vi.fn(async () => "allow" as const);
    const progress: string[] = [];
    const options = "A reuses the current format. B allows richer data but requires migration. I recommend A.";
    let streamedText = "";

    ch.onClientMessage((msg) => {
      if (msg.type === "control_request") {
        ch.emitFromAgent({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } });
      } else if (msg.type === "user") {
        ch.emitFromAgent({
          type: "control_request", request_id: "perm-question",
          request: {
            subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "toolu_question",
            input: { questions: [{ question: "Private question text" }] }
          }
        });
      } else if (msg.type === "control_response") {
        ch.emitFromAgent({ type: "assistant", message: { content: [{ type: "text", text: options }] } });
        ch.emitFromAgent({ type: "result", subtype: "success", is_error: false });
      }
    });

    const outcome = await runClaudeStreamJsonSession({
      stdin: ch.stdin, stdout: ch.stdout, workspaceRoot: process.cwd(), prompt: "Choose a format",
      maxMessageBytes: 200_000, signal: new AbortController().signal, isCanceled: () => false,
      progress: (line) => progress.push(line),
      appendText: (chunk) => { streamedText += chunk; },
      hasText: () => streamedText.length > 0,
      setCancelTurn: () => undefined, requestApproval
    });

    expect(requestApproval).not.toHaveBeenCalled();
    expect(ch.sent.find((msg) => msg.type === "control_response")?.response).toEqual({
      subtype: "success", request_id: "perm-question",
      response: {
        behavior: "deny", toolUseID: "toolu_question",
        message: expect.stringMatching(/non-interactive.*do not call AskUserQuestion.*default.*options.*trade-offs.*recommendation.*final text.*main conversation/i)
      }
    });
    expect(progress).toContain("Declined interactive AskUserQuestion in unattended worker");
    expect(progress.join("\n")).not.toContain("Private question text");
    expect(streamedText).toBe(options);
    expect(outcome).toEqual({ ok: true, canceled: false, ending: "Claude stop reason: success" });
  });

  it("runs initialize, sends prompt, bridges can_use_tool approvals, and completes on result", async () => {
    const ch = createJsonLineChannel();
    const seenApprovals: ToolCallInfo[] = [];
    const progress: string[] = [];
    let streamedText = "";
    const abort = new AbortController();

    ch.onClientMessage((msg) => {
      if (msg.type === "control_request" && (msg.request as { subtype?: string })?.subtype === "initialize") {
        ch.emitFromAgent({
          type: "control_response",
          response: { subtype: "success", request_id: msg.request_id, response: { claude_code_version: "2.1.322" } }
        });
      } else if (msg.type === "user") {
        ch.emitFromAgent({ type: "assistant", message: { stop_reason: "max_tokens",
          content: [{ type: "thinking", thinking: "private reasoning marker" }] } });
        ch.emitFromAgent({
          type: "control_request",
          request_id: "perm-edit-1",
          request: {
            subtype: "can_use_tool",
            tool_name: "Edit",
            tool_use_id: "toolu_1",
            input: { file_path: "marker.txt", old_string: "a", new_string: "b" }
          }
        });
      } else if (msg.type === "control_response" && (msg.response as { request_id?: string })?.request_id === "perm-edit-1") {
        expect((msg.response as { response?: unknown }).response).toEqual({
          behavior: "allow",
          updatedInput: { file_path: "marker.txt", old_string: "a", new_string: "b" },
          toolUseID: "toolu_1"
        });
        ch.emitFromAgent({
          type: "control_request",
          request_id: "perm-bash-1",
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            tool_use_id: "toolu_2",
            input: { command: "rm -rf /tmp/demo", description: "Clean demo" }
          }
        });
      } else if (msg.type === "control_response" && (msg.response as { request_id?: string })?.request_id === "perm-bash-1") {
        expect((msg.response as { response?: { behavior?: string } }).response?.behavior).toBe("deny");
        ch.emitFromAgent({
          type: "assistant",
          message: { content: [{ type: "text", text: "Edited marker.txt." }] }
        });
        ch.emitFromAgent({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "Edited marker.txt."
        });
      }
    });

    const outcome = await runClaudeStreamJsonSession({
      stdin: ch.stdin,
      stdout: ch.stdout,
      workspaceRoot: process.cwd(),
      prompt: "Change a to b",
      maxMessageBytes: 200_000,
      signal: abort.signal,
      isCanceled: () => false,
      progress: message => { progress.push(message); },
      appendText: (chunk) => { streamedText += chunk; },
      hasText: () => streamedText.length > 0,
      setCancelTurn: () => undefined,
      requestApproval: async (call) => {
        seenApprovals.push(call);
        return call.kind === "edit" ? "allow" : "deny";
      }
    });

    expect(outcome).toEqual({ ok: true, canceled: false, ending: "Claude stop reason: success" });
    expect(streamedText).toBe("Edited marker.txt.");
    expect(progress.filter(line => line.includes("max_tokens"))).toEqual(["Model reached max_tokens; waiting for continuation"]);
    expect(progress.join("\n")).not.toContain("private reasoning marker");
    expect(seenApprovals).toHaveLength(2);
    const editDetails = describePermission(seenApprovals[0], process.cwd());
    expect(editDetails.details.kind).toBe("edit");
    expect(editDetails.details.diffs).toEqual([{ path: "marker.txt", oldText: "a", newText: "b" }]);
    const bashDetails = describePermission(seenApprovals[1], process.cwd());
    expect(bashDetails.details.kind).toBe("execute");
    expect(bashDetails.details.fields.some((f) => f.key === "CommandLine" && f.value === "rm -rf /tmp/demo")).toBe(true);
  });
});

it("renders non-interactive worker guidance for decisions that need the user", () => {
  const timestamp = "2026-01-01T00:00:00Z";
  const prompt = renderCodexTaskPrompt({
    schemaVersion: 2, id: "task_20260101T000000Z_00000000", status: "running", priority: "normal",
    title: "Choose a format", prompt: "Review the alternatives.", relevantFiles: [], acceptanceCriteria: [],
    createdBy: "mcp", createdAt: timestamp, updatedAt: timestamp, attempts: 1,
    baseline: { capturedAt: timestamp, relevantFiles: [], workspaceChanges: [] }
  }, process.cwd());
  expect(prompt).toContain("Do not ask interactive questions");
  expect(prompt).toMatch(/end this turn.*options, trade-offs, and your recommendation.*final response/i);
});

describe("managed agent worker proxy env forwarding", () => {
  it("attributes a timeout to the pending approval even when ACP acknowledges cancellation", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "repobridge-approval-timeout-")));
    try {
      const config = testConfig(root, { safetyMode: "sandbox-plus-handoff", audit: { enabled: false },
        codexHandoff: { enabled: true, agents: { agy: path.resolve("test/fixtureHandoffAgent.mjs") }, taskTimeoutMs: 3000 } });
      const { task } = await createCodexTask(config, { providerId: "agy", title: "Timeout", prompt: "private prompt" });
      const claim = await claimNextCodexTask(config, { workerId: "timeout-worker", managed: true });
      expect(claim?.id).toBe(task.id);
      const result = await runAcpTask(config, claim!, task.prompt, buildWorkerChildEnv(config));
      expect(result).toMatchObject({ timedOut: true, canceled: false, exitCode: 1,
        stderrTail: expect.stringMatching(/^Task timed out while waiting for local approval in Studio \(read, waited \d+s\)$/) });
      expect((await tailCodexTaskLog(config, task.id)).content).toContain(result.stderrTail);
      expect(await finishCodexTask(config, claim!, result)).toMatchObject({ status: "failed", permission: undefined });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 15000);
  it("forwards env proxies and applies relay.proxyUrl override while stripping secrets", () => {
    const baseSource = {
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      RELAY_ADMIN_TOKEN: "should-strip",
      MY_SECRET: "should-strip"
    };
    const withoutOverride = buildWorkerChildEnv(testConfig(process.cwd()), [], baseSource);
    expect(withoutOverride.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(withoutOverride.RELAY_ADMIN_TOKEN).toBeUndefined();
    expect(withoutOverride.MY_SECRET).toBeUndefined();

    const withOverride = buildWorkerChildEnv(
      testConfig(process.cwd(), { relay: { proxyUrl: "127.0.0.1:7890" } }),
      [],
      baseSource
    );
    expect(withOverride.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(withOverride.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(withOverride.NO_PROXY).toBe("127.0.0.1,localhost");
    expect(withOverride.RELAY_ADMIN_TOKEN).toBeUndefined();
  });

  it("truncates UTF-8 output tails cleanly on character boundaries without corrupting Chinese text", () => {
    const sample = "前导说明：开始审查。\n\n最终报告：发现 3 个问题。";
    const full = tailUtf8Bytes(sample, 1024);
    expect(full).toEqual({ text: sample, truncated: false });

    // Pick a byte budget that lands mid-character in UTF-8 (3 bytes per CJK char)
    const cut = tailUtf8Bytes(sample, 10);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.text, "utf8")).toBeLessThanOrEqual(10);
    expect(cut.text).not.toContain("\uFFFD");
    expect(sample.endsWith(cut.text)).toBe(true);
  });

  it("separates multiple Codex agent messages with blank lines while tolerating large tool output frames", async () => {
    const ch = createJsonLineChannel();
    const abort = new AbortController();
    let streamedText = "";

    ch.onClientMessage((msg) => {
      if (msg.method === "initialize") {
        ch.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-test" } });
      } else if (msg.method === "thread/start") {
        ch.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_big" } } });
      } else if (msg.method === "turn/start") {
        ch.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_big", status: "inProgress" } } });
        ch.emitFromAgent({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "msg_1", delta: "我会先读代码。" } });
        // Emit >250KB of verbose command output deltas (larger than default 200KB maxResultBytes)
        const bigChunk = "x".repeat(60_000);
        for (let i = 0; i < 5; i++) {
          ch.emitFromAgent({ jsonrpc: "2.0", method: "item/commandExecution/outputDelta", params: { itemId: "cmd_1", delta: bigChunk } });
        }
        ch.emitFromAgent({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "msg_2", delta: "## 审查结论\n无严重问题。" } });
        ch.emitFromAgent({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_big", turn: { id: "turn_big", status: "completed" } } });
      }
    });

    const outcome = await runCodexAppServerSession({
      stdin: ch.stdin,
      stdout: ch.stdout,
      workspaceRoot: process.cwd(),
      prompt: "Review",
      maxMessageBytes: 8 * 1024 * 1024,
      signal: abort.signal,
      isCanceled: () => false,
      progress: () => undefined,
      appendText: (chunk) => { streamedText += chunk; },
      hasText: () => streamedText.length > 0,
      setCancelTurn: () => undefined,
      requestApproval: async () => "allow"
    });

    expect(outcome).toEqual({ ok: true, canceled: false, ending: "Codex stop reason: completed" });
    expect(streamedText).toBe("我会先读代码。\n\n## 审查结论\n无严重问题。");
  });

  it("preserves multi-byte UTF-8 Chinese characters split across pipe chunks", async () => {
    const ch = createJsonLineChannel();
    const abort = new AbortController();
    let streamedText = "";

    ch.onClientMessage((msg) => {
      if (msg.method === "initialize") {
        ch.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-test" } });
      } else if (msg.method === "thread/start") {
        ch.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_utf8" } } });
      } else if (msg.method === "turn/start") {
        ch.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_utf8", status: "inProgress" } } });
        const raw = Buffer.from(
          `${JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "中文边界测试完成" } })}\n`,
          "utf8"
        );
        // Split right in the middle of the 3-byte UTF-8 sequence for "中"
        const cjkIdx = raw.indexOf(Buffer.from("中", "utf8"));
        ch.stdout.write(raw.subarray(0, cjkIdx + 1));
        ch.stdout.write(raw.subarray(cjkIdx + 1));
        ch.emitFromAgent({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_utf8", turn: { id: "turn_utf8", status: "completed" } } });
      }
    });

    const outcome = await runCodexAppServerSession({
      stdin: ch.stdin,
      stdout: ch.stdout,
      workspaceRoot: process.cwd(),
      prompt: "UTF8",
      maxMessageBytes: 1024 * 1024,
      signal: abort.signal,
      isCanceled: () => false,
      progress: () => undefined,
      appendText: (chunk) => { streamedText += chunk; },
      hasText: () => streamedText.length > 0,
      setCancelTurn: () => undefined,
      requestApproval: async () => "allow"
    });

    expect(outcome.ok).toBe(true);
    expect(streamedText).toBe("中文边界测试完成");
    expect(streamedText).not.toContain("\uFFFD");
  });

  it("does not emit unhandledRejection when Codex or Claude closes during handshake", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const runner of [runCodexAppServerSession, runClaudeStreamJsonSession]) {
        const ch = createJsonLineChannel();
        const abort = new AbortController();
        ch.onClientMessage(() => { ch.stdout.end(); });
        await expect(runner({
          stdin: ch.stdin,
          stdout: ch.stdout,
          workspaceRoot: process.cwd(),
          prompt: "Handshake EOF",
          maxMessageBytes: 1024 * 1024,
          signal: abort.signal,
          isCanceled: () => false,
          progress: () => undefined,
          appendText: () => undefined,
          hasText: () => false,
          setCancelTurn: () => undefined,
          requestApproval: async () => "allow"
        })).rejects.toThrow();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("completes runAcpTask when raw protocol traffic far exceeds maxResultBytes", async () => {
    const baseDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "repobridge-acp-wire-")));
    const workspaceDir = path.join(baseDir, "workspace");
    const agentPath = path.join(baseDir, "mock-codex.mjs");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(
      agentPath,
      [
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock' } });",
        "  else if (msg.method === 'thread/start') send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 't1' } } });",
        "  else if (msg.method === 'turn/start') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'u1', status: 'inProgress' } } });",
        "    const big = 'A'.repeat(60000);",
        "    for (let i = 0; i < 6; i++) send({ jsonrpc: '2.0', method: 'item/commandExecution/outputDelta', params: { itemId: 'c1', delta: big } });",
        "    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: '最终审查报告：一切正常。' } });",
        "    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1', turn: { id: 'u1', status: 'completed' } } });",
        "    rl.close();",
        "  }",
        "});"
      ].join("\n"),
      "utf8"
    );
    try {
      const config = testConfig(workspaceDir, {
        safetyMode: "sandbox-plus-handoff",
        audit: { enabled: false },
        codexHandoff: { enabled: true, maxResultBytes: 16384, agents: { codex: agentPath } }
      });
      const { task } = await createCodexTask(config, {
        providerId: "codex",
        title: "Large wire traffic review",
        prompt: "Review workspace"
      });
      const claim = await claimNextCodexTask(config, { workerId: "wire-test", managed: true });
      expect(claim?.id).toBe(task.id);
      const result = await runAcpTask(config, claim!, "Review workspace", buildWorkerChildEnv(config));
      expect(result.exitCode).toBe(0);
      expect(result.truncated).toBe(false);
      expect(result.stderrTail).toBe("");
      expect(result.stdoutTail).toBe("最终审查报告：一切正常。");
    } finally {
      await fs.rm(baseDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 20000);

  it("preserves cached delete/move kind and falls back to other when Codex fileChange approval omits changes", async () => {
    const channel = createJsonLineChannel();
    const seenApprovals: ToolCallInfo[] = [];

    channel.onClientMessage((msg) => {
      if (msg.method === "initialize") {
        channel.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-test" } });
      } else if (msg.method === "thread/start") {
        channel.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-del" } } });
      } else if (msg.method === "turn/start") {
        channel.emitFromAgent({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-del", status: "inProgress" } } });
        // 1. item/started carries delete metadata, followed by requestApproval without changes.
        channel.emitFromAgent({
          jsonrpc: "2.0",
          method: "item/started",
          params: {
            item: {
              id: "fc-delete",
              type: "fileChange",
              changes: [{ path: "src/obsolete.ts", kind: { type: "delete" } }]
            }
          }
        });
        channel.emitFromAgent({
          jsonrpc: "2.0",
          id: "req-del",
          method: "item/fileChange/requestApproval",
          params: { itemId: "fc-delete", reason: "Delete obsolete file", grantRoot: "/workspace" }
        });
      } else if (msg.id === "req-del") {
        // 2. requestApproval with no prior item/started and no changes must not default to "edit".
        channel.emitFromAgent({
          jsonrpc: "2.0",
          id: "req-unknown",
          method: "item/fileChange/requestApproval",
          params: { itemId: "fc-unknown", grantRoot: "/workspace" }
        });
      } else if (msg.id === "req-unknown") {
        channel.emitFromAgent({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId: "thread-del", turn: { id: "turn-del", status: "completed" } }
        });
      }
    });

    const outcome = await runCodexAppServerSession({
      stdin: channel.stdin,
      stdout: channel.stdout,
      workspaceRoot: "/workspace",
      prompt: "Clean up obsolete file",
      maxMessageBytes: 1024 * 1024,
      signal: new AbortController().signal,
      isCanceled: () => false,
      progress: () => undefined,
      appendText: () => undefined,
      hasText: () => false,
      setCancelTurn: () => undefined,
      requestApproval: async (call) => {
        seenApprovals.push(call);
        return "deny";
      }
    });

    expect(outcome.ok).toBe(true);
    expect(seenApprovals).toHaveLength(2);
    expect(seenApprovals[0]).toMatchObject({
      toolCallId: "fc-delete",
      kind: "delete",
      locations: [{ path: "src/obsolete.ts" }]
    });
    expect(seenApprovals[1]).toMatchObject({
      toolCallId: "fc-unknown",
      kind: "other",
      locations: [{ path: "/workspace" }]
    });
  });
});
