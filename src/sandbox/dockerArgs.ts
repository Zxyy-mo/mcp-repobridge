import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "../config/config.js";
import { SECRET_PATH_POLICY_VERSION } from "../policy/pathPolicy.js";

export const MANAGED_LABEL = "mcp-repobridge.managed";
export const WORKSPACE_LABEL = "mcp-repobridge.workspace";
export const POLICY_LABEL = "mcp-repobridge.policy";
export const SANDBOX_LABEL = "mcp-repobridge.sandbox";
export const TASK_LABEL = "mcp-repobridge.task";

export function workspaceIdentityHash(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  let canonical = resolved;
  try {
    canonical = fsSync.realpathSync(resolved);
  } catch {
    // Fall back to resolved path if workspace does not exist yet (e.g. unit tests).
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function defaultSandboxContainerName(workspaceRoot: string): string {
  return `secure-mcp-sandbox-${workspaceIdentityHash(workspaceRoot).slice(0, 12)}`;
}

export function buildDockerRunArgs(config: RuntimeConfig, snapshotWorkspacePath: string): string[] {
  return [
    "run",
    "-d",
    "--name", config.sandbox.containerName,
    ...sandboxPolicyArgs(config),
    "--workdir", config.workspace.containerPath,
    ...snapshotMountArgs(config, snapshotWorkspacePath),
    "--entrypoint", "sleep",
    config.sandbox.image,
    "infinity"
  ];
}

export function buildDockerTaskArgs(config: RuntimeConfig, input: {
  sandboxId: string;
  imageId: string;
  snapshotWorkspacePath: string;
  taskId: string;
  command: string;
  workdir: string;
}): string[] {
  return [
    "create",
    "--label", `${SANDBOX_LABEL}=${input.sandboxId}`,
    "--label", `${TASK_LABEL}=${input.taskId}`,
    "--init",
    "--log-driver", "none",
    ...sandboxPolicyArgs(config),
    "--workdir", input.workdir,
    ...snapshotMountArgs(config, input.snapshotWorkspacePath),
    "--entrypoint", "bash",
    input.imageId,
    "-lc", input.command
  ];
}

export function sandboxPolicyHash(config: RuntimeConfig): string {
  return createHash("sha256").update(JSON.stringify({
    // Increment when the sandbox lifecycle or snapshot semantics change.
    version: 1,
    image: config.sandbox.image,
    workdir: config.workspace.containerPath,
    securityArgs: sandboxSecurityArgs(config),
    snapshot: {
      secretPolicyVersion: SECRET_PATH_POLICY_VERSION,
      denySecretsRead: config.policy.denySecretsRead,
      maxFiles: config.sandbox.maxSnapshotFiles,
      maxBytes: config.sandbox.maxSnapshotBytes
    }
  })).digest("hex");
}

function sandboxPolicyArgs(config: RuntimeConfig): string[] {
  return [
    "--label", `${MANAGED_LABEL}=true`,
    "--label", `${WORKSPACE_LABEL}=${workspaceIdentityHash(config.workspace.root)}`,
    "--label", `${POLICY_LABEL}=${sandboxPolicyHash(config)}`,
    ...sandboxSecurityArgs(config)
  ];
}

function sandboxSecurityArgs(config: RuntimeConfig): string[] {
  const args = [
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

  return args;
}

function snapshotMountArgs(config: RuntimeConfig, snapshotWorkspacePath: string): string[] {
  return [
    "--mount",
    `type=bind,source=${snapshotWorkspacePath},target=${config.workspace.containerPath}`
  ];
}
