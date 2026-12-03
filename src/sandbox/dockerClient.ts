import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { RuntimeConfig } from "../config/config.js";
import { spawnLimited, type SpawnResult } from "../utils/childProcess.js";
import {
  buildDockerRunArgs,
  MANAGED_LABEL,
  POLICY_LABEL,
  SANDBOX_LABEL,
  sandboxPolicyHash,
  TASK_LABEL,
  WORKSPACE_LABEL,
  workspaceIdentityHash
} from "./dockerArgs.js";
import {
  prepareWorkspaceSnapshot,
  removeWorkspaceSnapshot,
  resolveWorkspaceSnapshotPath,
  type WorkspaceSnapshotSummary
} from "./workspaceSnapshot.js";

export type SandboxStartResult = SpawnResult & {
  snapshot?: WorkspaceSnapshotSummary;
  alreadyRunning?: boolean;
};

export type SandboxInspection = {
  exists: boolean;
  running: boolean;
  managed: boolean;
  policyMatches: boolean;
  status?: string;
  image?: string;
  workspaceSource?: string;
  error?: string;
};

type DockerContainer = {
  Id: string;
  Name: string;
  Image: string;
  State: { Running: boolean; Status?: string };
  Config: { Image?: string; WorkingDir?: string; Labels: Record<string, string> | null };
  Mounts: Array<{ Type?: string; Destination?: string; Source?: string }>;
};

const DOCKER_CONTROL_TIMEOUT_MS = 30_000;
const lifecycleLocks = new Map<string, Promise<void>>();
const FULL_CONTAINER_ID = /^[a-f0-9]{64}$/;

export type DockerClient = Awaited<ReturnType<typeof resolveDockerClient>>;

export async function resolveDockerClient() {
  // The Docker CLI resolves SSH credentials, context configuration and TLS
  // options using the host environment. Keep that environment for all calls
  // in a single lifecycle operation, including attached task processes.
  const env = { ...process.env };
  const options = { env, timeoutMs: DOCKER_CONTROL_TIMEOUT_MS, maxOutputBytes: 100_000 };
  if (!env.DOCKER_CONTEXT && !env.DOCKER_HOST) {
    const result = await spawnLimited("docker", ["context", "show"], options);
    assertDockerSuccess(result, "resolve Docker context");
    const context = result.stdout.trim();
    if (!context || /[\s\0]/.test(context)) throw new Error("Docker returned an invalid current context");
    env.DOCKER_CONTEXT = context;
  }
  const endpointKey = createHash("sha256").update(JSON.stringify([
    env.DOCKER_CONTEXT, env.DOCKER_HOST, env.DOCKER_TLS, env.DOCKER_TLS_VERIFY,
    env.DOCKER_CERT_PATH, env.DOCKER_CONFIG, env.HOME, env.USERPROFILE
  ])).digest("hex");
  return {
    endpointKey,
    run: (args: string[], timeoutMs = DOCKER_CONTROL_TIMEOUT_MS) =>
      spawnLimited("docker", args, { ...options, timeoutMs }),
    attach: (id: string) => spawn("docker", ["start", "--attach", id], { shell: false, env })
  };
}

export async function withSandboxLock<T>(config: RuntimeConfig, action: () => Promise<T>): Promise<T> {
  const name = config.sandbox.containerName;
  const previous = lifecycleLocks.get(name);
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  lifecycleLocks.set(name, current);
  try {
    await previous;
    return await action();
  } finally {
    release();
    if (lifecycleLocks.get(name) === current) lifecycleLocks.delete(name);
  }
}

export async function startSandbox(config: RuntimeConfig): Promise<SandboxStartResult> {
  return withSandboxLock(config, async () => {
    const docker = await resolveDockerClient();
    const current = await inspectContainer(docker, config.sandbox.containerName);
    return startSandboxWithClient(config, docker, current);
  });
}

