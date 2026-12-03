import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectSandboxState, startSandbox, stopSandbox } from "../src/sandbox/dockerClient.js";
import { POLICY_LABEL, SANDBOX_LABEL, TASK_LABEL } from "../src/sandbox/dockerArgs.js";
import { cancelSandboxTask, runSandboxCommand, sandboxTaskStatus } from "../src/sandbox/taskRunner.js";
import { readSandboxTask } from "../src/sandbox/taskStore.js";
import { spawnLimited, type SpawnResult } from "../src/utils/childProcess.js";
import { testConfig } from "./helpers.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("../src/utils/childProcess.js", () => ({ spawnLimited: vi.fn() }));

type Container = {
  Id: string;
  Name: string;
  Image: string;
  State: { Running: boolean };
  Config: { Image: string; Labels: Record<string, string>; WorkingDir: string };
  Mounts: { Type: string; Source: string; Destination: string }[];
};

const containers = new Map<string, Container>();
const attachments = new Map<string, ChildProcessWithoutNullStreams>();
const workspaceSnapshots = new Set<string>();
const docker = vi.mocked(spawnLimited);
const attach = vi.mocked(spawn);
let root: string;
let nextId = 0;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-lifecycle-")));
  docker.mockReset().mockImplementation(async (_executable, args) => runDocker(args));
  attach.mockReset().mockImplementation((_executable, args) => {
    const id = (args as string[]).at(-1)!;
    const end = () => queueMicrotask(() => child.emit("close", 137, null));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn().mockImplementation(end)
    }) as unknown as ChildProcessWithoutNullStreams;
    attachments.set(id, child);
    return child;
  });
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_CONFIG"]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(async () => {
  for (const child of attachments.values()) child.kill();
  attachments.clear();
  containers.clear();
  nextId = 0;
  await Promise.all([
    fs.rm(root, { recursive: true, force: true }),
    ...[...workspaceSnapshots].map((source) => fs.rm(path.dirname(source), { recursive: true, force: true }))
  ]);
  workspaceSnapshots.clear();
  vi.unstubAllEnvs();
});

