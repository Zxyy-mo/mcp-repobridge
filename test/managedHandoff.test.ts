import { execFileSync, fork } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { REPO_ROOT, resolveStatePaths, stopBridge } from "../src/control/bridgeController.js";
import { startStudioServer } from "../src/studio/studioServer.js";
import { testConfig } from "./helpers.js";

it("runs an approved edit and cancels a pending edit through Studio, HTTP MCP and an ACP subprocess", async () => {
  execFileSync(process.execPath, [path.join(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", REPO_ROOT]);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "repobridge-managed-")));
  const fixture = path.join(REPO_ROOT, "test/fixtureHandoffAgent.mjs");
  const studio = await startStudioServer({ port: 0, defaultProjectRoot: root });
  const headers = { Authorization: `Bearer ${studio.bootstrapToken}`, "X-Studio-Request": "1", "Content-Type": "application/json" };
  const api = async (url: string, body?: unknown) => {
    const res = await fetch(studio.url + url, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined });
    const result = await res.json();
    if (!res.ok) throw new Error(`${url}: ${result.error}`);
    return result;
  };
  const mcp = new Client({ name: "acceptance", version: "1" });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const res = await mcp.callTool({ name, arguments: args });
    if (res.isError) throw new Error(`${name}: ${JSON.stringify(res.content)}`);
    return res.structuredContent!.data as { task: { id: string; status: string; result?: { changedFiles: string[] } }; content: string };
  };
  try {
    await fs.writeFile(path.join(root, "marker.txt"), "");
    execFileSync("git", ["init", "-q", root]);
    const probe = net.createServer();
    await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const projectId = (await api("/api/projects")).projects[0].id;
    const { status } = await api("/api/bridge/start", { projectRoot: root, port, clientPreset: "gemini-devmode",
      tunnel: "none", safetyMode: "sandbox-plus-handoff", handoffAgents: { agy: fixture, claude: fixture, codex: fixture } });
    expect(status.running).toBe(true);
    await mcp.connect(new StreamableHTTPClientTransport(new URL(status.localMcpUrl), {
      requestInit: { headers: { Authorization: `Bearer ${status.token}` } }
    }));
    const local = `/api/projects/${projectId}/handoff`;
    const waitPermission = async (taskId: string, title: string) => {
      let permission: { id: string; canTrustTask?: boolean; kind?: string; locations?: Array<{ path: string; outside: boolean }>;
        fields?: Array<{ key: string; value: string }>; diffs?: Array<{ path: string; newText: string }> } | undefined;
      const pending = expect.poll(async () => {
        const state = await api(local);
        const entry = state.tasks.find((t: { taskId: string }) => t.taskId === taskId);
        const p = entry?.permission;
        permission = p;
        return state.online && !!entry?.prompt && p?.title === title && !p.decision;
      }, { timeout: 15000, interval: 250 }).toBe(true);
      try { await pending; }
      catch (cause) {
        const status = (await tool("codex_task_status", { taskId })).task.status;
        const log = (await tool("codex_task_tail", { taskId })).content;
        throw new Error(`Missing fixture permission "${title}" for ${status} task: ${log}`, { cause });
      }
      expect(permission?.canTrustTask).toBe(true);
      return permission!;
    };
    for (const providerId of ["agy", "claude", "codex"]) for (const cancel of [false, true]) {
      const { task } = await tool("agent_task_create", { title: "Edit fixture", prompt: "Append marker (overlapping fixture)",
        providerId, relevantFiles: ["marker.txt"] });
      const { id, kind, locations } = await waitPermission(task.id, "Read marker.txt");
      expect(kind).toBe("read");
      expect(locations).toEqual([{ path: "marker.txt", outside: false }]);
      expect((await tool("codex_task_status", { taskId: task.id })).task).toMatchObject({ awaitingLocalApproval: { kind: "read" } });
      expect((await tool("codex_task_tail", { taskId: task.id, offset: 0 })).content).toContain("Session ready");
      if (cancel) await tool("codex_task_cancel", { taskId: task.id });
      else if (providerId === "claude") {
        await api(local, { taskId: task.id, id, decision: "allow" });
        const { id: next } = await waitPermission(task.id, "Append test marker to marker.txt");
        await expect(api(local, { taskId: task.id, id, decision: "trust-task" })).rejects.toThrow(/expired/);
        await api(local, { taskId: task.id, id: next, decision: "allow" });
      } else {
        const unauthorized = await fetch(studio.url + local, { method: "POST",
          headers: { "X-Studio-Request": "1", "Content-Type": "application/json" },
          body: JSON.stringify({ taskId: task.id, id, decision: "trust-task" }) });
        expect(unauthorized.status).toBe(401);
        await api(local, { taskId: task.id, id, decision: "trust-task" });
      }
      await expect.poll(async () => (await tool("codex_task_status", { taskId: task.id })).task.status,
        { timeout: 8000, interval: 200 }).toBe(cancel ? "canceled" : "succeeded");
      if (!cancel) expect((await tool("codex_task_status", { taskId: task.id })).task.result?.changedFiles).toContain("marker.txt");
      if (!cancel && providerId !== "claude") expect((await tool("codex_task_tail", { taskId: task.id })).content)
        .toContain("Task approval: allowed edit once");
    }
    for (const decision of ["deny", "trust-task"]) {
      const { task } = await tool("agent_task_create", { providerId: "agy", title: "No write", prompt: "persistent-only fixture" });
      const { id } = await waitPermission(task.id, "Read marker.txt");
      await api(local, { taskId: task.id, id, decision });
      await expect.poll(async () => (await tool("codex_task_status", { taskId: task.id })).task.status).toBe("failed");
      if (decision === "trust-task") expect((await tool("codex_task_tail", { taskId: task.id })).content)
        .toContain("agent offered no one-time allow option");
    }
    await api(local + "/policy", { autoAllowWorkspaceEdits: true });
    const policyEdit = (await tool("agent_task_create", { providerId: "codex", title: "Policy edit", prompt: "edit-only fixture" })).task;
    await expect.poll(async () => (await tool("codex_task_status", { taskId: policyEdit.id })).task.status,
      { timeout: 8000, interval: 200 }).toBe("succeeded");
    expect((await tool("codex_task_tail", { taskId: policyEdit.id })).content).toContain("Local policy: allowed workspace edit marker.txt");
    const outsideEdit = (await tool("agent_task_create", { providerId: "codex", title: "Outside edit", prompt: "outside edit fixture" })).task;
    const outsideRequest = await waitPermission(outsideEdit.id, "Append test marker to marker.txt");
    expect(outsideRequest.kind).toBe("edit");
    expect(outsideRequest.locations?.[0]).toMatchObject({ outside: true });
    expect(outsideRequest.diffs?.[0]).toMatchObject({ newText: "approved" });
    expect(outsideRequest.fields).toContainEqual({ key: "toolSummary", value: "Append marker" });
    const afterCancel = await api(local + "/cancel", { taskId: outsideEdit.id });
    const canceling = afterCancel.tasks.find((t: { taskId: string }) => t.taskId === outsideEdit.id);
    expect(canceling?.canceling || canceling?.status === "canceled").toBe(true);
    await expect.poll(async () => (await tool("codex_task_status", { taskId: outsideEdit.id })).task.status,
      { timeout: 8000, interval: 200 }).toBe("canceled");
    expect((await api(local + "/policy", { autoAllowWorkspaceEdits: false })).policy).toEqual({ autoAllowWorkspaceEdits: false });
    expect(await fs.readFile(path.join(root, "marker.txt"), "utf8")).toBe("approved\n".repeat(4));
  } finally {
    await mcp.close();
    await stopBridge({ projectRoot: root });
    await studio.close();
    await delay(150);
    await fs.rm(resolveStatePaths({ projectRoot: root }).stateDir, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
}, 90000);

it("exits managed handoff runtime cleanly on SIGTERM without waiting for SIGKILL", async () => {
  if (process.platform === "win32") return;
  execFileSync(process.execPath, [path.join(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", REPO_ROOT]);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "repobridge-sigterm-")));
  const configPath = path.join(root, "runtime.config.json");
  const fixture = path.join(REPO_ROOT, "test/fixtureHandoffAgent.mjs");
  try {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const config = testConfig(root, {
      safetyMode: "sandbox-plus-handoff",
      server: { transport: "streamable-http", host: "127.0.0.1", port },
      audit: { enabled: false },
      codexHandoff: { enabled: true, agents: { codex: fixture } }
    });
    await fs.writeFile(configPath, JSON.stringify(config), "utf8");
    const runtime = fork(path.join(REPO_ROOT, "dist/index.js"), ["--config", configPath], {
      execArgv: [],
      env: { ...process.env, SECURE_MCP_TOKEN: "sigterm-test-token-123456" },
      stdio: ["ignore", "ignore", "pipe", "ipc"]
    });
    let stderr = "";
    runtime.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Runtime did not emit ready: ${stderr}`)), 10_000);
        runtime.once("message", (msg: unknown) => {
          if (typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "mcp-runtime-ready") {
            clearTimeout(timer);
            resolve();
          }
        });
        runtime.once("exit", (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`Runtime exited early (${signal ?? code}): ${stderr}`));
        });
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => {
          runtime.kill("SIGKILL");
          reject(new Error(`Runtime ignored SIGTERM and had to be SIGKILLed: ${stderr}`));
        }, 5_000);
        runtime.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });

      runtime.kill("SIGTERM");
      const exited = await exitPromise;
      expect(exited.code).toBe(0);
      expect(exited.signal).toBeNull();
    } finally {
      if (runtime.exitCode === null && runtime.signalCode === null) runtime.kill("SIGKILL");
    }
  } finally {
    await fs.rm(resolveStatePaths({ projectRoot: root }).stateDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}, 20000);
