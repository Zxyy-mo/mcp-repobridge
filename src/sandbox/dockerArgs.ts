import type { RuntimeConfig } from "../config/config.js";

export function buildDockerRunArgs(config: RuntimeConfig, snapshotWorkspacePath: string): string[] {
  const args = [
    "run",
    "-d",
    "--name", config.sandbox.containerName,
    "--label", "mcp-repobridge.managed=true",
    "--workdir", config.workspace.containerPath,
    "--user", config.sandbox.user,
    "--cap-drop=ALL",
    "--security-opt", "no-new-privileges",
    "--network", config.sandbox.network,
    "--memory", config.sandbox.memory,
    "--cpus", config.sandbox.cpus,
    "--pids-limit", String(config.sandbox.pidsLimit)
  ];

  if (config.sandbox.readOnlyRootfs) {
    args.push("--read-only");
  }

  for (const tmpfs of config.sandbox.tmpfs) {
    args.push("--tmpfs", tmpfs);
  }

  // A bind mount is writable by default. `docker --mount` has no `rw` field
  // (that spelling belongs to `--volume`) and exits 125 when one is given.
  args.push(
    "--mount",
    `type=bind,source=${snapshotWorkspacePath},target=${config.workspace.containerPath}`,
    config.sandbox.image,
    "sleep",
    "infinity"
  );

  return args;
}
