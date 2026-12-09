import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverLocalAgents } from "../src/codexHandoff/agentDiscovery.js";
import { startStudioServer, type RunningStudioServer } from "../src/studio/studioServer.js";
import { privateFixture } from "./helpers.js";

const tempDirs: string[] = [];
let studio: RunningStudioServer | undefined;

afterEach(async () => {
  if (studio) {
    await studio.close().catch(() => undefined);
    studio = undefined;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("local agent auto-discovery", () => {
  it("finds PATH binaries, resolves npm/pnpm global JS entries, and skips .cmd shims on Windows", async () => {
    const root = await privateFixture("agent-discover-win-");
    tempDirs.push(root);

    const pathBin = path.join(root, "bin");
    const npmGlobal = path.join(root, "appdata", "npm", "node_modules");
    const pnpmGlobal = path.join(root, "localappdata", "pnpm", "global", "v11", "node_modules");
    const claudePkg = path.join(npmGlobal, "@agentclientprotocol", "claude-agent-acp");
    const codexPkg = path.join(pnpmGlobal, "@agentclientprotocol", "codex-acp");

    await fs.mkdir(pathBin, { recursive: true });
    await fs.mkdir(path.join(claudePkg, "dist"), { recursive: true });
    await fs.mkdir(path.join(codexPkg, "bin"), { recursive: true });

    const agyExe = path.join(pathBin, "agy.exe");
    const claudeShim = path.join(pathBin, "claude-agent-acp.cmd");
    const claudeJs = path.join(claudePkg, "dist", "index.js");
    const codexJs = path.join(codexPkg, "bin", "codex-acp.js");

    await fs.writeFile(agyExe, "binary");
    await fs.writeFile(claudeShim, "@echo off\r\n");
    await fs.writeFile(claudeJs, "export {};\n");
    await fs.writeFile(
      path.join(claudePkg, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", bin: { "claude-agent-acp": "./dist/index.js" } })
    );
    await fs.writeFile(codexJs, "export {};\n");
    await fs.writeFile(
      path.join(codexPkg, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/codex-acp", bin: "./bin/codex-acp.js" })
    );

    const result = await discoverLocalAgents({
      platform: "win32",
      env: {
        PATH: pathBin,
        APPDATA: path.join(root, "appdata"),
        LOCALAPPDATA: path.join(root, "localappdata")
      },
      homeDir: path.join(root, "home"),
      execPath: path.join(root, "node", "node.exe"),
      repoRoot: path.join(root, "repobridge")
    });

    expect(result.agents.agy).toMatchObject({ found: true, path: await fs.realpath(agyExe), source: "path", protocol: "acp" });
    expect(result.agents.claude).toMatchObject({ found: true, path: await fs.realpath(claudeJs), source: "npm-global", protocol: "acp" });
    expect(result.agents.claude.candidates.every((c) => !/\.cmd$/i.test(c))).toBe(true);
    expect(result.agents.codex).toMatchObject({ found: true, path: await fs.realpath(codexJs), source: "pnpm-global", protocol: "acp" });
  });

  it("prefers native Claude and Codex CLIs over ACP adapters by unwrapping Windows pnpm v11 shims", async () => {
    const root = await privateFixture("agent-discover-native-");
    tempDirs.push(root);

    const pnpmBin = path.join(root, "pnpm", "bin");
    const claudeDir = path.join(root, "pnpm", "global", "v11", "hash1", "node_modules", "@anthropic-ai", "claude-code");
    const codexDir = path.join(root, "pnpm", "global", "v11", "hash2", "node_modules", "@openai", "codex", "bin");
    const adapterDir = path.join(root, "appdata", "npm", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist");
    await fs.mkdir(pnpmBin, { recursive: true });
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.mkdir(codexDir, { recursive: true });
    await fs.mkdir(adapterDir, { recursive: true });

    const claudeJs = path.join(claudeDir, "cli.js");
    const codexJs = path.join(codexDir, "codex.js");
    const adapterJs = path.join(adapterDir, "index.js");
    await fs.writeFile(claudeJs, "export {};\n");
    await fs.writeFile(codexJs, "export {};\n");
    await fs.writeFile(adapterJs, "export {};\n");
    await fs.writeFile(
      path.join(pnpmBin, "claude.ps1"),
      `& "node.exe" "$basedir/../global/v11/hash1/node_modules/@anthropic-ai/claude-code/cli.js" $args\n`
    );
    await fs.writeFile(
      path.join(pnpmBin, "codex.ps1"),
      `& "node.exe" "$basedir/../global/v11/hash2/node_modules/@openai/codex/bin/codex.js" $args\n`
    );

    const result = await discoverLocalAgents({
      platform: "win32",
      env: {
        PATH: pnpmBin,
        APPDATA: path.join(root, "appdata"),
        LOCALAPPDATA: path.join(root, "empty-localappdata")
      },
      homeDir: path.join(root, "empty-home"),
      execPath: path.join(root, "empty-node", "node.exe"),
      repoRoot: path.join(root, "repobridge")
    });

    expect(result.agents.claude).toMatchObject({
      found: true,
      path: await fs.realpath(claudeJs),
      source: "pnpm-global",
      protocol: "claude-stream-json"
    });
    expect(result.agents.claude.candidates).toContain(await fs.realpath(adapterJs));
    expect(result.agents.codex).toMatchObject({
      found: true,
      path: await fs.realpath(codexJs),
      source: "pnpm-global",
      protocol: "codex-app-server"
    });
  });

  it("excludes binaries planted inside the target workspace or RepoBridge installation", async () => {
    const root = await privateFixture("agent-discover-exclude-");
    tempDirs.push(root);

    const workspaceDir = path.join(root, "workspace");
    const repoDir = path.join(root, "repobridge");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });

    const plantedAgy = path.join(workspaceDir, "agy.exe");
    const repoAgy = path.join(repoDir, "agy.exe");
    await fs.writeFile(plantedAgy, "untrusted");
    await fs.writeFile(repoAgy, "repo");

    const result = await discoverLocalAgents({
      projectRoot: workspaceDir,
      repoRoot: repoDir,
      platform: "win32",
      env: {
        PATH: `${workspaceDir};${repoDir}`,
        APPDATA: path.join(root, "empty-appdata"),
        LOCALAPPDATA: path.join(root, "empty-localappdata")
      },
      homeDir: path.join(root, "empty-home"),
      execPath: path.join(root, "empty-node", "node.exe")
    });

    expect(result.agents.agy.found).toBe(false);
    expect(result.agents.agy.candidates).toEqual([]);
  });

  it("exposes authenticated POST /api/handoff/agents/scan in Studio server", async () => {
    const projectDir = await privateFixture("agent-discover-studio-");
    tempDirs.push(projectDir);

    studio = await startStudioServer({
      port: 0,
      defaultProjectRoot: projectDir,
      bootstrapToken: "scan-test-token"
    });

    const unauth = await fetch(`${studio.url}/api/handoff/agents/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Studio-Request": "1" },
      body: JSON.stringify({ projectRoot: projectDir })
    });
    expect(unauth.status).toBe(401);

    const authed = await fetch(`${studio.url}/api/handoff/agents/scan`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({ projectRoot: projectDir })
    });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as { agents: Record<string, { id: string; found: boolean; candidates: string[] }>; scannedAt: string };
    expect(body.scannedAt).toBeTruthy();
    expect(Object.keys(body.agents).sort()).toEqual(["agy", "claude", "codex"]);
  });
});