describe("Docker sandbox lifecycle", () => {
  it("provisions a single snapshot for overlapping cold start calls", async () => {
    const config = testConfig(root);
    const results = await Promise.all([startSandbox(config), startSandbox(config)]);
    expect(results.map((result) => result.alreadyRunning)).toEqual([undefined, true]);
    expect(commands().filter((args) => args[0] === "run")).toHaveLength(1);
    expect(workspaceSnapshots.size).toBe(1);
  });

  it("replaces an owned container and its snapshot when the policy changes", async () => {
    const initial = testConfig(root, { policy: { denySecretsRead: false } });
    await fs.writeFile(path.join(root, ".ENV"), "private");
    await startSandbox(initial);
    const before = [...containers.values()][0]!;
    const initialCopy = before.Mounts[0]!.Source;
    await expect(fs.readFile(path.join(initialCopy, ".ENV"), "utf8")).resolves.toBe("private");

    const updated = testConfig(root, { sandbox: { maxSnapshotFiles: 200 } });
    await expect(inspectSandboxState(updated)).resolves.toMatchObject({ managed: true, policyMatches: false });
    await expect(startSandbox(updated)).resolves.toMatchObject({ code: 0, snapshot: { sensitiveEntriesSkipped: 1 } });

    const after = [...containers.values()][0]!;
    expect(after.Id).not.toBe(before.Id);
    expect(commands()).toContainEqual(["rm", "-f", "-v", "--", before.Id]);
    expect(after.Config.Labels[POLICY_LABEL]).not.toBe(before.Config.Labels[POLICY_LABEL]);
    await expect(fs.stat(initialCopy)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(after.Mounts[0]!.Source, ".ENV"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves containers untouched when inspection returns an ambiguous failure", async () => {
    const config = testConfig(root);
    docker.mockImplementation(async (_command, args) => args[1] === "inspect"
      ? output("[]", 1, `Docker endpoint refused authentication; no such container: ${args.at(-1)}`)
      : runDocker(args));
    await expect(startSandbox(config)).rejects.toThrow(/authentication/);
    await expect(stopSandbox(config)).rejects.toThrow(/authentication/);
    await expect(runCommand(config)).rejects.toThrow(/authentication/);
    expect(commands().map((args) => args[0])).toEqual(["context", "container", "context", "container", "context", "container"]);
    expect(attach).not.toHaveBeenCalled();
  });

  it("preserves one endpoint selection across lifecycle operations and isolates task cancellation", async () => {
    const env = {
      DOCKER_HOST: "tcp://test.invalid:2376",
      DOCKER_CONTEXT: "test-context",
      DOCKER_TLS: "1",
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: "/test/certs",
      DOCKER_CONFIG: "/test/config"
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const config = testConfig(root, { sandbox: { startMode: "on-demand" } });
    const first = await runCommand(config);
    const second = await runCommand(config);
    expect(first).toMatchObject({ accepted: true, autoStarted: true });
    expect(second).toMatchObject({ accepted: true, autoStarted: false });
    const firstRecord = await readSandboxTask(config, first.taskId);
    const secondRecord = await readSandboxTask(config, second.taskId);
    const firstContainer = firstRecord.dockerContainerId!;
    const secondContainer = secondRecord.dockerContainerId!;
    expect(firstContainer).not.toBe(secondContainer);
    expect(attach.mock.calls.map((call) => call[1])).toEqual([
      ["start", "--attach", firstContainer],
      ["start", "--attach", secondContainer]
    ]);
    const firstParent = containers.get(firstContainer)?.Config.Labels[SANDBOX_LABEL];
    expect(containers.get(secondContainer)?.Config.Labels[SANDBOX_LABEL]).toBe(firstParent);
    expect(commands().find((args) => args[0] === "create")).toContain("--init");

    await expect(cancelSandboxTask(config, first.taskId, "done")).resolves.toMatchObject({
      task: { status: "canceled", cancellation: { reason: "done" } }
    });
    await expect(sandboxTaskStatus(config, second.taskId)).resolves.toMatchObject({ task: { status: "running" } });
    expect(commands().filter((args) => args[0] === "stop")).toEqual([
      ["stop", "--signal", "SIGTERM", "--time", "1", "--", firstContainer]
    ]);
    expect(containers.has(secondContainer)).toBe(true);
    expect(containers.has(firstParent!)).toBe(true);

    await cancelSandboxTask(config, second.taskId);
    await stopSandbox(config);
    for (const [, , options] of docker.mock.calls) expect(options.env).toMatchObject(env);
    for (const [, , options] of attach.mock.calls) expect(options?.env).toMatchObject(env);
  });

  it("pins the configured default Docker context for commands and their attachments", async () => {
    const config = testConfig(root, { sandbox: { startMode: "on-demand" } });
    const task = await runCommand(config);
    expect(commands()[0]).toEqual(["context", "show"]);
    expect(docker.mock.calls.slice(1).every(([, , options]) => options.env?.DOCKER_CONTEXT === "laptop")).toBe(true);
    expect(attach.mock.calls[0]?.[2]?.env?.DOCKER_CONTEXT).toBe("laptop");
    await cancelSandboxTask(config, task.taskId);
  });
});

function runCommand(config: ReturnType<typeof testConfig>) {
  return runSandboxCommand(config, { command: "echo ok", workdir: "/workspace", timeoutMs: 30_000, yieldMs: 5 });
}

function commands(): string[][] {
  return docker.mock.calls.map(([, args]) => args);
}

function runDocker(args: string[]): SpawnResult {
  const [command, subcommand] = args;
  const target = args.at(-1)!;
  if (command === "context") return output("laptop\n");
  if (command === "container" && subcommand === "inspect") {
    const row = containers.get(target) ?? [...containers.values()].find((item) => item.Name === `/${target}`);
    return row
      ? output(JSON.stringify([row]))
      : output("[]\n", 1, `Error response from daemon: No such container: ${target}\n`);
  }
  if (command === "run" || command === "create") {
    const Id = (++nextId).toString(16).padStart(64, "0");
    const LabelArgs = args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split("=")] : []);
    const mount = args[args.indexOf("--mount") + 1]!.match(/^type=bind,source=(.*),target=(.*)$/)!;
    const Source = mount[1]!;
    const Destination = mount[2]!;
    workspaceSnapshots.add(Source);
    const Labels = Object.fromEntries(LabelArgs);
    containers.set(Id, {
      Id,
      Name: command === "run" ? `/${args[args.indexOf("--name") + 1]}` : `/${Labels[TASK_LABEL]}`,
      Image: `sha256:${"a".repeat(64)}`,
      State: { Running: command === "run" },
      Config: { Image: "test", Labels, WorkingDir: args[args.indexOf("--workdir") + 1]! },
      Mounts: [{ Type: "bind", Source, Destination }]
    });
    return output(`${Id}\n`);
  }
  if (command === "container" && subcommand === "ls") {
    return output([...containers.values()]
      .filter((row) => `label=${SANDBOX_LABEL}=${row.Config.Labels[SANDBOX_LABEL]}` === target)
      .map((row) => row.Id).join("\n"));
  }
  if (command === "stop") return output(`${target}\n`);
  if (command === "rm") {
    containers.delete(target);
    return output(`${target}\n`);
  }
  throw new Error(`Unexpected docker command: ${args.join(" ")}`);
}

function output(stdout = "", code = 0, stderr = ""): SpawnResult {
  return { stdout, code, stderr, signal: null, timedOut: false, truncated: false };
}