async function startSandboxWithClient(
  config: RuntimeConfig,
  docker: DockerClient,
  current: DockerContainer | null
): Promise<SandboxStartResult> {
  const name = config.sandbox.containerName;
  if (current) {
    if (!isOwnedContainer(config, current)) return unmanagedContainerResult(name);
    if (
      current.State.Running &&
      hasCurrentPolicy(config, current) &&
      await currentSnapshotPath(current)
    ) {
      return { ...dockerResult(0, "Sandbox is already running.\n"), alreadyRunning: true };
    }
    await removeSandboxWithSnapshot(config, docker, current);
  }

  const snapshot = await prepareWorkspaceSnapshot(config);
  try {
    const result = await docker.run(buildDockerRunArgs(config, snapshot.workspacePath));
    if (isDockerSuccess(result)) return { ...result, snapshot: snapshot.summary };
    // If the daemon created the container before reporting failure, remove it
    // only when the exact resulting container is ours and uses this copy.
    const created = await inspectContainer(docker, name);
    if (created && isOwnedContainer(config, created) && await currentSnapshotPath(created) === snapshot.workspacePath) {
      await removeSandboxWithSnapshot(config, docker, created);
    } else {
      await removeWorkspaceSnapshot(snapshot.workspacePath);
    }
    return result;
  } catch (error) {
    // Keep an uncertain copy if the daemon cannot verify whether it is mounted.
    const created = await inspectContainer(docker, name).catch(() => undefined);
    if (created === null) await removeWorkspaceSnapshot(snapshot.workspacePath).catch(() => undefined);
    throw error;
  }
}

export async function stopSandbox(config: RuntimeConfig): Promise<SpawnResult> {
  return withSandboxLock(config, async () => {
    const docker = await resolveDockerClient();
    const current = await inspectContainer(docker, config.sandbox.containerName);
    if (!current) return dockerResult(0, "Sandbox is already stopped.\n");
    if (!isOwnedContainer(config, current)) return unmanagedContainerResult(config.sandbox.containerName);
    return removeSandboxWithSnapshot(config, docker, current);
  });
}

export async function inspectSandbox(config: RuntimeConfig) {
  const docker = await resolveDockerClient();
  return docker.run(["container", "inspect", "--", config.sandbox.containerName]);
}

