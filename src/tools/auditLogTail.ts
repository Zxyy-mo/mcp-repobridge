import path from "node:path";
import type { RuntimeConfig } from "../config/config.js";
import { auditToolCall, resolveAuditLogPath } from "../audit/auditLog.js";
import { PolicyError } from "../policy/errors.js";
import { isMissingFile, openRegularFile, readBoundedFile } from "../utils/safeFile.js";

const CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

export async function readAuditLogTail(config: RuntimeConfig, lines: number) {
  const auditPath = resolveAuditLogPath(config);
  if (!auditPath) throw new PolicyError("Audit log tail is unavailable");
  const wantedLines = Math.min(Math.max(Math.floor(lines), 1), 500);
  const { rawLines, truncated } = await readLastFileLines(auditPath, wantedLines, { privateOwner: true }).catch(() => {
    throw new PolicyError("Audit log tail is unavailable");
  });
  const records = rawLines.map((line) => {
    try {
      const record = JSON.parse(line) as unknown;
      if (record && typeof record === "object" && "timestamp" in record && typeof record.timestamp === "string" &&
          "tool" in record && typeof record.tool === "string" && "action" in record &&
          (record.action === "allow" || record.action === "deny")) {
        return record;
      }
    } catch {
      // Invalid entries can be counted without exposing their raw contents.
    }
    return { parseError: true };
  });
  return { path: path.basename(auditPath), records, truncated };
}

export async function auditLogTailTool(config: RuntimeConfig, input: { lines?: number }) {
  const lines = Math.min(Math.max(input.lines ?? 50, 1), 200);
  return auditToolCall(config, "audit_log_tail", { lines }, () => readAuditLogTail(config, lines), (result) => ({
    stdoutBytes: Buffer.byteLength(JSON.stringify(result.records))
  }));
}

export async function readLastFileLines(filePath: string, wantedLines: number, options?: { privateOwner?: boolean }) {
  let handle;
  try {
    handle = await openRegularFile(filePath, { singleLink: true, ...options });
  } catch (error) {
    if (isMissingFile(error)) return { rawLines: [], truncated: false, exists: false };
    throw error;
  }
  try {
    const { size } = await handle.stat();
    let position = size;
    let remaining = MAX_SCAN_BYTES - 1;
    let completeLines = 0;
    let lineHasContent = false;
    const chunks: Buffer[] = [];

    while (position > 0 && completeLines < wantedLines && remaining > 0) {
      const readSize = Math.min(CHUNK_BYTES, position, remaining);
      position -= readSize;
      remaining -= readSize;
      const chunk = await readBoundedFile(handle, readSize, position);
      if (chunk.length !== readSize) throw new PolicyError("Audit log changed while reading");
      chunks.push(chunk);
      for (let index = chunk.length - 1; index >= 0; index -= 1) {
        if (chunk[index] === NEWLINE) {
          if (lineHasContent) completeLines += 1;
          lineHasContent = false;
        } else if (chunk[index] !== CARRIAGE_RETURN) {
          lineHasContent = true;
        }
      }
    }

    // Concatenate before decoding so a UTF-8 character may span two chunks.
    const allLines = Buffer.concat(chunks.reverse()).toString("utf8").split(/\r?\n/);
    if (position > 0 && (await readBoundedFile(handle, 1, position - 1))[0] !== NEWLINE) {
      allLines.shift();
    }
    const nonEmptyLines = allLines.filter(Boolean);
    return {
      rawLines: nonEmptyLines.slice(-wantedLines),
      exists: true,
      truncated: position > 0 || nonEmptyLines.length > wantedLines
    };
  } finally {
    await handle.close();
  }
}
