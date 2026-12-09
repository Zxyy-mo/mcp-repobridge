import fs from "node:fs/promises";
import { privateFixture } from "./helpers.js";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBridgeStatus, inspectEnvironment, restartBridge, rotateBridge, startBridge, stopBridge, writePrivateFileAtomic } from "../src/control/bridgeController.js";
import * as transport from "../src/net/envProxy.js";

describe("bridge controller lifecycle and metadata", () => {
  let scratch: string;
  let projectRoot: string;
  let stateDir: string;

  beforeEach(async () => {
    scratch = await privateFixture("repobridge-controller-");
    projectRoot = path.join(scratch, "project");
    stateDir = path.join(scratch, "state");
    await Promise.all([fs.mkdir(projectRoot), fs.mkdir(stateDir, { mode: 0o700 })]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("rejects unexpected provision and rotate credentials before changing files or stopping the runtime", async () => {
    const options = { projectRoot, stateDir, port: 0 };
    const original = await startBridge(options);
    try {
      const admin = vi.spyOn(transport, "proxyAwareFetch");
      const relay = { ...options, tunnel: "worker-relay", relayBaseUrl: "https://relay.example",
        trustedRelayBaseUrls: ["https://relay.example"], relayAdminToken: "fixture", restartIfRunning: true };
      const pairingPath = path.join(stateDir, "relay-state.json");
      const statePath = path.join(stateDir, "bridge-state.json");
      const configBefore = await fs.readFile(original.configPath, "utf8");
      const before = await fs.readFile(statePath, "utf8");
      for (const [mode, authMode, authGeneration] of [
        ["bearer", "oauth", "gen"], ["oauth", "bearer", "gen"], ["oauth", undefined, "gen"],
        ["oauth", "oauth", undefined], ["oauth", "oauth", " "]
      ] as const) {
        admin.mockResolvedValueOnce(Response.json({ authMode, authGeneration, pairingSecret: "unexpected" }));
        await expect(restartBridge({ ...relay, relayAuthMode: mode })).rejects.toThrow(/authMode|authGeneration/);
        await expect(fs.stat(pairingPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(statePath, "utf8")).toBe(before);
      }
      const saved = { connectorId: "test", relayBaseUrl: relay.relayBaseUrl, pairingSecret: "original", authMode: "oauth",
        authGeneration: "pinned", authorizedCapabilities: ["read", "sandbox-exec"] };
      await writePrivateFileAtomic(stateDir, "relay-state.json", JSON.stringify(saved));
      await writePrivateFileAtomic(stateDir, "bridge-state.json", JSON.stringify({ ...original,
        tunnel: { mode: "worker-relay", connectorId: saved.connectorId, relayBaseUrl: relay.relayBaseUrl } }));
      for (const [authMode, authGeneration] of [["bearer", "pinned"], ["oauth", "different"], ["oauth", null]]) {
        admin.mockResolvedValueOnce(Response.json({ authMode, authGeneration, pairingSecret: "unexpected" }));
        await expect(rotateBridge(relay)).rejects.toThrow(/authMode|authGeneration/);
        expect(JSON.parse(await fs.readFile(pairingPath, "utf8"))).toEqual(saved);
      }
      expect(await fs.readFile(original.configPath, "utf8")).toBe(configBefore);
      expect(await getBridgeStatus(options)).toMatchObject({ running: true, runtimePid: original.runtime.pid });
    } finally {
      await stopBridge(options);
    }
  }, 30_000);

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
      // Windows cannot execute the POSIX shebang tunnel fixture.
      const withTunnel = process.platform !== "win32";
      await expect(startBridge({ projectRoot, stateDir, runtime, tunnel: withTunnel ? "cloudflare" : "none", port: 18765 }))
        .rejects.toThrow(/refusing to overwrite.*bridge-state\.json/i);
      for (const file of withTunnel ? [runtimePidPath, tunnelPidPath] : [runtimePidPath]) {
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
