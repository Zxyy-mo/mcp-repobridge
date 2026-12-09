import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareWorkspaceSnapshot,
  removeWorkspaceSnapshot,
  resolveWorkspaceSnapshotPath
} from "../src/sandbox/workspaceSnapshot.js";
import { testConfig } from "./helpers.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("workspace snapshot", () => {
  it("copies safe files, filters secret-like paths, and remains disposable", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-snapshot-source-")));
    roots.push(root);
    await fs.mkdir(path.join(root, "src"));
    await fs.mkdir(path.join(root, "src", "config"));
    await fs.writeFile(path.join(root, "src", "config", "index.ts"), "export const defaults = {};\n");
    await fs.writeFile(path.join(root, "src", "index.ts"), "export const value = 1;\n", { mode: 0o444 });
    await fs.writeFile(path.join(root, ".ENV.local"), "SECRET=value\n");
    await fs.writeFile(path.join(root, ".dev.vars"), "SECRET=value\n");
    await fs.writeFile(path.join(root, "src", ".Dev.Vars.preview"), "SECRET=value\n");
    await fs.mkdir(path.join(root, ".Wrangler"));
    await fs.writeFile(path.join(root, ".Wrangler", "state"), "private");
    await fs.writeFile(path.join(root, "src", "Credentials"), "secret\n");
    await fs.mkdir(path.join(root, ".secure-mcp"));
    await fs.writeFile(path.join(root, ".secure-mcp", "token"), "token\n");
    await fs.symlink("src/index.ts", path.join(root, "index-link.ts"));

    const snapshot = await prepareWorkspaceSnapshot(testConfig(root));
    roots.push(snapshot.root);

    await expect(fs.readFile(path.join(snapshot.workspacePath, "src", "index.ts"), "utf8"))
      .resolves.toBe("export const value = 1;\n");
    await expect(fs.lstat(path.join(snapshot.workspacePath, "index-link.ts")))
      .resolves.toMatchObject({});
    await expect(fs.readFile(path.join(snapshot.workspacePath, "src", "config", "index.ts"), "utf8"))
      .resolves.toBe("export const defaults = {};\n");
    await expect(fs.stat(path.join(snapshot.workspacePath, ".ENV.local"))).rejects.toThrow();
    await expect(fs.stat(path.join(snapshot.workspacePath, "src", "Credentials"))).rejects.toThrow();
    await expect(fs.stat(path.join(snapshot.workspacePath, ".secure-mcp"))).rejects.toThrow();

    await fs.writeFile(path.join(snapshot.workspacePath, "src", "index.ts"), "changed in snapshot\n");
    await expect(fs.readFile(path.join(root, "src", "index.ts"), "utf8"))
      .resolves.toBe("export const value = 1;\n");
    for (const file of [".dev.vars", "src/.Dev.Vars.preview", ".Wrangler"]) {
      await expect(fs.stat(path.join(snapshot.workspacePath, file))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(snapshot.summary.sensitiveEntriesSkipped).toBe(6);

    await removeWorkspaceSnapshot(snapshot.workspacePath);
    await expect(fs.stat(snapshot.root)).rejects.toThrow();
  });

  it("caps the entries visited and the actual bytes copied, including nested files", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-snapshot-budget-")));
    roots.push(root);
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "src", "one.txt"), "1234");
    await fs.writeFile(path.join(root, "src", "two.txt"), "5678");

    await expect(prepareWorkspaceSnapshot(testConfig(root, { sandbox: { maxSnapshotFiles: 2 } })))
      .rejects.toThrow(/sandbox\.maxSnapshotFiles \(2 entries\)/);
    await expect(prepareWorkspaceSnapshot(testConfig(root, { sandbox: { maxSnapshotBytes: 7 } })))
      .rejects.toThrow(/sandbox\.maxSnapshotBytes \(7 bytes\)/);
    const snapshot = await prepareWorkspaceSnapshot(testConfig(root, { sandbox: { maxSnapshotFiles: 3, maxSnapshotBytes: 8 } }));
    roots.push(snapshot.root);
    expect(snapshot.summary).toMatchObject({ filesCopied: 2, bytesCopied: 8 });
  });

  // Windows does not report POSIX permission bits.
  it.skipIf(process.platform === "win32")(
    "keeps snapshot directories writable for the sandbox user regardless of the umask",
    async () => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-snapshot-umask-")));
      roots.push(root);
      await fs.mkdir(path.join(root, "src"));
      await fs.writeFile(path.join(root, "src", "index.ts"), "export const value = 1;\n");

      const previousUmask = process.umask(0o022);
      let snapshot: Awaited<ReturnType<typeof prepareWorkspaceSnapshot>>;
      try {
        snapshot = await prepareWorkspaceSnapshot(testConfig(root));
      } finally {
        process.umask(previousUmask);
      }
      roots.push(snapshot.root);

      // The sandbox runs as another UID, so the copy itself must stay world-writable,
      // while the managed parent stays closed to every other host user.
      expect((await fs.stat(snapshot.workspacePath)).mode & 0o777).toBe(0o777);
      expect((await fs.stat(path.join(snapshot.workspacePath, "src"))).mode & 0o777).toBe(0o777);
      expect((await fs.stat(path.dirname(snapshot.root))).mode & 0o777).toBe(0o700);
    }
  );

  it("maps a bind source reported in the daemon's mount namespace back onto the host", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-snapshot-source-")));
    roots.push(root);
    await fs.writeFile(path.join(root, "index.ts"), "export const value = 1;\n");
    const snapshot = await prepareWorkspaceSnapshot(testConfig(root));
    roots.push(snapshot.root);

    await expect(resolveWorkspaceSnapshotPath(snapshot.workspacePath)).resolves.toBe(snapshot.workspacePath);

    // Rancher Desktop style: C:\Users\x is reported as /mnt/c/Users/x.
    const daemonView = snapshot.workspacePath
      .replace(/\\/g, "/")
      .replace(/^([A-Za-z]):/, (_match, drive: string) => `/mnt/${drive.toLowerCase()}`);
    await expect(resolveWorkspaceSnapshotPath(daemonView)).resolves.toBe(snapshot.workspacePath);

    // Unknown snapshots and paths outside the managed base stay untouched.
    await expect(resolveWorkspaceSnapshotPath(daemonView.replace(/snapshot-./, "snapshot-z"))).resolves.toBeUndefined();
    await expect(resolveWorkspaceSnapshotPath(path.join(root, "workspace"))).resolves.toBeUndefined();
  });

  it("refuses to remove paths outside the managed snapshot base", async () => {
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mcp-snapshot-outside-")));
    roots.push(outside);
    await expect(removeWorkspaceSnapshot(outside)).rejects.toThrow(/unmanaged/);
  });
});
