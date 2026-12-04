import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { acquireProcessLock } from "../src/utils/processLock.js";

it("serializes lock holders and releases the lock after a child exits", async () => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "repobridge-process-lock-"));
  const lockPath = path.join(directory, "example.sqlite");
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const database = new DatabaseSync(process.argv[1]);
    database.exec('BEGIN IMMEDIATE');
    process.send('ready');
    process.on('message', () => process.exit(0));
  `, lockPath], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const closed = once(child, "close");
  try {
    const [ready] = await Promise.race([once(child, "message"), closed]);
    expect(ready).toBe("ready");
    await expect(acquireProcessLock(lockPath, 75)).rejects.toThrow("Timed out waiting for process lock");
    child.send("exit");
    await closed;

    const release = await acquireProcessLock(lockPath, 500);
    try {
      await expect(acquireProcessLock(lockPath, 75)).rejects.toThrow("Timed out waiting for process lock");
    } finally {
      release();
    }
    (await acquireProcessLock(lockPath, 500))();
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
