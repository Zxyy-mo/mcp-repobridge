import fs from "node:fs/promises";
import path from "node:path";
import { PolicyError } from "./errors.js";

export const SECRET_PATH_POLICY_VERSION = 2;

const SECRET_FILE_NAMES = new Set(["id_rsa", "id_ed25519", ".npmrc", "credentials", "config"]);
const SECRET_DIRECTORY_NAMES = new Set([".secure-mcp", ".ssh", ".aws", ".gcloud", ".azure", ".config"]);
const ENV_NAME = /^\.env(?:\.|$)/i;

type EntryType = "file" | "directory";

export async function resolveWorkspacePath(
  workspaceRoot: string,
  requestedPath: string,
  options: { denySecretsRead?: boolean; followSymlinks?: boolean; entryType?: EntryType } = {}
): Promise<string> {
  const rootReal = await fs.realpath(workspaceRoot);
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(rootReal, requestedPath);

  if (!isSubpath(rootReal, candidate)) {
    throw new PolicyError(`Path escapes workspace: ${requestedPath}`);
  }

  // Check ancestor names before resolving aliases, then check the final name as
  // well as the resolved target using its known type.
  if (options.denySecretsRead) assertNotSecretLike(rootReal, candidate, options.entryType ?? "directory");

  try {
    if (options.followSymlinks === false) {
      let current = rootReal;
      for (const component of path.relative(rootReal, candidate).split(path.sep).filter(Boolean)) {
        current = path.join(current, component);
        if ((await fs.lstat(current)).isSymbolicLink()) {
          throw new PolicyError(`Symlink path is blocked: ${requestedPath}`);
        }
      }
    }
    const realCandidate = await fs.realpath(candidate);
    if (!isSubpath(rootReal, realCandidate) || (options.followSymlinks === false && realCandidate !== candidate)) {
      throw new PolicyError(`Symlink escapes workspace: ${requestedPath}`);
    }
    if (options.denySecretsRead) {
      const type = options.entryType ?? ((await fs.lstat(realCandidate)).isDirectory() ? "directory" : "file");
      assertNotSecretLike(rootReal, candidate, type);
      assertNotSecretLike(rootReal, realCandidate, type);
    }
    return realCandidate;
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      if (options.denySecretsRead) assertNotSecretLike(rootReal, candidate, options.entryType);
      return candidate;
    }
    throw error;
  }
}

export function assertNotSecretLike(workspaceRoot: string, absolutePath: string, type: EntryType = "file"): void {
  if (!isSubpath(workspaceRoot, absolutePath)) {
    throw new PolicyError(`Path escapes workspace: ${absolutePath}`);
  }
  const relative = path.relative(workspaceRoot, absolutePath);
  const reason = secretPathReason(relative, type);
  if (reason) throw new PolicyError(`Secret-like ${reason} is blocked: ${relative}`);
}

export function isSecretLikeRelativePath(relativePath: string, type: EntryType = "file"): boolean {
  return secretPathReason(relativePath, type) !== undefined;
}

function secretPathReason(relativePath: string, type: EntryType): "path" | "file" | undefined {
  const parts = relativePath.toLowerCase().split(/[\\/]/).filter(Boolean);
  const basename = parts.at(-1) ?? "";
  if (parts.some((part) => SECRET_DIRECTORY_NAMES.has(part))) return "path";
  const directories = type === "directory" ? parts : parts.slice(0, -1);
  if (directories.some((part) => ENV_NAME.test(part))) return "path";
  if (type === "file" && (ENV_NAME.test(basename) || SECRET_FILE_NAMES.has(basename))) return "file";
  return undefined;
}

function isSubpath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
