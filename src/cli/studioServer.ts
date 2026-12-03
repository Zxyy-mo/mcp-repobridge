import { spawn } from "node:child_process";
import path from "node:path";
import { DEFAULT_STUDIO_PORT, STUDIO_LOGIN_TICKET_TTL_MS, startStudioServer } from "../studio/studioServer.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const portRaw = parseFlagValue(args, "port");
  const port = portRaw ? Number(portRaw) : DEFAULT_STUDIO_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${String(portRaw)}`);
  }
  const projectRoot = path.resolve(parseFlagValue(args, "project-root") ?? process.cwd());
  const noOpen = args.includes("--no-open");

  const running = await startStudioServer({
    port,
    defaultProjectRoot: projectRoot
  });

  process.stdout.write(
    [
      "",
      "MCP RepoBridge — Local Setup Studio",
      "------------------------------------------------------------",
      `Local URL (auto sign-in): ${running.authUrl}`,
      `Direct URL              : ${running.url}`,
      `Access Token            : ${running.bootstrapToken}`,
      `Auto sign-in link works once and expires after ${STUDIO_LOGIN_TICKET_TTL_MS / 60_000} minutes.`,
      `Default Project Root    : ${projectRoot}`,
      "Security                : Bound strictly to 127.0.0.1 (never tunneled)",
      "Press Ctrl+C to stop the Studio UI server.",
      ""
    ].join("\n")
  );

  if (!noOpen) {
    openBrowserBestEffort(running.authUrl);
  }

  const shutdown = (): void => {
    void running.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function parseFlagValue(args: string[], flagName: string): string | undefined {
  const prefix = `--${flagName}=`;
  const equalsArg = args.find((arg) => arg.startsWith(prefix));
  if (equalsArg) return equalsArg.slice(prefix.length);
  const index = args.indexOf(`--${flagName}`);
  if (index >= 0 && args[index + 1]) return args[index + 1];
  return undefined;
}

function openBrowserBestEffort(url: string): void {
  try {
    const child =
      process.platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : process.platform === "win32"
          ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" })
          : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    // Missing launchers (e.g. headless Linux without xdg-open) emit an async
    // ENOENT error event outside try/catch; swallow it so Studio stays up.
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Non-fatal: user can open the printed URL manually.
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
