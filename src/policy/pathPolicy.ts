import fs from "node:fs/promises";
import path from "node:path";
import { PolicyError } from "./errors.js";

export const SECRET_PATH_POLICY_VERSION = 3;

export const SECRET_FILE_NAMES = new Set(["id_rsa", "id_ed25519", ".npmrc", "credentials", "config"]);
export const SECRET_DIRECTORY_NAMES = new Set([".secure-mcp", ".ssh", ".aws", ".gcloud", ".azure", ".config", ".wrangler"]);
export const SECRET_ENV_FILE_NAMES = [".env", ".dev.vars"];
export function isDirectEditProtected(relative: string): boolean {
  return relative.split(/[\\/]/).some((part) => {
    const name = part.toLowerCase();
    return name === ".git" || name.startsWith(".repobridge-edit-");
  });
}

function isEnvFileName(name: string): boolean {
  return SECRET_ENV_FILE_NAMES.some((base) => name === base || name.startsWith(base + "."));
}

type EntryType = "file" | "directory";

export async function resolveWorkspacePath(
  workspaceRoot: string,
  requestedPath: string,
  options: { directEdit?: boolean; denySecretsRead?: boolean; followSymlinks?: boolean; entryType?: EntryType } = {}
): Promise<string> {
  const rootReal = await fs.realpath(workspaceRoot);
  const candidate = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(rootReal, requestedPath);

  if (!isSubpath(rootReal, candidate)) {
    throw new PolicyError(`Path escapes workspace: ${requestedPath}`);
  }

  if (options.directEdit && isDirectEditProtected(path.relative(rootReal, candidate))) {
    throw new PolicyError("Protected workspace path");
  }
  // Check ancestor names before resolving aliases, then check the final name as
  // well as the resolved target using its known type.
  if (options.denySecretsRead || options.directEdit) assertNotSecretLike(rootReal, candidate, options.entryType ?? "directory");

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
    if (options.directEdit && isDirectEditProtected(path.relative(rootReal, realCandidate))) {
      throw new PolicyError("Protected workspace path");
    }
    if (options.denySecretsRead || options.directEdit) {
      const type = options.entryType ?? ((await fs.lstat(realCandidate)).isDirectory() ? "directory" : "file");
      assertNotSecretLike(rootReal, candidate, type);
      assertNotSecretLike(rootReal, realCandidate, type);
    }
    if (options.directEdit && !(await directEditReadBoundary(rootReal))(realCandidate)) {
      throw new PolicyError("Unsafe workspace read path");
    }
    return realCandidate;
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      if (options.denySecretsRead || options.directEdit) assertNotSecretLike(rootReal, candidate, options.entryType);
      return candidate;
    }
    throw error;
  }
}

export async function directEditReadBoundary(root: string) {
  const device = (await fs.lstat(root)).dev;
  // Linux bind mounts can share the parent's device number.
  const mounts = process.platform === "linux"
    ? (await fs.readFile("/proc/self/mountinfo", "utf8")).split("\n").map((line) =>
      line.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, value: string) => String.fromCharCode(parseInt(value, 8))))
      .filter((mount): mount is string => Boolean(mount && mount !== root && isSubpath(root, mount)))
    : [];
  return async (target: string): Promise<boolean> => {
    if (mounts.some((mount) => isSubpath(mount, target))) return false;
    const entry = await fs.lstat(target);
    return entry.dev === device && (entry.isDirectory() || (entry.isFile() && entry.nlink === 1));
  };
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
  if (directories.some(isEnvFileName)) return "path";
  if (type === "file" && (isEnvFileName(basename) || SECRET_FILE_NAMES.has(basename))) return "file";
  return undefined;
}

export function isSubpath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
