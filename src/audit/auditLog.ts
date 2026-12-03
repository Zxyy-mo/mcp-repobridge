import { constants, realpathSync } from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "../config/config.js";
import { isSafeRegularFilePath, openRegularFile } from "../utils/safeFile.js";
import { projectServiceStatePath } from "../utils/serviceState.js";

export type AuditRecord = {
  timestamp: string;
  tool: string;
  action: "allow" | "deny";
  summary: Record<string, unknown>;
  resultSummary?: Record<string, unknown>;
  durationMs?: number;
  exitCode?: number | null;
  stdoutBytes?: number;
  stderrBytes?: number;
};

export function resolveAuditLogPath(config: RuntimeConfig): string | undefined {
  if (!config.audit.enabled || config.safetyMode === "read-only-strict") return undefined;
  try {
    const workspaceRoot = realpathSync(config.workspace.root);
    const target = config.audit.path ?? projectServiceStatePath(workspaceRoot, "audit.log");
    if (!path.isAbsolute(target) || path.resolve(target) !== target) return undefined;
    const relative = process.platform === "darwin"
      ? path.relative(workspaceRoot.toLowerCase(), target.toLowerCase())
      : path.relative(workspaceRoot, target);
    const outsideWorkspace = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    return outsideWorkspace && isSafeRegularFilePath(target, { singleLink: true, privateOwner: true }) ? target : undefined;
  } catch {
    return undefined;
  }
}

export async function writeAudit(config: RuntimeConfig, record: AuditRecord): Promise<void> {
  const auditPath = resolveAuditLogPath(config);
  if (!auditPath) return;
  const handle = await openRegularFile(auditPath, {
    flags: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
    createParents: true,
    singleLink: true,
    privateOwner: true
  });
  try {
    await handle.appendFile(JSON.stringify(record) + "\n", "utf8");
  } finally {
    await handle.close();
  }
}

export async function auditToolCall<T>(
  config: RuntimeConfig,
  tool: string,
  summary: Record<string, unknown>,
  call: () => Promise<T>,
  metrics?: (result: T) => Partial<AuditRecord>
): Promise<T> {
  const started = Date.now();
  let result: T;
  try {
    result = await call();
  } catch (error) {
    await writeAudit(config, {
      timestamp: new Date().toISOString(),
      tool,
      action: "deny",
      summary: {
        ...summary,
        reason: error instanceof Error ? error.message : String(error)
      },
      durationMs: Date.now() - started
    });
    throw error;
  }
  await writeAudit(config, {
    timestamp: new Date().toISOString(),
    tool,
    action: "allow",
    summary,
    durationMs: Date.now() - started,
    ...metrics?.(result)
  });
  return result;
}
