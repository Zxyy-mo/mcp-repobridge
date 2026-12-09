import fs from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  codexTaskCancelTool,
  codexTaskCreateTool,
  codexTaskListTool,
  codexTaskStatusTool,
  codexTaskTailTool
} from "../src/tools/codexTasks.js";
import {
  cancelCodexTask,
  claimNextCodexTask,
  ensureQueuePaths,
  finishCodexTask,
  readCodexTask,
  reconcileExitedManagedWorkerTasks,
  updateTaskPermission,
  writeCodexTaskLog
} from "../src/codexHandoff/taskStore.js";
import { processNextCodexTask } from "../src/codexHandoff/worker.js";
import { listWorkerHeartbeats, writeWorkerHeartbeat } from "../src/codexHandoff/workerHeartbeat.js";
import { workspaceBootstrapTool } from "../src/tools/workspaceBootstrap.js";
import { ConfigSchema, loadConfig } from "../src/config/config.js";
import { buildRuntimeConfig } from "../src/control/bridgeController.js";
import { captureGitWorkspaceState } from "../src/utils/workspaceRevision.js";
import { testConfig } from "./helpers.js";

const execFile = promisify(execFileCallback);

describe("Codex handoff", () => {
  it("routes approval and idle log readers to status and stops at terminal EOF", async () => {
    const config = testConfig(await makeWorkspace(), { audit: { enabled: false }, safetyMode: "sandbox-plus-handoff",
      codexHandoff: { enabled: true, agents: { claude: process.execPath } } });
    const { task } = await codexTaskCreateTool(config, { providerId: "claude", title: "Polling", prompt: "test" });
    const claim = await claimNextCodexTask(config, { managed: true, workerId: "poll-test" });
    const args = { taskId: task.id };
    const id = randomUUID(), since = new Date().toISOString();
    await updateTaskPermission(config, task.id, { claimId: claim!.claimId, permission: {
      id, title: "private command", kind: "execute", requestedAt: since } });
    await writeCodexTaskLog(config, task.id, "1234");
    const status = await codexTaskStatusTool(config, args);
    const tail = await codexTaskTailTool(config, { ...args, offset: 0, bytes: 2 });
    expect(status.task.awaitingLocalApproval).toEqual({ since, kind: "execute" });
    expect(tail.awaitingLocalApproval).toEqual(status.task.awaitingLocalApproval);
    expect(tail.nextAction).toEqual(status.nextAction);
    expect(tail.nextAction).toMatchObject({ tool: "codex_task_status", arguments: args, reason: expect.stringMatching(/user.*Studio/) });
    expect(JSON.stringify(tail)).not.toContain("private command");
    await updateTaskPermission(config, task.id, { id, decision: "allow" });
    const idle = await codexTaskTailTool(config, { ...args, offset: 4 });
    expect(idle.awaitingLocalApproval).toBeUndefined();
    expect(idle).toMatchObject({ taskId: task.id, bytesRead: 0,
      nextAction: { tool: "codex_task_status", arguments: args, reason: expect.stringContaining("Wait") } });
    await finishCodexTask(config, claim!, { finishedAt: since, exitCode: 0, signal: null, timedOut: false, truncated: false,
      canceled: false, stdoutTail: "", stderrTail: "", logPath: "", changedFiles: [], preexistingChanges: [] });
    expect((await codexTaskTailTool(config, { ...args, offset: 0, bytes: 2 })).nextAction)
      .toMatchObject({ tool: "codex_task_tail", arguments: { taskId: task.id, offset: 2 } });
    expect((await codexTaskTailTool(config, { ...args, offset: 2 })).nextAction).toBeUndefined();
  });

  it("is disabled by default", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, { audit: { enabled: false } });

    await expect(codexTaskCreateTool(config, {
      title: "Implement feature",
      prompt: "Change the code."
    })).rejects.toThrow(/disabled/);
  });

  it("binds Studio trust to one active claim/session and revokes it before the next permission", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, { safetyMode: "sandbox-plus-handoff", audit: { enabled: false },
      codexHandoff: { enabled: true, agents: { agy: process.execPath } } });
    const { task } = await codexTaskCreateTool(config, { providerId: "agy", title: "Approval scope", prompt: "Read then edit" });
    const claim = await claimNextCodexTask(config, { managed: true, workerId: "scope-test" });
    expect(claim?.id).toBe(task.id);
    const claimId = claim!.claimId, sessionScope = randomUUID();
    const publish = (scope = sessionScope) => updateTaskPermission(config, task.id, { claimId,
      permission: { id: randomUUID(), sessionScope: scope, title: "Next operation" } });
    const act = (id: string, decision: "trust-task" | "revoke") => updateTaskPermission(config, task.id, { id, decision });
    await publish();
    const first = (await readCodexTask(config, task.id)).permission!.id;
    await act(first, "trust-task");
    await updateTaskPermission(config, task.id, { claimId });
    expect(await publish()).toBe("auto-allowed");
    const publicView = (await codexTaskStatusTool(config, { taskId: task.id })).task;
    for (const key of ["permission", "permissionGrant", "claimId"]) expect(publicView).not.toHaveProperty(key);
    await expect(updateTaskPermission(config, task.id, { claimId: randomUUID(), permission: {
      id: randomUUID(), sessionScope, title: "Stale worker" } })).rejects.toThrow(/claim expired/);
    expect(await publish(randomUUID())).toBeUndefined();
    await updateTaskPermission(config, task.id, { claimId });
    await expect(act(randomUUID(), "revoke")).rejects.toThrow(/approval expired/);
    await act(first, "revoke");
    expect(await publish()).toBeUndefined();
    const second = (await readCodexTask(config, task.id)).permission!.id;
    await act(second, "trust-task");
    await expect(act(first, "revoke")).rejects.toThrow(/approval expired/);
    await codexTaskCancelTool(config, { taskId: task.id });
    expect((await readCodexTask(config, task.id)).permissionGrant).toBeUndefined();
    await expect(publish()).rejects.toThrow(/not awaiting approval/);
  });

  it("uses exec-local approval policy and migrates only the former defaults", async () => {
    const root = await makeWorkspace();
    const { codexHandoff: _handoff, ...config } = testConfig(root);
    const legacy = ["exec", "--sandbox", "workspace-write", "--ask-for-approval", "never", "--json", "-"];
    const current = ["exec", "-c", 'approval_policy="never"', "--sandbox", "workspace-write", "--json", "-"];
    expect(ConfigSchema.parse(config).codexHandoff.codexArgs).toEqual(current);
    expect(ConfigSchema.parse({ ...config, codexHandoff: { enabled: true } }).codexHandoff.codexArgs).toEqual(current);
    expect(buildRuntimeConfig(root, 8765, "SECURE_MCP_TOKEN", {}).codexHandoff.codexArgs).toEqual(current);

    const savedPath = path.join(root, "runtime.json");
    await fs.writeFile(savedPath, JSON.stringify({
      ...config, codexHandoff: { enabled: true, codexCommand: "codex", codexArgs: legacy }
    }));
    expect((await loadConfig(savedPath)).codexHandoff.codexArgs).toEqual(current);

    const custom = [...legacy, "--ephemeral"];
    expect(buildRuntimeConfig(root, 8765, "SECURE_MCP_TOKEN", { codexArgs: custom }).codexHandoff.codexArgs).toEqual(custom);
    expect(ConfigSchema.parse({
      ...config, codexHandoff: { codexCommand: "custom-worker", codexArgs: legacy }
    }).codexHandoff.codexArgs).toEqual(legacy);
  });

  it("creates, lists, reads, tails, and cancels queued tasks", async () => {
    const root = await makeWorkspace();
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "src", "app.ts"), "export const value = 1;\n");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true }
    });

    const created = await codexTaskCreateTool(config, {
      title: "Update app",
      prompt: "Change value to 2.",
      relevantFiles: ["src/app.ts"],
      acceptanceCriteria: ["value is updated"],
      priority: "high"
    });

    expect(created.task.status).toBe("queued");
    expect(created.task.prompt).toBeUndefined();
    expect(created.task.promptPreview).toContain("Change value");
    expect(created.task.relevantFiles).toEqual(["src/app.ts"]);
    expect(created.task.baseline.relevantFiles[0]).toMatchObject({
      path: "src/app.ts",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    });

    const listed = await codexTaskListTool(config);
    expect(listed.count).toBe(1);
    expect(listed.tasks[0].id).toBe(created.task.id);

    const status = await codexTaskStatusTool(config, { taskId: created.task.id, includePrompt: true });
    expect(status.task.prompt).toBe("Change value to 2.");

    const tail = await codexTaskTailTool(config, { taskId: created.task.id });
    expect(tail.content).toBe("");

    const canceled = await codexTaskCancelTool(config, { taskId: created.task.id, reason: "superseded" });
    expect(canceled.task.status).toBe("canceled");
    expect((await readCodexTask(config, created.task.id)).cancellation?.reason).toBe("superseded");
  });

  it("deduplicates retries with an idempotency key and rejects conflicting reuse", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true }
    });
    const request = {
      title: "Idempotent task",
      prompt: "Do this exactly once.",
      idempotencyKey: "request-123"
    };

    const first = await codexTaskCreateTool(config, request);
    const second = await codexTaskCreateTool(config, request);

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    await expect(codexTaskCreateTool(config, { ...request, prompt: "Different request." }))
      .rejects.toThrow(/conflicts/);
  });

  it("blocks secret-like relevant files", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, ".env"), "SECRET=1\n");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true }
    });

    await expect(codexTaskCreateTool(config, {
      title: "Read env",
      prompt: "Use the env file.",
      relevantFiles: [".env"]
    })).rejects.toThrow(/Secret-like/);
  });

  it("keeps the executable task queue outside the workspace and ignores legacy task files", async () => {
    const root = await makeWorkspace();
    const legacyQueue = path.join(root, ".secure-mcp", "codex-tasks");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true, queuePath: ".secure-mcp/codex-tasks" }
    });
    await fs.mkdir(path.join(legacyQueue, "tasks"), { recursive: true });
    const taskId = "task_20261203T000000Z_abcd1234";
    await fs.writeFile(path.join(legacyQueue, "tasks", `${taskId}.json`), JSON.stringify({ id: taskId, status: "queued" }));

    expect(path.relative(root, (await ensureQueuePaths(config)).queueRoot)).toMatch(/^\.\./);
    await expect(codexTaskListTool(config)).resolves.toMatchObject({ count: 0 });
    await expect(processNextCodexTask(config)).resolves.toEqual({ processed: false });
  });

  it("rejects workspace queue overrides and symlinked private queue directories", async () => {
    const root = await makeWorkspace();
    const outside = await makeWorkspace();
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true, queuePath: path.join(root, "queue") }
    });

    await expect(ensureQueuePaths(config)).rejects.toThrow(/outside the workspace/);
    config.codexHandoff.queuePath = path.join(outside, "queue");
    await fs.symlink(root, config.codexHandoff.queuePath);
    await expect(ensureQueuePaths(config)).rejects.toThrow();
  });

  it("rejects linked task records and records that do not match their source", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, { audit: { enabled: false }, codexHandoff: { enabled: true } });
    const created = await codexTaskCreateTool(config, { title: "Record check", prompt: "Do not execute." });
    const { tasksDir } = await ensureQueuePaths(config);
    const source = path.join(tasksDir, `${created.task.id}.json`);
    const taskId = "task_20261203T000000Z_abcd1234";
    const destination = path.join(tasksDir, `${taskId}.json`);
    await fs.symlink(source, destination);
    await expect(readCodexTask(config, taskId)).rejects.toThrow(/Invalid Codex task record/);
    await fs.unlink(destination);
    await fs.link(source, destination);
    await expect(readCodexTask(config, taskId)).rejects.toThrow(/Invalid Codex task record/);
    await fs.unlink(destination);
    await fs.copyFile(source, destination);
    await expect(readCodexTask(config, taskId)).rejects.toThrow(/does not match/);
    await expect(codexTaskListTool(config)).resolves.toMatchObject({ count: 1 });
  });

  it("does not follow a replaced Codex log symlink", async () => {
    const root = await makeWorkspace();
    const outside = path.join(await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-codex-log-"))), "secret.txt");
    await fs.writeFile(outside, "host secret\n");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true }
    });
    const created = await codexTaskCreateTool(config, {
      title: "Log safety",
      prompt: "Do not run this task."
    });
    const logPath = path.join((await ensureQueuePaths(config)).logsDir, `${created.task.id}.log`);
    await fs.symlink(outside, logPath);

    await expect(codexTaskTailTool(config, { taskId: created.task.id })).rejects.toThrow();
  });

  it("lets a local worker claim and execute a queued task", async () => {
    const root = await makeWorkspace();
    const workerScript = [
      "let input = '';",
      "process.stdin.on('data', (chunk) => { input += chunk; });",
      "process.stdin.on('end', () => {",
      "  console.log(JSON.stringify({",
      "    hasTitle: input.includes('Title: Worker task'),",
      "    hasPrompt: input.includes('Task prompt:') && input.includes('Do the worker job.')",
      "  }));",
      "});"
    ].join("");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: {
        enabled: true,
        codexCommand: process.execPath,
        codexArgs: ["-e", workerScript],
        taskTimeoutMs: 5000,
        maxResultBytes: 4096
      }
    });

    const created = await codexTaskCreateTool(config, {
      title: "Worker task",
      prompt: "Do the worker job."
    });
    const processed = await processNextCodexTask(config, { workerId: "test-worker" });
    const task = await readCodexTask(config, created.task.id);

    expect(processed).toMatchObject({ processed: true, taskId: created.task.id, status: "succeeded" });
    expect(task.status).toBe("succeeded");
    expect(task.worker?.workerId).toBe("test-worker");
    expect(task.result?.stdoutTail).toContain('"hasTitle":true');
    expect(task.result?.stdoutTail).toContain('"hasPrompt":true');
    expect(task.result).toMatchObject({ canceled: false, changedFiles: [], preexistingChanges: [] });
    const heartbeat = await listWorkerHeartbeats(config);
    expect(heartbeat).toMatchObject({
      online: true,
      workers: [expect.objectContaining({ workerId: "test-worker", status: "idle", online: true })]
    });

    const tail = await codexTaskTailTool(config, { taskId: created.task.id });
    expect(tail.content).toContain("STDOUT:");
    expect(tail.content).toContain('"hasPrompt":true');
    const firstLogPage = await codexTaskTailTool(config, { taskId: created.task.id, offset: 0, bytes: 20 });
    const secondLogPage = await codexTaskTailTool(config, {
      taskId: created.task.id,
      offset: firstLogPage.nextOffset,
      bytes: 20
    });
    expect(firstLogPage.offset).toBe(0);
    expect(firstLogPage.truncated).toBe(true);
    expect(secondLogPage.offset).toBe(firstLogPage.nextOffset);
  });

  it("fails safely before worker execution when relevant file context drifted", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, "app.ts"), "export const value = 1;\n");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: {
        enabled: true,
        codexCommand: process.execPath,
        codexArgs: ["-e", "console.log('should-not-run')"]
      }
    });
    const created = await codexTaskCreateTool(config, {
      title: "Drifted task",
      prompt: "Update app.",
      relevantFiles: ["app.ts"]
    });
    await fs.writeFile(path.join(root, "app.ts"), "export const value = 2;\n");

    const processed = await processNextCodexTask(config, { workerId: "drift-worker" });
    const task = await readCodexTask(config, created.task.id);

    expect(processed.status).toBe("failed");
    expect(task.result?.contextDrift).toEqual([
      expect.objectContaining({ path: "app.ts", reason: "content_changed" })
    ]);
    expect(task.result?.stdoutTail).not.toContain("should-not-run");
  });

  it("fails safely when a relevant file's parent becomes a symlink", async () => {
    const root = await makeWorkspace();
    const outside = await makeWorkspace();
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "src", "app.ts"), "same content\n");
    await fs.writeFile(path.join(outside, "app.ts"), "same content\n");
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: { enabled: true, codexCommand: process.execPath, codexArgs: ["-e", ""] }
    });
    const created = await codexTaskCreateTool(config, {
      title: "Relevant file safety",
      prompt: "Update app.",
      relevantFiles: ["src/app.ts"]
    });
    await fs.rename(path.join(root, "src"), path.join(root, "previous-src"));
    await fs.symlink(outside, path.join(root, "src"));

    await expect(processNextCodexTask(config)).resolves.toMatchObject({ status: "failed" });
    expect((await readCodexTask(config, created.task.id)).result?.contextDrift).toMatchObject([
      { path: "src/app.ts", reason: "missing_or_unreadable" }
    ]);
  });

  it("captures local Git changes without loading repository-defined drivers", async () => {
    const root = await makeWorkspace();
    const git = (args: string[]) => execFile("git", ["-C", root, ...args]);
    await git(["init", "--quiet"]);
    await fs.writeFile(path.join(root, "tracked.txt"), "original\n");
    await git(["add", "tracked.txt"]);
    await git(["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false",
      "commit", "--quiet", "-m", "Initial commit"]);
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    await fs.writeFile(path.join(root, "staged.txt"), "staged content\n");
    await git(["add", "staged.txt"]);
    await git(["config", "filter.bridgeFixture.required", "true"]);
    await fs.writeFile(path.join(root, ".gitattributes"), "tracked.txt filter=bridgeFixture\n");
    await fs.writeFile(path.join(root, "tracked.txt"), "updated content\n");
    const index = await fs.readFile(path.join(root, ".git", "index"));

    const state = await captureGitWorkspaceState(root);

    expect(state).toMatchObject({ head, changes: [".gitattributes", "staged.txt", "tracked.txt"] });
    expect(state?.diffStat).toContain("tracked.txt");
    expect(state?.diffStat).toContain("staged.txt");
    expect(await fs.readFile(path.join(root, ".git", "index"))).toEqual(index);
  });

  it("captures a linked Git worktree only when its metadata belongs to the workspace", async () => {
    const root = await makeWorkspace();
    const linked = await makeWorkspace();
    const unrelated = await makeWorkspace();
    const git = (args: string[]) => execFile("git", ["-C", root, ...args]);
    await git(["init", "--quiet"]);
    await git(["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "--quiet", "-m", "Initial commit"]);
    await git(["pack-refs", "--all"]);
    await git(["worktree", "add", "--quiet", "--detach", linked]);

    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    await fs.writeFile(path.join(linked, "new.txt"), "worktree content\n");
    await fs.copyFile(path.join(linked, ".git"), path.join(unrelated, ".git"));

    await expect(captureGitWorkspaceState(root)).resolves.toMatchObject({ head, changes: [] });
    await expect(captureGitWorkspaceState(linked)).resolves.toMatchObject({ head, changes: ["new.txt"] });
    await expect(captureGitWorkspaceState(unrelated)).resolves.toBeUndefined();
  });

  it("cooperatively cancels a running local worker task", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, {
      audit: { enabled: false },
      codexHandoff: {
        enabled: true,
        codexCommand: process.execPath,
        codexArgs: ["-e", "setInterval(() => {}, 1000)"],
        cancellationPollIntervalMs: 20,
        taskTimeoutMs: 5000
      }
    });
    const created = await codexTaskCreateTool(config, {
      title: "Cancelable task",
      prompt: "Wait until canceled."
    });
    const processing = processNextCodexTask(config, { workerId: "cancel-worker" });
    await waitFor(async () => (await readCodexTask(config, created.task.id)).status === "running");

    const cancellation = await codexTaskCancelTool(config, {
      taskId: created.task.id,
      reason: "user requested"
    });
    const processed = await processing;
    const task = await readCodexTask(config, created.task.id);

    expect(cancellation.task.cancellation?.reason).toBe("user requested");
    expect(processed.status).toBe("canceled");
    expect(task).toMatchObject({ status: "canceled", result: { canceled: true } });
  });

  it("gives one claimant ownership and preserves a cancellation committed before completion", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, { audit: { enabled: false }, codexHandoff: { enabled: true } });
    const { task } = await codexTaskCreateTool(config, { title: "Contended task", prompt: "Run once." });
    const claims = await Promise.all([
      claimNextCodexTask(config, { workerId: "worker-one" }),
      claimNextCodexTask(config, { workerId: "worker-two" })
    ]);
    const claim = claims[0] ?? claims[1];
    if (!claim) throw new Error("Neither worker claimed the queued task");
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claim).toMatchObject({ id: task.id, attempts: 1 });

    const result = {
      finishedAt: new Date().toISOString(), exitCode: 0, signal: null,
      timedOut: false, truncated: false, canceled: false,
      stdoutTail: "", stderrTail: "", logPath: "", changedFiles: [], preexistingChanges: []
    };
    await expect(finishCodexTask(config, { ...claim, claimId: "different-claim" }, result))
      .rejects.toThrow("no longer held");
    await codexTaskCancelTool(config, { taskId: task.id, reason: "committed before completion" });
    await expect(finishCodexTask(config, claim, result)).resolves.toMatchObject({
      status: "canceled", result: { exitCode: 0, canceled: false },
      cancellation: { reason: "committed before completion" }
    });
    await expect(codexTaskCancelTool(config, { taskId: task.id, reason: "too late" })).resolves.toMatchObject({
      task: { status: "canceled", cancellation: { reason: "committed before completion" } }
    });
  });

  it("does not pass host secret-like environment variables to the worker child", async () => {
    const root = await makeWorkspace();
    const previousEnv = saveEnv([
      "MOCK_AWS_SECRET_KEY",
      "GH_TOKEN",
      "CODEX_TOKEN",
      "SSH_AUTH_SOCK",
      "CODEX_HOME",
      "CUSTOM_ALLOWED"
    ]);
    process.env.MOCK_AWS_SECRET_KEY = "do-not-leak";
    process.env.GH_TOKEN = "do-not-leak";
    process.env.CODEX_TOKEN = "do-not-leak";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh-agent.sock";
    process.env.CODEX_HOME = "/tmp/codex-home";
    process.env.CUSTOM_ALLOWED = "visible";

    try {
      const workerScript = [
        "console.log(JSON.stringify({",
        "  hasPath: Boolean(process.env.PATH),",
        "  codexHome: process.env.CODEX_HOME || null,",
        "  customAllowed: process.env.CUSTOM_ALLOWED || null,",
        "  mockSecret: process.env.MOCK_AWS_SECRET_KEY || null,",
        "  ghToken: process.env.GH_TOKEN || null,",
        "  codexToken: process.env.CODEX_TOKEN || null,",
        "  sshAuthSock: process.env.SSH_AUTH_SOCK || null",
        "}));"
      ].join("");
      const config = testConfig(root, {
        audit: { enabled: false },
        codexHandoff: {
          enabled: true,
          codexCommand: process.execPath,
          codexArgs: ["-e", workerScript],
          allowedEnvKeys: [
            "PATH",
            "CODEX_HOME",
            "CUSTOM_ALLOWED",
            "MOCK_AWS_SECRET_KEY",
            "GH_TOKEN",
            "SSH_AUTH_SOCK"
          ],
          allowedEnvPrefixes: ["CODEX_"]
        }
      });

      const created = await codexTaskCreateTool(config, {
        title: "Env task",
        prompt: "Check environment."
      });
      await processNextCodexTask(config, { workerId: "env-test-worker" });
      const task = await readCodexTask(config, created.task.id);
      const payload = JSON.parse(lastLine(task.result?.stdoutTail ?? "{}")) as {
        hasPath: boolean;
        codexHome: string | null;
        customAllowed: string | null;
        mockSecret: string | null;
        ghToken: string | null;
        codexToken: string | null;
        sshAuthSock: string | null;
      };

      expect(payload).toMatchObject({
        hasPath: true,
        codexHome: "/tmp/codex-home",
        customAllowed: "visible",
        mockSecret: null,
        ghToken: null,
        codexToken: null,
        sshAuthSock: null
      });
    } finally {
      restoreEnv(previousEnv);
    }
  });

  it("routes codex_task_create deterministically to managed codex, preserves idempotency, and guards unmanaged cancel", async () => {
    const root = await makeWorkspace();
    const initialConfig = testConfig(root, {
      safetyMode: "sandbox-plus-handoff",
      audit: { enabled: false },
      codexHandoff: { enabled: true }
    });

    // 1. Submitted before managed agents are enabled -> lands in legacy unmanaged queue.
    const legacy = await codexTaskCreateTool(initialConfig, {
      title: "Review before agents enabled",
      prompt: "Review the repository.",
      idempotencyKey: "review-flow-1"
    });
    expect(legacy.task.providerId).toBeUndefined();

    // 2. User later enables managed codex agent and starts the Studio-managed worker.
    const managedConfig = testConfig(root, {
      safetyMode: "sandbox-plus-handoff",
      audit: { enabled: false },
      codexHandoff: { enabled: true, agents: { codex: process.execPath } }
    });
    await writeWorkerHeartbeat(managedConfig, {
      workerId: "studio-worker-test",
      pid: process.pid,
      status: "idle",
      managed: true
    });

    // 3. Retrying the exact same codex_task_create with the same idempotencyKey reuses cleanly (no digest conflict).
    const retried = await codexTaskCreateTool(managedConfig, {
      title: "Review before agents enabled",
      prompt: "Review the repository.",
      idempotencyKey: "review-flow-1"
    });
    expect(retried.reused).toBe(true);
    expect(retried.task.id).toBe(legacy.task.id);
    expect(retried.workerOnline).toBe(false);

    // 4. Status on the legacy queued task explicitly flags workerMismatch instead of misleadingly waiting.
    const legacyStatus = await codexTaskStatusTool(managedConfig, { taskId: legacy.task.id });
    expect(legacyStatus).toMatchObject({
      workerOnline: false,
      workerMismatch: true,
      managedAgents: ["codex"],
      nextAction: { tool: "codex_task_cancel" }
    });

    // 5. workspace_bootstrap distinguishes managed vs unmanaged workers and queued tasks.
    const bootstrap = await workspaceBootstrapTool(managedConfig);
    expect(bootstrap.handoff).toMatchObject({
      enabled: true,
      workerOnline: true,
      managedWorkerOnline: true,
      unmanagedWorkerOnline: false,
      managedAgents: ["codex"],
      recommendedCreateTool: "agent_task_create",
      unmanagedQueued: 1,
      managedQueued: 0
    });

    // 6. Studio cancel guard cancels queued unmanaged tasks and is idempotent on repeat cancel.
    const firstCancel = await cancelCodexTask(managedConfig, legacy.task.id, "Canceled in Studio", { onlyManagedOrQueued: true });
    expect(firstCancel.status).toBe("canceled");
    const repeatCancel = await cancelCodexTask(managedConfig, legacy.task.id, "Canceled in Studio", { onlyManagedOrQueued: true });
    expect(repeatCancel.status).toBe("canceled");

    // 7. Subsequent codex_task_create deterministically routes to managed codex even if a stale CLI heartbeat exists.
    await writeWorkerHeartbeat(managedConfig, {
      workerId: "stale-cli-worker",
      pid: process.pid,
      status: "idle",
      managed: false
    });
    const routed = await codexTaskCreateTool(managedConfig, {
      title: "Review after codex enabled",
      prompt: "Review the repository with managed codex."
    });
    expect(routed.task.providerId).toBe("codex");
    expect(routed.workerOnline).toBe(true);
    expect(routed.routedToManagedProvider).toBe("codex");
    const claimed = await claimNextCodexTask(managedConfig, { managed: true, workerId: "studio-worker-test" });
    expect(claimed?.id).toBe(routed.task.id);

    // 8. A running unmanaged task cannot be canceled via Studio's onlyManagedOrQueued guard.
    const manualQueued = await codexTaskCreateTool(initialConfig, {
      title: "Manual CLI running task",
      prompt: "Run via manual worker."
    });
    const manualClaimed = await claimNextCodexTask(initialConfig, { managed: false, workerId: "manual-cli" });
    expect(manualClaimed?.id).toBe(manualQueued.task.id);
    await expect(
      cancelCodexTask(managedConfig, manualQueued.task.id, "Studio cancel", { onlyManagedOrQueued: true })
    ).rejects.toThrow(/Only local agent tasks or queued unmanaged tasks/);
  });

  it("finalizes orphaned running managed tasks when their owning worker exits", async () => {
    const workspaceRoot = await makeWorkspace();
    const config = testConfig(workspaceRoot, {
      safetyMode: "sandbox-plus-handoff",
      audit: { enabled: false },
      codexHandoff: { enabled: true, agents: { codex: process.execPath } }
    });

    const first = await codexTaskCreateTool(config, {
      providerId: "codex",
      title: "Orphaned approval task",
      prompt: "Wait for approval then simulate worker crash."
    });
    const firstClaim = await claimNextCodexTask(config, { workerId: "studio-worker-4242", pid: 4242, managed: true });
    expect(firstClaim?.id).toBe(first.task.id);
    await updateTaskPermission(config, first.task.id, {
      claimId: firstClaim!.claimId,
      permission: { id: randomUUID(), title: "Pending edit", kind: "edit", requestedAt: new Date().toISOString() }
    });

    const second = await codexTaskCreateTool(config, {
      providerId: "codex",
      title: "Orphaned canceling task",
      prompt: "Canceled right before worker exit."
    });
    const secondClaim = await claimNextCodexTask(config, { workerId: "studio-worker-4242", pid: 4242, managed: true });
    expect(secondClaim?.id).toBe(second.task.id);
    await cancelCodexTask(config, second.task.id, "Stopped in Studio", { onlyManagedOrQueued: true });

    const otherWorkerTask = await codexTaskCreateTool(config, {
      providerId: "codex",
      title: "Live other worker task",
      prompt: "Owned by a different worker."
    });
    const otherClaim = await claimNextCodexTask(config, { workerId: "studio-worker-9999", pid: 9999, managed: true });
    expect(otherClaim?.id).toBe(otherWorkerTask.task.id);

    const finalized = await reconcileExitedManagedWorkerTasks(config, {
      workerId: "studio-worker-4242",
      pid: 4242,
      exitCode: 137,
      signal: "SIGKILL"
    });
    expect(finalized.map((t) => t.id).sort()).toEqual([first.task.id, second.task.id].sort());

    const afterFirst = await readCodexTask(config, first.task.id);
    expect(afterFirst.status).toBe("failed");
    expect(afterFirst.permission).toBeUndefined();
    expect(afterFirst.permissionGrant).toBeUndefined();
    expect(afterFirst.result?.signal).toBe("SIGKILL");
    expect(afterFirst.result?.stderrTail).toContain("SIGKILL");

    const afterSecond = await readCodexTask(config, second.task.id);
    expect(afterSecond.status).toBe("canceled");
    expect(afterSecond.result?.canceled).toBe(true);

    const afterOther = await readCodexTask(config, otherWorkerTask.task.id);
    expect(afterOther.status).toBe("running");
  });
});

async function makeWorkspace(): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-codex-handoff-")));
}

function lastLine(value: string): string {
  return value.trim().split(/\r?\n/).at(-1) ?? "{}";
}

function saveEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}