export async function inspectSandboxState(config: RuntimeConfig): Promise<SandboxInspection> {
  const unavailable = { exists: false, running: false, managed: false, policyMatches: false };
  try {
    const docker = await resolveDockerClient();
    const current = await inspectContainer(docker, config.sandbox.containerName);
    if (!current) return unavailable;
    const managed = isOwnedContainer(config, current);
    return {
      exists: true,
      running: current.State.Running,
      status: current.State.Status,
      image: current.Config.Image,
      managed,
      policyMatches: managed && hasCurrentPolicy(config, current) && Boolean(await currentSnapshotPath(current)),
      workspaceSource: workspaceBindSource(current)
    };
  } catch (error) {
    return { ...unavailable, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function resolveRunnableSandbox(config: RuntimeConfig, docker: DockerClient) {
  const name = config.sandbox.containerName;
  const before = await inspectContainer(docker, name);
  if (before && !isOwnedContainer(config, before)) throw new Error(unmanagedContainerResult(name).stderr);
  const current = before?.State.Running && hasCurrentPolicy(config, before) ? before : undefined;
  const currentPath = current && await currentSnapshotPath(current);
  if (current && currentPath) return { container: current, snapshotWorkspacePath: currentPath, autoStarted: false };

  if (config.sandbox.startMode !== "on-demand") {
    if (before?.State.Running) throw new Error(`Container ${name} is not running with the current sandbox policy or snapshot`);
    throw new Error(before ? `Container ${name} is not running` : `No such container: ${name}`);
  }

  const start = await startSandboxWithClient(config, docker, before);
  assertDockerSuccess(start, "start Docker sandbox");
  const container = await inspectContainer(docker, name);
  if (!container?.State.Running || !isOwnedContainer(config, container) || !hasCurrentPolicy(config, container)) {
    throw new Error("The started Docker sandbox could not be verified");
  }
  const snapshotWorkspacePath = await currentSnapshotPath(container);
  if (!snapshotWorkspacePath) throw new Error("The started Docker sandbox has no managed workspace snapshot");
  return { container, snapshotWorkspacePath, autoStarted: !start.alreadyRunning };
}

export async function inspectContainer(docker: DockerClient, target: string): Promise<DockerContainer | null> {
  const result = await docker.run(["container", "inspect", "--", target]);
  if (isDockerNotFound(result, target)) return null;
  assertDockerSuccess(result, "inspect Docker container");
  const rows: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Docker returned an invalid container inspection");
  const [row] = rows as [DockerContainer];
  if (
    !row || typeof row.Id !== "string" || !FULL_CONTAINER_ID.test(row.Id) ||
    (FULL_CONTAINER_ID.test(target) ? row.Id !== target : row.Name !== `/${target}`) ||
    typeof row.Image !== "string" || !/^sha256:[a-f0-9]{64}$/.test(row.Image) ||
    typeof row.State?.Running !== "boolean" ||
    typeof row.Config !== "object" || row.Config === null ||
    !Array.isArray(row.Mounts)
  ) {
    throw new Error("Docker returned an invalid container inspection");
  }
  return row;
}

export function isOwnedContainer(config: RuntimeConfig, container: DockerContainer): boolean {
  return container.Config.Labels?.[MANAGED_LABEL] === "true" &&
    container.Config.Labels?.[WORKSPACE_LABEL] === workspaceIdentityHash(config.workspace.root);
}

export function parseDockerContainerId(stdout: string): string {
  const id = stdout.trim();
  if (!FULL_CONTAINER_ID.test(id)) throw new Error("Docker returned an invalid container ID");
  return id;
}

export function assertDockerSuccess(result: SpawnResult, operation: string): void {
  if (!isDockerSuccess(result)) {
    const reason = result.timedOut ? "Docker command timed out"
      : result.truncated ? "Docker response exceeded its output limit"
      : result.stderr.trim() || result.stdout.trim() || `Docker exited with ${result.code ?? result.signal ?? "unknown status"}`;
    throw new Error(`Failed to ${operation}: ${reason}`);
  }
}

export function isDockerNotFound(result: SpawnResult, target: string): boolean {
  const stdout = result.stdout.trim();
  return result.code === 1 && !result.signal && !result.timedOut && !result.truncated && (stdout === "" || stdout === "[]") &&
    ["Error response from daemon: No such container", "Error response from daemon: No such object", "Error: No such container"]
      .some((message) => result.stderr.trim() === `${message}: ${target}`);
}

async function removeSandboxWithSnapshot(
  config: RuntimeConfig,
  docker: DockerClient,
  container: DockerContainer
): Promise<SpawnResult> {
  const snapshotPath = await currentSnapshotPath(container);
  const jobs = await docker.run(["container", "ls", "--all", "--quiet", "--no-trunc",
    "--filter", `label=${SANDBOX_LABEL}=${container.Id}`]);
  assertDockerSuccess(jobs, "list Docker sandbox tasks");
  for (const listedId of jobs.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const id = parseDockerContainerId(listedId);
    const task = await inspectContainer(docker, id);
    if (!task) continue;
    if (task.Config.Labels?.[SANDBOX_LABEL] !== container.Id || !task.Config.Labels?.[TASK_LABEL] ||
        !isOwnedContainer(config, task)) {
      throw new Error("Refusing to remove an unverified Docker sandbox task");
    }
    await removeVerifiedContainer(docker, task.Id);
  }
  const result = await removeVerifiedContainer(docker, container.Id);
  if (snapshotPath) await removeWorkspaceSnapshot(snapshotPath);
  return result;
}

export async function removeVerifiedContainer(docker: DockerClient, id: string): Promise<SpawnResult> {
  parseDockerContainerId(id);
  const result = await docker.run(["rm", "-f", "-v", "--", id]);
  if (isDockerNotFound(result, id)) return dockerResult(0);
  assertDockerSuccess(result, "remove Docker container");
  return result;
}

function hasCurrentPolicy(config: RuntimeConfig, container: DockerContainer): boolean {
  return container.Config.Labels?.[POLICY_LABEL] === sandboxPolicyHash(config);
}

function workspaceBindSource(container: DockerContainer): string | undefined {
  const source = container.Mounts.find((mount) =>
    mount?.Type === "bind" && mount.Destination === container.Config.WorkingDir)?.Source;
  return typeof source === "string" ? source : undefined;
}

async function currentSnapshotPath(container: DockerContainer): Promise<string | undefined> {
  const source = workspaceBindSource(container);
  return source ? resolveWorkspaceSnapshotPath(source) : undefined;
}

function isDockerSuccess(result: SpawnResult): boolean {
  return result.code === 0 && !result.signal && !result.timedOut && !result.truncated;
}

function unmanagedContainerResult(containerName: string) {
  return {
    ...dockerResult(1),
    stderr: `Refusing to use or remove unmanaged container with configured name: ${containerName}`
  };
}

function dockerResult(code: number, stdout = ""): SpawnResult {
  return { code, stdout, stderr: "", signal: null, timedOut: false, truncated: false };
}
