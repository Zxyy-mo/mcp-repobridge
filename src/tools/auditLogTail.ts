import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeConfig } from "../config/config.js";
import { auditToolCall } from "../audit/auditLog.js";

const CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

export async function auditLogTailTool(config: RuntimeConfig, input: { lines?: number }) {
  const requestedLines = input.lines ?? 50;
  const lines = Math.min(Math.max(requestedLines, 1), 200);
  return auditToolCall(config, "audit_log_tail", { lines }, async () => {
    const auditPath = path.resolve(config.workspace.root, config.audit.path);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(auditPath, "r");
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        return { path: config.audit.path, records: [], truncated: false };
      }
      throw error;
    }
    try {
      const { size } = await handle.stat();
      const { rawLines, truncated } = await readLastLines(handle, size, lines);
      const records = rawLines.map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return { parseError: true, raw: line.slice(0, 500) };
        }
      });
      return {
        path: config.audit.path,
        records,
        truncated
      };
    } finally {
      await handle.close();
    }
  }, (result) => ({
    stdoutBytes: Buffer.byteLength(JSON.stringify(result.records))
  }));
}

// Scans backward from EOF in bounded chunks instead of loading the whole file,
// so a call costs O(requested lines) instead of O(log size). Reads stop once
// `wantedLines` complete lines are found or MAX_SCAN_BYTES has been scanned.
// Chunk boundaries are aligned on newline bytes (0x0a), which is safe for
// UTF-8: continuation bytes are always >= 0x80, so 0x0a only ever appears as
// an actual line separator, never mid-codepoint.
async function readLastLines(
  handle: fs.FileHandle,
  size: number,
  wantedLines: number
): Promise<{ rawLines: string[]; truncated: boolean }> {
  if (size === 0) return { rawLines: [], truncated: false };

  let position = size;
  let pendingTail = Buffer.alloc(0);
  let newlineCount = 0;
  let scannedBytes = 0;

  while (position > 0 && newlineCount <= wantedLines && scannedBytes < MAX_SCAN_BYTES) {
    const readSize = Math.min(CHUNK_BYTES, position);
    position -= readSize;
    scannedBytes += readSize;
    const chunk = Buffer.alloc(readSize);
    await handle.read(chunk, 0, readSize, position);
    pendingTail = Buffer.concat([chunk, pendingTail]);
    newlineCount = countNewlines(pendingTail);
  }

  const text = pendingTail.toString("utf8");
  const allLines = text.split(/\r?\n/).filter((line) => line.length > 0);
  // Unscanned bytes remain (position > 0) whenever more lines could exist
  // before what was read; among scanned bytes, more lines than requested
  // means some were dropped by the slice below.
  const truncated = position > 0 || allLines.length > wantedLines;
  return { rawLines: allLines.slice(-wantedLines), truncated };
}

function countNewlines(buffer: Buffer): number {
  let count = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === NEWLINE) count += 1;
  }
  return count;
}
