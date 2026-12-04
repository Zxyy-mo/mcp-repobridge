import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import type { RuntimeConfig } from "../config/config.js";
import { PolicyError, StructuredToolError } from "../policy/errors.js";
import { directEditReadBoundary, isDirectEditProtected, isSecretLikeRelativePath } from "../policy/pathPolicy.js";

const require = createRequire(import.meta.url);
const { matcher } = require("micromatch") as {
  matcher: (pattern: string, options: { dot: boolean; strictSlashes: boolean }) => (entry: string) => boolean;
};
const DEFAULT_EXCLUDED_DIRECTORIES = new Set([".git", "node_modules", "dist", "build", "coverage", ".secure-mcp"]);
const MAX_SEARCH_ENTRIES = 10_000;
const MAX_GLOB_PATTERNS = 32;
export const MAX_GLOB_LENGTH = 256;
const MAX_GLOB_MS = 250;
const selectPaths = new Script(`
  const compile = (pattern) => {
    const test = matcher(pattern, { dot: true, strictSlashes: true });
    return pattern.endsWith("/")
      ? (entry) => directories.has(entry) && test(entry + "/")
      : test;
  };
  const included = include.map(compile);
  const excluded = exclude.map(compile);
  const isExcluded = (entry) => {
    for (let candidate = entry; candidate; candidate = candidate.slice(0, Math.max(0, candidate.lastIndexOf("/")))) {
      if (excluded.some((test) => test(candidate))) return true;
    }
    return false;
  };
  paths.filter((entry) => included.some((test) => test(entry)) && !isExcluded(entry));
`);

type SearchPaths = { paths: string[]; directories: Set<string>; truncated: boolean };

export function normalizeGlobPatterns(patterns: string[]): string[] {
  if (patterns.length > MAX_GLOB_PATTERNS) throw new PolicyError("Too many glob patterns");
  return patterns.map((pattern) => {
    const normalized = pattern.replace(/\\/g, "/");
    if (!normalized || normalized.length > MAX_GLOB_LENGTH || normalized.startsWith("!") ||
        path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized) ||
        normalized.includes("\0") || normalized.split("/").includes("..")) {
      throw new PolicyError("Unsafe glob pattern");
    }
    return normalized.replace(/\/{2,}/g, "/").replace(/^(?:\.\/)+/, "") || ".";
  });
}

export function matchSearchPaths(search: SearchPaths, include: string[], exclude: string[] = []): string[] {
  const { paths, directories } = search;
  return runSearchScript<string[]>(selectPaths, { paths, directories, include, exclude, matcher }, MAX_GLOB_MS);
}

export function runSearchScript<T>(script: Script, context: object, timeout: number): T {
  try {
    return script.runInNewContext(context, { timeout }) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    throw searchTimeout();
  }
}

export function searchTimeout(): StructuredToolError {
  return new StructuredToolError({
    code: "SEARCH_TIMEOUT",
    category: "execution",
    message: "Search pattern evaluation exceeded the time limit. Use a simpler pattern or narrower path.",
    retryable: false
  });
}

export function compareSearchPaths(left: string, right: string): number {
  return left.localeCompare(right) || (left < right ? -1 : Number(left > right));
}

export async function collectSearchPaths(
  config: RuntimeConfig,
  workspaceRoot: string,
  searchRoot: string,
  type: "file" | "all"
): Promise<SearchPaths> {
  const paths: string[] = [];
  const directories = new Set<string>();
  const pending = [""];
  const boundary = config.safetyMode === "workspace-direct-edit" ? await directEditReadBoundary(workspaceRoot) : undefined;
  let visited = 0;
  for (const relativeDirectory of pending) {
    const directory = path.join(searchRoot, relativeDirectory);
    try {
      // Reject replaced ancestors before reading any child names. A second check
      // catches substitutions between resolution and opening the directory.
      if (await fs.realpath(directory) !== directory) continue;
      const opened = await fs.opendir(directory);
      try {
        if (await fs.realpath(directory) !== directory) continue;
        for (let entry = await opened.read(); entry; entry = await opened.read()) {
          if (++visited > MAX_SEARCH_ENTRIES) return { paths, directories, truncated: true };
          if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()) || entry.name.includes("\\")) continue;
          const relative = path.posix.join(relativeDirectory, entry.name);
          const entryType = entry.isDirectory() ? "directory" : "file";
          if (entryType === "directory" && DEFAULT_EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
          const workspaceRelative = path.relative(workspaceRoot, path.join(searchRoot, relative));
          if (config.safetyMode === "workspace-direct-edit" && isDirectEditProtected(workspaceRelative)) continue;
          if (config.policy.denySecretsRead && isSecretLikeRelativePath(workspaceRelative, entryType)) continue;
          if (boundary && !(await boundary(path.join(searchRoot, relative)).catch(() => false))) continue;
          if (entryType === "directory") {
            directories.add(relative);
            pending.push(relative);
          }
          if (entryType === "file" || type === "all") paths.push(relative);
        }
      } finally {
        await opened.close();
      }
    } catch (error) {
      if (directory === searchRoot || !isSkippableSearchError(error)) throw error;
    }
  }
  return { paths, directories, truncated: false };
}

export function isSkippableSearchError(error: unknown): boolean {
  return error instanceof PolicyError
    || ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "EINVAL", "ENAMETOOLONG", "ESTALE"]
      .includes((error as NodeJS.ErrnoException | null)?.code ?? "");
}
