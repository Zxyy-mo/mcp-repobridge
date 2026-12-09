import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as safeFile from "../src/utils/safeFile.js";
import {
  REPO_ROOT,
  isSupportedNodeVersion,
  loadPrivateStudioEnv,
  needsBuild,
  parseStartupArgs,
  parseStudioEnvText,
  resolveNpmInvocation
} from "../scripts/start_studio.mjs";
import { privateFixture } from "./helpers.js";

const tempDirs: string[] = [];
const safeFileSource = fileURLToPath(new URL("../src/utils/safeFile.ts", import.meta.url));
const launcher = "scripts/start_studio.mjs";

async function tempFixture(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runNode(args: string[], cwd: string) {
  const result = spawnSync(process.execPath, args, {
    cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd }, encoding: "utf8", timeout: 5000
  });
  if (result.error) throw result.error;
  return result;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("one-click Studio launcher (scripts/start_studio.mjs)", () => {
  it("validates supported Node.js versions against package engines", () => {
    expect(isSupportedNodeVersion("22.18.0")).toBe(true);
    expect(isSupportedNodeVersion("v22.22.1")).toBe(true);
    expect(isSupportedNodeVersion("24.0.0")).toBe(true);
    expect(isSupportedNodeVersion("26.3.0")).toBe(true);

    expect(isSupportedNodeVersion("20.19.0")).toBe(false);
    expect(isSupportedNodeVersion("22.17.9")).toBe(false);
    expect(isSupportedNodeVersion("23.5.0")).toBe(false);
    expect(isSupportedNodeVersion("25.0.0")).toBe(false);
    expect(isSupportedNodeVersion("invalid")).toBe(false);
  });

  it("separates launcher flags from forwarded Studio CLI flags", () => {
    const parsed = parseStartupArgs([
      "--",
      "--rebuild",
      "--env-file",
      "/tmp/studio.env",
      "--port",
      "8768",
      "--no-open",
      "--project-root=/workspace/demo"
    ]);
    expect(parsed).toEqual({
      help: false,
      rebuild: true,
      noBuild: false,
      install: false,
      checkOnly: false,
      envFile: "/tmp/studio.env",
      forwardedArgs: ["--port", "8768", "--no-open", "--project-root=" + path.resolve("/workspace/demo")]
    });

    expect(() => parseStartupArgs(["--rebuild", "--no-build"])).toThrow(/cannot be used together/);
    expect(() => parseStartupArgs(["--env-file"])).toThrow(/requires a file path/);
  });

  it("keeps --env-file after the Node option terminator in the up command", async () => {
    const dir = await tempFixture("start-studio-help-");
    const envFile = path.join(dir, "studio.env");
    await fs.writeFile(envFile, "NODE_OPTIONS=--invalid-node-option\n");
    const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, "package.json"), "utf8"));
    const [node, ...args] = pkg.scripts.up.split(" ");
    expect([node, ...args]).toEqual(["node", "--", launcher]);
    const result = runNode([...args, "--env-file", envFile, "--help"], REPO_ROOT);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Launcher options:");
  });

  it("resolves both project-root forms from the caller's directory", () => {
    const cwd = path.join(REPO_ROOT, "caller");
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const relative = "../my project";
    const expected = path.join(REPO_ROOT, "my project");
    expect(parseStartupArgs(["--project-root", relative]).forwardedArgs).toEqual(["--project-root", expected]);
    expect(parseStartupArgs(["--project-root=" + relative]).forwardedArgs).toEqual(["--project-root=" + expected]);
  });

  it("parses only allowlisted keys from private studio.env content", () => {
    const parsed = parseStudioEnvText(`
      # Relay settings
      export RELAY_BASE_URL="https://relay.example.com/#test" # test URL
      RELAY_ADMIN_TOKEN='secret#token' # token
      HTTPS_PROXY=http://127.0.0.1:7890 # local proxy
      NODE_OPTIONS=--require=/evil.js
      PATH=/tmp/fake
      EMPTY_KEY=
    `);
    expect(parsed.values).toEqual({
      RELAY_BASE_URL: "https://relay.example.com/#test",
      RELAY_ADMIN_TOKEN: "secret#token",
      HTTPS_PROXY: "http://127.0.0.1:7890"
    });
    expect(parsed.ignoredKeys).toEqual(["NODE_OPTIONS", "PATH", "EMPTY_KEY"]);
  });

  it("rejects NUL values with only the key and line number in the diagnostic", () => {
    expect(() => parseStudioEnvText("# header\nRELAY_ADMIN_TOKEN='private\0value' # secret"))
      .toThrow(/^NUL in RELAY_ADMIN_TOKEN on line 2\.$/);
  });

  it("keeps Relay credentials from one source and respects empty shell variables", async () => {
    const dir = await tempFixture("start-studio-merge-");
    vi.spyOn(safeFile, "openRegularFile").mockImplementation((file) => fs.open(file, "r"));
    const envFile = path.join(dir, "studio.env");
    await fs.writeFile(
      envFile,
      "RELAY_BASE_URL=https://relay.example.com\nRELAY_ADMIN_TOKEN=from-file\nHTTP_PROXY=proxy\n",
      { mode: 0o600 }
    );
    for (const shell of [{ RELAY_BASE_URL: "https://test.example" }, { RELAY_ADMIN_TOKEN: "from-shell" }, { RELAY_BASE_URL: "" }]) {
      expect((await loadPrivateStudioEnv(envFile, shell, safeFileSource)).env).toEqual({ HTTP_PROXY: "proxy" });
    }
    expect((await loadPrivateStudioEnv(envFile, { HTTP_PROXY: "" }, safeFileSource)).env).toEqual({
      RELAY_BASE_URL: "https://relay.example.com", RELAY_ADMIN_TOKEN: "from-file"
    });
  });

  it("loads an owner-private studio.env and rejects symlinks", async () => {
    const dir = await privateFixture("start-studio-env-");
    tempDirs.push(dir);
    const envFile = path.join(dir, "studio.env");
    await fs.writeFile(envFile, "NO_PROXY=localhost\nNODE_OPTIONS=--bad\n", { mode: 0o600 });
    expect(await loadPrivateStudioEnv(envFile, {}, safeFileSource)).toEqual({
      env: { NO_PROXY: "localhost" }, loadedKeys: ["NO_PROXY"], ignoredKeys: ["NODE_OPTIONS"]
    });

    const linkPath = path.join(dir, "linked.env");
    let symlinkCreated = true;
    try {
      await fs.symlink(envFile, linkPath);
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(loadPrivateStudioEnv(linkPath, {}, safeFileSource)).rejects.toThrow();
    }
  });

  it("detects missing or stale build outputs cleanly", async () => {
    const dir = await tempFixture("start-studio-build-");
    const srcDir = path.join(dir, "src");
    const distDir = path.join(dir, "dist");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(distDir, { recursive: true });

    const srcFile = path.join(srcDir, "index.ts");
    const outFile = path.join(distDir, "index.js");
    await fs.writeFile(srcFile, "export const x = 1;\n");

    expect((await needsBuild([outFile], [srcDir])).needed).toBe(true);

    await fs.writeFile(outFile, "export const x = 1;\n");
    const older = new Date(Date.now() - 10_000);
    const newer = new Date(Date.now() - 1_000);
    await fs.utimes(srcFile, older, older);
    await fs.utimes(outFile, newer, newer);
    expect((await needsBuild([outFile], [srcDir])).needed).toBe(false);

    const freshest = new Date(Date.now() + 2_000);
    await fs.utimes(srcFile, freshest, freshest);
    expect((await needsBuild([outFile], [srcDir])).needed).toBe(true);
  });

  it("checks readiness without spawning npm or Studio, even with install and build flags", async () => {
    const dir = await tempFixture("start-studio-check-");
    async function write(relative: string, content = "") {
      const file = path.join(dir, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
      return file;
    }
    await fs.mkdir(path.join(dir, "scripts"));
    await fs.copyFile(path.join(REPO_ROOT, launcher), path.join(dir, launcher));
    const guard = await write("no-spawn.cjs", 'require("node:child_process").spawn = () => { throw Error("unexpected spawn"); };');
    const run = (...args: string[]) => runNode(["--require", guard, "--", launcher, ...args], dir);
    const check = (...args: string[]) => run("--check-only", ...args);
    function expectFailure(result: ReturnType<typeof run>, message: string) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }

    expectFailure(check("--install"), "Missing root dependencies");
    await write("node_modules/typescript/package.json", "{}");
    expectFailure(check(), "Missing Studio UI dependencies");
    await write("studio/node_modules/vite/package.json", "{}");
    expectFailure(check("--no-build"), "missing output file index.js");
    for (const output of ["dist/index.js", "dist/cli/studioServer.js", "dist/cli/codexWorker.js", "dist/cli/relayRunner.js"]) {
      await write(output);
    }
    await write("dist/utils/safeFile.js", 'export function openRegularFile() { throw Error("unsafe file"); }');
    expectFailure(check(), "missing output file index.html");
    await write("studio/dist/index.html");
    expect(check("--install", "--rebuild").status).toBe(0);

    for (const args of [["--check-only"], []]) {
      expectFailure(run(...args, "--env-file", "missing.env"), "missing.env");
    }
    expectFailure(check("--env-file", await write("studio.env")), "unsafe file");
    const source = await write("studio/public/logo.png");
    const newer = new Date(Date.now() + 5000);
    await fs.utimes(source, newer, newer);
    expectFailure(check("--no-build"), "source files updated. Run npm run build:studio");
  });

  it("resolves npm-cli.js invocation without relying on a shell", () => {
    const invocation = resolveNpmInvocation();
    expect(invocation.command).toBeTruthy();
    if (process.platform === "win32") {
      expect(invocation.command).toBe(process.execPath);
      expect(invocation.prefixArgs[0]).toMatch(/npm-cli\.js$/i);
    }
  });
});
