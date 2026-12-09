import { fork, type ChildProcess } from "node:child_process";
import { loadConfig, type RuntimeConfig } from "./config/config.js";
import { reconcileExitedManagedWorkerTasks } from "./codexHandoff/taskStore.js";
import { createMcpServer } from "./server/mcpServer.js";

const WORKER_SHUTDOWN_WAIT_MS = 2_000;

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const onError = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const configPath = parseFlagValue(args, "config") ?? "examples/config.example.json";
  const transportOverride = parseTransportOverride(parseFlagValue(args, "transport"));
  const loadedConfig = await loadConfig(configPath);
  const config: RuntimeConfig = transportOverride
    ? {
      ...loadedConfig,
      server: {
        ...loadedConfig.server,
        transport: transportOverride
      }
    }
    : loadedConfig;
  const running = await createMcpServer(config);
  if (running) {
    let shuttingDown = false;
    let restartTimer: NodeJS.Timeout | undefined;
    let activeWorker: ChildProcess | undefined;
    let pendingReconcile: Promise<unknown> = Promise.resolve();

    const reconcileWorkerExit = (pid: number | undefined, code: number | null, signal: NodeJS.Signals | null) => {
      if (!pid) return;
      const workerId = `studio-worker-${pid}`;
      pendingReconcile = pendingReconcile
        .then(() => reconcileExitedManagedWorkerTasks(config, { workerId, pid, exitCode: code, signal }))
        .catch((error) => {
          console.error(`Failed to reconcile tasks for exited worker ${workerId}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    if (config.safetyMode === "sandbox-plus-handoff" && config.codexHandoff.enabled && Object.keys(config.codexHandoff.agents ?? {}).length) {
      let restartAttempts = 0;

      const spawnManagedWorker = () => {
        if (shuttingDown) return;
        const startedAt = Date.now();
        const worker = fork(new URL("./cli/codexWorker.js", import.meta.url), ["--config", configPath, "--managed"], {
          execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"]
        });
        activeWorker = worker;
        const workerPid = worker.pid;
        worker.on("error", () => console.error("Managed handoff worker failed to start"));
        worker.on("exit", (code, signal) => {
          if (activeWorker === worker) activeWorker = undefined;
          reconcileWorkerExit(workerPid, code, signal);
          if (shuttingDown) return;
          if (code || signal) console.error(`Managed handoff worker exited (${signal ?? code})`);
          // Reset backoff if the worker stayed healthy for at least 30s.
          if (Date.now() - startedAt > 30_000) restartAttempts = 0;
          const backoffMs = Math.min(30_000, 1000 * Math.pow(2, restartAttempts));
          restartAttempts += 1;
          restartTimer = setTimeout(spawnManagedWorker, backoffMs);
          restartTimer.unref();
        });
      };
      spawnManagedWorker();
    }

    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (restartTimer) clearTimeout(restartTimer);

      const workerToStop = activeWorker;
      const stopWorker = (async () => {
        if (!workerToStop || workerToStop.exitCode !== null || workerToStop.signalCode !== null) return;
        try {
          workerToStop.kill("SIGTERM");
        } catch {
          // Worker may have already exited.
        }
        const exitedGracefully = await waitForChildExit(workerToStop, WORKER_SHUTDOWN_WAIT_MS);
        if (!exitedGracefully && workerToStop.exitCode === null && workerToStop.signalCode === null) {
          try {
            workerToStop.kill("SIGKILL");
          } catch {
            // Worker exited just before SIGKILL.
          }
          await waitForChildExit(workerToStop, 500);
        }
      })();

      let exitCode = 0;
      const results = await Promise.allSettled([running.close(), stopWorker]);
      if (results[0].status === "rejected") {
        exitCode = 1;
      }
      await pendingReconcile;
      process.exit(exitCode);
    };

    process.once("SIGTERM", () => void shutdown());
    process.once("SIGINT", () => void shutdown());
    process.once("beforeExit", () => {
      shuttingDown = true;
      if (restartTimer) clearTimeout(restartTimer);
    });
    console.error(`mcp-repobridge listening on ${running.url}`);
    process.send?.({ type: "mcp-runtime-ready", url: running.url });
  }
}

function parseFlagValue(args: string[], flagName: string): string | undefined {
  const prefix = `--${flagName}=`;
  const equalsArg = args.find((arg) => arg.startsWith(prefix));
  if (equalsArg) return equalsArg.slice(prefix.length);
  const flagIndex = args.indexOf(`--${flagName}`);
  if (flagIndex >= 0 && args[flagIndex + 1]) return args[flagIndex + 1];
  return undefined;
}

function parseTransportOverride(value: string | undefined): RuntimeConfig["server"]["transport"] | undefined {
  if (!value) return undefined;
  if (value === "stdio" || value === "streamable-http") return value;
  throw new Error(`Unsupported --transport value: ${value}. Expected "stdio" or "streamable-http".`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
