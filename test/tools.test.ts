import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findFilesTool } from "../src/tools/findFiles.js";
import { grepFilesTool } from "../src/tools/grepFiles.js";
import { listDirectoryTool } from "../src/tools/listDirectory.js";
import { readFileTool } from "../src/tools/readFile.js";
import { readFilesTool } from "../src/tools/readFiles.js";
import { workspaceInfoTool } from "../src/tools/workspaceInfo.js";
import { workspaceBootstrapTool } from "../src/tools/workspaceBootstrap.js";
import { projectServiceStatePath } from "../src/utils/serviceState.js";
import { auditLogTailTool } from "../src/tools/auditLogTail.js";
import { testConfig } from "./helpers.js";

describe("file tools", () => {
  it("read_file reads byte ranges and truncates at the configured cap", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, "file.txt"), "abcdef");
    const config = testConfig(root, { workspace: { maxReadBytes: 3 } });

    await expect(readFileTool(config, { path: "file.txt", offset: 1, limit: 2 })).resolves.toMatchObject({
      content: "bc",
      truncated: true,
      bytesRead: 2,
      workspaceRelative: "file.txt",
      nextOffset: 3,
      totalBytes: 6,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      hashStatus: "complete"
    });
    await expect(readFileTool(config, { path: "file.txt", limit: 100 })).resolves.toMatchObject({
      content: "abc",
      truncated: true,
      bytesRead: 3,
      workspaceRelative: "file.txt"
    });

    const boundedHashConfig = testConfig(root, { workspace: { maxReadBytes: 3, maxHashBytes: 3 } });
    await expect(readFileTool(boundedHashConfig, { path: "file.txt" })).resolves.toMatchObject({
      sha256: undefined,
      hashStatus: "skipped_size_limit"
    });
  });

  it("read_files preserves per-item failures and returns a continuation under a total budget", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, "a.txt"), "abcdef");
    await fs.writeFile(path.join(root, "b.txt"), "uvwxyz");
    await fs.writeFile(path.join(root, ".env"), "secret");
    const config = testConfig(root, { workspace: { maxReadBytes: 6, maxBatchReadBytes: 5 } });

    const result = await readFilesTool(config, {
      items: [{ path: "a.txt" }, { path: "b.txt" }, { path: ".env" }]
    });

    expect(result.totalBytes).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.results[0]).toMatchObject({ ok: true, path: "a.txt", content: "abcde", nextOffset: 5 });
    expect(result.results[1]).toMatchObject({ ok: false, error: { code: "RESULT_BUDGET_EXCEEDED" } });
    expect(result.results[2]).toMatchObject({ ok: false, error: { code: "RESULT_BUDGET_EXCEEDED" } });
    expect(result.nextAction?.tool).toBe("read_files");
  });

  it("list_directory sorts entries by name before capping", async () => {
    const root = await makeWorkspace();
    for (const name of ["banana.txt", "apple.txt", "cherry.txt"]) {
      await fs.writeFile(path.join(root, name), name);
    }
    const config = testConfig(root, { workspace: { maxDirectoryEntries: 2 } });

    const result = await listDirectoryTool(config, { path: "." });
    expect(result.entries.map((entry) => entry.name)).toEqual(["apple.txt", "banana.txt"]);
    expect(result.truncated).toBe(true);
  });

  it("list_directory caps results and filters secret-like entries", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, "a.txt"), "a");
    await fs.writeFile(path.join(root, "b.txt"), "b");
    await fs.writeFile(path.join(root, ".env"), "secret");
    const config = testConfig(root, { workspace: { maxDirectoryEntries: 1 } });

    const result = await listDirectoryTool(config, { path: "." });
    expect(result.entries).toHaveLength(1);
    expect(result.entries.map((entry) => entry.name)).not.toContain(".env");
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBeTruthy();
    const second = await listDirectoryTool(config, { path: ".", cursor: result.nextCursor });
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0]?.name).not.toBe(result.entries[0]?.name);
  });

  it("grep_files searches inside workspace and applies default excludes", async () => {
    const root = await makeWorkspace();
    await fs.mkdir(path.join(root, "src"));
    await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "app.ts"), "const value = 'needle';\n");
    await fs.writeFile(path.join(root, "node_modules", "pkg", "ignored.ts"), "needle\n");
    await fs.writeFile(path.join(root, ".env"), "needle\n");
    const config = testConfig(root);

    const result = await grepFilesTool(config, { pattern: "needle", path: ".", maxMatches: 10 });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ path: "src/app.ts", line: 1 });
  });

  it("applies the same secret path policy to direct reads, listings, and search", async () => {
    const root = await makeWorkspace();
    await fs.mkdir(path.join(root, "src", "config"), { recursive: true });
    await fs.mkdir(path.join(root, ".AWS"));
    await fs.mkdir(path.join(root, ".EnV.sample"));
    await fs.writeFile(path.join(root, "src", "config", "app.ts"), "needle");
    await fs.writeFile(path.join(root, ".AWS", "notes.txt"), "needle");
    await fs.writeFile(path.join(root, ".EnV.sample", "notes.txt"), "needle");
    await fs.writeFile(path.join(root, ".ENV.LOCAL"), "needle");
    await fs.writeFile(path.join(root, "CONFIG"), "needle");
    await fs.symlink(path.join(root, ".ENV.LOCAL"), path.join(root, "linked.txt"));
    const config = testConfig(root, { audit: { enabled: false } });

    await expect(readFileTool(config, { path: "src/config/app.ts" })).resolves.toMatchObject({ content: "needle" });
    await expect(readFileTool(config, { path: "linked.txt" })).rejects.toThrow(/Secret-like file/);
    await expect(readFileTool(config, { path: ".AWS/notes.txt" })).rejects.toThrow(/Secret-like path/);
    await expect(listDirectoryTool(config, { path: "." })).resolves.toMatchObject({ entries: [{ name: "src" }] });
    await expect(listDirectoryTool(config, { path: "src" })).resolves.toMatchObject({ entries: [{ name: "config" }] });
    await expect(listDirectoryTool(config, { path: "src/config" })).resolves.toMatchObject({ entries: [{ name: "app.ts" }] });
    const found = await findFilesTool(config, { pattern: "**/*" });
    expect(found.results.map((result) => result.path)).toEqual(["src", "src/config", "src/config/app.ts"]);
    const grep = await grepFilesTool(config, { pattern: "needle" });
    expect(grep.matches.map((match) => match.path)).toEqual(["src/config/app.ts"]);
  });

  it("hides Wrangler local credentials and state from reads, listings and searches", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, { audit: { enabled: false } });
    await fs.mkdir(path.join(root, ".Wrangler"));
    const secrets = [".dev.vars", ".DEV.VARS.preview", ".Wrangler/state"];
    for (const file of secrets) {
      await fs.writeFile(path.join(root, file), "private marker");
      await expect(readFileTool(config, { path: file })).rejects.toThrow(/Secret-like/);
    }
    await fs.writeFile(path.join(root, ".dev.varsity"), "public marker");
    expect((await listDirectoryTool(config, { path: "." })).entries.map(entry => entry.name)).toEqual([".dev.varsity"]);
    expect((await findFilesTool(config, { pattern: "**/*" })).results.map(entry => entry.path)).toEqual([".dev.varsity"]);
    expect((await grepFilesTool(config, { pattern: "private marker" })).matches).toEqual([]);
    await expect(grepFilesTool(config, { pattern: "private marker", path: ".Wrangler" })).rejects.toThrow(/Secret-like/);
  });

  it("skips directory and file symlinks while searching", async () => {
    const root = await makeWorkspace();
    const other = await makeWorkspace();
    await fs.writeFile(path.join(root, "example.txt"), "needle");
    await fs.writeFile(path.join(other, "example.txt"), "outside");
    await fs.symlink(other, path.join(root, "link-dir"));
    await fs.symlink(path.join(root, "example.txt"), path.join(root, "link-file.txt"));
    await fs.symlink("missing.txt", path.join(root, "dangling"));
    const config = testConfig(root, { audit: { enabled: false } });

    const grep = await grepFilesTool(config, { pattern: "needle" });
    expect(grep.matches.map((match) => match.path)).toEqual(["example.txt"]);
    const found = await findFilesTool(config, { pattern: "**/*" });
    expect(found.results.map((result) => result.path)).toEqual(["example.txt"]);
    await expect(findFilesTool(config, { pattern: "*.txt", path: "link-dir" })).rejects.toThrow(/Symlink path is blocked/);
    await expect(grepFilesTool(config, { pattern: "needle", path: "link-file.txt" })).rejects.toThrow(/Symlink path is blocked/);
  });

  it("bounds scan bytes and match text, with continuation after a page without matches", async () => {
    const root = await makeWorkspace();
    const large = await fs.open(path.join(root, "large.bin"), "w");
    await large.truncate(16 * 1024 * 1024);
    await large.close();
    await fs.writeFile(path.join(root, "text.txt"), `${"x".repeat(5000)}needle`);
    const config = testConfig(root, { workspace: { maxReadBytes: 16 * 1024 * 1024 }, audit: { enabled: false } });

    const first = await grepFilesTool(config, { pattern: "needle" });
    expect(first).toMatchObject({ matches: [], truncated: true, nextCursor: expect.any(String) });
    const second = await grepFilesTool(config, { pattern: "needle", cursor: first.nextCursor });
    expect(second.matches[0]).toMatchObject({ column: 5001, textTruncated: true });
    expect(second.matches[0]?.text.length).toBeLessThan(5000);
    expect(second.matches[0]?.text).toContain("needle");
    expect(second.truncated).toBe(false);
    await expect(grepFilesTool(config, { pattern: "x".repeat(1000) })).rejects.toThrow(/pattern must be between/);
  });

  it("grep_files continues from a query-bound cursor", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, "a.txt"), "needle one\nneedle two\n");
    const config = testConfig(root);

    const first = await grepFilesTool(config, { pattern: "needle", maxMatches: 1 });
    const second = await grepFilesTool(config, { pattern: "needle", maxMatches: 1, cursor: first.nextCursor });

    expect(first.matches[0]?.line).toBe(1);
    expect(first.truncated).toBe(true);
    expect(second.matches[0]?.line).toBe(2);
    expect(second.truncated).toBe(false);
    await expect(grepFilesTool(config, { pattern: "different", cursor: first.nextCursor }))
      .rejects.toThrow(/mismatched/);
  });

  it("find_files caps result count and rejects unsafe globs", async () => {
    const root = await makeWorkspace();
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "src", "a.ts"), "a");
    await fs.writeFile(path.join(root, "src", "b.ts"), "b");
    const config = testConfig(root);

    const result = await findFilesTool(config, { pattern: "src/*.ts", maxResults: 1 });
    expect(result.results).toHaveLength(1);
    expect(result.truncated).toBe(true);
    const second = await findFilesTool(config, {
      pattern: "src/*.ts",
      maxResults: 1,
      cursor: result.nextCursor
    });
    expect(second.results).toHaveLength(1);
    expect(second.results[0]?.path).not.toBe(result.results[0]?.path);
    await expect(findFilesTool(config, { pattern: "../*.ts" })).rejects.toThrow(/Unsafe glob/);
  });

  it("records audit entries for tool calls", async () => {
    const root = await makeWorkspace();
    await fs.writeFile(path.join(root, "file.txt"), "ok");
    const config = testConfig(root);

    await readFileTool(config, { path: "file.txt" });
    await expect(readFileTool(config, { path: ".env" })).rejects.toThrow();

    const auditText = await fs.readFile(projectServiceStatePath(root, "audit.log"), "utf8");
    const records = auditText.trim().split("\n").map((line) => JSON.parse(line) as { tool: string; action: string });
    expect(records).toMatchObject([
      { tool: "read_file", action: "allow" },
      { tool: "read_file", action: "deny" }
    ]);
  });

  it("workspace_info returns runtime summary without auth token values", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root, { server: { authTokenEnv: "SECRET_TOKEN_ENV" } });

    const result = await workspaceInfoTool(config);
    const text = JSON.stringify(result);
    expect(result.workspaceRoot).toBe(root);
    expect(result.sandbox.containerName).toBe(config.sandbox.containerName);
    expect(text).not.toContain("SECRET_TOKEN_ENV");
  });

  it("workspace_bootstrap detects project context without running project code", async () => {
    const root = await makeWorkspace();
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "dangerous-command" } }));
    await fs.writeFile(path.join(root, "tsconfig.json"), "{}");
    await fs.writeFile(path.join(root, ".env"), "SECRET=1");
    const config = testConfig(root, { audit: { enabled: false } });

    const result = await workspaceBootstrapTool(config);

    expect(result.capabilities).toMatchObject({ hostRead: true, hostWrite: false, hostShell: false });
    expect(result.workspace.languages).toContain("typescript");
    expect(result.workspace.manifests).toEqual(expect.arrayContaining(["package.json", "tsconfig.json"]));
    expect(result.workspace.topLevelEntries.map((entry) => entry.name)).not.toContain(".env");
    expect(result.sandbox.startMode).toBe("manual");
  });

  it("audit_log_tail caps records from the service audit log", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root);
    await fs.mkdir(path.dirname(projectServiceStatePath(root, "audit.log")), { recursive: true });
    const fields = { timestamp: "2026-01-01T00:00:00Z", action: "allow" };
    await fs.writeFile(projectServiceStatePath(root, "audit.log"), [
      JSON.stringify({ ...fields, tool: "one" }),
      JSON.stringify({ ...fields, tool: "two" }),
      JSON.stringify({ ...fields, tool: "three" })
    ].join("\n"), { mode: 0o600 });

    const result = await auditLogTailTool(config, { lines: 2 });
    expect(result.records).toEqual([{ ...fields, tool: "two" }, { ...fields, tool: "three" }]);
    expect(result.truncated).toBe(true);
  });

  it("audit_log_tail scans backward across chunk boundaries without loading the whole file", async () => {
    const root = await makeWorkspace();
    const config = testConfig(root);
    await fs.mkdir(path.dirname(projectServiceStatePath(root, "audit.log")), { recursive: true });
    // Force multiple 64 KiB backward-read chunks and include multi-byte UTF-8
    // near a chunk boundary to prove codepoints are never split.
    const padding = "x".repeat(70 * 1024);
    const fields = { timestamp: "2026-01-01T00:00:00Z", action: "allow" };
    const lines = [
      JSON.stringify({ ...fields, tool: "padding", note: padding }),
      JSON.stringify({ ...fields, tool: "unicode", note: "文件路径 café 🚀" }),
      JSON.stringify({ ...fields, tool: "last" })
    ];
    await fs.writeFile(projectServiceStatePath(root, "audit.log"), lines.join("\n"), { mode: 0o600 });

    const result = await auditLogTailTool(config, { lines: 2 });
    expect(result.records).toEqual([
      { ...fields, tool: "unicode", note: "文件路径 café 🚀" },
      { ...fields, tool: "last" }
    ]);
    expect(result.truncated).toBe(true);
  });


});

async function makeWorkspace(): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "secure-mcp-tools-")));
}
