import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RuntimeConfig } from "../config/config.js";
import { auditToolCall } from "../audit/auditLog.js";
import { ensurePrivateHandoffDirectory, isInside } from "../codexHandoff/privateState.js";
import { StructuredToolError } from "../policy/errors.js";
import { SECRET_DIRECTORY_NAMES, SECRET_ENV_FILE_NAMES, SECRET_FILE_NAMES } from "../policy/pathPolicy.js";
import { projectServiceStatePath } from "../utils/serviceState.js";

const editPath = z.string().min(1).max(1024);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const operationId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const content = z.string().max(1024 * 1024);
export const workspaceEditSchema = {
  operationId,
  operations: z.array(z.discriminatedUnion("action", [
    z.object({ action: z.literal("create"), path: editPath, content }),
    z.object({ action: z.literal("replace"), path: editPath, sha256: sha, content }),
    z.object({ action: z.literal("edit"), path: editPath, sha256: sha, edits: z.array(
      z.object({ oldText: content.min(1), newText: content })
    ).min(1).max(32) }),
    z.object({ action: z.literal("delete"), path: editPath, sha256: sha }),
    z.object({ action: z.literal("move"), path: editPath, sha256: sha, to: editPath })
  ])).min(1).max(32)
};
export const persistSandboxSchema = {
  persistPaths: z.array(editPath).min(1).max(32).optional(),
  operationId: operationId.optional()
};
const inputSchema = z.object(workspaceEditSchema);
export type PersistOptions = z.infer<z.ZodObject<typeof persistSandboxSchema>>;
export type EditReceipt = {
  changeId: string;
  createdAt: number;
  status: "applied" | "interrupted" | "rolled_back";
  changes: Array<{ path: string; action: "create" | "modify" | "delete"; sha256: string | null }>;
  conflicts?: string[];
};

const helper = fileURLToPath(new URL("../../scripts/workspace_edit.py", import.meta.url));
const installation = fileURLToPath(new URL("../..", import.meta.url));
const env = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
const helperOutputLimit = 2 * 1024 * 1024;
const helperDiagnosticLimit = 8 * 1024;
let detectedPython: string | null | undefined;

function pythonFor(root: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") return undefined;
  if (isInside(root, realpathSync(installation)) || isInside(root, realpathSync(process.execPath))) return undefined;
  if (detectedPython === undefined) {
    detectedPython = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find((binary) =>
      spawnSync(binary, ["-I", "-c", "import ctypes, fcntl, sqlite3, os, sys; assert os.open in os.supports_dir_fd; getattr(ctypes.CDLL(None), 'renameatx_np' if sys.platform == 'darwin' else 'renameat2')"], {
        cwd: installation, env, timeout: 2000, stdio: "ignore"
      }).status === 0) ?? null;
  }
  if (!detectedPython || isInside(root, realpathSync(detectedPython))) return undefined;
  return detectedPython;
}

function unavailable(message = "Direct editing requires Python 3 on macOS or Linux and a workspace outside the running RepoBridge installation.") {
  return new StructuredToolError({ code: "EDIT_UNAVAILABLE", category: "runtime", message });
}

export class WorkspaceEditService {
  private closed = false;
  private active = new Set<Promise<unknown>>();
  readonly root: string;
  readonly state: string;
  readonly identity: [string, string];
  private python: string;

