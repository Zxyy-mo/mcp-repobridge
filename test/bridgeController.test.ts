import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectEnvironment, startBridge } from "../src/control/bridgeController.js";

describe("bridge controller lifecycle and metadata", () => {
  let scratch: string;
  let projectRoot: string;
  let stateDir: string;

  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "repobridge-controller-"));
    projectRoot = path.join(scratch, "project");
    stateDir = path.join(scratch, "state");
    await Promise.all([fs.mkdir(projectRoot), fs.mkdir(stateDir, { mode: 0o700 })]);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("accepts a linked worktree with matching metadata", async () => {
    const mainGit = path.join(scratch, "main", ".git");
    const worktreeGit = path.join(mainGit, "worktrees", "project");
    const pointer = path.join(projectRoot, ".git");
    await fs.mkdir(worktreeGit, { recursive: true });
    await Promise.all([
      fs.writeFile(pointer, `gitdir: ${worktreeGit}\n`),
      fs.writeFile(path.join(worktreeGit, "gitdir"), `${pointer}\n`),
      fs.writeFile(path.join(worktreeGit, "commondir"), "../..\n"),
      fs.writeFile(path.join(worktreeGit, "HEAD"), "ref: refs/heads/linked\n")
    ]);

    await expect(inspectEnvironment(projectRoot)).resolves.toMatchObject({ isGitRepo: true, gitBranch: "linked" });
  });

  it("limits how much HEAD metadata it parses", async () => {
    const gitDir = path.join(projectRoot, ".git");
    await fs.mkdir(gitDir);
    await fs.writeFile(path.join(gitDir, "HEAD"), `ref: refs/heads/${"a".repeat(9000)}\n`);

    await expect(inspectEnvironment(projectRoot)).resolves.toMatchObject({ isGitRepo: true, gitBranch: "HEAD" });
  });

  it("cleans up the new runtime and tunnel when state persistence fails", async () => {
    const runtime = path.join(scratch, "runtime.cjs");
    const tunnel = path.join(scratch, "cloudflared");
    const runtimePidPath = path.join(scratch, "runtime.pid");
    const tunnelPidPath = path.join(scratch, "tunnel.pid");
    await fs.mkdir(path.join(stateDir, "bridge-state.json"));
    await fs.writeFile(runtime, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(runtimePidPath)}, String(process.pid));`,
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
      'process.send({ type: "mcp-runtime-ready", url: "http://127.0.0.1:18765/mcp" });'
    ].join("\n"));
    await fs.writeFile(tunnel, [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(tunnelPidPath)}, String(process.pid));`,
      'setInterval(() => {}, 1000);',
      'console.log("https://controller-fixture.trycloudflare.com");',
      ''
    ].join("\n"), { mode: 0o700 });
    vi.stubEnv("PATH", `${scratch}${path.delimiter}${process.env.PATH ?? ""}`);

    try {
      await expect(startBridge({ projectRoot, stateDir, runtime, tunnel: "cloudflare", port: 18765 }))
        .rejects.toThrow(/refusing to overwrite.*bridge-state\.json/i);
      for (const file of [runtimePidPath, tunnelPidPath]) {
        const pid = Number(await fs.readFile(file, "utf8"));
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      }
    } finally {
      // Keep a regression failure from leaving fixtures running.
      for (const file of [runtimePidPath, tunnelPidPath]) {
        const pid = Number(await fs.readFile(file, "utf8").catch(() => ""));
        if (!pid) continue;
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  }, 10_000);
});
