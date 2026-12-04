import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Script } from "node:vm";
import type { RuntimeConfig } from "../config/config.js";
import { auditToolCall } from "../audit/auditLog.js";
import { PolicyError } from "../policy/errors.js";
import { resolveWorkspacePath } from "../policy/pathPolicy.js";
import { decodeCursor, encodeCursor } from "../utils/cursor.js";
import { openRegularFile, readBoundedFile } from "../utils/safeFile.js";
import {
  collectSearchPaths, compareSearchPaths, isSkippableSearchError, matchSearchPaths,
  normalizeGlobPatterns, runSearchScript
} from "./workspaceSearch.js";

const MAX_REGEX_LENGTH = 256;
const MAX_REGEX_MS_PER_FILE = 200;
const MAX_REGEX_MS_PER_QUERY = 1500;
const MAX_SCANNED_FILES = 1000;
const MAX_SCANNED_BYTES = 16 * 1024 * 1024;
const MAX_MATCH_TEXT_LENGTH = 2048;
const MAX_MATCH_RESULT_BYTES = 512 * 1024;

const matchLines = new Script(`
  const regexp = new RegExp(pattern);
  const lines = content.split(/\\r?\\n/);
  const found = [];
  for (let index = start; index < lines.length; index++) {
    const match = regexp.exec(lines[index]);
    if (!match) continue;
    const textStart = Math.min(match.index, Math.max(0, lines[index].length - textLength));
    found.push({
      line: index + 1,
      column: match.index + 1,
      text: lines[index].slice(textStart, textStart + textLength),
      ...(lines[index].length > textLength && { textStartColumn: textStart + 1, textTruncated: true })
    });
    if (found.length >= limit) break;
  }
  found;
`);

export type GrepMatch = {
  path: string;
  line: number;
  column: number;
  text: string;
  textStartColumn?: number;
  textTruncated?: boolean;
  fileTruncated: boolean;
};

type SearchPosition = { file: string; line: number };

