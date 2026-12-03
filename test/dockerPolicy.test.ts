import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDockerRunArgs, defaultSandboxContainerName, workspaceIdentityHash } from "../src/sandbox/dockerArgs.js";
import { execContainerTool, resolveContainerWorkdir } from "../src/tools/execContainer.js";
import { sandboxStartTool } from "../src/tools/sandboxStart.js";
import { sandboxStopTool } from "../src/tools/sandboxStop.js";
import { safeToolCall, type ToolEnvelope } from "../src/server/toolEnvelope.js";
import { projectServiceStatePath } from "../src/utils/serviceState.js";
import { testConfig } from "./helpers.js";

describe("docker sandbox policy", () => {
  it("builds docker run args with fixed security defaults", () => {
    const config = testConfig("/workspace-host");
    const snapshotPath = "/tmp/mcp-repobridge-sandboxes/snapshot-test/workspace";
    const args = buildDockerRunArgs(config, snapshotPath);
    const joined = args.join(" ");

    expect(args).toContain("--name");
    expect(args).toContain(config.sandbox.containerName);
    expect(args).toContain("mcp-repobridge.managed=true");
    expect(args).toContain(`mcp-repobridge.workspace=${workspaceIdentityHash(config.workspace.root)}`);
    expect(defaultSandboxContainerName("/workspace-alpha")).not.toBe(
      defaultSandboxContainerName("/workspace-beta")
    );
    expect(args).toContain("--network");
    expect(args).toContain("none");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("no-new-privileges");
    expect(args).toContain("--read-only");
    expect(args).toContain("--memory");
    expect(args).toContain(config.sandbox.memory);
    expect(args).toContain("--cpus");
    expect(args).toContain(config.sandbox.cpus);
    expect(args).toContain("--pids-limit");
    expect(args).toContain(String(config.sandbox.pidsLimit));
    expect(joined).toContain(`source=${snapshotPath}`);
    // `--mount` rejects a bare `rw` field with exit code 125; writable is the default.
    expect(args[args.indexOf("--mount") + 1]).toBe(
      `type=bind,source=${snapshotPath},target=${config.workspace.containerPath}`
    );
    expect(joined).not.toContain(`source=${config.workspace.root}`);
    expect(joined).not.toContain("/var/run/docker.sock");
    expect(joined).not.toContain(`${os.homedir()}:`);
    expect(joined).not.toContain(".ssh");
  });

  it("keeps container workdir inside the configured workspace path", () => {
    expect(resolveContainerWorkdir("/workspace", undefined)).toBe("/workspace");
    expect(resolveContainerWorkdir("/workspace", "packages/app")).toBe("/workspace/packages/app");
    expect(() => resolveContainerWorkdir("/workspace", "..")).toThrow(/escapes/);
    expect(() => resolveContainerWorkdir("/workspace", "/tmp")).toThrow(/escapes/);
  });

  it("rejects denied commands before docker execution and records audit", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-exec-")));
    const config = testConfig(root);

    await expect(execContainerTool(config, { command: "curl https://example.com" })).rejects.toThrow(/rejected/);

    const auditText = await fs.readFile(projectServiceStatePath(root, "audit.log"), "utf8");
    const record = JSON.parse(auditText.trim()) as { tool: string; action: string; summary: { commandPreview: string } };
    expect(record.tool).toBe("exec_container");
    expect(record.action).toBe("deny");
    expect(record.summary.commandPreview).toContain("curl");
  });

  it("surfaces a clear hint when docker itself is unavailable", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-exec-")));

    // Docker must be missing for the whole call, so hide it with an empty PATH
    // instead of depending on the host not having Docker installed. Without
    // this the spawn failure used to surface as a raw ENOENT error instead of
    // an actionable classification.
    await withoutDockerOnPath(async () => {
      const manual = await safeToolCall("exec_container", () =>
        execContainerTool(testConfig(root), { command: "echo ok" })
      );
      const onDemand = await safeToolCall("exec_container", () =>
        execContainerTool(testConfig(root, { sandbox: { startMode: "on-demand" } }), { command: "echo ok" })
      );

      expect((manual.structuredContent as ToolEnvelope).error).toMatchObject({
        code: "DOCKER_UNAVAILABLE",
        retryable: false
      });
      expect((onDemand.structuredContent as ToolEnvelope).error).toMatchObject({
        code: "DOCKER_UNAVAILABLE",
        retryable: false
      });
    });
  });

  it("blocks sandbox_start and sandbox_stop when policy.allowExec is false", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-strict-ro-")));
    const config = testConfig(root, { policy: { allowExec: false } });

    await expect(sandboxStartTool(config)).rejects.toThrow(/disabled by policy/i);
    await expect(sandboxStopTool(config)).rejects.toThrow(/disabled by policy/i);
  });
});

async function withoutDockerOnPath(run: () => Promise<void>): Promise<void> {
  const emptyPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-empty-path-")));
  // process.env is case-sensitive inside worker threads on Windows, where the
  // variable may be spelled "Path", so replace every casing of it.
  const saved = Object.entries(process.env).filter(([name]) => name.toUpperCase() === "PATH");
  for (const [name] of saved) delete process.env[name];
  process.env.PATH = emptyPath;
  try {
    await run();
  } finally {
    delete process.env.PATH;
    for (const [name, value] of saved) process.env[name] = value;
    await fs.rm(emptyPath, { recursive: true, force: true });
  }
}
