import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runAcpTask } from "../src/codexHandoff/acp.js";
import { buildWorkerChildEnv } from "../src/codexHandoff/worker.js";
import * as store from "../src/codexHandoff/taskStore.js";
import { openRegularFile } from "../src/utils/safeFile.js";
import { codexTaskStatusTool, codexTaskTailTool } from "../src/tools/codexTasks.js";
import { testConfig } from "./helpers.js";

vi.mock("../src/codexHandoff/taskStore.js", { spy: true });
vi.mock("../src/utils/safeFile.js", { spy: true });
afterEach(() => vi.restoreAllMocks());

// Drive a real ACP peer, controlling the queue and log so a Studio decision can land
// exactly between the worker's last poll and cleanup.
it.each(["timeout", "decision-before-stop"])("reports the pending phase across %s", async scenario => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "studio-acp-progress-")));
  const agent = await fs.realpath("test/fixtureHandoffAgent.mjs");
  const config = testConfig(root, { safetyMode: "sandbox-plus-handoff", audit: { enabled: false },
    codexHandoff: { enabled: true, agents: { agy: agent }, taskTimeoutMs: 2500, cancellationPollIntervalMs: 500 } });
  const task: store.CodexTask = { id: "task_20260101T010101Z_00000000", schemaVersion: 2, title: "Sample",
    status: "running", providerId: "agy", providerRevision: createHash("sha256").update(agent).digest("hex"),
    claimId: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdBy: "mcp",
    prompt: "private test prompt", attempts: 1, priority: "normal", relevantFiles: [], acceptanceCriteria: [],
    baseline: { capturedAt: new Date().toISOString(), workspaceChanges: [], relevantFiles: [] } };
  let log = "";
  vi.mocked(store.ensureQueuePaths).mockResolvedValue({ workspaceRoot: root, logsDir: root } as store.CodexTaskQueuePaths);
  vi.mocked(store.readApprovalPolicy).mockResolvedValue({ autoAllowWorkspaceEdits: false });
  vi.mocked(store.readCodexTask).mockImplementation(async () => structuredClone(task));
  vi.mocked(store.updateTaskPermission).mockImplementation(async (_config, _id, request) => {
    if ("claimId" in request) task.permission = request.permission;
  });
  vi.mocked(openRegularFile).mockResolvedValue({
    writeFile: async (line: string) => { log += line; }, close: async () => {}
  } as FileHandle);
  vi.mocked(store.tailCodexTaskLog).mockImplementation(async () => {
    const end = Buffer.byteLength(log);
    return { taskId: task.id, content: "", bytesRead: 0, offset: end, nextOffset: end, totalBytes: end, truncated: false };
  });
  const stop = new AbortController();
  const result = runAcpTask(config, task, task.prompt, buildWorkerChildEnv(config), stop.signal);
  try {
    await expect.poll(() => task.permission?.kind, { timeout: 2200, interval: 10 }).toBe("read");
    const args = { taskId: task.id };
    const status = await codexTaskStatusTool(config, args);
    const tail = await codexTaskTailTool(config, args);
    expect(tail.awaitingLocalApproval).toEqual({ kind: "read", since: task.permission!.requestedAt });
    expect(tail.awaitingLocalApproval).toEqual(status.task.awaitingLocalApproval);
    expect(tail.nextAction).toMatchObject({ tool: "codex_task_status", arguments: args, reason: expect.stringContaining("Studio") });
    if (scenario === "decision-before-stop") {
      task.permission!.decision = "allow";
      const idle = await codexTaskTailTool(config, args);
      expect(idle.awaitingLocalApproval).toBeUndefined();
      expect(idle.nextAction).toMatchObject({ tool: "codex_task_status", arguments: args, reason: expect.stringContaining("Wait") });
      stop.abort();
      expect((await result).stderrTail).not.toContain("waiting for local approval");
    } else {
      const outcome = await result;
      expect(outcome).toMatchObject({ timedOut: true, canceled: false, exitCode: 1 });
      expect(outcome.stderrTail).toMatch(/^Task timed out while waiting for local approval in Studio \(read, waited \d+s\)$/);
      expect(log.trimEnd().endsWith(outcome.stderrTail)).toBe(true);
      task.status = "failed";
      task.result = outcome;
      const finished = await codexTaskStatusTool(config, args);
      expect(finished.task.result?.stderrTail).toBe(outcome.stderrTail);
      expect((await codexTaskTailTool(config, args)).nextAction).toBeUndefined();
    }
    expect(task.permission).toBeUndefined();
    expect(log).not.toMatch(/marker\.txt|private test prompt/);
  } finally {
    stop.abort();
    await result;
    await fs.rm(root, { recursive: true, force: true });
  }
}, 10000);
