import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PolicyError } from "../policy/errors.js";
import { ensureSafeDirectory, isSafeRegularFilePath, openRegularFile, readBoundedFile } from "../utils/safeFile.js";

export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function ensurePrivateHandoffDirectory(workspace: string, directory: string): Promise<void> {
  if (!path.isAbsolute(directory) || isInside(workspace, directory)) {
    throw new PolicyError("Codex handoff state must be an absolute path outside the workspace");
  }
  if (!process.env.VITEST) {
    const temporaryRoots = await Promise.all([os.tmpdir(), "/tmp"].map(async (root) =>
      fs.realpath(root).catch(() => path.resolve(root))));
    if (temporaryRoots.some((root) => isInside(root, directory))) {
      throw new PolicyError("Codex handoff state cannot be under a worker-writable temporary directory");
    }
  }
  await ensureSafeDirectory(directory, { privateOwner: true });
  if (process.platform === "win32") return; // Verified against the token SID and NTFS DACL.
  const uid = process.getuid?.();
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new PolicyError("Codex handoff state directory must be private and owned by the service user");
  }

}

export async function readPrivateStateFile(filePath: string, maxBytes: number): Promise<string> {
  const handle = await openRegularFile(filePath, { privateOwner: true, singleLink: true });
  try {
    const stat = await handle.stat();
    if (stat.size > maxBytes) throw new PolicyError("Codex handoff state file is too large");
    const content = await readBoundedFile(handle, stat.size + 1);
    if (content.length !== stat.size) throw new PolicyError("Codex handoff state file changed during read");
    return content.toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function writePrivateStateFile(filePath: string, content: string): Promise<void> {
  const fileOptions = { privateOwner: true, singleLink: true };
  if (!isSafeRegularFilePath(filePath, fileOptions)) {
    throw new PolicyError("Codex handoff state destination is not a regular file");
  }
  const temporary = path.join(path.dirname(filePath), `.${randomUUID()}.tmp`);
  const handle = await openRegularFile(temporary, {
    ...fileOptions,
    flags: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    mode: 0o600
  });
  try {
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    if (!isSafeRegularFilePath(filePath, fileOptions)) {
      throw new PolicyError("Codex handoff state destination is not a regular file");
    }
    await renameWithWindowsRetry(temporary, filePath);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

const TRANSIENT_WINDOWS_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export async function renameWithWindowsRetry(source: string, destination: string, maxAttempts = 6): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform !== "win32" || !code || !TRANSIENT_WINDOWS_RENAME_CODES.has(code) || attempt >= maxAttempts) {
        throw error;
      }
      await delay(20 * attempt);
    }
  }
}
