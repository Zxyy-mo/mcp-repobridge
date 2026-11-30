import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { TASK_TERMINATOR, TASK_WRAPPER } from "../src/sandbox/taskRunner.js";

// Both scripts run inside the sandbox as `bash -lc <script> <name> <arg> [<arg>]`.
// On Windows a bare `bash` may be the WSL launcher, so only Git Bash (which sets
// MSYSTEM) is assumed to provide the shell.
const bashAvailable =
  process.platform === "win32"
    ? Boolean(process.env.MSYSTEM)
    : spawnSync("bash", ["-c", ""], { encoding: "utf8" }).status === 0;

describe.skipIf(!bashAvailable)("sandbox task scripts", () => {
  it.each([
    ["the task wrapper", TASK_WRAPPER, ["sandbox_task", "echo ok"]],
    ["the task terminator", TASK_TERMINATOR, ["sandbox_task", "TERM"]]
  ])("%s is valid bash", (_name, script: string, args: string[]) => {
    const checked = spawnSync("bash", ["-n", "-c", script, "mcp-task-probe", ...args], {
      encoding: "utf8"
    });

    expect(checked.error).toBeUndefined();
    expect(checked.status, checked.stderr).toBe(0);
  });
});
