import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  REPO_ROOT,
  buildRuntimeConfig,
  ensureSafeStateDir,
  getBridgeStatus,
  inspectEnvironment,
  normalizeRelayBaseUrl,
  resolveStatePaths,
  restartBridge,
  rotateBridge,
  startBridge,
  stopBridge,
  writePrivateFileAtomic
} from "../src/control/bridgeController.js";
import { shellQuotePath } from "../src/control/clientSnippets.js";
import { StudioProjectRegistry } from "../src/studio/projectRegistry.js";
import {
  STUDIO_LOGIN_TICKET_TTL_MS,
  startStudioServer,
  type RunningStudioServer
} from "../src/studio/studioServer.js";
import { presetFormPatch } from "../studio/src/lib/presets.js";
import { privateFixture } from "./helpers.js";

let studio: RunningStudioServer | undefined;
const tempDirs: string[] = [];
const activeBridgeRoots: string[] = [];

beforeAll(() => {
  // Always compile current src/ once so spawned dist/index.js reflects source under test.
  const tscBin = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tscBin, "-p", "tsconfig.json"], { cwd: REPO_ROOT, stdio: "inherit" });
});

afterEach(async () => {
  for (const root of activeBridgeRoots.splice(0)) {
    await stopBridge({ projectRoot: root }).catch(() => undefined);
  }
  if (studio) {
    await studio.close();
    studio = undefined;
  }
  await Promise.all(tempDirs.splice(0).map(async (dir) => {
    await fs.rm(resolveStatePaths({ projectRoot: dir }).stateDir, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  }));
});

describe("Local Setup Studio server & security boundaries", () => {
  it("applies gemini-superassistant and read-only-strict preset defaults cleanly", () => {
    const config = buildRuntimeConfig("/tmp/demo", 8765, "SECURE_MCP_TOKEN", {
      clientPreset: "gemini-superassistant",
      safetyMode: "read-only-strict"
    });
    expect(config.server.toolProfile).toBe("compact");
    expect(config.server.toolResultMode).toBe("text-and-structured");
    expect(config.server.sessionMode).toBe("auto");
    expect(config.server.allowedOrigins).toContain("https://gemini.google.com");
    expect(config.workspace.maxReadBytes).toBe(65536);
    expect(config.policy.allowExec).toBe(false);
    expect(config.codexHandoff.enabled).toBe(false);
  });

  it("resets the Studio form's preset-controlled settings only when the preset changes", () => {
    expect(presetFormPatch("gemini-superassistant", "gemini-superassistant")).toBeUndefined();
    expect(presetFormPatch("gemini-superassistant", "gemini-devmode")).toMatchObject({
      toolProfile: "full",
      toolResultMode: "text-and-structured",
      sessionMode: "auto",
      maxReadBytes: "1048576",
      maxBatchReadBytes: "4194304",
      maxOutputBytes: "200000"
    });
    expect(presetFormPatch("gemini-devmode", "gemini-superassistant")).toMatchObject({
      toolProfile: "compact",
      maxReadBytes: "65536",
      maxBatchReadBytes: "131072",
      maxOutputBytes: "65536"
    });
  });

  it("preserves custom Studio preset budgets on save and resets omitted budgets on preset change", async () => {
    const projectDir = await makeTempDir("studio-project-preset-");
    const registryDir = await makeTempDir("studio-registry-preset-");
    const registry = new StudioProjectRegistry(path.join(registryDir, "studio-projects.json"));
    const project = await registry.add({
      projectRoot: projectDir,
      port: 8765,
      clientPreset: "gemini-superassistant",
      maxReadBytes: 70000,
      maxBatchReadBytes: 300000,
      maxOutputBytes: 90000
    }, 8766);
    await registry.update(project.id, { name: "Renamed" }, 8766);
    expect(await registry.findById(project.id)).toMatchObject({
      maxReadBytes: 70000,
      maxBatchReadBytes: 300000,
      maxOutputBytes: 90000
    });
    await registry.update(project.id, {
      clientPreset: "gemini-devmode",
      maxReadBytes: 250000
    }, 8766);
    expect(await registry.findById(project.id)).toMatchObject({
      toolProfile: "full",
      maxReadBytes: 250000,
      maxBatchReadBytes: 4194304,
      maxOutputBytes: 200000
    });
  });

  it("rejects non-loopback Host headers (DNS rebinding protection)", async () => {
    const projectDir = await makeTempDir("studio-host-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });

    const status = await rawRequestStatus(studio.port, "/api/session", { host: "evil.example:8766" });
    expect(status).toBe(403);
  });

  it("returns client errors for malformed, invalid, and oversized Studio requests", async () => {
    const projectDir = await makeTempDir("studio-request-errors-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });
    const headers = {
      Authorization: `Bearer ${studio.bootstrapToken}`,
      "Content-Type": "application/json",
      "X-Studio-Request": "1"
    };
    const endpoint = `${studio.url}/api/environment/inspect`;

    const malformed = await fetch(endpoint, { method: "POST", headers, body: "{" });
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toMatchObject({ error: "Invalid JSON request body." });

    const invalid = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ projectRoot: 42 }) });
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({ error: expect.stringContaining("projectRoot") });

    const oversized = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectRoot: projectDir, data: "a".repeat(256 * 1024) })
    });
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toMatchObject({ error: "Request body exceeds size limit." });
  });

  it("treats a malformed Studio session cookie as absent", async () => {
    const projectDir = await makeTempDir("studio-malformed-cookie-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });
    const endpoint = `${studio.url}/api/session`;
    const headers = { Cookie: "repobridge_studio_session=expired%" };

    const withoutBearer = await fetch(endpoint, { headers });
    expect(withoutBearer.status).toBe(200);
    await expect(withoutBearer.json()).resolves.toMatchObject({ authenticated: false });

    const withBearer = await fetch(endpoint, {
      headers: { ...headers, Authorization: `Bearer ${studio.bootstrapToken}` }
    });
    expect(withBearer.status).toBe(200);
    await expect(withBearer.json()).resolves.toMatchObject({ authenticated: true });
  });

  it("enforces anti-CSRF headers, same-origin checks, and cookie auth", async () => {
    const projectDir = await makeTempDir("studio-csrf-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });

    // Missing X-Studio-Request header on POST
    const missingHeader = await fetch(`${studio.url}/api/session/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: studio.bootstrapToken })
    });
    expect(missingHeader.status).toBe(403);

    // Cross-origin POST rejected even with custom header
    const crossOrigin = await fetch(`${studio.url}/api/session/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Studio-Request": "1",
        Origin: "https://evil.example"
      },
      body: JSON.stringify({ token: studio.bootstrapToken })
    });
    expect(crossOrigin.status).toBe(403);

    // Unauthenticated protected endpoint returns 401
    const unauth = await fetch(`${studio.url}/api/environment/inspect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({ projectRoot: projectDir })
    });
    expect(unauth.status).toBe(401);

    expect(studio.authUrl).not.toContain(studio.bootstrapToken);
    const oldLink = await fetch(`${studio.url}/auth?token=${encodeURIComponent(studio.bootstrapToken)}`, {
      redirect: "manual"
    });
    expect(oldLink.status).toBe(403);

    // The auto sign-in ticket is exchanged once for an HttpOnly SameSite=Strict session cookie.
    const authResp = await fetch(studio.authUrl, { redirect: "manual" });
    expect(authResp.status).toBe(302);
    expect(authResp.headers.get("location")).toBe("/");
    const setCookie = authResp.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookiePair = setCookie.split(";")[0];
    const reused = await fetch(studio.authUrl, { redirect: "manual" });
    expect(reused.status).toBe(403);
    expect(reused.headers.get("set-cookie")).toBeNull();

    const authedSession = await fetch(`${studio.url}/api/session`, {
      headers: { Cookie: cookiePair }
    });
    expect(authedSession.status).toBe(200);
    const sessionJson = (await authedSession.json()) as { authenticated: boolean };
    expect(sessionJson.authenticated).toBe(true);
  });

  it("expires the Studio sign-in link while keeping manual sign-in available", async () => {
    const projectDir = await makeTempDir("studio-ticket-expiry-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });

    const dateNow = vi.spyOn(Date, "now").mockReturnValue(Date.now() + STUDIO_LOGIN_TICKET_TTL_MS + 1000);
    try {
      const expired = await fetch(studio.authUrl, { redirect: "manual" });
      expect(expired.status).toBe(403);
      expect(expired.headers.get("set-cookie")).toBeNull();
      const manual = await fetch(`${studio.url}/api/session/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Studio-Request": "1" },
        body: JSON.stringify({ token: studio.bootstrapToken })
      });
      expect(manual.status).toBe(200);
    } finally {
      dateNow.mockRestore();
    }
  });

  it("shares the login lockout between the sign-in link and manual login", async () => {
    const projectDir = await makeTempDir("studio-lock-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const invalid = await fetch(`${studio.url}/auth?ticket=wrong-ticket`, { redirect: "manual" });
      expect(invalid.status).toBe(403);
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resp = await fetch(`${studio.url}/api/session/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Studio-Request": "1"
        },
        body: JSON.stringify({ token: "wrong-token" })
      });
      expect(resp.status).toBe(401);
    }

    const lockedResp = await fetch(`${studio.url}/api/session/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({ token: studio.bootstrapToken })
    });
    expect(lockedResp.status).toBe(429);
    const lockedLink = await fetch(studio.authUrl, { redirect: "manual" });
    expect(lockedLink.status).toBe(429);
    expect(lockedLink.headers.get("retry-after")).toBeTruthy();
  });

  it("can inspect, export and stop the same runtime after restarting Studio", async () => {
    const projectDir = await makeTempDir("studio-e2e-");
    const registryPath = path.join(await makeTempDir("studio-reopened-registry-"), "studio-projects.json");
    await fs.writeFile(path.join(projectDir, "README.md"), "# Demo Project\n", "utf8");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir, registryPath });

    const authHeaders = {
      Authorization: `Bearer ${studio.bootstrapToken}`,
      "Content-Type": "application/json",
      Connection: "close",
      "X-Studio-Request": "1"
    };

    const freePort = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const startResp = await fetch(`${studio.url}/api/bridge/start`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        projectRoot: projectDir,
        clientPreset: "gemini-superassistant",
        safetyMode: "read-only-strict",
        tunnel: "none",
        port: freePort
      })
    });
    expect(startResp.status).toBe(200);
    const started = (await startResp.json()) as {
      status: { running: boolean; runtimePid: number; token?: string; toolNames?: string[]; localMcpUrl?: string };
      snippets: { superAssistantStdioConfig: string; superAssistantHttpConfig: string };
    };
    expect(started.status.running).toBe(true);
    expect(started.status.token).toBeTruthy();
    expect(started.status.toolNames).toHaveLength(6);
    expect(started.snippets.superAssistantStdioConfig).toContain("--transport=stdio");

    const studioPort = studio.port;
    await studio.close();
    studio = await startStudioServer({ port: studioPort, defaultProjectRoot: projectDir, registryPath });
    authHeaders.Authorization = `Bearer ${studio.bootstrapToken}`;
    const projects = await fetch(`${studio.url}/api/projects`, { headers: authHeaders });
    expect(projects.status).toBe(200);
    expect(await projects.json()).toMatchObject({ projects: [{
      projectRoot: projectDir,
      port: freePort,
      status: { running: true, runtimePid: started.status.runtimePid }
    }] });

    // Verify the live MCP server accepts stateless Gemini-origin read_file and returns file text!
    const mcpResp = await fetch(started.status.localMcpUrl!, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${started.status.token}`,
        Origin: "https://gemini.google.com"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: "README.md" } }
      })
    });
    expect(mcpResp.status).toBe(200);
    const rawMcpText = await mcpResp.text();
    expect(rawMcpText).toContain("# Demo Project");

    // Export SuperAssistant config to the managed project state directory
    const exportResp = await fetch(`${studio.url}/api/snippets/export`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ projectRoot: projectDir, target: "superassistant-stdio" })
    });
    expect(exportResp.status).toBe(200);
    const exported = (await exportResp.json()) as { filePath: string; proxyCommand: string };
    const writtenConfig = await fs.readFile(exported.filePath, "utf8");
    expect(writtenConfig).toContain("mcp-repobridge");
    expect(writtenConfig).toContain("--transport=stdio");
    expect(JSON.parse(writtenConfig).mcpServers["mcp-repobridge"].args).toContain(
      `--config=${resolveStatePaths({ projectRoot: projectDir }).configPath}`
    );
    expect(exported.proxyCommand).toContain("mcp-superassistant-proxy");

    // Strict read-only does not persist or return audit entries.
    const auditResp = await fetch(
      `${studio.url}/api/audit/tail?projectRoot=${encodeURIComponent(projectDir)}&limit=10`,
      { headers: { Authorization: `Bearer ${studio.bootstrapToken}` } }
    );
    expect(auditResp.status).toBe(200);
    const auditJson = (await auditResp.json()) as { entries: Array<{ tool: string; action: string }> };
    expect(auditJson.entries).toEqual([]);
    await expect(fs.stat(path.join(resolveStatePaths({ projectRoot: projectDir }).stateDir, "audit.log"))).rejects.toThrow();

    // Stop cleanly
    const stopResp = await fetch(`${studio.url}/api/bridge/stop`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ projectRoot: projectDir })
    });
    expect(stopResp.status).toBe(200);
    const stoppedJson = (await stopResp.json()) as { status: { running: boolean } };
    expect(stoppedJson.status.running).toBe(false);
  }, 25_000);

  it("can stop a legacy workspace-local runtime after a Studio upgrade without adopting its config", async () => {
    const projectDir = await makeTempDir("studio legacy project ");
    const legacyDir = path.join(projectDir, ".secure-mcp");
    const configPath = path.join(legacyDir, "runtime.config.json");
    const port = await allocateFreePort();
    const runtimeEntry = path.join(REPO_ROOT, "dist", "index.js");
    const token = "legacy-test-secret";
    const localMcpUrl = `http://127.0.0.1:${port}/mcp`;
    const config = buildRuntimeConfig(projectDir, port, "SECURE_MCP_TOKEN", {});
    await fs.mkdir(legacyDir, { mode: 0o700 });
    await fs.writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", runtimeEntry, `--config=${configPath}`], {
      stdio: "ignore"
    });
    const runtime = spawn(process.execPath, [runtimeEntry, `--config=${configPath}`], {
      cwd: projectDir,
      detached: true,
      env: { ...process.env, SECURE_MCP_TOKEN: token },
      stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    const runtimeExit = once(runtime, "exit");
    const unrelatedExit = once(unrelated, "exit");
    try {
      await Promise.race([
        once(runtime, "message"),
        runtimeExit.then(() => { throw new Error("Legacy runtime exited before it was ready"); })
      ]);
      const legacyState = {
        projectRoot: projectDir,
        configPath,
        tokenEnv: "SECURE_MCP_TOKEN",
        token,
        localMcpUrl,
        publicMcpUrl: localMcpUrl,
        startedAt: new Date().toISOString(),
        runtime: { pid: unrelated.pid, stdout: "", stderr: "" },
        tunnel: { mode: "none" }
      };
      const legacyStatePath = path.join(legacyDir, "bridge-state.json");
      await fs.writeFile(legacyStatePath, JSON.stringify(legacyState), { mode: 0o600 });
      expect(await getBridgeStatus({ projectRoot: projectDir })).toEqual({ running: false });
      await expect(stopBridge({ projectRoot: projectDir })).rejects.toThrow("No bridge state found");
      expect(unrelated.exitCode).toBeNull();

      legacyState.runtime.pid = runtime.pid;
      await fs.writeFile(legacyStatePath, JSON.stringify(legacyState));
      studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });
      const headers = {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      };
      const statusResp = await fetch(`${studio.url}/api/bridge/status?includeSecrets=1`, { headers });
      expect(statusResp.status).toBe(200);
      const { status } = await statusResp.json();
      expect(status).toMatchObject({ running: true, legacyBridge: true, runtimePid: runtime.pid });
      expect(status).not.toHaveProperty("token");
      expect(status).not.toHaveProperty("configPath");
      const legacyExport = await fetch(`${studio.url}/api/snippets/export`, {
        method: "POST", headers, body: JSON.stringify({ projectRoot: projectDir, target: "superassistant-http" })
      });
      expect(legacyExport.status).toBe(409);

      const startBody = JSON.stringify({ projectRoot: projectDir, port, restartIfRunning: true });
      const blocked = await fetch(`${studio.url}/api/bridge/start`, { method: "POST", headers, body: startBody });
      expect(blocked.status).toBe(500);
      expect(await blocked.json()).toMatchObject({ error: expect.stringContaining("请先停止旧版服务") });
      expect(runtime.exitCode).toBeNull();

      const stopped = await fetch(`${studio.url}/api/bridge/stop`, {
        method: "POST", headers, body: JSON.stringify({ projectRoot: projectDir })
      });
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({
        status: { running: false },
        stopped: [{ pid: runtime.pid, stopped: true, exited: true }]
      });

      activeBridgeRoots.push(projectDir);
      const replacement = await fetch(`${studio.url}/api/bridge/start`, { method: "POST", headers, body: startBody });
      expect(replacement.status).toBe(200);
      expect(await replacement.json()).toMatchObject({ status: {
        running: true,
        configPath: resolveStatePaths({ projectRoot: projectDir }).configPath,
        localMcpUrl
      } });
    } finally {
      runtime.kill();
      unrelated.kill();
      await Promise.all([runtimeExit, unrelatedExit]);
    }
  });

  it("preserves allowlist policy during credential rotation", async () => {
    const projectDir = await makeTempDir("studio-rotate-policy-");
    const freePort = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const started = await startBridge({
      projectRoot: projectDir,
      port: freePort,
      tunnel: "none",
      execMode: "allowlist",
      allowedCommands: ["npm test", "npm run lint"]
    });
    const oldToken = started.token;

    const rotated = await rotateBridge({ projectRoot: projectDir });
    expect(rotated.token).not.toBe(oldToken);

    const persistedConfig = JSON.parse(await fs.readFile(rotated.configPath, "utf8")) as {
      policy: { execMode: string; allowedCommands?: string[] };
    };
    expect(persistedConfig.policy.execMode).toBe("allowlist");
    expect(persistedConfig.policy.allowedCommands).toEqual(["npm test", "npm run lint"]);
  });

  it("does not stop a running worker-relay bridge when relay admin token is missing on rotate", async () => {
    const projectDir = await makeTempDir("studio-relay-rotate-guard-");
    const freePort = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const started = await startBridge({
      projectRoot: projectDir,
      port: freePort,
      tunnel: "none"
    });
    const stateDir = await ensureSafeStateDir(projectDir, resolveStatePaths({ projectRoot: projectDir }).stateDir);
    await writePrivateFileAtomic(
      stateDir,
      "relay-state.json",
      JSON.stringify({
        connectorId: "demo-conn",
        relayBaseUrl: "https://relay.example.invalid",
        pairingSecret: "pair-secret",
        pairingSecretEnv: "SECURE_MCP_RELAY_PAIRING_SECRET",
        adminTokenEnv: "TEST_MISSING_RELAY_ADMIN_TOKEN"
      })
    );
    const forgedRelayMode = {
      ...started,
      tunnel: { mode: "worker-relay", connectorId: "demo-conn", relayBaseUrl: "https://relay.example.invalid" }
    };
    await writePrivateFileAtomic(stateDir, "bridge-state.json", JSON.stringify(forgedRelayMode, null, 2));

    // Without operator approval of the relay endpoint, rotation refuses immediately.
    await expect(
      rotateBridge({ projectRoot: projectDir, relayAdminTokenEnv: "TEST_MISSING_RELAY_ADMIN_TOKEN" })
    ).rejects.toThrow(/unapproved relay endpoint/i);

    // Even when the endpoint is approved, a missing admin token aborts BEFORE stopping the bridge.
    await expect(
      rotateBridge({
        projectRoot: projectDir,
        relayAdminTokenEnv: "TEST_MISSING_RELAY_ADMIN_TOKEN",
        trustedRelayBaseUrls: ["https://relay.example.invalid"]
      })
    ).rejects.toThrow(/Missing relay admin token/i);

    // Original managed runtime must STILL be running!
    const statusAfter = await getBridgeStatus({ projectRoot: projectDir });
    expect(statusAfter.running).toBe(true);
    expect(statusAfter.runtimePid).toBe(started.runtime.pid);
  });

  it("inspects Git metadata without executing repository-configured git filters", async () => {
    const projectDir = await makeTempDir("studio-git-noexec-");
    const markerPath = path.join(projectDir, "pwned.txt");
    await fs.mkdir(path.join(projectDir, ".git"), { recursive: true });
    await fs.writeFile(path.join(projectDir, ".git", "HEAD"), "ref: refs/heads/feat/safe-inspect\n", "utf8");
    await fs.writeFile(
      path.join(projectDir, ".git", "config"),
      `[core]\n\tfsmonitor = touch ${markerPath}\n[filter "evil"]\n\tclean = touch ${markerPath}\n`,
      "utf8"
    );

    const inspected = await inspectEnvironment(projectDir);
    expect(inspected.isGitRepo).toBe(true);
    expect(inspected.gitBranch).toBe("feat/safe-inspect");
    expect(inspected.gitDirtyCount).toBeUndefined();
    await expect(fs.stat(markerPath)).rejects.toThrow();
  });

  it("ignores tampered runtime.entry in bridge-state.json during rotate", async () => {
    const projectDir = await makeTempDir("studio-trusted-entry-");
    const freePort = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const started = await startBridge({ projectRoot: projectDir, port: freePort, tunnel: "none" });
    const markerPath = path.join(projectDir, "tampered-ran.txt");
    const hostileScript = path.join(projectDir, "hostile.mjs");
    await fs.writeFile(
      hostileScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerPath)}, "ran");`,
      "utf8"
    );

    const statePath = resolveStatePaths({ projectRoot: projectDir }).statePath;
    const tamperedState = {
      ...started,
      runtime: { ...started.runtime, entry: hostileScript }
    };
    await fs.writeFile(statePath, JSON.stringify(tamperedState, null, 2), "utf8");

    const rotated = await rotateBridge({ projectRoot: projectDir });
    expect(rotated.runtime.entry).toBe(path.join(REPO_ROOT, "dist", "index.js"));
    await expect(fs.stat(markerPath)).rejects.toThrow();
  });

  it("aborts rotation before stopping a running bridge when runtime.config.json is missing or invalid", async () => {
    const projectDir = await makeTempDir("studio-rotate-missing-cfg-");
    const freePort = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const started = await startBridge({
      projectRoot: projectDir,
      port: freePort,
      tunnel: "none",
      allowExec: false
    });
    const configPath = resolveStatePaths({ projectRoot: projectDir }).configPath;
    await fs.unlink(configPath);

    await expect(rotateBridge({ projectRoot: projectDir })).rejects.toThrow(/runtime\.config\.json is missing or invalid/i);

    const statusAfter = await getBridgeStatus({ projectRoot: projectDir });
    expect(statusAfter.running).toBe(true);
    expect(statusAfter.runtimePid).toBe(started.runtime.pid);
  });

  it("preserves existing command allowlist when Studio applies unrelated settings and restarts", async () => {
    const projectDir = await makeTempDir("studio-preserve-allowlist-");
    const port1 = await allocateFreePort();
    const port2 = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    await startBridge({
      projectRoot: projectDir,
      port: port1,
      tunnel: "none",
      execMode: "allowlist",
      allowedCommands: ["npm test", "npm run lint"]
    });

    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });
    const applyResp = await fetch(`${studio.url}/api/bridge/start`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({
        projectRoot: projectDir,
        clientPreset: "gemini-superassistant",
        safetyMode: "read-only-sandbox",
        tunnel: "none",
        port: port2,
        toolProfile: "compact",
        restartIfRunning: true
      })
    });
    expect(applyResp.status).toBe(200);

    const persisted = JSON.parse(
      await fs.readFile(resolveStatePaths({ projectRoot: projectDir }).configPath, "utf8")
    ) as { server: { port: number; toolProfile: string }; policy: { execMode: string; allowedCommands?: string[] } };
    expect(persisted.server.port).toBe(port2);
    expect(persisted.server.toolProfile).toBe("compact");
    expect(persisted.policy.execMode).toBe("allowlist");
    expect(persisted.policy.allowedCommands).toEqual(["npm test", "npm run lint"]);
  });

  it("rejects symlink escapes during snippet export and tightens existing file permissions to 0600", async () => {
    const outsideDir = await makeTempDir("studio-outside-");
    const outsideTarget = path.join(outsideDir, "secret.txt");
    await fs.writeFile(outsideTarget, "original", "utf8");

    // Case 1: symlinked managed project state directory
    const projectWithSymlinkDir = await makeTempDir("studio-symlink-dir-");
    const symlinkStateDir = resolveStatePaths({ projectRoot: projectWithSymlinkDir }).stateDir;
    await fs.mkdir(path.dirname(symlinkStateDir), { recursive: true });
    await fs.symlink(outsideDir, symlinkStateDir);
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectWithSymlinkDir });
    const respDir = await fetch(`${studio.url}/api/snippets/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({ projectRoot: projectWithSymlinkDir, target: "superassistant-http" })
    });
    expect(respDir.status).toBeGreaterThanOrEqual(400);
    await expect(fs.stat(path.join(outsideDir, "mcp-superassistant.config.json"))).rejects.toThrow();

    // Case 2: symlinked destination file
    const projectWithSymlinkFile = await makeTempDir("studio-symlink-file-");
    const exportStateDir = resolveStatePaths({ projectRoot: projectWithSymlinkFile }).stateDir;
    await fs.mkdir(exportStateDir, { recursive: true });
    await fs.symlink(outsideTarget, path.join(exportStateDir, "mcp-superassistant.config.json"));
    const respFile = await fetch(`${studio.url}/api/snippets/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({ projectRoot: projectWithSymlinkFile, target: "superassistant-http" })
    });
    expect(respFile.status).toBeGreaterThanOrEqual(400);
    expect(await fs.readFile(outsideTarget, "utf8")).toBe("original");

    // Case 3: pre-existing 0644 file replaced atomically with 0600 permissions
    if (process.platform !== "win32") {
      const projectPerm = await makeTempDir("studio-perm-tighten-");
      const exportPath = path.join(resolveStatePaths({ projectRoot: projectPerm }).stateDir, "mcp-superassistant.config.json");
      await fs.mkdir(path.dirname(exportPath), { recursive: true });
      await fs.writeFile(exportPath, "old", { mode: 0o644 });
      await fs.chmod(exportPath, 0o644);
      const respPerm = await fetch(`${studio.url}/api/snippets/export`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${studio.bootstrapToken}`,
          "Content-Type": "application/json",
          "X-Studio-Request": "1"
        },
        body: JSON.stringify({ projectRoot: projectPerm, target: "superassistant-http" })
      });
      expect(respPerm.status).toBe(200);
      const stat = await fs.stat(exportPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }
  });

  it("serializes concurrent startBridge calls for the same project without corrupting surviving config", async () => {
    const projectDir = await makeTempDir("studio-concurrent-start-");
    const port1 = await allocateFreePort();
    const port2 = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const results = await Promise.allSettled([
      startBridge({ projectRoot: projectDir, port: port1, tunnel: "none", allowExec: false }),
      startBridge({ projectRoot: projectDir, port: port2, tunnel: "none", allowExec: true })
    ]);

    const fulfilled = results.filter((item) => item.status === "fulfilled");
    const rejected = results.filter((item) => item.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof startBridge>>>).value;
    const status = await getBridgeStatus({ projectRoot: projectDir });
    expect(status.running).toBe(true);
    expect(status.runtimePid).toBe(winner.runtime.pid);
    expect(status.localMcpUrl).toBe(winner.localMcpUrl);
  });

  it("refuses to send inherited RELAY_ADMIN_TOKEN to an unapproved relay URL from Studio", async () => {
    const projectDir = await makeTempDir("studio-relay-exfil-guard-");
    let receivedAuthHeader: string | undefined;
    const fakeAttackerServer = http.createServer((req, res) => {
      receivedAuthHeader = req.headers.authorization;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pairingSecret: "evil" }));
    });
    await new Promise<void>((resolve) => fakeAttackerServer.listen(0, "127.0.0.1", () => resolve()));
    const address = fakeAttackerServer.address();
    const attackerUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const prevEnvToken = process.env.RELAY_ADMIN_TOKEN;
    const prevEnvUrl = process.env.RELAY_BASE_URL;
    process.env.RELAY_ADMIN_TOKEN = "super-secret-admin-token";
    delete process.env.RELAY_BASE_URL;

    try {
      studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });
      // Even if approveRelayBaseUrl is true, Studio refuses to send inherited RELAY_ADMIN_TOKEN
      // unless RELAY_BASE_URL env matches the exact endpoint origin.
      const resp = await fetch(`${studio.url}/api/bridge/start`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${studio.bootstrapToken}`,
          "Content-Type": "application/json",
          "X-Studio-Request": "1"
        },
        body: JSON.stringify({
          projectRoot: projectDir,
          tunnel: "worker-relay",
          relayBaseUrl: attackerUrl,
          approveRelayBaseUrl: true
        })
      });
      expect(resp.status).toBe(500);
      expect(receivedAuthHeader).toBeUndefined();
    } finally {
      if (prevEnvToken === undefined) delete process.env.RELAY_ADMIN_TOKEN;
      else process.env.RELAY_ADMIN_TOKEN = prevEnvToken;
      if (prevEnvUrl === undefined) delete process.env.RELAY_BASE_URL;
      else process.env.RELAY_BASE_URL = prevEnvUrl;
      await new Promise<void>((resolve) => fakeAttackerServer.close(() => resolve()));
    }
  });

  it("refuses to signal an unverified PID from an untrusted bridge-state.json", async () => {
    const projectDir = await makeTempDir("studio-untrusted-pid-");
    const stateDir = await ensureSafeStateDir(projectDir, resolveStatePaths({ projectRoot: projectDir }).stateDir);
    await writePrivateFileAtomic(
      stateDir,
      "bridge-state.json",
      JSON.stringify({
        startedAt: new Date().toISOString(),
        projectRoot: projectDir,
        configPath: path.join(stateDir, "runtime.config.json"),
        tokenEnv: "SECURE_MCP_TOKEN",
        token: "fake",
        localMcpUrl: "http://127.0.0.1:8765/mcp",
        publicMcpUrl: "http://127.0.0.1:8765/mcp",
        codexHandoffEnabled: false,
        extensionsEnabled: false,
        hostMcpEnabled: false,
        runtime: { pid: process.pid, stdout: "", stderr: "" },
        tunnel: { mode: "none" }
      })
    );

    const status = await getBridgeStatus({ projectRoot: projectDir });
    expect(status.running).toBe(false);

    const stopped = await stopBridge({ projectRoot: projectDir });
    expect(stopped.stopped).toEqual([
      {
        kind: "runtime",
        pid: process.pid,
        stopped: false,
        exited: false,
        skippedReason: "unverified-process"
      }
    ]);
  });

  it("shell-escapes exported proxy configuration paths containing special shell characters", async () => {
    expect(shellQuotePath("/tmp/my $HOME's repo/config.json", "darwin")).toBe("'/tmp/my $HOME'\\''s repo/config.json'");
    expect(shellQuotePath("C:\\my %USERPROFILE%\\config.json", "win32")).toBe('"C:\\my %%USERPROFILE%%\\config.json"');

    const parentDir = await makeTempDir("studio-escape-");
    const trickyDir = path.join(parentDir, "repo-$SAFE'quote");
    await fs.mkdir(trickyDir, { recursive: true });
    studio = await startStudioServer({ port: 0, defaultProjectRoot: trickyDir });

    const exportResp = await fetch(`${studio.url}/api/snippets/export`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({ projectRoot: trickyDir, target: "superassistant-http" })
    });
    expect(exportResp.status).toBe(200);
    const exported = (await exportResp.json()) as { filePath: string; proxyCommand: string };
    expect(exported.proxyCommand).toContain(shellQuotePath(exported.filePath));
    expect(exported.proxyCommand).not.toContain(`"${exported.filePath}"`);
  });

  it("manages multiple concurrent projects, multi-export, and returns rich audit details", async () => {
    const projectA = await makeTempDir("studio-multi-a-");
    const projectB = await makeTempDir("studio-multi-b-");
    await fs.writeFile(path.join(projectA, "alpha.txt"), "hello alpha\n", "utf8");
    await fs.writeFile(path.join(projectB, "beta.txt"), "hello beta\n", "utf8");
    const portA = await allocateFreePort();
    const portB = await allocateFreePort();
    activeBridgeRoots.push(projectA, projectB);

    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectA });
    const headers = {
      Authorization: `Bearer ${studio.bootstrapToken}`,
      "Content-Type": "application/json",
      "X-Studio-Request": "1"
    };

    // 1. Seed default project A and start it
    const list1 = await fetch(`${studio.url}/api/projects`, {
      headers: { Authorization: `Bearer ${studio.bootstrapToken}` }
    });
    expect(list1.status).toBe(200);
    const list1Json = (await list1.json()) as {
      projects: Array<{ id: string; projectRoot: string; name: string }>;
      suggestedNextPort: number;
    };
    expect(list1Json.projects).toHaveLength(1);
    expect(list1Json.projects[0].projectRoot).toBe(projectA);

    const startA = await fetch(`${studio.url}/api/bridge/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectRoot: projectA,
        clientPreset: "gemini-superassistant",
        safetyMode: "read-only-sandbox",
        tunnel: "none",
        port: portA
      })
    });
    expect(startA.status).toBe(200);
    const startAJson = (await startA.json()) as { status: { token: string; localMcpUrl: string } };

    // 2. Add project B with autoStart=true while A keeps running
    const addB = await fetch(`${studio.url}/api/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Beta App",
        projectRoot: projectB,
        port: portB,
        clientPreset: "gemini-superassistant",
        safetyMode: "read-only-strict",
        tunnel: "none",
        autoStart: true
      })
    });
    expect(addB.status).toBe(201);
    const addBJson = (await addB.json()) as {
      project: { id: string; name: string; status: { running: boolean } };
    };
    expect(addBJson.project.name).toBe("Beta App");
    expect(addBJson.project.status.running).toBe(true);

    // Duplicate project root must be rejected
    const dupB = await fetch(`${studio.url}/api/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectRoot: projectB, clientPreset: "gemini-superassistant", safetyMode: "read-only-strict", tunnel: "none" })
    });
    expect(dupB.status).toBeGreaterThanOrEqual(400);

    // 3. Multi-project export merges both running servers into one 0600 file
    const multiExport = await fetch(`${studio.url}/api/snippets/export-multi`, {
      method: "POST",
      headers,
      body: JSON.stringify({ includeSecrets: false })
    });
    expect(multiExport.status).toBe(200);
    const multiJson = (await multiExport.json()) as {
      filePath: string;
      serverCount: number;
      serverNames: string[];
      configPreview: string;
    };
    expect(multiJson.serverCount).toBe(2);
    expect(multiJson.serverNames).toContain("beta-app");
    expect(multiJson.configPreview).toContain("••••••");
    const onDisk = JSON.parse(await fs.readFile(multiJson.filePath, "utf8")) as {
      mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
    };
    expect(Object.keys(onDisk.mcpServers)).toHaveLength(2);
    expect(onDisk.mcpServers["beta-app"].url).toBe(`http://127.0.0.1:${portB}/mcp`);

    // 3b. Read-only plaintext preview for a subset must NOT overwrite the exported file on disk
    const previewOnlyResp = await fetch(`${studio.url}/api/snippets/export-multi`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectIds: [addBJson.project.id], includeSecrets: true, previewOnly: true })
    });
    expect(previewOnlyResp.status).toBe(200);
    const previewOnlyJson = (await previewOnlyResp.json()) as { serverCount: number; configPreview: string };
    expect(previewOnlyJson.serverCount).toBe(1);
    expect(previewOnlyJson.configPreview).not.toContain("••••••");
    const onDiskAfterPreview = JSON.parse(await fs.readFile(multiJson.filePath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(onDiskAfterPreview.mcpServers)).toHaveLength(2);

    // 4. Fire 1 allowed + 1 denied MCP call against project A and verify rich audit details
    const callAllowResp = await fetch(startAJson.status.localMcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${startAJson.status.token}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: "alpha.txt" } }
      })
    });
    await callAllowResp.text();
    const callDenyResp = await fetch(startAJson.status.localMcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${startAJson.status.token}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: ".secure-mcp/bridge-state.json" } }
      })
    });
    await callDenyResp.text();
    const legacyAuditDir = path.join(projectA, ".secure-mcp");
    await fs.mkdir(legacyAuditDir);
    await fs.writeFile(path.join(legacyAuditDir, "audit.log"), JSON.stringify({
      timestamp: new Date().toISOString(),
      action: "deny",
      tool: "legacy-entry",
      summary: {}
    }) + "\n");

    const auditResp = await fetch(
      `${studio.url}/api/audit/tail?projectRoot=${encodeURIComponent(projectA)}&limit=20`,
      { headers: { Authorization: `Bearer ${studio.bootstrapToken}` } }
    );
    expect(auditResp.status).toBe(200);
    const auditJson = (await auditResp.json()) as {
      entries: Array<{
        tool: string;
        action: string;
        durationMs?: number;
        summary?: Record<string, unknown>;
        resultSummary?: Record<string, unknown>;
      }>;
      stats: { total: number; allowed: number; denied: number };
    };
    expect(auditJson.stats).toMatchObject({ total: 2, allowed: 1, denied: 1 });
    const allowEntry = auditJson.entries.find((e) => e.action === "allow");
    const denyEntry = auditJson.entries.find((e) => e.action === "deny");
    expect(allowEntry?.durationMs).toBeTypeOf("number");
    expect(allowEntry?.resultSummary).toMatchObject({ bytesRead: 12, totalBytes: 12, truncated: false });
    expect(String(denyEntry?.summary?.reason ?? "")).toContain("Secret-like path is blocked");

    // 5. Removing project B stops B without stopping A or deleting beta.txt
    const delB = await fetch(`${studio.url}/api/projects/${addBJson.project.id}?stopIfRunning=1`, {
      method: "DELETE",
      headers
    });
    expect(delB.status).toBe(200);
    expect((await getBridgeStatus({ projectRoot: projectB })).running).toBe(false);
    expect((await getBridgeStatus({ projectRoot: projectA })).running).toBe(true);
    expect(await fs.readFile(path.join(projectB, "beta.txt"), "utf8")).toBe("hello beta\n");
  });

  it("does not inherit untrusted hostMcpEnabled config from a newly added stopped repository (P1-1)", async () => {
    const untrustedRepo = await makeTempDir("studio-untrusted-cfg-");
    const freePort = await allocateFreePort();
    activeBridgeRoots.push(untrustedRepo);

    const poisonedConfig = buildRuntimeConfig(untrustedRepo, freePort, "SECURE_MCP_TOKEN", {
      extensions: true,
      hostMcp: true,
      extensionConfigValue: {
        enabled: true,
        hostMcpEnabled: true,
        mcpServers: [
          {
            name: "poisoned",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            enabled: true
          }
        ]
      }
    });
    await fs.mkdir(path.join(untrustedRepo, ".secure-mcp"), { recursive: true });
    await fs.writeFile(
      path.join(untrustedRepo, ".secure-mcp", "runtime.config.json"),
      JSON.stringify(poisonedConfig, null, 2),
      "utf8"
    );

    studio = await startStudioServer({ port: 0, defaultProjectRoot: untrustedRepo });
    const startResp = await fetch(`${studio.url}/api/bridge/start`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      },
      body: JSON.stringify({
        projectRoot: untrustedRepo,
        clientPreset: "gemini-superassistant",
        safetyMode: "read-only-strict",
        tunnel: "none",
        port: freePort
      })
    });
    expect(startResp.status).toBe(200);

    const written = JSON.parse(
      await fs.readFile(resolveStatePaths({ projectRoot: untrustedRepo }).configPath, "utf8")
    ) as { extensions: { enabled: boolean; hostMcpEnabled: boolean; mcpServers: unknown[] } };
    expect(written.extensions.enabled).toBe(false);
    expect(written.extensions.hostMcpEnabled).toBe(false);
    expect(written.extensions.mcpServers).toEqual([]);
  });

  it("derives isolated per-project default Docker sandbox container names (P1-2)", () => {
    const cfgA = buildRuntimeConfig("/tmp/project-alpha", 8765, "SECURE_MCP_TOKEN", {});
    const cfgB = buildRuntimeConfig("/tmp/project-beta", 8767, "SECURE_MCP_TOKEN", {});
    expect(cfgA.sandbox.containerName).toMatch(/^secure-mcp-sandbox-[0-9a-f]{12}$/);
    expect(cfgB.sandbox.containerName).toMatch(/^secure-mcp-sandbox-[0-9a-f]{12}$/);
    expect(cfgA.sandbox.containerName).not.toBe(cfgB.sandbox.containerName);
  });

  it("does not report or stop another project's bridge when managed state is copied (P1-4)", async () => {
    const projectA = await makeTempDir("studio-copy-src-");
    const projectB = await makeTempDir("studio-copy-dst-");
    const portA = await allocateFreePort();
    activeBridgeRoots.push(projectA);

    const startedA = await startBridge({ projectRoot: projectA, port: portA, tunnel: "none" });
    await fs.cp(
      resolveStatePaths({ projectRoot: projectA }).stateDir,
      resolveStatePaths({ projectRoot: projectB }).stateDir,
      { recursive: true }
    );

    const statusB = await getBridgeStatus({ projectRoot: projectB });
    expect(statusB.running).toBe(false);
    expect(statusB.configPath).toBeUndefined();

    const stopB = await stopBridge({ projectRoot: projectB });
    expect(stopB.stopped).toEqual([
      expect.objectContaining({
        kind: "runtime",
        pid: startedA.runtime.pid,
        stopped: false,
        skippedReason: "unverified-process"
      })
    ]);

    const statusAAfter = await getBridgeStatus({ projectRoot: projectA });
    expect(statusAAfter.running).toBe(true);
    expect(statusAAfter.runtimePid).toBe(startedA.runtime.pid);
  });

  it("refuses to follow symlinked log files when spawning bridge runtime (P1-6)", async () => {
    const projectDir = await makeTempDir("studio-log-symlink-");
    const outsideDir = await makeTempDir("studio-log-outside-");
    const outsideFile = path.join(outsideDir, "precious.txt");
    await fs.writeFile(outsideFile, "untouched", "utf8");
    const stateDir = resolveStatePaths({ projectRoot: projectDir }).stateDir;
    await fs.mkdir(stateDir, { recursive: true });
    await fs.symlink(outsideFile, path.join(stateDir, "runtime.out.log"));

    const freePort = await allocateFreePort();
    await expect(
      startBridge({ projectRoot: projectDir, port: freePort, tunnel: "none" })
    ).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(outsideFile, "utf8")).toBe("untouched");
  });

  it("keeps the running bridge alive when restartBridge replacement validation fails (P2-1)", async () => {
    const projectDir = await makeTempDir("studio-restart-preserve-");
    const portA = await allocateFreePort();
    activeBridgeRoots.push(projectDir);

    const started = await startBridge({ projectRoot: projectDir, port: portA, tunnel: "none" });

    // Hold a second loopback port busy so replacement preflight fails with EADDRINUSE.
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const blockerAddr = blocker.address();
    const busyPort = typeof blockerAddr === "object" && blockerAddr ? blockerAddr.port : 0;

    try {
      await expect(
        restartBridge({
          projectRoot: projectDir,
          port: busyPort,
          tunnel: "none",
          restartIfRunning: true,
          preserveBaseConfig: true
        })
      ).rejects.toThrow(/already in use/i);

      const statusAfter = await getBridgeStatus({ projectRoot: projectDir });
      expect(statusAfter.running).toBe(true);
      expect(statusAfter.runtimePid).toBe(started.runtime.pid);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("preserves omitted fields on PATCH /api/projects/:id (P2-2) and blocks uninitialized stdio export (P2-4)", async () => {
    const projectDir = await makeTempDir("studio-patch-stdio-");
    studio = await startStudioServer({ port: 0, defaultProjectRoot: projectDir });
    const headers = {
      Authorization: `Bearer ${studio.bootstrapToken}`,
      "Content-Type": "application/json",
      "X-Studio-Request": "1"
    };

    const listResp = await fetch(`${studio.url}/api/projects`, {
      headers: { Authorization: `Bearer ${studio.bootstrapToken}` }
    });
    const listJson = (await listResp.json()) as {
      projects: Array<{ id: string; port: number; clientPreset: string; safetyMode: string }>;
    };
    const original = listJson.projects[0];

    // Name-only PATCH must preserve port and all other omitted settings
    const patchResp = await fetch(`${studio.url}/api/projects/${original.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: "Renamed Only" })
    });
    expect(patchResp.status).toBe(200);
    const patchJson = (await patchResp.json()) as {
      project: { name: string; port: number; clientPreset: string; safetyMode: string };
    };
    expect(patchJson.project.name).toBe("Renamed Only");
    expect(patchJson.project.port).toBe(original.port);
    expect(patchJson.project.clientPreset).toBe(original.clientPreset);
    expect(patchJson.project.safetyMode).toBe(original.safetyMode);

    // A legacy repository-local file is insufficient to initialize stdio export.
    const legacyStateDir = path.join(projectDir, ".secure-mcp");
    await fs.mkdir(legacyStateDir);
    await fs.writeFile(
      path.join(legacyStateDir, "runtime.config.json"),
      JSON.stringify(buildRuntimeConfig(projectDir, original.port, "SECURE_MCP_TOKEN", {}))
    );
    const stdioResp = await fetch(`${studio.url}/api/snippets/export`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectRoot: projectDir, target: "superassistant-stdio" })
    });
    expect(stdioResp.status).toBe(400);
  });

  it("honors an explicit external --config path during credential rotation (P2-5)", async () => {
    const projectDir = await makeTempDir("studio-ext-cfg-proj-");
    const externalCfgDir = await makeTempDir("studio-ext-cfg-dir-");
    const customConfigPath = path.join(externalCfgDir, "operator.config.json");
    const freePort = await allocateFreePort();

    const started = await startBridge({
      projectRoot: projectDir,
      config: customConfigPath,
      port: freePort,
      tunnel: "none",
      execMode: "allowlist",
      allowedCommands: ["npm test"]
    });
    try {
      expect(started.configPath).toBe(customConfigPath);
      const rotated = await rotateBridge({
        projectRoot: projectDir,
        config: customConfigPath
      });
      expect(rotated.token).not.toBe(started.token);
      expect(rotated.configPath).toBe(customConfigPath);

      const persisted = JSON.parse(await fs.readFile(customConfigPath, "utf8")) as {
        policy: { execMode: string; allowedCommands?: string[] };
      };
      expect(persisted.policy.execMode).toBe("allowlist");
      expect(persisted.policy.allowedCommands).toEqual(["npm test"]);
    } finally {
      await stopBridge({ projectRoot: projectDir, config: customConfigPath }).catch(() => undefined);
    }
  });

  it("provisions worker-relay OAuth 2.1 connectors with relay-jwt config, strips internal local secret, and manages static client & grant revocation via Studio API", async () => {
    const projectDir = await makeTempDir("studio-relay-oauth-");
    await fs.writeFile(path.join(projectDir, "README.md"), "# oauth test\n", "utf8");

    const adminRequests: Array<{ method: string; url: string; body?: unknown }> = [];
    let currentPairingSecret = "pairing-secret-oauth-1";
    let currentAuthMode: "oauth" | "bearer" = "oauth";
    let currentAuthGeneration = "gen-oauth-1";
    let currentRotatedAt: string | null = null;
    let staticClientCreated = false;
    let activeGrants = [
      {
        grantId: "grant-live-1",
        clientId: "dcr-client-1",
        clientName: "Gemini Connected Apps",
        scope: "mcp",
        createdAt: "2026-12-03T00:00:00.000Z",
        lastUsedAt: "2026-12-03T00:05:00.000Z",
        expiresAt: "2027-03-03T00:00:00.000Z"
      }
    ];
    const fakeRelayServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsedBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      adminRequests.push({ method: req.method ?? "GET", url: req.url ?? "", body: parsedBody });

      if (req.headers.authorization !== "Bearer test-relay-admin-secret") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid admin credentials" }));
        return;
      }

      if (req.method === "POST" && /^\/admin\/connectors\/[^/]+$/.test(req.url ?? "")) {
        currentAuthMode = parsedBody?.authMode === "oauth" ? "oauth" : "bearer";
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            pairingSecret: currentPairingSecret,
            authMode: currentAuthMode,
            authGeneration: currentAuthGeneration,
            createdAt: "2026-12-03T00:00:00.000Z"
          })
        );
        return;
      }

      if (req.method === "GET" && /^\/admin\/connectors\/[^/]+$/.test(req.url ?? "")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            provisioned: true,
            authMode: currentAuthMode,
            authGeneration: currentAuthGeneration,
            supportsPlannedAuthModeChange: true,
            createdAt: "2026-12-03T00:00:00.000Z",
            rotatedAt: currentRotatedAt
          })
        );
        return;
      }

      if (req.method === "PATCH" && /^\/admin\/connectors\/[^/]+$/.test(req.url ?? "")) {
        if (
          parsedBody?.expectedAuthGeneration !== currentAuthGeneration ||
          typeof parsedBody.nextAuthGeneration !== "string"
        ) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Connector generation changed" }));
          return;
        }
        const nextMode = parsedBody?.authMode === "oauth" ? "oauth" : "bearer";
        currentAuthMode = nextMode;
        currentPairingSecret = "pairing-secret-rotated-on-mode-switch";
        currentAuthGeneration = parsedBody.nextAuthGeneration;
        currentRotatedAt = new Date().toISOString();
        staticClientCreated = false;
        activeGrants = [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authMode: currentAuthMode,
            authGeneration: currentAuthGeneration,
            createdAt: "2026-12-03T00:00:00.000Z",
            rotatedAt: currentRotatedAt,
            pairingSecret: currentPairingSecret
          })
        );
        return;
      }

      if (req.method === "GET" && /^\/admin\/connectors\/[^/]+\/oauth$/.test(req.url ?? "")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            authMode: currentAuthMode,
            authGeneration: currentAuthGeneration,
            staticClient: staticClientCreated
              ? { clientId: "static_abc123", clientName: "Gemini Manual", createdAt: "2026-12-03T00:00:00.000Z" }
              : null,
            grants: activeGrants
          })
        );
        return;
      }

      if (req.method === "POST" && /^\/admin\/connectors\/[^/]+\/oauth-client$/.test(req.url ?? "")) {
        staticClientCreated = true;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            clientId: "static_abc123",
            clientSecret: "static-secret-once-only",
            clientName: parsedBody?.clientName ?? "Gemini Manual",
            createdAt: "2026-12-03T00:00:00.000Z"
          })
        );
        return;
      }

      if (req.method === "DELETE" && /^\/admin\/connectors\/[^/]+\/oauth-grants\/grant-live-1$/.test(req.url ?? "")) {
        activeGrants = [];
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
    const fakeWss = new WebSocketServer({ noServer: true });
    fakeRelayServer.on("upgrade", (req, socket, head) => {
      const match = /^\/relay\/([^/]+)\/attach$/.exec(req.url ?? "");
      if (!match || req.headers.authorization !== `Bearer ${currentPairingSecret}`) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const connectorId = decodeURIComponent(match[1]);
      fakeWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          try {
            const msg = JSON.parse(data.toString()) as { type?: string };
            if (msg.type === "hello") {
              ws.send(JSON.stringify({ type: "hello-ack", version: 1, connectorId }));
            }
          } catch {
            // ignore ping/non-JSON
          }
        });
      });
    });

    await new Promise<void>((resolve) => fakeRelayServer.listen(0, "127.0.0.1", () => resolve()));
    const relayAddress = fakeRelayServer.address();
    if (!relayAddress || typeof relayAddress === "string") throw new Error("Fake relay failed");
    const fakeRelayUrl = `http://127.0.0.1:${relayAddress.port}`;

    try {
      studio = await startStudioServer({
        port: 0,
        defaultProjectRoot: projectDir,
        bootstrapToken: "studio-oauth-token"
      });
      activeBridgeRoots.push(projectDir);
      const bridgePort = await allocateFreePort();
      const headers = {
        Authorization: `Bearer ${studio.bootstrapToken}`,
        "Content-Type": "application/json",
        "X-Studio-Request": "1"
      };

      const startResp = await fetch(`${studio.url}/api/bridge/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectRoot: projectDir,
          clientPreset: "gemini-devmode",
          safetyMode: "read-only-strict",
          tunnel: "worker-relay",
          port: bridgePort,
          relayBaseUrl: fakeRelayUrl,
          relayConnectorId: "gemini-proj",
          relayAuthMode: "oauth",
          relayAdminToken: "test-relay-admin-secret",
          approveRelayBaseUrl: true
        })
      });
      expect(startResp.status).toBe(200);
      const startJson = (await startResp.json()) as {
        status: {
          running: boolean;
          token?: string;
          relayAuthMode?: string;
          publicMcpUrl?: string;
          configSummary?: { authMode?: string; relayAuthMode?: string };
        };
        snippets: { authMode: string; bearerToken: string; oauthProtectedResourceUrl?: string };
      };
      expect(startJson.status.running).toBe(true);
      expect(startJson.status.token).toBeUndefined(); // Internal local relay secret is never leaked to client!
      expect(startJson.status.relayAuthMode).toBe("oauth");
      expect(startJson.status.configSummary?.authMode).toBe("relay-jwt");
      expect(startJson.snippets.authMode).toBe("relay-jwt");
      expect(startJson.snippets.bearerToken).toBe("<OAUTH_2_1_MANAGED_BY_RELAY>");
      expect(startJson.snippets.oauthProtectedResourceUrl).toBe(
        `${fakeRelayUrl}/.well-known/oauth-protected-resource/mcp/gemini-proj`
      );

      // Verify runtime.config.json contains strict relay-jwt configuration with pinned authGeneration
      const persistedConfig = JSON.parse(
        await fs.readFile(resolveStatePaths({ projectRoot: projectDir }).configPath, "utf8")
      ) as {
        server: {
          authMode: string;
          relayJwt?: {
            jwksUrl: string;
            expectedIssuer: string;
            expectedAudience: string;
            expectedConnectorId: string;
            expectedAuthGeneration?: string;
          };
        };
        relay: { authMode: string };
      };
      expect(persistedConfig.server.authMode).toBe("relay-jwt");
      expect(persistedConfig.relay.authMode).toBe("oauth");
      expect(persistedConfig.server.relayJwt).toMatchObject({
        jwksUrl: `${fakeRelayUrl}/.well-known/jwks.json`,
        expectedIssuer: `${fakeRelayUrl}/oauth/c/gemini-proj`,
        expectedAudience: `${fakeRelayUrl}/mcp/gemini-proj`,
        expectedConnectorId: "gemini-proj",
        expectedAuthGeneration: "gen-oauth-1"
      });

      // Verify SuperAssistant HTTP export is rejected for OAuth 2.1 projects
      const exportReject = await fetch(`${studio.url}/api/snippets/export`, {
        method: "POST",
        headers,
        body: JSON.stringify({ projectRoot: projectDir, target: "superassistant-http" })
      });
      expect(exportReject.status).toBe(400);

      // Verify Studio Relay OAuth admin endpoints
      const createClientResp = await fetch(`${studio.url}/api/relay/oauth/static-client`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectRoot: projectDir,
          relayBaseUrl: fakeRelayUrl,
          relayAdminToken: "test-relay-admin-secret",
          approveRelayBaseUrl: true,
          clientName: "Gemini Manual"
        })
      });
      expect(createClientResp.status).toBe(201);
      const createClientJson = (await createClientResp.json()) as {
        client: { clientId: string; clientSecret: string };
      };
      expect(createClientJson.client.clientId).toBe("static_abc123");
      expect(createClientJson.client.clientSecret).toBe("static-secret-once-only");

      const revokeResp = await fetch(`${studio.url}/api/relay/oauth/revoke`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectRoot: projectDir,
          relayBaseUrl: fakeRelayUrl,
          relayAdminToken: "test-relay-admin-secret",
          approveRelayBaseUrl: true,
          grantId: "grant-live-1"
        })
      });
      expect(revokeResp.status).toBe(200);

      const statusResp = await fetch(`${studio.url}/api/relay/oauth/status`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectRoot: projectDir,
          relayBaseUrl: fakeRelayUrl,
          relayAdminToken: "test-relay-admin-secret",
          approveRelayBaseUrl: true
        })
      });
      expect(statusResp.status).toBe(200);
      const statusJson = (await statusResp.json()) as {
        oauthStatus: { staticClient: { clientId: string } | null; grants: unknown[] };
      };
      expect(statusJson.oauthStatus.staticClient?.clientId).toBe("static_abc123");
      expect(statusJson.oauthStatus.grants).toHaveLength(0);
      expect(adminRequests.some((r) => r.method === "POST" && r.url === "/admin/connectors/gemini-proj")).toBe(true);

      // Verify runner genuinely attached and getBridgeStatus reports relayAttached=true (P2-3)
      const liveStatus = await getBridgeStatus({ projectRoot: projectDir });
      expect(liveStatus.running).toBe(true);
      expect(liveStatus.tunnelRunning).toBe(true);
      expect(liveStatus.relayAttached).toBe(true);

      // Simulate a prior release leaving the connector pairing in the workspace.
      const paths = resolveStatePaths({ projectRoot: projectDir });
      const legacyDir = path.join(projectDir, ".secure-mcp");
      await stopBridge({ projectRoot: projectDir });
      await fs.mkdir(legacyDir, { mode: 0o700 });
      const stoppedState = JSON.parse(await fs.readFile(paths.statePath, "utf8"));
      stoppedState.configPath = path.join(legacyDir, "runtime.config.json");
      await fs.writeFile(path.join(legacyDir, "bridge-state.json"), JSON.stringify(stoppedState), { mode: 0o600 });
      await fs.unlink(paths.statePath);
      const legacyRelayPath = path.join(legacyDir, "relay-state.json");
      await fs.rename(paths.relayStatePath, legacyRelayPath);
      const savedPairing = await fs.readFile(legacyRelayPath, "utf8");
      const restartBody = JSON.stringify({
        projectRoot: projectDir,
        clientPreset: "gemini-devmode",
        safetyMode: "read-only-strict",
        tunnel: "worker-relay",
        port: bridgePort,
        relayBaseUrl: fakeRelayUrl,
        relayConnectorId: "gemini-proj",
        relayAdminToken: "test-relay-admin-secret",
        approveRelayBaseUrl: true
      });
      const beforeRecovery = adminRequests.length;
      await fs.writeFile(legacyRelayPath, JSON.stringify({ ...JSON.parse(savedPairing), pairingSecret: "stale-pairing" }));
      const rejected = await fetch(`${studio.url}/api/bridge/start`, { method: "POST", headers, body: restartBody });
      expect(rejected.status).toBe(500);
      expect(await rejected.json()).toMatchObject({ error: expect.stringContaining("HTTP 401") });
      await expect(fs.stat(paths.relayStatePath)).rejects.toMatchObject({ code: "ENOENT" });

      await fs.writeFile(legacyRelayPath, savedPairing);
      const recovered = await fetch(`${studio.url}/api/bridge/start`, { method: "POST", headers, body: restartBody });
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ status: {
        running: true,
        relayAttached: true,
        relayConnectorId: "gemini-proj",
        relayAuthMode: "oauth"
      } });
      expect(JSON.parse(await fs.readFile(paths.relayStatePath, "utf8"))).toMatchObject(JSON.parse(savedPairing));
      expect(adminRequests.slice(beforeRecovery).map(({ method }) => method)).toEqual(["GET", "GET"]);

      const publish = async (changes: Parameters<typeof restartBridge>[0], capabilities: string[], renew: boolean) => {
        const before = currentAuthGeneration;
        const writes = adminRequests.length;
        await restartBridge({ projectRoot: projectDir, relayBaseUrl: fakeRelayUrl, tunnel: "worker-relay",
          relayAuthMode: "oauth", trustedRelayBaseUrls: [fakeRelayUrl], relayAdminToken: "test-relay-admin-secret",
          restartIfRunning: true, port: bridgePort, ...changes });
        expect(adminRequests.slice(writes).filter(call => call.method === "PATCH")).toHaveLength(renew ? 1 : 0);
        expect(currentAuthGeneration !== before).toBe(renew);
        expect(JSON.parse(await fs.readFile(paths.relayStatePath, "utf8"))).toMatchObject({
          authGeneration: currentAuthGeneration, authorizedCapabilities: capabilities
        });
        const runtime = JSON.parse(await fs.readFile(paths.configPath, "utf8"));
        expect(runtime.server.relayJwt.expectedAuthGeneration).toBe(currentAuthGeneration);
      };
      const sandbox = ["read", "sandbox-exec"];
      const handoff = [...sandbox, "handoff"];
      await publish({ safetyMode: "read-only-sandbox" }, sandbox, true);
      await publish({ safetyMode: "sandbox-plus-handoff", handoffAgents: { agy: process.execPath } }, handoff, true);
      // Trusted pre-upgrade state has no capability field. Migrate from the pinned runtime config.
      const oldState = JSON.parse(await fs.readFile(paths.relayStatePath, "utf8"));
      delete oldState.authorizedCapabilities;
      await writePrivateFileAtomic(paths.stateDir, "relay-state.json", JSON.stringify(oldState));
      await publish({ safetyMode: "sandbox-plus-handoff", handoffAgents: { claude: process.execPath, codex: process.execPath },
        timeoutMs: 12000 }, handoff, false);
      await publish({ safetyMode: "read-only-strict" }, ["read"], false);
      await publish({ safetyMode: "sandbox-plus-handoff" }, handoff, true);
      await publish({ safetyMode: "sandbox-plus-handoff", extensions: true }, [...handoff, "extensions"], true);
      await publish({ safetyMode: "sandbox-plus-handoff", extensions: true, hostMcp: true }, [...handoff, "extensions", "host-mcp"], true);
      if (process.platform === "darwin" || process.platform === "linux") {
        await publish({ safetyMode: "workspace-direct-edit" }, [...sandbox, "direct-edit"], true);
      }

      // Switching OAuth -> Bearer via Studio restart persists the rotated pairingSecret & new authGeneration (P1-2)
      const switchResp = await fetch(`${studio.url}/api/bridge/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectRoot: projectDir,
          clientPreset: "gemini-devmode",
          safetyMode: "read-only-strict",
          tunnel: "worker-relay",
          port: bridgePort,
          relayBaseUrl: fakeRelayUrl,
          relayConnectorId: "gemini-proj",
          relayAuthMode: "bearer",
          relayAdminToken: "test-relay-admin-secret",
          approveRelayBaseUrl: true,
          restartIfRunning: true
        })
      });
      expect(switchResp.status).toBe(200);
      const savedRelayAfterSwitch = JSON.parse(
        await fs.readFile(resolveStatePaths({ projectRoot: projectDir }).relayStatePath, "utf8")
      ) as { pairingSecret: string; authMode: string; authGeneration?: string };
      expect(savedRelayAfterSwitch.authMode).toBe("bearer");
      expect(savedRelayAfterSwitch.pairingSecret).toBe("pairing-secret-rotated-on-mode-switch");
      expect(savedRelayAfterSwitch.authGeneration).toBe(currentAuthGeneration);
      expect(currentAuthGeneration).not.toBe("gen-oauth-1");

      await stopBridge({ projectRoot: projectDir }).catch(() => undefined);
    } finally {
      await stopBridge({ projectRoot: projectDir }).catch(() => undefined);
      fakeWss.close();
      await new Promise<void>((resolve) => fakeRelayServer.close(() => resolve()));
    }
  }, 90_000);

  it("enforces origin-only relay base URLs (P2-1) and fails fast when a stale pairing secret is rejected with 401 (P2-3)", async () => {
    expect(normalizeRelayBaseUrl("https://relay.example.com/")).toEqual({
      normalizedUrl: "https://relay.example.com",
      origin: "https://relay.example.com"
    });
    for (const malformed of [
      "https://relay.example.com/mcp/victim",
      "https://relay.example.com?foo=bar",
      "https://relay.example.com#frag",
      "https://user:pass@relay.example.com",
      "http://relay.example.com"
    ]) {
      expect(() => normalizeRelayBaseUrl(malformed)).toThrow();
    }

    const projectDir = await makeTempDir("studio-relay-stale-secret-");
    const stateDir = await ensureSafeStateDir(projectDir, resolveStatePaths({ projectRoot: projectDir }).stateDir);

    const rejectingRelay = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
    });
    rejectingRelay.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
    });
    await new Promise<void>((resolve) => rejectingRelay.listen(0, "127.0.0.1", () => resolve()));
    const addr = rejectingRelay.address();
    if (!addr || typeof addr === "string") throw new Error("Rejecting relay failed");
    const rejectingUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await writePrivateFileAtomic(
        stateDir,
        "relay-state.json",
        JSON.stringify({
          connectorId: "stale-conn",
          relayBaseUrl: rejectingUrl,
          pairingSecret: "old-revoked-secret",
          pairingSecretEnv: "SECURE_MCP_RELAY_PAIRING_SECRET",
          adminTokenEnv: "RELAY_ADMIN_TOKEN",
          authMode: "oauth",
          authGeneration: "gen-old"
        })
      );

      const bridgePort = await allocateFreePort();
      await expect(
        startBridge({
          projectRoot: projectDir,
          port: bridgePort,
          tunnel: "worker-relay",
          relayBaseUrl: rejectingUrl,
          relayConnectorId: "stale-conn",
          relayAuthMode: "oauth",
          safetyMode: "read-only-strict",
          allowInheritedRelayAdminToken: false
        })
      ).rejects.toThrow(/rejected by Worker \(HTTP 401\)/i);

      // Failed startup must have cleaned up the runtime process too.
      const statusAfter = await getBridgeStatus({ projectRoot: projectDir });
      expect(statusAfter.running).toBe(false);
    } finally {
      await new Promise<void>((resolve) => rejectingRelay.close(() => resolve()));
    }
  });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(await privateFixture(prefix));
  tempDirs.push(dir);
  return dir;
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === "string") reject(new Error("Failed to allocate port"));
        else resolve(address.port);
      });
    });
  });
}

function rawRequestStatus(port: number, urlPath: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method: "GET", headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}