  constructor(workspaceRoot: string, authorizedIdentity?: [string, string]) {
    this.root = realpathSync(workspaceRoot);
    this.state = projectServiceStatePath(this.root, "workspace-edits");
    if (isInside(this.root, this.state)) throw unavailable("Edit history must be stored outside the workspace.");
    const stat = statSync(this.root, { bigint: true });
    if (!stat.isDirectory()) throw unavailable("The workspace directory is unavailable.");
    accessSync(this.root, constants.W_OK | constants.X_OK);
    this.identity = [stat.dev.toString(), stat.ino.toString()];
    if (authorizedIdentity && authorizedIdentity.some((value, index) => value !== this.identity[index])) {
      throw unavailable("The authorized workspace directory changed.");
    }
    if (!existsSync(helper) || isInside(this.root, realpathSync(helper))) throw unavailable();
    const python = pythonFor(this.root);
    if (!python) throw unavailable();
    this.python = python;
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.active);
  }

  assertOpen() {
    if (this.closed) throw new StructuredToolError({
      code: "EDIT_DISABLED", category: "permission", message: "This workspace connection has stopped accepting edits."
    });
    const info = statSync(this.root, { bigint: true, throwIfNoEntry: false });
    if (!info?.isDirectory() || info.dev.toString() !== this.identity[0] || info.ino.toString() !== this.identity[1] ||
        realpathSync(this.root) !== this.root) {
      throw new StructuredToolError({ code: "EDIT_ROOT_CHANGED", category: "permission", message: "The authorized workspace directory changed." });
    }
  }

  async edit(config: RuntimeConfig, input: z.infer<typeof inputSchema>) {
    if (config.safetyMode !== "workspace-direct-edit") throw unavailable("Direct editing is disabled for this project.");
    const normalized = inputSchema.parse(input);
    const id = normalized.operationId;
    const request = JSON.stringify(normalized);
    if (Buffer.byteLength(request) > 900 * 1024) {
      throw new StructuredToolError({
        code: "EDIT_LIMIT", category: "validation", message: "Split the edit into batches smaller than 900 KiB."
      });
    }
    const fingerprint = createHash("sha256").update(request).digest("hex");
    return auditToolCall(config, "workspace_edit", { operationId: id, paths: normalized.operations.map((item) => item.path) },
      () => this.mutate({ action: "edit", operationId: id, operations: normalized.operations, fingerprint }),
      (receipt) => ({ resultSummary: { changeId: receipt.changeId, status: receipt.status, paths: receipt.changes.map((change) => change.path) } }));
  }

  recover() {
    return this.call({ action: "recover" });
  }

  async list() {
    if (!existsSync(projectServiceStatePath(this.root, "workspace-edits", "changes.sqlite3"))) {
      return { history: [] };
    }
    return this.call<{ history: EditReceipt[] }>({ action: "list" });
  }

  detail(changeId: string) {
    return this.call({ action: "detail", changeId: operationId.parse(changeId) });
  }

  undo(changeId: string, id: string) {
    return this.mutate({ action: "undo", changeId: operationId.parse(changeId),
      operationId: operationId.parse(id), fingerprint: "undo:" + changeId });
  }

  async mutate(input: Record<string, unknown>) {
    const receipt = await this.call<EditReceipt>(input);
    if (receipt.status !== "applied") throw new StructuredToolError({
      code: "EDIT_INTERRUPTED", category: "runtime", message: "The edit was interrupted. Check the recorded paths before retrying.",
      details: receipt
    });
    return receipt;
  }

  async call<T = unknown>(input: Record<string, unknown>): Promise<T> {
    this.assertOpen();
    await ensurePrivateHandoffDirectory(this.root, this.state);
    this.assertOpen();
    if (this.active.size >= 8) throw new StructuredToolError({
      code: "EDIT_BUSY", category: "runtime", message: "This workspace is busy. Retry with the same operation ID.", retryable: true
    });
    const operation = this.invoke<T>({
      ...input, root: this.root, state: this.state, identity: this.identity, ownerPid: process.pid,
      blockedDirs: [...SECRET_DIRECTORY_NAMES, ".git"], blockedFiles: [...SECRET_FILE_NAMES], envFileNames: SECRET_ENV_FILE_NAMES
    });
    this.active.add(operation);
    try {
      return await operation;
    } finally {
      this.active.delete(operation);
    }
  }

  private invoke<T>(input: Record<string, unknown>) {
    return new Promise<T>((resolve, reject) => {
      const child = spawn(this.python, ["-I", helper], { cwd: installation, env, stdio: ["pipe", "pipe", "pipe"] });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 120_000);
      const output: Buffer[] = [];
      let diagnostics = Buffer.alloc(0);
      let bytes = 0;
      let outputLimited = false;
      let spawnFailed = false;
      child.on("error", (error) => {
        if (spawnFailed) return;
        clearTimeout(timeout);
        spawnFailed = true;
        process.stderr.write(`Workspace edit helper process error: ${JSON.stringify(error.message)}\n`);
        reject(unavailable());
      });
      child.once("close", (code, signal) => {
        clearTimeout(timeout);
        if (spawnFailed) return;
        if (code !== 0 || outputLimited) {
          process.stderr.write(`Workspace edit helper stopped: ${JSON.stringify({
            code, signal, outputLimited, stderr: diagnostics.toString("utf8").trim()
          })}\n`);
          reject(unavailable("The workspace helper stopped before returning a result. Retry with the same operation ID."));
          return;
        }
        try {
          const result = JSON.parse(Buffer.concat(output).toString("utf8"));
          if (result.error) {
            const error = result.error as { code: string; message: string; path?: string };
            const readAgain = error.code === "EDIT_CONFLICT" && error.path;
            reject(new StructuredToolError({
              code: error.code, message: error.message,
              category: readAgain ? "validation" : error.code === "EDIT_PATH_DENIED" ? "permission" : "runtime",
              details: error.path ? { path: error.path } : undefined,
              recovery: readAgain ? { tool: "read_file", arguments: { path: error.path }, reason: "Read the latest version before editing again." } : undefined
            }));
          } else {
            resolve(result.data as T);
          }
        } catch {
          process.stderr.write(`Invalid workspace edit helper response: ${JSON.stringify({
            stderr: diagnostics.toString("utf8").trim()
          })}\n`);
          reject(unavailable("The workspace helper returned an invalid response. Retry with the same operation ID."));
        }
      });
      // A spawn failure can leave the pipes unavailable.
      child.stdin?.on("error", () => undefined);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (outputLimited) return;
        bytes += chunk.length;
        if (bytes <= helperOutputLimit) {
          output.push(chunk);
        } else {
          outputLimited = true;
          child.kill("SIGKILL");
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        diagnostics = Buffer.concat([diagnostics, chunk.subarray(-helperDiagnosticLimit)]).subarray(-helperDiagnosticLimit);
      });
      child.stdin?.end(JSON.stringify(input));
    });
  }
}
