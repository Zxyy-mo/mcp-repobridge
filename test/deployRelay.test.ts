import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWranglerDeployArgs,
  extractDeployedWorkerUrl,
  generateStrongSecret,
  mergeStudioEnvContent,
  normalizeHttpsOrigin,
  normalizeProxyUrl,
  parseRelayDeployArgs,
  parseWranglerSecretList,
  savePrivateStudioEnv
} from "../scripts/deploy_relay.mjs";
import { loadPrivateStudioEnv, REPO_ROOT } from "../scripts/start_studio.mjs";
import { privateFixture } from "./helpers.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("deploy_relay.mjs helpers", () => {
  it("parses flags, validates origins/proxies, and rejects conflicting flags", () => {
    expect(parseRelayDeployArgs([])).toEqual({
      help: false,
      checkOnly: false,
      install: false,
      noSecrets: false,
      rotateSecrets: false,
      disableConsole: false,
      saveStudioEnv: false,
      yes: false,
      name: undefined,
      publicOrigin: undefined,
      proxy: undefined,
      envFile: undefined
    });

    expect(
      parseRelayDeployArgs([
        "--",
        "--name",
        "my-relay",
        "--public-origin=https://relay.example.com/",
        "--disable-console",
        "--proxy",
        "http://127.0.0.1:7890/",
        "--save-studio-env",
        "-y"
      ])
    ).toMatchObject({
      name: "my-relay",
      publicOrigin: "https://relay.example.com",
      disableConsole: true,
      proxy: "http://127.0.0.1:7890",
      saveStudioEnv: true,
      yes: true
    });

    expect(() => parseRelayDeployArgs(["--no-secrets", "--rotate-secrets"])).toThrow(/cannot be used together/);
    expect(() => parseRelayDeployArgs(["--public-origin", "http://relay.example.com"])).toThrow(/https:\/\//);
    expect(() => parseRelayDeployArgs(["--public-origin", "https://relay.example.com/mcp/abc"])).toThrow(/origin only/);
    expect(() => parseRelayDeployArgs(["--name", "../evil"])).toThrow(/Invalid Worker name/);
    expect(() => parseRelayDeployArgs(["--unknown-flag"])).toThrow(/Unknown option/);
    expect(normalizeHttpsOrigin("https://relay.example.com/")).toBe("https://relay.example.com");
    expect(normalizeProxyUrl("http://127.0.0.1:7890/")).toBe("http://127.0.0.1:7890");
  });

  it("builds wrangler deploy arguments cleanly without mutating wrangler.toml", () => {
    expect(buildWranglerDeployArgs({})).toEqual(["deploy"]);
    expect(
      buildWranglerDeployArgs({
        name: "custom-relay",
        publicOrigin: "https://relay.example.com",
        disableConsole: true
      })
    ).toEqual([
      "deploy",
      "--name",
      "custom-relay",
      "--var",
      "RELAY_PUBLIC_ORIGIN:https://relay.example.com",
      "--var",
      "RELAY_DISABLE_CONSOLE:true"
    ]);
  });

  it("extracts deployed workers.dev URLs and custom origins from wrangler output", () => {
    const sample = `
Total Upload: 120.5 KiB / gzip: 32.1 KiB
Uploaded mcp-repobridge-relay (2.14 sec)
Deployed mcp-repobridge-relay triggers (0.42 sec)
  https://mcp-repobridge-relay.alice.workers.dev
Current Version ID: 00000000-0000-0000-0000-000000000000
`;
    expect(extractDeployedWorkerUrl(sample)).toBe("https://mcp-repobridge-relay.alice.workers.dev");
    expect(extractDeployedWorkerUrl("Published to https://relay.mydomain.example\n")).toBe("https://relay.mydomain.example");
    expect(extractDeployedWorkerUrl("no url here")).toBeUndefined();
  });

  it("parses wrangler secret list JSON output even with leading banner lines", () => {
    const out = `
⛅️ wrangler 4.171.0
-------------------
[
  { "name": "RELAY_ADMIN_TOKEN", "type": "secret_text" },
  { "name": "RELAY_ADMIN_PASSWORD", "type": "secret_text" }
]
`;
    expect([...parseWranglerSecretList(out)]).toEqual(["RELAY_ADMIN_TOKEN", "RELAY_ADMIN_PASSWORD"]);
    expect([...parseWranglerSecretList("[]")]).toEqual([]);
    expect([...parseWranglerSecretList("not json")]).toEqual([]);
  });

  it("generates distinct 32-byte base64url secrets", () => {
    const a = generateStrongSecret();
    const b = generateStrongSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it("merges and saves private studio.env while preserving existing keys and excluding RELAY_ADMIN_PASSWORD", async () => {
    const dir = await privateFixture("repobridge-deploy-env-");
    tempDirs.push(dir);
    const envPath = path.join(dir, "studio.env");

    const initial = mergeStudioEnvContent("", {
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      RELAY_ADMIN_PASSWORD: "must-never-be-written"
    });
    expect(initial).toContain('HTTP_PROXY="http://127.0.0.1:7890"');
    expect(initial).not.toMatch(/^RELAY_ADMIN_PASSWORD=/m);
    expect(initial).not.toContain("must-never-be-written");

    await savePrivateStudioEnv(envPath, {
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890"
    });
    await savePrivateStudioEnv(envPath, {
      RELAY_BASE_URL: "https://mcp-repobridge-relay.demo.workers.dev",
      RELAY_ADMIN_TOKEN: "demo-admin-token-1234567890",
      RELAY_ADMIN_PASSWORD: "never-stored-here"
    });

    const raw = await fs.readFile(envPath, "utf8");
    expect(raw).not.toMatch(/^RELAY_ADMIN_PASSWORD=/m);
    expect(raw).not.toContain("never-stored-here");
    const loaded = await loadPrivateStudioEnv(envPath, {});
    expect(loaded.env).toEqual({
      RELAY_BASE_URL: "https://mcp-repobridge-relay.demo.workers.dev",
      RELAY_ADMIN_TOKEN: "demo-admin-token-1234567890",
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890"
    });

    // Same origin (trailing slash / case differences) preserves the existing admin token.
    const sameOriginMerged = mergeStudioEnvContent(raw, {
      RELAY_BASE_URL: "https://MCP-REPOBRIDGE-RELAY.demo.workers.dev/"
    });
    expect(sameOriginMerged).toContain('RELAY_ADMIN_TOKEN="demo-admin-token-1234567890"');

    // Switching to a different Worker origin without a new token clears the old Worker's admin token.
    const switchedOriginMerged = mergeStudioEnvContent(raw, {
      RELAY_BASE_URL: "https://other-worker.demo.workers.dev"
    });
    expect(switchedOriginMerged).toContain('RELAY_BASE_URL="https://other-worker.demo.workers.dev"');
    expect(switchedOriginMerged).not.toMatch(/^RELAY_ADMIN_TOKEN=/m);

    // Switching origin while providing a matching new token saves the new token cleanly.
    const switchedWithToken = mergeStudioEnvContent(raw, {
      RELAY_BASE_URL: "https://other-worker.demo.workers.dev",
      RELAY_ADMIN_TOKEN: "new-worker-token-abcdef"
    });
    expect(switchedWithToken).toContain('RELAY_ADMIN_TOKEN="new-worker-token-abcdef"');
  });

  it("prints help cleanly via CLI invocation", async () => {
    const { stdout } = await execFileAsync(process.execPath, ["--", path.join(REPO_ROOT, "scripts", "deploy_relay.mjs"), "--help"], {
      cwd: REPO_ROOT
    });
    expect(stdout).toContain("npm run relay:deploy");
    expect(stdout).toContain("RELAY_ADMIN_TOKEN");
    expect(stdout).toContain("RELAY_ADMIN_PASSWORD");
  });
});
