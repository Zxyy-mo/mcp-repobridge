import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function projectServiceStatePath(projectRoot: string, ...segments: string[]): string {
  const resolved = path.resolve(projectRoot);
  let canonicalRoot = resolved;
  try {
    canonicalRoot = realpathSync(resolved);
  } catch {
    // Callers validate the workspace before using persistent state.
  }
  const configuredRoot = process.env.MCP_REPOBRIDGE_STATE_DIR?.trim();
  const stateRoot = configuredRoot
    ? path.resolve(configuredRoot)
    : process.env.VITEST
      ? process.platform === "win32" ? path.join(os.homedir(), ".mcp-repobridge", "test-state")
        : path.join(realpathSync(os.tmpdir()), `mcp-repobridge-vitest-${process.getuid?.() ?? "user"}`)
      : path.join(realpathSync(os.homedir()), ".local", "state", "mcp-repobridge");
  const workspaceId = createHash("sha256").update(canonicalRoot).digest("hex");
  return path.join(stateRoot, "projects", workspaceId, ...segments);
}
