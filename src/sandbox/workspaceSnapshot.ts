import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import type { WorkspaceEditService } from "../workspaceEdit/service.js";
import type { RuntimeConfig } from "../config/config.js";
import { isDirectEditProtected, isSecretLikeRelativePath } from "../policy/pathPolicy.js";
import { openRegularFile } from "../utils/safeFile.js";

const SNAPSHOT_BASE_NAME = "mcp-repobridge-sandboxes";
const COPY_BUFFER_BYTES = 64 * 1024;

export type WorkspaceSnapshotSummary = {
  filesCopied: number;
  directoriesCopied: number;
  symlinksCopied: number;
  bytesCopied: number;
  sensitiveEntriesSkipped: number;
  specialEntriesSkipped: number;
};

export type PreparedWorkspaceSnapshot = {
  root: string;
  workspacePath: string;
  summary: WorkspaceSnapshotSummary;
};

export async function prepareWorkspaceSnapshot(config: RuntimeConfig): Promise<PreparedWorkspaceSnapshot> {
  const workspaceRoot = await fs.realpath(config.workspace.root);
  const snapshotBase = await ensureSnapshotBase();
  if (isSubpath(workspaceRoot, snapshotBase)) {
    throw new Error("Sandbox snapshot base must be outside the configured workspace");
  }

  const snapshotRoot = await fs.mkdtemp(path.join(snapshotBase, "snapshot-"));
  const workspacePath = path.join(snapshotRoot, "workspace");
  const summary: WorkspaceSnapshotSummary = {
    filesCopied: 0,
    directoriesCopied: 1,
    symlinksCopied: 0,
    bytesCopied: 0,
    sensitiveEntriesSkipped: 0,
    specialEntriesSkipped: 0
  };

  try {
    // The managed parent remains 0700 on the host. The mounted copy itself is
    // writable by the configured non-root container user even when its UID does
    // not match the host runtime UID (for example on Docker Desktop).
    await makeWritableDirectory(workspacePath);
    await copyDirectory(config, workspaceRoot, workspacePath, "", workspaceRoot, summary, {
      entries: config.sandbox.maxSnapshotFiles,
      bytes: config.sandbox.maxSnapshotBytes
    });
    return { root: snapshotRoot, workspacePath, summary };
  } catch (error) {
    await fs.rm(snapshotRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function prepareDirectEditSnapshot(
  config: RuntimeConfig, edits: WorkspaceEditService, paths: string[] = []
) {
  const snapshotBase = await ensureSnapshotBase();
  if (isSubpath(edits.root, snapshotBase)) throw new Error("Sandbox snapshot base must stay outside the workspace");
  const root = await fs.mkdtemp(path.join(snapshotBase, "snapshot-"));
  const workspacePath = path.join(root, "workspace");
  try {
    await makeWritableDirectory(workspacePath);
    const { baseline } = await edits.call<{ baseline: Record<string, string> }>({
      action: "snapshot", snapshot: workspacePath, paths,
      maxEntries: config.sandbox.maxSnapshotFiles, maxBytes: config.sandbox.maxSnapshotBytes
    });
    return { workspacePath, baseline };
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

export async function removeWorkspaceSnapshot(snapshotWorkspacePath: string): Promise<void> {
  const snapshotBase = await ensureSnapshotBase();
  let realWorkspacePath: string;
  try {
    realWorkspacePath = await fs.realpath(snapshotWorkspacePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const snapshotRoot = path.dirname(realWorkspacePath);
  if (
    path.basename(realWorkspacePath) !== "workspace" ||
    path.dirname(snapshotRoot) !== snapshotBase ||
    !SNAPSHOT_NAME_PATTERN.test(path.basename(snapshotRoot))
  ) {
    throw new Error("Refusing to remove an unmanaged sandbox snapshot path");
  }
  await fs.rm(snapshotRoot, { recursive: true, force: true });
}

export async function isManagedWorkspaceSnapshot(snapshotWorkspacePath: string): Promise<boolean> {
  try {
    const snapshotBase = await ensureSnapshotBase();
    const realWorkspacePath = await fs.realpath(snapshotWorkspacePath);
    const snapshotRoot = path.dirname(realWorkspacePath);
    return path.basename(realWorkspacePath) === "workspace" && path.dirname(snapshotRoot) === snapshotBase &&
      SNAPSHOT_NAME_PATTERN.test(path.basename(snapshotRoot));
  } catch {
    return false;
  }
}

// fs.mkdtemp appends six random characters to the prefix.
const SNAPSHOT_NAME_PATTERN = /^snapshot-[A-Za-z0-9]{6}$/;

/**
 * The host path of the snapshot a sandbox mounted, given the bind source the
 * daemon reports for it. The daemon reports that source in its own mount
 * namespace, which is not always a host path (Rancher Desktop reports
 * C:\Users\x as /mnt/c/Users/x), so a source that is not one is recognised by
 * the snapshot's unique directory name inside the managed base.
 */
export async function resolveWorkspaceSnapshotPath(reportedSource: string): Promise<string | undefined> {
  if (await isManagedWorkspaceSnapshot(reportedSource)) return reportedSource;

  const segments = reportedSource.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  const snapshotName = segments.at(-2);
  if (
    segments.at(-1) !== "workspace" ||
    snapshotName === undefined ||
    !SNAPSHOT_NAME_PATTERN.test(snapshotName) ||
    segments.at(-3) !== SNAPSHOT_BASE_NAME
  ) {
    return undefined;
  }
  const candidate = path.join(await ensureSnapshotBase(), snapshotName, "workspace");
  return (await isManagedWorkspaceSnapshot(candidate)) ? candidate : undefined;
}

async function ensureSnapshotBase(): Promise<string> {
  const candidate = path.join(await fs.realpath(os.tmpdir()), SNAPSHOT_BASE_NAME);
  try {
    await fs.mkdir(candidate, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await fs.lstat(candidate);
  if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) {
    throw new Error("The sandbox snapshot base must be a directory owned by the bridge user");
  }
  await fs.chmod(candidate, 0o700);
  return candidate;
}

async function copyDirectory(
  config: RuntimeConfig,
  sourceDirectory: string,
  destinationDirectory: string,
  relativeDirectory: string,
  workspaceRoot: string,
  summary: WorkspaceSnapshotSummary,
  budget: { entries: number; bytes: number }
): Promise<void> {
  const realDirectory = await fs.realpath(sourceDirectory);
  if (realDirectory !== sourceDirectory || !isSubpath(workspaceRoot, realDirectory)) {
    throw new Error(`Workspace directory changed while creating snapshot: ${relativeDirectory || "."}`);
  }

  const entries = await fs.opendir(realDirectory);
  for await (const entry of entries) {
    if (budget.entries === 0) {
      throw new Error(`Sandbox snapshot exceeds sandbox.maxSnapshotFiles (${config.sandbox.maxSnapshotFiles} entries)`);
    }
    budget.entries -= 1;
    const relativePath = path.join(relativeDirectory, entry.name);
    const sourcePath = path.join(realDirectory, entry.name);
    const destinationPath = path.join(destinationDirectory, entry.name);
    let stat;
    try {
      stat = await fs.lstat(sourcePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (config.safetyMode === "workspace-direct-edit" && (isDirectEditProtected(relativePath) || stat.isSymbolicLink())) {
      summary.specialEntriesSkipped += 1;
      continue;
    }
    if (config.policy.denySecretsRead && isSecretLikeRelativePath(relativePath, stat.isDirectory() ? "directory" : "file")) {
      summary.sensitiveEntriesSkipped += 1;
      continue;
    }

    if (stat.isDirectory()) {
      await makeWritableDirectory(destinationPath);
      summary.directoriesCopied += 1;
      await copyDirectory(config, sourcePath, destinationPath, relativePath, workspaceRoot, summary, budget);
      continue;
    }
    if (stat.isFile()) {
      const bytesCopied = await copyRegularFile(workspaceRoot, sourcePath, destinationPath, budget.bytes, config.sandbox.maxSnapshotBytes);
      summary.filesCopied += 1;
      summary.bytesCopied += bytesCopied;
      budget.bytes -= bytesCopied;
      continue;
    }
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(sourcePath);
      const bytes = Buffer.byteLength(target);
      if (bytes > budget.bytes) throw snapshotByteLimitError(config.sandbox.maxSnapshotBytes);
      await fs.symlink(target, destinationPath);
      summary.symlinksCopied += 1;
      budget.bytes -= bytes;
      continue;
    }
    summary.specialEntriesSkipped += 1;
  }
}

// mkdir passes the mode through the process umask (0777 becomes 0755 under the
// usual 022), and the sandbox user need not be the user running the bridge.
// Make the directory writable explicitly, as the copied files already are.
async function makeWritableDirectory(directoryPath: string): Promise<void> {
  await fs.mkdir(directoryPath, { mode: 0o777 });
  await fs.chmod(directoryPath, 0o777);
}

async function copyRegularFile(
  workspaceRoot: string,
  sourcePath: string,
  destinationPath: string,
  remaining: number,
  maxBytes: number
): Promise<number> {
  const source = process.platform === "linux" || process.platform === "darwin"
    ? await openRegularFile(sourcePath, { root: workspaceRoot })
    : await fs.open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let destination: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const stat = await source.stat();
    if (!stat.isFile()) throw new Error(`Snapshot source changed while copying: ${sourcePath}`);
    if (stat.size > remaining) throw snapshotByteLimitError(maxBytes);
    const mode = (stat.mode & 0o111) | 0o666;
    destination = await fs.open(
      destinationPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      mode
    );
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
    let position = 0;
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, remaining - position + 1), position);
      if (bytesRead === 0) break;
      if (bytesRead > remaining - position) throw snapshotByteLimitError(maxBytes);
      let written = 0;
      while (written < bytesRead) {
        const result = await destination.write(buffer, written, bytesRead - written, position + written);
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await destination.chmod(mode);
    await destination.utimes(stat.atime, stat.mtime);
    return position;
  } finally {
    await destination?.close().catch(() => undefined);
    await source.close().catch(() => undefined);
  }
}

function snapshotByteLimitError(maxBytes: number): Error {
  return new Error(`Sandbox snapshot exceeds sandbox.maxSnapshotBytes (${maxBytes} bytes)`);
}

function isSubpath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
