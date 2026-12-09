import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describePermission, isWorkspaceFileEdit, mergeToolCall } from "../src/codexHandoff/permissionDetails.js";
import { rememberToolCall } from "../src/codexHandoff/acp.js";
import type { ToolCallInfo } from "../src/codexHandoff/permissionDetails.js";

async function workspace() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "repobridge-permission-")));
  await fs.mkdir(path.join(root, "src"));
  await fs.writeFile(path.join(root, "src", "a.txt"), "hello");
  return root;
}

// agy reports Windows paths as `/C:/...`.
const slashPath = (file: string) => process.platform === "win32" ? `/${file.split(path.sep).join("/")}` : file;

describe("ACP permission details", () => {
  it("keeps earlier fields and refreshes the LRU entry across partial ACP notifications", () => {
    const calls = new Map<string, ToolCallInfo>();
    const original = { toolCallId: "edit", kind: "edit", locations: [{ path: "a" }], rawInput: { Path: "a" } };
    rememberToolCall(calls, original);
    for (let i = 0; i < 199; i++) rememberToolCall(calls, { toolCallId: String(i) });
    const content = [{ type: "diff", path: "a", oldText: "before", newText: "after" }];
    rememberToolCall(calls, { toolCallId: "edit", content });
    rememberToolCall(calls, { toolCallId: "edit", title: "Edit a" });
    rememberToolCall(calls, { toolCallId: "new" });
    expect(calls.get("edit")).toEqual({ ...original, content, title: "Edit a" });
    expect(calls.size).toBe(200);
    expect(calls.has("0")).toBe(false);
  });
  it("shows the command of an execute request", () => {
    const { details, targets } = describePermission({
      toolCallId: "t1", kind: "execute", name: "run_command", title: "git status --short",
      rawInput: { CommandLine: "git status --short", WaitMsBeforeAsync: 5000, toolSummary: "Git status check" }
    }, os.tmpdir());
    expect(targets).toEqual([]);
    expect(details).toMatchObject({ kind: "execute", tool: "run_command", locations: [], diffs: [] });
    expect(details.fields).toEqual([
      { key: "CommandLine", value: "git status --short" },
      { key: "WaitMsBeforeAsync", value: "5000" },
      { key: "toolSummary", value: "Git status check" }
    ]);
  });

  it("turns an edit into workspace-relative locations and a diff, and clips long input", async () => {
    const root = await workspace();
    const file = path.join(root, "src", "a.txt");
    const { details, targets } = describePermission(mergeToolCall(
      { toolCallId: "t2", kind: "edit", title: "File a.txt", locations: [{ path: slashPath(file) }] },
      { toolCallId: "t2", title: null, rawInput: { Path: file, Target: "hello", Replacement: "hello-probe", Note: "x".repeat(5000) } }
    ), root);
    expect(targets).toEqual([file]);
    expect(details.locations).toEqual([{ path: "src/a.txt", outside: false }]);
    expect(details.diffs).toEqual([{ path: "src/a.txt", oldText: "hello", newText: "hello-probe" }]);
    expect(details.fields.map(field => field.key)).toEqual(["Note"]);
    expect(details.fields[0].value).toHaveLength(4001);
    const outside = describePermission({ toolCallId: "t3", kind: "edit", locations: [{ path: path.join(path.dirname(root), "other.txt") }] }, root);
    expect(outside.details.locations[0]).toMatchObject({ outside: true });
  });

  it("auto-allows only ordinary edits that stay inside the workspace", async () => {
    const root = await workspace();
    await fs.mkdir(path.join(root, ".git"));
    const allowed = (kind: string | undefined, ...files: string[]) => isWorkspaceFileEdit(root, kind, files.map(file => path.join(root, file)));
    expect(await allowed("edit", "src/a.txt")).toBe(true);
    expect(await allowed("edit", "src/new.txt", "notes/new-dir-file.txt")).toBe(true);
    expect(await allowed("execute", "src/a.txt")).toBe(false);
    expect(await allowed("delete", "src/a.txt")).toBe(false);
    expect(await allowed("edit")).toBe(false);
    expect(await allowed("edit", ".git/config")).toBe(false);
    expect(await allowed("edit", ".env")).toBe(false);
    for (const file of [".dev.vars", "src/.DEV.VARS.preview", ".Wrangler/state/token"]) {
      expect(await allowed("edit", file)).toBe(false);
    }
    await fs.mkdir(path.join(root, ".wrangler"));
    await fs.symlink(path.join(root, ".wrangler"), path.join(root, "cache"), "junction");
    expect(await allowed("edit", "cache/new.json")).toBe(false);
    await fs.writeFile(path.join(root, ".git", "config"), "[core]\n");
    const gitLink = await fs.symlink(path.join(root, ".git", "config"), path.join(root, "src", "git-link.txt")).then(() => true, () => false);
    if (gitLink) expect(await allowed("edit", "src/git-link.txt")).toBe(false);
    expect(await allowed("edit", "src/a.txt", "../outside.txt")).toBe(false);
    const outsideDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "repobridge-outside-")));
    const linked = await fs.symlink(outsideDir, path.join(root, "linked"), "junction").then(() => true, () => false);
    if (linked) expect(await allowed("edit", "linked/escape.txt")).toBe(false);
  });
});
