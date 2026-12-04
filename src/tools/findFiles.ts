import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeConfig } from "../config/config.js";
import { auditToolCall } from "../audit/auditLog.js";
import { PolicyError } from "../policy/errors.js";
import { isSecretLikeRelativePath, resolveWorkspacePath } from "../policy/pathPolicy.js";
import { decodeCursor, encodeCursor } from "../utils/cursor.js";
import {
  collectSearchPaths, compareSearchPaths, isSkippableSearchError, matchSearchPaths, MAX_GLOB_LENGTH, normalizeGlobPatterns
} from "./workspaceSearch.js";

export type FindFileResult = {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number;
};

export async function findFilesTool(
  config: RuntimeConfig,
  input: { pattern: string; path?: string; maxResults?: number; cursor?: string }
) {
  return auditToolCall(config, "find_files", {
    path: input.path ?? ".",
    pattern: input.pattern.slice(0, MAX_GLOB_LENGTH),
    maxResults: input.maxResults,
    continuing: Boolean(input.cursor)
  }, async () => {
    if (!input.pattern) throw new PolicyError("find_files pattern cannot be empty");
    const [pattern] = normalizeGlobPatterns([input.pattern]);
    const workspaceRoot = await fs.realpath(config.workspace.root);
    const searchRoot = await resolveWorkspacePath(workspaceRoot, input.path ?? ".", {
      denySecretsRead: config.policy.denySecretsRead,
      directEdit: config.safetyMode === "workspace-direct-edit",
      followSymlinks: false,
      entryType: "directory"
    });
    if (!(await fs.lstat(searchRoot)).isDirectory()) {
      throw new Error("find_files path must be a directory");
    }

    const maxResults = Math.min(input.maxResults ?? 100, 1000);
    const workspaceRelativeRoot = path.relative(workspaceRoot, searchRoot).replace(/\\/g, "/");
    const scope = { path: workspaceRelativeRoot, pattern };
    const position = decodeCursor<{ after: string }>(input.cursor, "find_files", scope);
    if (input.cursor && (!position || typeof position.after !== "string" || !position.after)) {
      throw new PolicyError("Invalid find_files cursor position");
    }
    const search = await collectSearchPaths(config, workspaceRoot, searchRoot, "all");
    const paths = matchSearchPaths(search, [pattern]).sort(compareSearchPaths);
    const results: FindFileResult[] = [];
    let lastPosition: string | undefined;
    let hasMore = false;
    for (const match of paths) {
      if (position && compareSearchPaths(match, position.after) <= 0) continue;
      const absolutePath = path.join(searchRoot, match);
      try {
        if (await fs.realpath(absolutePath) !== absolutePath) continue;
        const stat = await fs.lstat(absolutePath);
        if (!stat.isDirectory() && !stat.isFile()) continue;
        const workspacePath = path.posix.join(workspaceRelativeRoot, match);
        const type = stat.isDirectory() ? "directory" : "file";
        if (config.policy.denySecretsRead && isSecretLikeRelativePath(workspacePath, type)) continue;
        if (results.length >= maxResults) {
          hasMore = true;
          break;
        }
        results.push({
          path: workspacePath,
          type,
          size: stat.size
        });
        lastPosition = match;
      } catch (error) {
        if (!isSkippableSearchError(error)) throw error;
      }
    }

    const nextCursor = hasMore && lastPosition
      ? encodeCursor("find_files", scope, { after: lastPosition })
      : undefined;

    return {
      results,
      truncated: hasMore || search.truncated,
      nextCursor,
      nextAction: nextCursor
        ? {
          tool: "find_files",
          arguments: { pattern: input.pattern, path: input.path, maxResults, cursor: nextCursor },
          reason: "Continue the same file query after the last returned path."
        }
        : undefined
    };
  }, (result) => ({
    stdoutBytes: Buffer.byteLength(JSON.stringify(result.results)),
    resultSummary: {
      resultCount: result.results.length,
      truncated: result.truncated
    }
  }));
}
