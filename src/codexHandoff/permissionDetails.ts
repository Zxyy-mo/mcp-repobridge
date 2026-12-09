import fs from "node:fs/promises";
import path from "node:path";
import { isSubpath, resolveWorkspacePath } from "../policy/pathPolicy.js";

// The subset of ACP ToolCall / ToolCallUpdate fields shown to the local approver.
export type ToolCallInfo = {
  toolCallId: string;
  title?: string | null;
  kind?: string | null;
  name?: string | null;
  locations?: Array<{ path: string }> | null;
  content?: Array<{ type: string; path?: string; oldText?: string | null; newText?: string }> | null;
  rawInput?: unknown;
};

export type PermissionDetails = {
  kind?: string;
  tool?: string;
  locations: Array<{ path: string; outside: boolean }>;
  fields: Array<{ key: string; value: string }>;
  diffs: Array<{ path: string; oldText?: string; newText: string; truncated?: boolean }>;
};

const MAX_FIELD = 4000;
const MAX_DIFF = 8000;
const PUBLIC_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);

export function publicPermissionKind(kind?: string): string | undefined {
  if (!kind) return undefined;
  return PUBLIC_KINDS.has(kind) ? kind : "other";
}
const PATH_KEYS = ["Path", "path", "file_path", "filePath", "AbsolutePath", "TargetFile"];
const DIFF_PAIRS = [["Target", "Replacement"], ["old_string", "new_string"], ["oldText", "newText"], ["old_str", "new_str"]];

// Later ACP updates replace only the fields they carry.
export function mergeToolCall(previous: ToolCallInfo | undefined, update: ToolCallInfo): ToolCallInfo {
  const merged: ToolCallInfo = { ...previous, toolCallId: update.toolCallId };
  for (const key of ["title", "kind", "name", "locations", "content", "rawInput"] as const) {
    if (update[key] !== undefined && update[key] !== null) Object.assign(merged, { [key]: update[key] });
  }
  return merged;
}

// Agents may report Windows paths as `/C:/...`.
export function agentPath(raw: string, workspaceRoot: string): string {
  const native = process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(raw) ? raw.slice(1) : raw;
  return path.resolve(workspaceRoot, native);
}

function clip(value: string, max: number): [string, boolean] {
  return value.length > max ? [`${value.slice(0, max)}…`, true] : [value, false];
}

export function describePermission(call: ToolCallInfo, workspaceRoot: string): { details: PermissionDetails; targets: string[] } {
  const input = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
    ? call.rawInput as Record<string, unknown> : undefined;
  const inputPath = PATH_KEYS.map(key => input?.[key]).find((value): value is string => typeof value === "string" && !!value);
  const rawDiffs = (call.content ?? []).filter(item => item.type === "diff" && typeof item.path === "string" &&
    typeof item.newText === "string").map(item => ({ path: item.path!, oldText: item.oldText ?? undefined, newText: item.newText! }));
  const pair = rawDiffs.length ? undefined : DIFF_PAIRS.find(([a, b]) => typeof input?.[a] === "string" && typeof input?.[b] === "string");
  if (pair && (inputPath || call.locations?.[0])) {
    rawDiffs.push({ path: inputPath ?? call.locations![0].path, oldText: input![pair[0]] as string, newText: input![pair[1]] as string });
  }
  const targets = [...new Set([...(call.locations ?? []).map(l => l.path), ...rawDiffs.map(d => d.path), ...(inputPath ? [inputPath] : [])]
    .filter(p => typeof p === "string" && p).map(p => agentPath(p, workspaceRoot)))];
  const display = (target: string) => {
    const outside = !isSubpath(workspaceRoot, target);
    return { path: outside ? target : path.relative(workspaceRoot, target).split(path.sep).join("/") || ".", outside };
  };
  const skip = new Set([...PATH_KEYS, ...(pair ?? [])]);
  const fields = Object.entries(input ?? (call.rawInput === undefined ? {} : { input: call.rawInput }))
    .filter(([key, value]) => !skip.has(key) && value !== null && value !== undefined && value !== "")
    .slice(0, 12)
    .map(([key, value]) => ({ key: key.slice(0, 80), value: clip(typeof value === "string" ? value : JSON.stringify(value), MAX_FIELD)[0] }));
  const diffs = rawDiffs.slice(0, 3).map(diff => {
    const [newText, newCut] = clip(diff.newText, MAX_DIFF);
    const [oldText, oldCut] = diff.oldText === undefined ? [undefined, false] : clip(diff.oldText, MAX_DIFF);
    return { path: display(agentPath(diff.path, workspaceRoot)).path, oldText, newText, ...(newCut || oldCut ? { truncated: true } : {}) };
  });
  return {
    details: {
      kind: call.kind ? call.kind.slice(0, 40) : undefined,
      tool: call.name ? call.name.slice(0, 120) : undefined,
      locations: targets.slice(0, 20).map(display),
      fields,
      diffs
    },
    targets
  };
}

// True only when every reported target is an ordinary, non-secret file inside the workspace.
// The decision relies on what the agent reports; it is not a filesystem sandbox.
export async function isWorkspaceFileEdit(workspaceRoot: string, kind: string | undefined, targets: string[]): Promise<boolean> {
  if (kind !== "edit" || targets.length === 0) return false;
  try {
    const root = await fs.realpath(workspaceRoot);
    for (const target of targets) {
      const resolved = await resolveWorkspacePath(root, target, { directEdit: true, entryType: "file" });
      // A file that does not exist yet must not be created through a link that leaves the workspace.
      for (let ancestor = path.dirname(resolved); ; ancestor = path.dirname(ancestor)) {
        const real = await fs.realpath(ancestor).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" && path.dirname(ancestor) !== ancestor) return undefined;
          throw error;
        });
        if (real === undefined) continue;
        if (!isSubpath(root, real)) return false;
        await resolveWorkspacePath(root, real, { directEdit: true, entryType: "directory" });
        break;
      }
    }
    return true;
  } catch {
    return false;
  }
}
