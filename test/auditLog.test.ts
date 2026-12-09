import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAuditLogPath, writeAudit } from "../src/audit/auditLog.js";
import { registeredToolNamesForConfig, registerSecureTools } from "../src/server/mcpServer.js";
import { auditLogTailTool, readAuditLogTail } from "../src/tools/auditLogTail.js";
import { openRegularFile } from "../src/utils/safeFile.js";
import { privateFixture, testConfig } from "./helpers.js";

const execFile = promisify(execFileCallback);
const fixtures: string[] = [];
const record = { timestamp: "2026-01-01T00:00:00Z", tool: "read_file", action: "allow", summary: {} } as const;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(fixtures.splice(0).map((fixture) => fs.rm(fixture, { recursive: true, force: true })));
});

async function makeFixture() {
  const parent = await privateFixture("repobridge-audit-");
  fixtures.push(parent);
  const root = path.join(parent, "workspace");
  const state = path.join(parent, "service-state");
  await fs.mkdir(root);
  await fs.mkdir(state);
  return { parent, root, state, auditPath: path.join(state, "audit.log") };
}

const catalogNames = (server: McpServer): string[] => {
  return Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
};

describe("trusted audit log", () => {
  it("stores the default log under service state keyed to the canonical workspace", async () => {
    const { root, state, parent } = await makeFixture();
    vi.stubEnv("MCP_REPOBRIDGE_STATE_DIR", state);
    const alias = path.join(parent, "root-alias");
    await fs.symlink(root, alias);
    const config = testConfig(root);
    const expected = resolveAuditLogPath(config);
    expect(expected).toEqual(expect.stringMatching(/projects[\\/][a-f0-9]{64}[\\/]audit\.log$/));
    expect(path.relative(state, expected!)).toMatch(/^projects[\\/]/);
    expect(resolveAuditLogPath(testConfig(alias))).toBe(expected);
    await writeAudit(config, record);
    if (process.platform !== "win32") expect((await fs.stat(expected!)).mode & 0o777).toBe(0o600);
    expect((await readAuditLogTail(config, 1)).records).toEqual([record]);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("hides the tail in both tool catalogs when audit is disabled, strict, or configured inside the workspace", async () => {
    const { root, auditPath } = await makeFixture();
    await fs.writeFile(auditPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    const cases = [
      testConfig(root, { audit: { enabled: false, path: auditPath } }),
      testConfig(root, { safetyMode: "read-only-strict", audit: { enabled: true, path: auditPath } }),
      testConfig(root, { audit: { path: path.join(root, "audit.log") } }),
      testConfig(root, { audit: { path: ".secure-mcp/audit.log" } })
    ];
    for (const config of cases) {
      const server = new McpServer({ name: "audit-test", version: "1.0.0" });
      registerSecureTools(server, config);
      expect(catalogNames(server)).not.toContain("audit_log_tail");
      expect(registeredToolNamesForConfig(config)).not.toContain("audit_log_tail");
      await expect(auditLogTailTool(config, {})).rejects.toThrow(/unavailable/);
      await writeAudit(config, record);
    }
    expect(await fs.readFile(auditPath, "utf8")).toBe(`${JSON.stringify(record)}\n`);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("refuses a symlink leaf, symlink ancestor, hardlink, directory, and FIFO", async () => {
    const { root, state, parent } = await makeFixture();
    const sensitive = path.join(parent, "independent-file");
    const contents = `${JSON.stringify(record)}\n`;
    await fs.writeFile(sensitive, contents);
    const leafLink = path.join(state, "leaf.log");
    const ancestorLink = path.join(state, "ancestor");
    const hardLink = path.join(state, "hard.log");
    const fifo = path.join(state, "pipe");
    const publicLog = path.join(state, "public.log");
    const writableDirectory = path.join(state, "public");
    await fs.symlink(sensitive, leafLink);
    await fs.symlink(parent, ancestorLink);
    await fs.link(sensitive, hardLink);
    if (process.platform !== "win32") await execFile("mkfifo", [fifo]);
    await fs.writeFile(publicLog, contents, { mode: 0o644 });
    await fs.mkdir(writableDirectory);
    await fs.chmod(writableDirectory, 0o777);
    if (process.platform === "win32") {
      await execFile("icacls.exe", [publicLog, "/grant", "*S-1-1-0:R"]);
      await execFile("icacls.exe", [writableDirectory, "/grant", "*S-1-1-0:M"]);
    }
    for (const filePath of [leafLink, path.join(ancestorLink, path.basename(sensitive)), hardLink, state,
      ...(process.platform !== "win32" ? [fifo] : []), publicLog, path.join(writableDirectory, "audit.log")]) {
      const config = testConfig(root, { audit: { path: filePath } });
      expect(resolveAuditLogPath(config)).toBeUndefined();
      expect(registeredToolNamesForConfig(config)).not.toContain("audit_log_tail");
      await expect(openRegularFile(filePath, { singleLink: true, privateOwner: true })).rejects.toThrow();
      await expect(readAuditLogTail(config, 1)).rejects.toThrow(/unavailable/);
      await writeAudit(config, record);
    }
    expect(await fs.readFile(sensitive, "utf8")).toBe(contents);
  });

  it("reads the current safe path on each call and omits malformed contents", async () => {
    const { root, auditPath, parent } = await makeFixture();
    const config = testConfig(root, { audit: { path: auditPath } });
    const server = new McpServer({ name: "audit-test", version: "1.0.0" });
    registerSecureTools(server, config);
    expect(catalogNames(server)).toContain("audit_log_tail");
    await writeAudit(config, record);
    await fs.appendFile(auditPath, "secret non-audit data\n");
    const result = await readAuditLogTail(config, 2);
    expect(result.records).toEqual([record, { parseError: true }]);
    await fs.rename(auditPath, path.join(parent, "other.log"));
    await fs.symlink(path.join(parent, "other.log"), auditPath);
    await expect(auditLogTailTool(config, {})).rejects.toThrow(/unavailable/);
  });
});
