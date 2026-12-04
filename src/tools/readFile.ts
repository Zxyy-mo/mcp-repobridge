import { createHash } from "node:crypto";
import path from "node:path";
import type { RuntimeConfig } from "../config/config.js";
import { auditToolCall } from "../audit/auditLog.js";
import { resolveWorkspacePath } from "../policy/pathPolicy.js";
import { openRegularFile } from "../utils/safeFile.js";

export async function readFileTool(config: RuntimeConfig, input: { path: string; offset?: number; limit?: number }) {
  return auditToolCall(config, "read_file", {
    path: input.path,
    offset: input.offset ?? 0,
    limit: input.limit ?? config.workspace.maxReadBytes
  }, async () => readFileRange(config, input), (result) => ({
    stdoutBytes: result.bytesRead,
    resultSummary: {
      workspaceRelative: result.workspaceRelative,
      bytesRead: result.bytesRead,
      totalBytes: result.totalBytes,
      truncated: result.truncated,
      hashStatus: result.hashStatus
    }
  }));
}

export async function readFileRange(
  config: RuntimeConfig,
  input: { path: string; offset?: number; limit?: number }
) {
  const target = await resolveWorkspacePath(config.workspace.root, input.path, {
    denySecretsRead: config.policy.denySecretsRead,
      directEdit: config.safetyMode === "workspace-direct-edit",
    followSymlinks: config.safetyMode === "workspace-direct-edit" ? false : undefined,
    entryType: "file"
  });
  const offset = input.offset ?? 0;
  if (offset < 0) {
    throw new Error("offset must be non-negative");
  }
  const handle = await openRegularFile(target, config.safetyMode === "workspace-direct-edit" ? { root: config.workspace.root, singleLink: true } : {});
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("read_file target must be a file");
    }
    const max = Math.min(input.limit ?? config.workspace.maxReadBytes, config.workspace.maxReadBytes);
    const bytesToRead = Math.max(0, Math.min(max, stat.size - offset));
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, offset);
    let sha256: string | undefined;
    if (stat.size <= config.workspace.maxHashBytes) {
      const hash = createHash("sha256");
      const hashBuffer = Buffer.allocUnsafe(64 * 1024);
      let hashOffset = 0;
      while (hashOffset < stat.size) {
        const requested = Math.min(hashBuffer.length, stat.size - hashOffset);
        const hashed = await handle.read(hashBuffer, 0, requested, hashOffset);
        if (hashed.bytesRead === 0) break;
        hash.update(hashBuffer.subarray(0, hashed.bytesRead));
        hashOffset += hashed.bytesRead;
      }
      sha256 = hash.digest("hex");
    }
    const nextOffset = offset + bytesRead;
    return {
      path: input.path,
      workspaceRelative: path.relative(config.workspace.root, target).replace(/\\/g, "/"),
      content: buffer.subarray(0, bytesRead).toString("utf8"),
      encoding: "utf-8" as const,
      offset,
      nextOffset: nextOffset < stat.size ? nextOffset : undefined,
      totalBytes: stat.size,
      truncated: nextOffset < stat.size,
      bytesRead,
      sha256,
      hashStatus: sha256 ? "complete" as const : "skipped_size_limit" as const
    };
  } finally {
    await handle.close();
  }
}