export async function grepFilesTool(
  config: RuntimeConfig,
  input: { pattern: string; path?: string; include?: string[]; exclude?: string[]; maxMatches?: number; cursor?: string }
) {
  return auditToolCall(config, "grep_files", {
    path: input.path ?? ".",
    pattern: input.pattern.slice(0, MAX_REGEX_LENGTH),
    includeCount: input.include?.length,
    excludeCount: input.exclude?.length,
    maxMatches: input.maxMatches,
    continuing: Boolean(input.cursor)
  }, async () => {
    if (!input.pattern || input.pattern.length > MAX_REGEX_LENGTH) {
      throw new PolicyError(`grep_files pattern must be between 1 and ${MAX_REGEX_LENGTH} characters`);
    }
    try {
      // Validate syntax even if no files match. Evaluation runs with a timeout.
      new RegExp(input.pattern);
    } catch {
      throw new PolicyError("Invalid grep_files regular expression");
    }

    const workspaceRoot = await fs.realpath(config.workspace.root);
    const searchRoot = await resolveWorkspacePath(workspaceRoot, input.path ?? ".", {
      denySecretsRead: config.policy.denySecretsRead,
      directEdit: config.safetyMode === "workspace-direct-edit",
      followSymlinks: false
    });
    const stat = await fs.lstat(searchRoot);
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new Error("grep_files path must be a file or directory");
    }

    const maxMatches = Math.min(input.maxMatches ?? 100, 1000);
    const include = normalizeGlobPatterns(input.include ?? ["**/*"]);
    const exclude = normalizeGlobPatterns(input.exclude ?? []);
    const workspaceRelativeRoot = path.relative(workspaceRoot, searchRoot).replace(/\\/g, "/");
    const scope = {
      path: workspaceRelativeRoot,
      pattern: input.pattern,
      include: [...include].sort(),
      exclude: [...exclude].sort()
    };
    const position = decodeCursor<SearchPosition>(input.cursor, "grep_files", scope);
    if (input.cursor && (!position || typeof position.file !== "string" ||
        !Number.isSafeInteger(position.line) || position.line < 1)) {
      throw new PolicyError("Invalid grep_files cursor position");
    }
    const search = stat.isFile() ? undefined : await collectSearchPaths(config, workspaceRoot, searchRoot, "file");
    const files = search ? matchSearchPaths(search, include, exclude).sort(compareSearchPaths) : [path.basename(searchRoot)];

    const matches: GrepMatch[] = [];
    let lastPosition: SearchPosition | undefined;
    let hasMore = false;
    let scannedFiles = 0;
    let remainingBytes = MAX_SCANNED_BYTES;
    let remainingMatchBytes = MAX_MATCH_RESULT_BYTES;
    let remainingRegexMs = MAX_REGEX_MS_PER_QUERY;
    outer:
    for (const file of files) {
      const relativeOrder = position ? compareSearchPaths(file, position.file) : 1;
      if (relativeOrder < 0 || (relativeOrder === 0 && position?.line === Number.MAX_SAFE_INTEGER)) continue;
      if (scannedFiles >= MAX_SCANNED_FILES || remainingBytes === 0 || remainingRegexMs < MAX_REGEX_MS_PER_FILE) {
        hasMore = true;
        break;
      }
      scannedFiles += 1;
      const absolutePath = stat.isFile() ? searchRoot : path.join(searchRoot, file);
      const maxBytes = Math.min(config.workspace.maxReadBytes, MAX_SCANNED_BYTES);
      let buffer: Buffer;
      let fileTruncated: boolean;
      try {
        const handle = await openRegularFile(absolutePath, { root: workspaceRoot, singleLink: config.safetyMode === "workspace-direct-edit" });
        try {
          const fileStat = await handle.stat();
          const bytesToRead = Math.min(fileStat.size, maxBytes);
          if (bytesToRead > remainingBytes) {
            hasMore = true;
            break;
          }
          buffer = await readBoundedFile(handle, bytesToRead);
          fileTruncated = buffer.length < fileStat.size;
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (stat.isFile() || !isSkippableSearchError(error)) throw error;
        continue;
      }
      remainingBytes -= buffer.length;
      if (!buffer.includes(0)) {
        const started = performance.now();
        const found = runSearchScript<Omit<GrepMatch, "path" | "fileTruncated">[]>(matchLines, {
          pattern: input.pattern,
          content: buffer.toString("utf8"),
          start: relativeOrder === 0 ? position?.line ?? 0 : 0,
          textLength: MAX_MATCH_TEXT_LENGTH,
          limit: maxMatches - matches.length + 1
        }, MAX_REGEX_MS_PER_FILE);
        remainingRegexMs -= performance.now() - started;
        const workspacePath = stat.isFile() ? workspaceRelativeRoot : path.posix.join(workspaceRelativeRoot, file);
        for (const match of found) {
          const result = { ...match, path: workspacePath, fileTruncated };
          const resultBytes = Buffer.byteLength(JSON.stringify(result));
          if (matches.length >= maxMatches || resultBytes > remainingMatchBytes) {
            hasMore = true;
            break outer;
          }
          matches.push(result);
          remainingMatchBytes -= resultBytes;
          lastPosition = { file, line: match.line };
        }
      }
      lastPosition = { file, line: Number.MAX_SAFE_INTEGER };
    }

    const nextCursor = hasMore && lastPosition
      ? encodeCursor("grep_files", scope, lastPosition)
      : undefined;

    return {
      matches,
      truncated: hasMore || search?.truncated === true,
      nextCursor,
      nextAction: nextCursor
        ? {
          tool: "grep_files",
          arguments: {
            pattern: input.pattern,
            path: input.path,
            include: input.include,
            exclude: input.exclude,
            maxMatches,
            cursor: nextCursor
          },
          reason: "Continue the same search from the last scanned position."
        }
        : undefined
    };
  }, (result) => ({
    stdoutBytes: Buffer.byteLength(JSON.stringify(result.matches)),
    resultSummary: {
      matchCount: result.matches.length,
      truncated: result.truncated
    }
  }));
}
