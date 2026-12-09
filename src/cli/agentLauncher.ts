import { spawn } from "node:child_process";

// No network or MCP entry point. Only the owning worker can send the IPC start.
if (!process.send) throw new Error("The agent launcher requires worker IPC");
process.once("disconnect", () => process.exit(1));
process.once("message", () => {
  const [executable, ...args] = process.argv.slice(2);
  const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: "inherit" });
  child.once("error", () => process.exit(1));
  child.once("exit", (code) => process.exit(code ?? 1));
});
