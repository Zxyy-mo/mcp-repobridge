import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ensurePrivateHandoffDirectory, isInside } from "../codexHandoff/privateState.js";
import { spawnLimited } from "./childProcess.js";
import { isMissingFile, openRegularFile, readBoundedFile } from "./safeFile.js";
import { projectServiceStatePath } from "./serviceState.js";

export async function sha256File(
  filePath: string,
  maxBytes = Number.MAX_SAFE_INTEGER
): Promise<{ sha256: string; size: number; mtimeMs: number }> {
  const handle = await openRegularFile(filePath, { singleLink: true });
  try {
    const stat = await handle.stat();
    if (stat.size > maxBytes) throw new Error(`File exceeds the ${maxBytes} byte hash limit: ${filePath}`);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < stat.size) {
      const requested = Math.min(buffer.length, stat.size - position);
      const { bytesRead } = await handle.read(buffer, 0, requested, position);
      if (bytesRead === 0) throw new Error("File changed during hashing");
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const finalStat = await handle.stat();
    if (finalStat.size !== stat.size || finalStat.mtimeMs !== stat.mtimeMs || finalStat.ctimeMs !== stat.ctimeMs) {
      throw new Error("File changed during hashing");
    }
    return { sha256: hash.digest("hex"), size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

export type GitWorkspaceState = {
  head?: string;
  changes: string[];
  diffStat?: string;
};

export async function captureGitWorkspaceState(root: string): Promise<GitWorkspaceState | undefined> {
  let gitSnapshot: string | undefined;
  try {
    const workspaceRoot = await fs.realpath(root);
    const { gitDir, commonDir } = await resolveGitDirectories(workspaceRoot);
    const head = await readGitHead(gitDir, commonDir);
    const stateDir = projectServiceStatePath(workspaceRoot, "git-metadata");
    await ensurePrivateHandoffDirectory(workspaceRoot, stateDir);
    gitSnapshot = await fs.mkdtemp(path.join(stateDir, "snapshot-"));
    const snapshot = gitSnapshot;

    // Git must see only service-generated config. Using the project's Git directory
    // with a denylist of settings would still honor arbitrary repository-defined drivers.
    await fs.mkdir(path.join(snapshot, "refs"));
    await fs.mkdir(path.join(snapshot, "info"));
    await fs.writeFile(path.join(snapshot, "HEAD"), `${head ?? "ref: refs/heads/unborn"}\n`, { mode: 0o600 });
    if (head?.length === 64) {
      await fs.writeFile(path.join(snapshot, "config"),
        "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n", { mode: 0o600 });
    }
    await linkMetadata(commonDir, "objects", snapshot, "directory");
    await linkMetadata(commonDir, "info/exclude", snapshot, "file");
    await linkMetadata(gitDir, "index", snapshot, "file");
    const splitIndexes = (await fs.readdir(gitDir)).filter((name) => /^sharedindex\.[a-f0-9]{40,64}$/.test(name));
    await Promise.all(splitIndexes.map((name) => linkMetadata(gitDir, name, snapshot, "file")));

    const gitPath = (await Promise.all((process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)
      .map((directory) => fs.realpath(directory).catch(() => undefined))))
      .filter((directory) => directory !== undefined && !isInside(workspaceRoot, directory))
      .join(path.delimiter);
    if (!gitPath) return head ? { head, changes: [] } : undefined;
    const diffOptions = ["--stat", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"];
    const [status, unstagedStat, stagedStat] = await Promise.all([
      runGit(workspaceRoot, snapshot, gitPath, [
        "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all"
      ]),
      runGit(workspaceRoot, snapshot, gitPath, ["diff", ...diffOptions, "--", "."]),
      runGit(workspaceRoot, snapshot, gitPath, ["diff", "--cached", ...diffOptions, "--", "."])
    ]);
    if (!head && !status.ok) return undefined;
    const diffStat = [unstagedStat, stagedStat]
      .filter((result) => result.ok)
      .map((result) => result.stdout.trim()).filter(Boolean).join("\n");
    return {
      head,
      changes: status.ok ? parseStatusPaths(status.stdout) : [],
      diffStat: diffStat || undefined
    };
  } catch {
    return undefined;
  } finally {
    if (gitSnapshot) await fs.rm(gitSnapshot, { recursive: true, force: true }).catch(() => undefined);
  }
}

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function resolveGitDirectories(workspaceRoot: string): Promise<{ gitDir: string; commonDir: string }> {
  const marker = path.join(workspaceRoot, ".git");
  const stat = await fs.lstat(marker);
  if (stat.isDirectory()) return { gitDir: marker, commonDir: marker };
  const gitPointer = /^gitdir: ([^\r\n]+)$/.exec((await readGitText(marker)).trim());
  if (!gitPointer) throw new Error("Invalid Git directory pointer");
  const gitDir = path.resolve(workspaceRoot, gitPointer[1]);
  const backlink = (await readGitText(path.join(gitDir, "gitdir"))).trim();
  const commonDir = path.resolve(gitDir, (await readGitText(path.join(gitDir, "commondir"))).trim());
  if (path.dirname(gitDir) !== path.join(commonDir, "worktrees") ||
      path.resolve(gitDir, backlink) !== marker) {
    throw new Error("Git worktree directory does not belong to this workspace");
  }
  return { gitDir, commonDir };
}

async function readGitHead(gitDir: string, commonDir: string): Promise<string | undefined> {
  const head = (await readGitText(path.join(gitDir, "HEAD"))).trim();
  if (OBJECT_ID.test(head)) return head;
  const ref = /^ref: (refs\/[A-Za-z0-9._/-]+)$/.exec(head)?.[1];
  if (!ref || ref.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Invalid Git HEAD");
  }
  const loose = (await readGitText(path.join(commonDir, ref)).catch(missingMetadataAsEmpty)).trim();
  if (OBJECT_ID.test(loose)) return loose;
  const packed = await readGitText(path.join(commonDir, "packed-refs"), 8 * 1024 * 1024)
    .catch(missingMetadataAsEmpty);
  for (const line of packed.split("\n")) {
    const [objectId, reference] = line.split(" ");
    if (reference === ref && OBJECT_ID.test(objectId)) return objectId;
  }
  return undefined;
}

async function readGitText(filePath: string, maxBytes = 4096): Promise<string> {
  const handle = await openRegularFile(filePath);
  try {
    const { size } = await handle.stat();
    if (size > maxBytes) throw new Error("Git metadata exceeds the read limit");
    return (await readBoundedFile(handle, size)).toString("utf8");
  } finally {
    await handle.close();
  }
}

function missingMetadataAsEmpty(error: unknown): string {
  if (isMissingFile(error)) return "";
  throw error;
}

async function linkMetadata(source: string, name: string, snapshot: string, kind: "file" | "directory"): Promise<void> {
  const original = path.join(source, name);
  const stat = await fs.lstat(original).catch((error) => {
    if (isMissingFile(error)) return undefined;
    throw error;
  });
  if (!stat && kind === "file") return;
  if (!(kind === "file" ? stat?.isFile() : stat?.isDirectory()) || await fs.realpath(original) !== original) {
    throw new Error("Unsafe Git metadata path");
  }
  if (process.platform === "win32" && kind === "file") {
    const handle = await openRegularFile(original, { singleLink: true });
    try {
      const { size } = await handle.stat();
      if (size > 64 * 1024 * 1024) throw new Error("Git index exceeds snapshot budget");
      await fs.writeFile(path.join(snapshot, name), await readBoundedFile(handle, size), { flag: "wx" });
    } finally { await handle.close(); }
  } else {
    await fs.symlink(original, path.join(snapshot, name), kind === "file" ? "file" : process.platform === "win32" ? "junction" : "dir");
  }
}

function parseStatusPaths(value: string): string[] {
  const records = value.split("\0").filter(Boolean);
  const paths = new Set<string>();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    paths.add(record.slice(3).replace(/\\/g, "/"));
    if (/[RC]/.test(status) && records[index + 1]) index += 1;
  }
  return [...paths].sort();
}

async function runGit(root: string, snapshot: string, gitPath: string, args: string[]) {
  try {
    const result = await spawnLimited("git", [
      "--no-pager", "-C", root, `--git-dir=${snapshot}`, `--work-tree=${root}`,
      "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null",
      "-c", "credential.helper=", ...args
    ], {
      timeoutMs: 10000,
      maxOutputBytes: 200000,
      env: {
        PATH: gitPath,
        LANG: "C",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0"
      }
    });
    return { ok: result.code === 0, stdout: result.stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}
