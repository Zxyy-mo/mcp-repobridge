import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHttpMcpServer, type RunningHttpMcpServer } from "../src/server/mcpServer.js";
import { startStudioServer } from "../src/studio/studioServer.js";
import { WorkspaceEditService } from "../src/workspaceEdit/service.js";
import { enforceSafetyMode } from "../src/config/config.js";
import { sandboxTaskStatus } from "../src/sandbox/taskRunner.js";
import { stopSandbox } from "../src/sandbox/dockerClient.js";
import { e2eSandboxImage, testConfig } from "./helpers.js";

const supported = ["darwin", "linux"].includes(process.platform);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe.skipIf(!supported)("direct workspace editing", () => {
  let temp: string;
  let root: string;
  let running: RunningHttpMcpServer | undefined;
  let client: Client | undefined;

  beforeEach(async () => {
    temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "repobridge-edit-test-"));
    root = path.join(temp, "repo");
    await fs.mkdir(root);
    vi.stubEnv("MCP_REPOBRIDGE_STATE_DIR", path.join(temp, "state"));
    vi.stubEnv("SECURE_MCP_TOKEN", "direct-edit-test-token");
  });

  afterEach(async () => {
    await client?.close();
    await running?.close();
    client = undefined;
    running = undefined;
    vi.unstubAllEnvs();
    await fs.rm(temp, { recursive: true, force: true });
  });

  async function connect(config = directConfig(), token = "direct-edit-test-token") {
    running = await startHttpMcpServer(config);
    client = new Client({ name: "workspace-edit-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(running.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    }));
    return client;
  }

  function directConfig() {
    return testConfig(root, {
      safetyMode: "workspace-direct-edit",
      server: { transport: "streamable-http", port: 0, toolProfile: "compact", toolResultMode: "summary-only" },
      extensions: { enabled: true, hostMcpEnabled: true },
      codexHandoff: { enabled: true }
    });
  }

  it("publishes one batch through MCP, handles retries and conflicts, and can undo", async () => {
    const connection = await connect();
    const names = (await connection.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("workspace_edit");
    expect(names).not.toContain("mcp_call");
    expect(names).not.toContain("codex_task_create");
    await fs.writeFile(path.join(root, "file.txt"), "before");
    const args = { operationId: "edit1", operations: [
      { action: "edit", path: "file.txt", sha256: hash("before"), edits: [{ oldText: "before", newText: "after" }] },
      { action: "create", path: "new/test.txt", content: "sample" }
    ] };
    const call = () => connection.callTool({ name: "workspace_edit", arguments: args });
    expect(await call()).toMatchObject({ isError: false, structuredContent: { data: { changeId: "edit1", status: "applied" } } });
    expect(await call()).toMatchObject({ isError: false, structuredContent: { data: { changeId: "edit1" } } });
    expect(await fs.readFile(path.join(root, "file.txt"), "utf8")).toBe("after");
    expect(await fs.readFile(path.join(root, "new/test.txt"), "utf8")).toBe("sample");
    const conflict = await connection.callTool({ name: "workspace_edit", arguments: { ...args, operationId: "edit2" } });
    expect(conflict).toMatchObject({ isError: true, structuredContent: { error: { code: "EDIT_CONFLICT" } } });
    const history = new WorkspaceEditService(root);
    await expect(history.list()).resolves.toMatchObject({ history: [{ changeId: "edit1" }] });
    const otherRoot = path.join(temp, "other");
    await fs.mkdir(otherRoot);
    const otherProject = new WorkspaceEditService(otherRoot);
    expect(await otherProject.list()).toEqual({ history: [] });
    await expect(otherProject.undo("edit1", "undo-edit1")).rejects.toMatchObject({ toolCode: "EDIT_NOT_FOUND" });
    await history.undo("edit1", "undo-edit1");
    expect(await fs.readFile(path.join(root, "file.txt"), "utf8")).toBe("before");
    await expect(fs.stat(path.join(root, "new/test.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects protected and out-of-scope paths without applying the first operation", async () => {
    const config = directConfig();
    const edits = new WorkspaceEditService(root);
    const outside = path.join(temp, "outside.txt");
    await fs.writeFile(outside, "untouched");
    await fs.link(outside, path.join(root, "linked.txt"));
    await fs.symlink(temp, path.join(root, "redirect"));
    for (const relative of ["../outside.txt", "redirect/outside.txt", "linked.txt", ".git/config", ".env", ".secure-mcp/local.json"]) {
      await expect(edits.edit(config, {
        operationId: "blocked",
        operations: [{ action: "create", path: "valid.txt", content: "new" }, { action: "create", path: relative, content: "bad" }]
      })).rejects.toThrow();
      await expect(fs.stat(path.join(root, "valid.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(outside, "utf8")).toBe("untouched");
  });

  it.each([".dev.vars", ".DEV.VARS.preview", ".Wrangler/state"])("rejects a direct edit to %s", async (file) => {
    const edits = new WorkspaceEditService(root);
    await expect(edits.edit(directConfig(), {
      operationId: "relay-secrets", operations: [{ action: "create", path: file, content: "changed" }]
    })).rejects.toMatchObject({ toolCode: "EDIT_PATH_DENIED" });
    await expect(fs.stat(path.join(root, file))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.getuid?.() === 0)("rolls back the first file when a later publish fails", async () => {
    const confined = path.join(root, "locked");
    await fs.mkdir(confined, { mode: 0o500 });
    const existing = path.join(root, "existing");
    await fs.mkdir(existing);
    const file = path.join(root, "original.txt");
    await fs.writeFile(file, "keep");
    try {
      const edits = new WorkspaceEditService(root);
      await expect(edits.edit(directConfig(), { operationId: "rollback-check", operations: [
        { action: "replace", path: "original.txt", sha256: hash("keep"), content: "changed" },
        { action: "create", path: "existing/nested/child/file.txt", content: "roll back directories" },
        { action: "create", path: "locked/new.txt", content: "cannot publish" }
      ] })).rejects.toMatchObject({ toolCode: "EDIT_IO" });
      expect(await fs.readFile(file, "utf8")).toBe("keep");
      expect(await fs.readdir(existing)).toEqual([]);
      expect(await edits.list()).toMatchObject({ history: [{ changeId: "rollback-check", status: "rolled_back" }] });
    } finally {
      await fs.chmod(confined, 0o700);
    }
  });

  it("keeps unexpected helper diagnostics in the local runtime log", async () => {
    const edits = new WorkspaceEditService(root);
    Object.defineProperty(edits, "python", { value: process.execPath });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(edits.recover()).rejects.toMatchObject({
        toolCode: "EDIT_UNAVAILABLE",
        message: "The workspace helper stopped before returning a result. Retry with the same operation ID."
      });
      expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/Workspace edit helper stopped: .*bad option: -I/));
    } finally {
      stderr.mockRestore();
    }
  });

  it("rejects edits after shutdown, after directory replacement and in the read-only profile", async () => {
    const config = directConfig();
    const edits = new WorkspaceEditService(root);
    const input = { operationId: "example", operations: [{ action: "create" as const, path: "new.txt", content: "new" }] };
    await fs.rename(root, path.join(temp, "previous"));
    await fs.mkdir(root);
    await expect(edits.edit(config, input)).rejects.toMatchObject({ toolCode: "EDIT_ROOT_CHANGED" });
    await edits.close();
    await expect(edits.edit(config, input)).rejects.toMatchObject({ toolCode: "EDIT_DISABLED" });
    const connection = await connect({ ...config, safetyMode: "read-only-strict" });
    expect((await connection.listTools()).tools.map(({ name }) => name)).not.toContain("workspace_edit");
    expect(await connection.callTool({ name: "workspace_edit", arguments: input }).catch((error) => error))
      .toMatchObject({ isError: true });
  });

  it("stores the Studio profile and exposes history and undo only to Studio users", async () => {
    const studio = await startStudioServer({ port: 0, defaultProjectRoot: root });
    try {
      const headers = { Authorization: `Bearer ${studio.bootstrapToken}`, "Content-Type": "application/json", "X-Studio-Request": "1" };
      const projects = await (await fetch(studio.url + "/api/projects", { headers })).json();
      const project = projects.projects[0];
      const target = studio.url + "/api/projects/" + project.id;
      const changeProfile = (safetyMode: string) => fetch(target, { method: "PATCH", headers, body: JSON.stringify({ safetyMode }) });
      expect(await (await changeProfile("workspace-direct-edit")).json()).toMatchObject({ project: { safetyMode: "workspace-direct-edit" } });
      const edits = new WorkspaceEditService(root);
      await edits.edit(directConfig(), {
        operationId: "studio-edit", operations: [{ action: "create", path: "demo.txt", content: "example" }]
      });
      expect(await (await changeProfile("read-only-strict")).json()).toMatchObject({ project: { safetyMode: "read-only-strict" } });
      const history = target + "/workspace-edits";
      expect((await fetch(history)).status).toBe(401);
      expect(await (await fetch(history, { headers })).json()).toMatchObject({ history: [{ changeId: "studio-edit" }] });
      const detail = history + "/studio-edit";
      expect(await (await fetch(detail, { headers })).json()).toMatchObject({ files: [{ path: "demo.txt", after: "example" }] });
      const undone = await fetch(detail, { method: "POST", headers, body: JSON.stringify({ operationId: "studio-undo" }) });
      expect(await undone.json()).toMatchObject({ changeId: "studio-undo", status: "applied" });
      await expect(fs.stat(path.join(root, "demo.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await studio.close();
    }
  });

  it.skipIf(process.env.RUN_E2E !== "1")("verifies the edited version and saves selected Docker output", async () => {
    const config = directConfig();
    config.sandbox = {
      ...config.sandbox, image: e2eSandboxImage,
      startMode: "on-demand", timeoutMs: 12_000, containerName: `repobridge-direct-test-${path.basename(temp)}`
    };
    const connection = await connect(config);
    try {
      const edited = await connection.callTool({ name: "workspace_edit", arguments: {
        operationId: "edit-for-command", operations: [{ action: "create", path: "input.txt", content: "edited" }]
      } });
      expect(edited).toMatchObject({ isError: false });
      const command = { name: "exec_container", arguments: {
        command: "cp input.txt generated.txt && touch cache.tmp",
        persistPaths: ["generated.txt"], operationId: "save-command", yieldMs: 12000
      } };
      const response = await connection.callTool(command);
      expect(response).toMatchObject({ isError: false, structuredContent: {
        data: { snapshotId: expect.any(String), writeback: { status: "saved" } }
      } });
      expect(await fs.readFile(path.join(root, "generated.txt"), "utf8")).toBe("edited");
      await expect(fs.stat(path.join(root, "cache.tmp"))).rejects.toMatchObject({ code: "ENOENT" });
      const again = await connection.callTool(command);
      expect(again.structuredContent).toMatchObject({ data: { snapshotId: (response.structuredContent?.data as { snapshotId: string }).snapshotId } });

      const asyncCommand = (output: string) => connection.callTool({ name: "exec_container", arguments: {
        command: `sleep 1 && cp input.txt ${output}`,
        persistPaths: [output], operationId: output.replace(".", "-"), yieldMs: 1
      } });
      const toCancel = await asyncCommand("canceled.txt");
      expect(toCancel.structuredContent).toMatchObject({ status: "accepted" });
      await expect(connection.callTool({
        name: "sandbox_task_cancel", arguments: { taskId: (toCancel.structuredContent?.data as { taskId: string }).taskId }
      })).resolves.toMatchObject({ structuredContent: { data: { task: { status: "canceled" } } } });
      await expect(fs.stat(path.join(root, "canceled.txt"))).rejects.toMatchObject({ code: "ENOENT" });

      const pending = await asyncCommand("revoked.txt");
      expect(pending.structuredContent).toMatchObject({ status: "accepted" });
      const pendingId = (pending.structuredContent?.data as { taskId: string }).taskId;
      await client?.close();
      client = undefined;
      await running?.close();
      running = undefined;
      await expect.poll(() => sandboxTaskStatus(enforceSafetyMode(config), pendingId), { timeout: 7000 })
        .toMatchObject({ task: { writeback: { status: "failed" } } });
      await expect(fs.stat(path.join(root, "revoked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await stopSandbox(config);
    }
  }, 30_000);
});
