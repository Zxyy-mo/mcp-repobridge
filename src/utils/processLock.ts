import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensureSafeDirectory, isMissingFile } from "./safeFile.js";
import { windowsSafeFile } from "./windowsFiles.js";

// Use a private, stable local file. SQLite holds the OS lock until the
// connection closes, including when the owning process exits unexpectedly.
// Never open the database file outside SQLite or rename or unlink it in use.
export async function acquireProcessLock(filePath: string, timeoutMs: number): Promise<() => void> {
  const databasePath = path.resolve(filePath);
  const directory = path.dirname(databasePath);
  const uid = process.getuid?.();
  if (uid !== undefined || process.platform === "win32") await ensureSafeDirectory(directory, { privateOwner: true });
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || (uid !== undefined && (directoryStat.uid !== uid || (directoryStat.mode & 0o077) !== 0))) {
    throw new Error("Process lock directory must be private and owned by the current user.");
  }
  const fileStat = await fs.lstat(databasePath).catch((error: unknown) => {
    if (!isMissingFile(error)) throw error;
    return undefined;
  });
  if (fileStat && (!fileStat.isFile() || fileStat.nlink !== 1 ||
      (uid !== undefined && (fileStat.uid !== uid || (fileStat.mode & 0o022) !== 0)))) {
    throw new Error("Unsafe process lock file.");
  }
  const { DatabaseSync } = await import("node:sqlite");
  if (process.platform === "win32" && !windowsSafeFile(databasePath, { privateOwner: true, singleLink: true })) {
    throw new Error("Unsafe Windows process lock file");
  }
  const deadline = performance.now() + timeoutMs;
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("PRAGMA busy_timeout = 0");
    for (;;) {
      try {
        database.exec("BEGIN IMMEDIATE");
        return () => { if (database.isOpen) database.close(); };
      } catch (error) {
        const sqliteCode = (error as { errcode?: number }).errcode;
        if (sqliteCode === undefined || (sqliteCode & 0xff) !== 5) throw error; // SQLITE_BUSY
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`Timed out waiting for process lock (${databasePath}).`, { cause: error });
        await delay(Math.min(remaining, 50));
      }
    }
  } catch (error) {
    database.close();
    throw error;
  }
}
